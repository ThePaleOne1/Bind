import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { ArrowLeft, Download, Upload, RotateCcw, ChevronLeft, ChevronRight, Layers, Check } from 'lucide-react'
import { findCard, locatorOptions, type Quad } from '../recognition/bounds'
import { findCorners, snapQuad } from '../recognition/corners'
import { warpCard } from '../recognition/recognizer'
import { Title, TitleBar, toast } from '../components/ui'

/**
 * Corpus editor (desk). Every bench run the phone has sent is a folder of crops under
 * /corpus: for each card the wide grab, the corners the locator found, and what was
 * read. Here the found corners are drawn as they really are (a quadrilateral, not a
 * box), the card inside them is shown flattened, and the four corners can be dragged
 * to where they should have been. The marked corners are the ground truth the
 * locator is measured against; they live in this browser and export as one JSON file.
 */
interface BenchInfo { id: string; build?: string; buildTime?: string; at?: number | string; conditions?: { lighting?: string; rig?: string }; attempts: number; hits: number; wide: number }
interface Attempt {
  card: string; number?: string; expected?: string[]; lang?: string; build?: string
  read: { i?: number; number?: string | null; total?: number | null; best?: string | null; conf?: number | null; hit?: boolean; sharp?: number; tilt?: number; skew?: number; found?: boolean; box?: [number, number, number, number]; quad?: [number, number][]; cardPct?: number }
  ocr?: { top?: string; corner?: string }
  file?: string; corner?: string; 'corner-right'?: string; wide?: string
}
type Pts = [number, number][]            // clockwise from top-left, fractions of the wide frame
interface Label { quad: Pts; at: number; none?: boolean; cropped?: boolean; verified?: boolean; note?: string }   // verified: the user checked these corners by hand; only those count as truth   // cropped: a side of the card is out of frame, so the marked corners there are a guess

const BASE = import.meta.env.BASE_URL
const LABELS_KEY = 'corpus:labels'
const loadLabels = (): Record<string, Label> => { try { return JSON.parse(localStorage.getItem(LABELS_KEY) || '{}') } catch { return {} } }
const storeLabels = (l: Record<string, Label>) => { try { localStorage.setItem(LABELS_KEY, JSON.stringify(l)) } catch { /* full */ } }

const quadToPts = (q: Quad, w: number, h: number): Pts => [q.tl, q.tr, q.br, q.bl].map((p) => [p.x / w, p.y / h] as [number, number])
const ptsToQuad = (p: Pts, w: number, h: number): Quad => ({ tl: { x: p[0][0] * w, y: p[0][1] * h }, tr: { x: p[1][0] * w, y: p[1][1] * h }, br: { x: p[2][0] * w, y: p[2][1] * h }, bl: { x: p[3][0] * w, y: p[3][1] * h } })
// The picture's width is the slider's choice, capped only by the window's width: taller
// than the window is allowed, since zooming in is worth a little scrolling.
const frameWidth = (img: { width: number; height: number }, max: number, _top: number) => Math.max(200, Math.min(max, window.innerWidth - 48))
const SIZE_KEY = 'corpus:frameMax'
const TOL_KEY = 'corpus:tolerance'
const boxToPts = (b: [number, number, number, number]): Pts => [[b[0], b[1]], [b[0] + b[2], b[1]], [b[0] + b[2], b[1] + b[3]], [b[0], b[1] + b[3]]]

export default function Corpus() {
  const nav = useNavigate()
  const [benches, setBenches] = useState<BenchInfo[]>([])
  const [benchId, setBenchId] = useState<string>('')
  const [man, setMan] = useState<Attempt[]>([])
  const [idx, setIdx] = useState(0)
  const [labels, setLabels] = useState<Record<string, Label>>(() => loadLabels())
  const [img, setImg] = useState<HTMLImageElement | null>(null)
  const [live, setLive] = useState<Pts | null>(null)
  const [showLive, setShowLive] = useState(true)
  const [onlyWide, setOnlyWide] = useState(true)
  const [frameMax, setFrameMax] = useState<number>(() => { try { return Number(localStorage.getItem(SIZE_KEY)) || 560 } catch { return 560 } })
  const [shownW, setShownW] = useState(560)
  const [tick, setTick] = useState(0)             // bumps on window resize so the fit follows the window
  // Tolerance: a radius in pixels of the frame itself (not of the display) around each marked
  // corner, drawn as a ring, with how far this build's corners fall from the marks.
  const [showTol, setShowTol] = useState(true)
  const [tol, setTol] = useState<number>(() => { try { return Number(localStorage.getItem(TOL_KEY)) || 3 } catch { return 3 } })
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const foundRef = useRef<HTMLCanvasElement>(null)
  const markedRef = useRef<HTMLCanvasElement>(null)
  // A drag moves a corner, or pivots one edge about a fixed point on it: the two thirds
  // marks on every edge are handles, and dragging one swings the edge about the other
  // while the two corners slide along the neighbouring edges. Lining the edges up on a
  // rounded-cornered card is easier than guessing where the corner would be.
  const drag = useRef<{ kind: 'corner'; k: number } | { kind: 'edge'; k: number; pivot: [number, number] } | null>(null)
  const edgeHandles = (p: Pts): { k: number; t: number; x: number; y: number }[] => {
    const out: { k: number; t: number; x: number; y: number }[] = []
    for (let k = 0; k < 4; k++) { const a = p[k], b = p[(k + 1) % 4]; for (const t of [1 / 3, 2 / 3]) out.push({ k, t, x: a[0] + (b[0] - a[0]) * t, y: a[1] + (b[1] - a[1]) * t }) }
    return out
  }
  const intersect = (a1: [number, number], a2: [number, number], b1: [number, number], b2: [number, number]): [number, number] | null => {
    const d = (a2[0] - a1[0]) * (b2[1] - b1[1]) - (a2[1] - a1[1]) * (b2[0] - b1[0])
    if (Math.abs(d) < 1e-9) return null
    const t = ((b1[0] - a1[0]) * (b2[1] - b1[1]) - (b1[1] - a1[1]) * (b2[0] - b1[0])) / d
    return [a1[0] + (a2[0] - a1[0]) * t, a1[1] + (a2[1] - a1[1]) * t]
  }
  const [pts, setPts] = useState<Pts | null>(null)

  useEffect(() => {
    fetch(`${BASE}corpus/index.json`).then((r) => r.json()).then((l: BenchInfo[]) => { setBenches(l); if (l[0]) setBenchId(l[0].id) }).catch(() => toast('No corpus published in this build'))
  }, [])
  useEffect(() => {
    if (!benchId) return
    fetch(`${BASE}corpus/${benchId}/manifest.json`).then((r) => r.json()).then((m: Attempt[]) => { setMan(m); setIdx(0) })
  }, [benchId])

  const rows = useMemo(() => man.map((a, i) => ({ a, i })).filter(({ a }) => !onlyWide || a.wide), [man, onlyWide])
  const cur = rows[idx]?.a
  const key = cur && benchId ? `${benchId}/${cur.wide ?? cur.file}` : ''
  const found: Pts | null = cur?.read.quad ?? (cur?.read.box ? boxToPts(cur.read.box) : null)

  // the wide frame, the live locator on it, and the working corners
  useEffect(() => {
    setImg(null); setLive(null); setPts(null)
    if (!cur?.wide) return
    const im = new Image()
    im.onload = () => {
      setImg(im)
      const c = document.createElement('canvas'); c.width = im.width; c.height = im.height
      c.getContext('2d')!.drawImage(im, 0, 0)
      const guide = { x: im.width * 0.115, y: im.height * 0.115, w: im.width * 0.77, h: im.height * 0.77 }
      const r = findCard(c, guide)
      setLive(r ? quadToPts(r.quad, im.width, im.height) : null)
      const saved = labels[key]
      setPts(saved?.quad ?? found ?? (r ? quadToPts(r.quad, im.width, im.height) : [[0.2, 0.2], [0.8, 0.2], [0.8, 0.8], [0.2, 0.8]]))
      // the learned detector, as the phone would run it: its corners snapped to the picture's edges
      if (locatorOptions.cnn) findCorners(c).then((cr) => { if (cr && Math.min(...cr.conf) >= 0.25) setLive(quadToPts(snapQuad(c, cr.quad), im.width, im.height)) }).catch(() => {})
    }
    im.src = `${BASE}corpus/${benchId}/${cur.wide}`
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [benchId, cur?.wide])

  // draw the frame with the three outlines
  useEffect(() => {
    const c = canvasRef.current
    if (!c || !img) return
    const W = frameWidth(img, frameMax, c.getBoundingClientRect().top), S = W / img.width, H = Math.round(img.height * S)
    setShownW(W)
    c.width = W; c.height = H
    c.style.width = `${W}px`; c.style.height = `${H}px`     // a flex column would otherwise stretch the canvas to its width
    const ctx = c.getContext('2d')!
    ctx.drawImage(img, 0, 0, W, H)
    const poly = (p: Pts | null, color: string, dash: number[], width: number) => {
      if (!p) return
      ctx.save(); ctx.strokeStyle = color; ctx.lineWidth = width; ctx.setLineDash(dash)
      ctx.beginPath(); ctx.moveTo(p[0][0] * W, p[0][1] * H); for (let k = 1; k <= 4; k++) ctx.lineTo(p[k % 4][0] * W, p[k % 4][1] * H); ctx.stroke(); ctx.restore()
    }
    if (showLive) poly(found, 'rgba(0, 230, 118, 0.9)', [], 2)   // what the phone found (ghost)
    if (showLive) poly(live, 'rgba(80, 200, 255, 0.9)', [6, 5], 2)   // what this build finds now
    poly(pts, '#ff4fd8', [], 2.5)                             // marked truth, draggable
    if (showTol && pts) {
      for (const [x, y] of pts) { ctx.beginPath(); ctx.arc(x * W, y * H, tol * S, 0, Math.PI * 2); ctx.strokeStyle = 'rgba(255, 220, 0, 0.9)'; ctx.lineWidth = 1.5; ctx.setLineDash([3, 3]); ctx.stroke(); ctx.setLineDash([]) }
    }
    if (pts) {
      for (const h of edgeHandles(pts)) { ctx.beginPath(); ctx.rect(h.x * W - 5, h.y * H - 5, 10, 10); ctx.fillStyle = 'rgba(255,79,216,0.25)'; ctx.fill(); ctx.strokeStyle = '#ff4fd8'; ctx.lineWidth = 1.5; ctx.stroke() }
      for (const [x, y] of pts) { ctx.beginPath(); ctx.arc(x * W, y * H, 9, 0, Math.PI * 2); ctx.fillStyle = 'rgba(255,79,216,0.25)'; ctx.fill(); ctx.strokeStyle = '#ff4fd8'; ctx.lineWidth = 2; ctx.stroke() }
    }
    // flattened views
    const src = document.createElement('canvas'); src.width = img.width; src.height = img.height; src.getContext('2d')!.drawImage(img, 0, 0)
    const show = (target: HTMLCanvasElement | null, p: Pts | null) => {
      if (!target) return
      const t = target.getContext('2d')!
      if (!p) { target.width = 180; target.height = 251; t.fillStyle = '#111'; t.fillRect(0, 0, 180, 251); return }
      const w = warpCard(src, ptsToQuad(p, img.width, img.height))
      target.width = 180; target.height = 251; t.drawImage(w, 0, 0, 180, 251)
    }
    show(foundRef.current, found)
    show(markedRef.current, pts)
  }, [img, found, live, pts, showLive, frameMax, tick, showTol, tol])

  const onPointer = useCallback((e: React.PointerEvent<HTMLCanvasElement>) => {
    const c = canvasRef.current
    if (!c || !pts) return
    const r = c.getBoundingClientRect()
    const x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height
    const px = (p: { x: number; y: number } | [number, number]) => { const [qx, qy] = Array.isArray(p) ? p : [p.x, p.y]; return Math.hypot((qx - x) * c.width, (qy - y) * c.height) / c.width }
    if (e.type === 'pointerdown') {
      let k = -1, best = 0.03
      pts.forEach((p, i) => { const d = px(p); if (d < best) { best = d; k = i } })
      if (k >= 0) { drag.current = { kind: 'corner', k }; c.setPointerCapture(e.pointerId); return }
      let eh: { k: number; t: number; x: number; y: number } | null = null; best = 0.025
      for (const h of edgeHandles(pts)) { const d = px(h); if (d < best) { best = d; eh = h } }
      if (eh) {
        const other = edgeHandles(pts).find((h) => h.k === eh!.k && h.t !== eh!.t)!
        drag.current = { kind: 'edge', k: eh.k, pivot: [other.x, other.y] }; c.setPointerCapture(e.pointerId)
      }
    } else if (e.type === 'pointermove' && drag.current) {
      const cx = Math.min(1, Math.max(0, x)), cy = Math.min(1, Math.max(0, y))
      if (drag.current.kind === 'corner') {
        const k = drag.current.k
        setPts(pts.map((p, i) => (i === k ? [cx, cy] : p)) as Pts)
      } else {
        // the edge now runs through the cursor and the pivot; its corners are where that
        // line meets the neighbouring edges
        const { k, pivot } = drag.current
        const line: [[number, number], [number, number]] = [[cx, cy], pivot]
        const prev = pts[(k + 3) % 4], a = pts[k], b = pts[(k + 1) % 4], nxt = pts[(k + 2) % 4]
        const na = intersect(line[0], line[1], prev, a), nb = intersect(line[0], line[1], b, nxt)
        if (na && nb) setPts(pts.map((p, i) => (i === k ? na : i === (k + 1) % 4 ? nb : p)) as Pts)
      }
    } else if (e.type === 'pointerup' && drag.current) {
      drag.current = null
      const l = { ...labels, [key]: { quad: pts, at: Date.now() } }
      setLabels(l); storeLabels(l)
    }
  }, [pts, labels, key])

  const exportLabels = () => {
    const blob = new Blob([JSON.stringify({ exported: new Date().toISOString(), labels }, null, 1)], { type: 'application/json' })
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `bind-labels-${new Date().toISOString().slice(0, 10)}.json`; a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 10000)
  }
  const importLabels = (f: File) => {
    f.text().then((t) => { const j = JSON.parse(t); const l = { ...labels, ...(j.labels ?? j) }; setLabels(l); storeLabels(l); toast(`${Object.keys(l).length} labels`) }).catch(() => toast('Not a labels file'))
  }
  const bench = benches.find((b) => b.id === benchId)
  const labelled = rows.filter(({ a }) => labels[`${benchId}/${a.wide ?? a.file}`]?.verified).length
  const verifiedAll = Object.values(labels).filter((l) => l.verified).length
  const go = (d: number) => setIdx((i) => Math.min(rows.length - 1, Math.max(0, i + d)))
  useEffect(() => {
    const onResize = () => setTick((t) => t + 1)
    window.addEventListener('resize', onResize); return () => window.removeEventListener('resize', onResize)
  }, [])
  useEffect(() => {
    // Arrow keys step between cards, except while typing in a field (the note, the bench picker).
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return
      if (e.key === 'ArrowRight') go(1); if (e.key === 'ArrowLeft') go(-1)
    }
    window.addEventListener('keydown', onKey); return () => window.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows.length])

  return (
    <div className="screen">
      <TitleBar actions={
        <div className="row" style={{ gap: 8 }}>
          <button className="btn btn--sm btn--ghost" onClick={exportLabels}><Download size={14} /> Export labels</button>
          <label className="btn btn--sm btn--ghost" style={{ cursor: 'pointer' }}><Upload size={14} /> Import<input type="file" accept="application/json" style={{ display: 'none' }} onChange={(e) => e.target.files?.[0] && importLabels(e.target.files[0])} /></label>
        </div>
      }>
        <button className="btn btn--sm btn--ghost" onClick={() => nav('/companion')}><ArrowLeft size={16} /></button>
        <Title icon={<Layers size={20} strokeWidth={3} />}>Corpus</Title>
      </TitleBar>

      <div className="row" style={{ gap: 12, flexWrap: 'wrap', marginBottom: 14 }}>
        <select className="input" value={benchId} onChange={(e) => setBenchId(e.target.value)} style={{ maxWidth: 420 }}>
          {benches.map((b) => { const at = (b.at ? new Date(b.at) : null); const when = at ? `${at.toISOString().slice(0, 10)} ${at.toTimeString().slice(0, 5)}` : (b.buildTime ? b.buildTime.slice(0, 10) : '?'); return <option key={b.id} value={b.id}>{when} · build {b.build ?? '?'} · {b.conditions?.rig ?? '?'} / {b.conditions?.lighting ?? '?'} · {b.hits}/{b.attempts} · {b.wide} wide · {b.id}</option> })}
        </select>
        <label className="row" style={{ gap: 6 }}><input type="checkbox" checked={onlyWide} onChange={(e) => { setOnlyWide(e.target.checked); setIdx(0) }} /> only attempts with a wide frame</label>
        <label className="row" style={{ gap: 6 }}><input type="checkbox" checked={showLive} onChange={(e) => setShowLive(e.target.checked)} /> show the found corners (phone and this build)</label>
        <label className="row" style={{ gap: 6 }} title="Tolerance: a ring of this many frame pixels around each marked corner"><input type="checkbox" checked={showTol} onChange={(e) => setShowTol(e.target.checked)} /> tolerance <input type="range" min={1} max={30} step={1} value={tol} onChange={(e) => { const v = Number(e.target.value); setTol(v); try { localStorage.setItem(TOL_KEY, String(v)) } catch { /* ignore */ } }} style={{ width: 100 }} /> <span className="mono">{tol} px</span></label>
        <label className="row" style={{ gap: 6 }} title="Picture size"><span className="setting__sub">size</span><input type="range" min={240} max={1600} step={10} value={frameMax} onChange={(e) => { const v = Number(e.target.value); setFrameMax(v); try { localStorage.setItem(SIZE_KEY, String(v)) } catch { /* ignore */ } }} style={{ width: 120 }} /></label>
        <span className="setting__sub">{labelled}/{rows.length} verified in this bench · {verifiedAll} verified in all ({Object.keys(labels).length} touched)</span>
      </div>

      {cur && (
        <div className="row" style={{ gap: 18, alignItems: 'flex-start', flexWrap: 'wrap' }}>
          <div className="stack" style={{ gap: 8, flex: '0 0 auto' }}>
            <div className="row row--between" style={{ width: shownW }}>
              <button className="btn btn--sm" onClick={() => go(-1)} disabled={idx === 0}><ChevronLeft size={16} /></button>
              <b>{idx + 1}/{rows.length} · {cur.card} · attempt {cur.read.i ?? '?'}</b>
              <button className="btn btn--sm" onClick={() => go(1)} disabled={idx >= rows.length - 1}><ChevronRight size={16} /></button>
            </div>
            {cur.wide ? (
              <canvas ref={canvasRef} style={{ borderRadius: 8, touchAction: 'none', cursor: 'crosshair', maxWidth: '100%', alignSelf: 'flex-start', flex: '0 0 auto' }} onPointerDown={onPointer} onPointerMove={onPointer} onPointerUp={onPointer} onPointerCancel={onPointer} />
            ) : (
              <div className="card-panel">No wide frame for this attempt (benches before c51bcce kept only the card crop).{cur.file && <div><img src={`${BASE}corpus/${benchId}/${cur.file}`} alt="" style={{ maxHeight: 320, marginTop: 8, borderRadius: 6 }} /></div>}</div>
            )}
            {live && pts && img && (() => { const d = live.map((p, i) => Math.hypot((p[0] - pts[i][0]) * img.width, (p[1] - pts[i][1]) * img.height)); const inTol = d.filter((v) => v <= tol).length; return <div className="setting__sub">this build's corners are <span className="mono">{d.map((v) => v.toFixed(1)).join(' / ')}</span> px from the marks (tl / tr / br / bl) · <b style={{ color: inTol === 4 ? 'var(--accent)' : 'var(--danger)' }}>{inTol}/4 within {tol} px</b> · frame {img.width}×{img.height}</div> })()}
            <div className="setting__sub">
              <span style={{ color: '#00e676' }}>■</span> found by the phone (build {cur.build ?? bench?.build ?? '?'}) &nbsp; <span style={{ color: '#50c8ff' }}>■</span> this build's locator &nbsp; <span style={{ color: '#ff4fd8' }}>■</span> marked truth: drag a corner, or drag a square on an edge to swing that edge into line (the corners follow). Left and right arrow keys move between cards.
            </div>
            <div className="row row--between" style={{ gap: 8, flexWrap: 'wrap' }}>
              <input className="input" placeholder="Note for this card (finger in shot, glare over the number, …)" value={labels[key]?.note ?? ''} onChange={(e) => { if (!pts) return; const l = { ...labels, [key]: { ...(labels[key] ?? { quad: pts, at: Date.now() }), note: e.target.value } }; setLabels(l); storeLabels(l) }} style={{ width: '100%', marginBottom: 4 }} />
              <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
              <button className="btn btn--sm btn--ghost" onClick={() => { if (found) setPts(found) }}><RotateCcw size={14} /> Reset to found</button>
              {labels[key]?.verified && <button className="btn btn--sm btn--ghost" onClick={() => { const l = { ...labels, [key]: { ...labels[key], verified: false } }; setLabels(l); storeLabels(l) }}>Unverify</button>}
              <button className="btn btn--sm btn--ghost" onClick={() => { if (live) setPts(live) }}>Use this build's</button>
              <button className="btn btn--sm btn--ghost" onClick={() => { const l = { ...labels }; delete l[key]; setLabels(l); storeLabels(l) }}>Clear mark</button>
              <label className="row" style={{ gap: 6, marginLeft: 8 }} title="A side of the card is out of frame: the corners on that side are a guess, so treat this entry with caution">
                <input type="checkbox" checked={!!labels[key]?.cropped} onChange={(e) => { if (!pts) return; const l = { ...labels, [key]: { ...(labels[key] ?? { quad: pts, at: Date.now() }), cropped: e.target.checked } }; setLabels(l); storeLabels(l) }} /> card cropped by the frame
              </label>
              </div>
              <button className={`btn btn--sm ${labels[key]?.verified ? 'btn--accent' : 'btn--accent'}`} title="These corners are right: save them as checked and move to the next card" onClick={() => { if (!pts) return; const cur = labels[key]; const l = { ...labels, [key]: { ...(cur ?? { quad: pts, at: Date.now() }), quad: pts, verified: true, at: Date.now() } }; setLabels(l); storeLabels(l); go(1) }}><Check size={14} /> {labels[key]?.verified ? 'Verified · next' : 'Verify and go to next card'}</button>
            </div>
          </div>
          <div className="stack" style={{ gap: 10 }}>
            <div className="row" style={{ gap: 10 }}>
              <div className="stack" style={{ gap: 4, alignItems: 'center' }}><canvas ref={foundRef} style={{ borderRadius: 6 }} /><span className="setting__sub">flattened, as found</span></div>
              <div className="stack" style={{ gap: 4, alignItems: 'center' }}><canvas ref={markedRef} style={{ borderRadius: 6 }} /><span className="setting__sub">flattened, as marked</span></div>
            </div>
            <div className="card-panel stack" style={{ gap: 4, fontSize: 13 }}>
              <div><b>{cur.card}</b> · expected {cur.expected?.join(', ') || 'none'} · printed {cur.number ?? '?'}</div>
              <div>read {cur.read.number ?? '—'}/{cur.read.total ?? '—'} → {cur.read.best ?? 'no card'} {cur.read.conf != null ? `(${Math.round(cur.read.conf * 100)}%)` : ''} · <b style={{ color: cur.read.hit ? 'var(--accent)' : 'var(--danger)' }}>{cur.read.hit ? 'hit' : 'miss'}</b></div>
              <div>tilt {cur.read.tilt ?? '—'}° · skew {cur.read.skew ?? '—'}° · sharp {cur.read.sharp?.toFixed(2) ?? '—'} · card {cur.read.cardPct ?? '—'}% of guide · {cur.read.found ? 'found' : 'not found'}</div>
              <div className="mono" style={{ fontSize: 11, color: 'var(--text-2)' }}>corner: {cur.ocr?.corner?.slice(0, 90) || '—'}</div>
              <div className="mono" style={{ fontSize: 11, color: 'var(--text-2)' }}>name: {cur.ocr?.top?.slice(0, 60) || '—'}</div>
              <div className="row" style={{ gap: 8, marginTop: 4 }}>
                {cur.corner && <img src={`${BASE}corpus/${benchId}/${cur.corner}`} alt="" style={{ height: 60, borderRadius: 4 }} />}
                {cur['corner-right'] && <img src={`${BASE}corpus/${benchId}/${cur['corner-right']}`} alt="" style={{ height: 60, borderRadius: 4 }} />}
              </div>
            </div>
            <div className="card-panel" style={{ fontSize: 12, maxHeight: 260, overflow: 'auto' }}>
              {rows.map(({ a }, i) => (
                <div key={i} className="row row--between" style={{ cursor: 'pointer', padding: '2px 0', background: i === idx ? 'rgba(255,255,255,0.06)' : undefined }} onClick={() => setIdx(i)}>
                  <span>{a.card} <span className="setting__sub">#{a.read.i ?? '?'}</span></span>
                  <span>{(() => { const l = labels[`${benchId}/${a.wide ?? a.file}`]; return l ? `${l.verified ? '✓ verified' : '· touched'}${l.cropped ? ' · cropped' : ''}${l.note ? ' · note' : ''}` : '' })()} <span style={{ color: a.read.hit ? 'var(--accent)' : 'var(--danger)' }}>{a.read.hit ? 'hit' : 'miss'}</span></span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
