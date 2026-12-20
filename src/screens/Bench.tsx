import { useEffect, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, Play, Send, Share2, Camera, Check, X, Zap, ZapOff, ListChecks, Plus, Trash2 } from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import { startCamera, type CameraHandle } from '../recognition/camera'
import type { Roi } from '../recognition/frameAnalyzer'
import { recognize, cropCanvas, type Recognition } from '../recognition/recognizer'
import { guideRoi, widen, roiToScreen, grabWide, locateCard, thumb, pointToScreen } from '../recognition/pipeline'
import type { Quad } from '../recognition/bounds'
import { CardOverlay, roiToQuad, type ScreenQuad } from '../components/CardOverlay'
import { warmOcr } from '../recognition/ocr'
import { loadIndex, getCard, printedCode } from '../api/tcgdex'
import { BENCH_CARDS, BENCH_ATTEMPTS, type BenchCard } from '../data/bench'
import { finishesOf, FINISH_LABEL } from '../data/finish'
import type { Finish } from '../data/types'
import { useSettings } from '../store/settings'
import { getMeta, setMeta, db } from '../data/db'
import { sendCompanion, companionPeers, onCompanion } from '../sync/companion'
import { backupDeck } from '../sync/supabase'
import { baseReport, logEvent } from '../utils/perfLog'
import { BUILD } from '../pwa'
import { Segmented, Sheet, toast } from '../components/ui'
import { SearchSheet } from './Scan'

/** One read of one card on the bench: everything the recogniser produced, nothing committed. */
interface Attempt {
  i: number
  ms: number
  still: boolean
  found: boolean
  /** Card rotation in the frame (degrees), flattened before the read. */
  tilt?: number
  skew?: number
  /** Where the card was found in the wide grab (fractions of it), for the wide thumbnail. */
  box?: [number, number, number, number]
  /** The four corners as found, fractions of the wide grab, clockwise from top-left. */
  quad?: [number, number][]
  cardPct: number            // detected card width as % of the guide
  ocr: Recognition['ocr']
  number: string | null
  total: number | null
  nameGuess: string
  setCodes: string[]
  best: { id: string; name: string; conf: number } | null
  hit: boolean
  alternatives: string[]
  foil: Recognition['foil']
  sharp: number
  cropIndex: number          // index into the crops list
  cornerIndex?: number       // the number corner at full resolution, for OCR work on the desk
}
interface CardRun { index: number; card: BenchCard; attempts: Attempt[]; startedAt: number }

/**
 * An unsent run is kept in storage after every card, so an app update, a reload or a
 * failed Send cannot lose a session's reads. Cleared once the Desk has it.
 */
const DRAFT_KEY = 'bench:draft'

/** Where the located card sits in the wide grab, as fractions of it (drawn on at the desk, never on the picture itself). */
function wideQuad(loc: { quad?: { tl: { x: number; y: number }; tr: { x: number; y: number }; br: { x: number; y: number }; bl: { x: number; y: number } } }, wide: Roi): [number, number][] | undefined {
  if (!loc.quad) return undefined
  const f = (v: number) => Math.round(v * 1000) / 1000
  return [loc.quad.tl, loc.quad.tr, loc.quad.br, loc.quad.bl].map((p) => [f((p.x - wide.x) / wide.w), f((p.y - wide.y) / wide.h)] as [number, number])
}
function wideBox(loc: { found: boolean; roi: Roi }, wide: Roi): [number, number, number, number] | undefined {
  if (!loc.found) return undefined
  const f = (v: number) => Math.round(v * 1000) / 1000
  return [f((loc.roi.x - wide.x) / wide.w), f((loc.roi.y - wide.y) / wide.h), f(loc.roi.w / wide.w), f(loc.roi.h / wide.h)]
}
interface Draft {
  id: string
  deckNames: string[]
  runs: CardRun[]
  crops: { card: number; i: number; jpeg: string; kind?: 'card' | 'corner' | 'corner-right' | 'wide' }[]
  idx: number
  conditions: { lighting: 'overhead' | 'daylight' | 'lamp' | 'dim'; rig: 'jig' | 'handheld'; note: string; endNote: string }
}

/**
 * Scanner test bench. Walks the test deck one card at a time: put the card in, press
 * Scan, and it reads the card BENCH_ATTEMPTS times, recording every read and crop,
 * then moves to the next card. Nothing is added to the collection. One Send at the
 * end delivers the whole session to the Desk as a report with every crop.
 */
export default function Bench() {
  const nav = useNavigate()
  const videoRef = useRef<HTMLVideoElement>(null)
  const cam = useRef<CameraHandle | null>(null)
  const track = useRef<Roi | null>(null)
  const [frameBox, setFrameBox] = useState<{ left: number; top: number; width: number; height: number } | null>(null)
  const [camError, setCamError] = useState<string | null>(null)
  const [camLabel, setCamLabel] = useState('')
  const [ready, setReady] = useState<boolean | null>(null)   // catalogue loaded (false: could not)
  const [focused, setFocused] = useState(false)      // Start pressed (focus calibrated)
  const [starting, setStarting] = useState(false)
  const [torch, setTorch] = useState(false)
  const [idx, setIdx] = useState(0)
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState(0)
  const [runs, setRuns] = useState<CardRun[]>([])
  const crops = useRef<{ card: number; i: number; jpeg: string; kind?: 'card' | 'corner' | 'corner-right' | 'wide' }[]>([])
  const [sending, setSending] = useState(false)
  const [sentNote, setSentNote] = useState<string | null>(null)
  const sessionId = useRef(Math.random().toString(36).slice(2, 8))
  // Session conditions, so reads from different rooms and setups can be told apart
  const [lighting, setLighting] = useState<'overhead' | 'daylight' | 'lamp' | 'dim'>('overhead')
  const [rig, setRig] = useState<'jig' | 'handheld'>('jig')
  const [note, setNote] = useState('')
  const [endNote, setEndNote] = useState('')   // anything noticed while scanning, written before sending
  const { preview4k, cameraId, benchCards, set: setSettings } = useSettings()
  const deck: BenchCard[] = benchCards ?? BENCH_CARDS
  // Deck editor
  const [editing, setEditing] = useState(false)
  const [adding, setAdding] = useState(false)
  const [pending, setPending] = useState<{ id: string; name: string; number: string; options: Finish[]; finish: Finish; lang?: 'ja' } | null>(null)
  // A card the catalogue lacks: the bench still records what the scanner makes of it.
  const [unlisted, setUnlisted] = useState<{ name: string; number: string; finish: Finish; ja: boolean } | null>(null)

  // The corners as the locator last found them (video fractions), drawn as the quadrilateral they are.
  const quadRef = useRef<Quad | null>(null)
  const [quadScreen, setQuadScreen] = useState<ScreenQuad | null>(null)
  const [guideScreen, setGuideScreen] = useState<ScreenQuad | null>(null)
  const layout = () => {
    const v = videoRef.current
    if (!v || !v.videoWidth) return
    setFrameBox(roiToScreen(v, track.current ?? guideRoi(v)))
    setGuideScreen(roiToQuad(v, guideRoi(v)))
    const q = quadRef.current
    setQuadScreen(q ? ([q.tl, q.tr, q.br, q.bl].map((p) => pointToScreen(v, p)) as ScreenQuad) : null)
  }

  const saveDraft = (runsNow: CardRun[], idxNow: number) => {
    const d: Draft = { id: sessionId.current, deckNames: deck.map((c) => c.name), runs: runsNow, crops: crops.current, idx: idxNow, conditions: { lighting, rig, note, endNote } }
    setMeta(DRAFT_KEY, d).catch(() => {})
  }
  const clearDraft = () => { db.meta.delete(DRAFT_KEY).catch(() => {}) }
  // The Desk says when it has saved the file; only then is the run safe to drop here.
  useEffect(() => onCompanion((m) => { if (m.type === 'report-ack' && m.report?.id === sessionId.current) { clearDraft(); setSentNote(null); setRuns([]); crops.current = []; setIdx(0); sessionId.current = Math.random().toString(36).slice(2, 8); toast('The Desk has saved this bench; ready for the next one') } }), [])
  const saveDeck = (next: BenchCard[]) => { setSettings({ benchCards: next }); void backupDeck(next) }
  // Sheets are opened one after another, never over one another: two backdrops crossing
  // left a dead one over the screen. Every edit returns to the deck list.
  const after = (f: () => void) => setTimeout(f, 340)
  const backToList = () => after(() => setEditing(true))

  useEffect(() => {
    let alive = true
    const v = videoRef.current!
    warmOcr()
    loadIndex().then(() => alive && setReady(true)).catch(() => alive && setReady(false))
    // Pick an unsent run back up (same deck, something read)
    getMeta<Draft>(DRAFT_KEY).then((m) => {
      const d = m?.value
      if (!alive || !d || !d.runs.some((r) => r.attempts.length)) return
      // A run from a different deck is kept, not dropped: put the deck back to pick it up.
      if (d.deckNames.join('|') !== deck.map((c) => c.name).join('|')) { toast(`An unsent run of ${d.runs.filter((r) => r.attempts.length).length} cards is saved from a different deck; restore that deck to continue it`); return }
      sessionId.current = d.id
      crops.current = d.crops
      setRuns(d.runs); setIdx(Math.min(d.idx, deck.length - 1))
      setLighting(d.conditions.lighting); setRig(d.conditions.rig); setNote(d.conditions.note); setEndNote(d.conditions.endNote)
      toast(`Picked up the unsent run: ${d.runs.filter((r) => r.attempts.length).length} cards read`)
    }).catch(() => {})
    startCamera(v, { deviceId: cameraId || null, hiRes: preview4k }).then((h) => {
      if (!alive) { h.stop(); return }
      cam.current = h
      setCamLabel(`${v.videoWidth}x${v.videoHeight} ${h.devices.find((d) => d.id === h.deviceId)?.label ?? ''} still=${h.canStill() ? 'yes' : 'no'}`)
      layout()
    }).catch((e) => { if (alive) setCamError(e?.message ?? 'Camera unavailable') })
    v.addEventListener('loadedmetadata', layout)
    window.addEventListener('resize', layout)
    return () => { alive = false; cam.current?.stop(); v.removeEventListener('loadedmetadata', layout); window.removeEventListener('resize', layout) }
  }, [])

  const start = async () => {
    const v = videoRef.current
    if (!cam.current || !v) return
    setStarting(true)
    if (!ready) {
      // the catalogue failed to load when the screen opened (offline, API hiccup): try again now
      try { await loadIndex(); setReady(true) } catch { toast('Card catalogue unavailable: check the connection'); setReady(false); setStarting(false); return }
    }
    try {
      const { sharpnessOfVideo, BLUR_THRESHOLD } = await import('../recognition/focus')
      await cam.current.refocus({ measure: () => sharpnessOfVideo(v, track.current ?? guideRoi(v)), good: BLUR_THRESHOLD, full: true })
    } catch { /* ignore */ }
    setStarting(false); setFocused(true)
  }

  const card = deck[Math.min(idx, deck.length - 1)]
  const current = runs.find((r) => r.index === idx)

  /** Read the card in the jig BENCH_ATTEMPTS times and record everything, then move on. */
  const scan = async () => {
    const v = videoRef.current
    if (!v || !v.videoWidth || busy || !card) return
    setBusy(true); setProgress(0)
    const attempts: Attempt[] = []
    const run: CardRun = { index: idx, card, attempts, startedAt: Date.now() }
    setRuns((l) => [...l.filter((r) => r.index !== idx), run])
    const ja = card.lang === 'ja' || card.expected.some((id) => id.startsWith('ja:'))
    try {
      for (let i = 0; i < BENCH_ATTEMPTS; i++) {
        const t0 = performance.now()
        const guide = guideRoi(v)
        const wide = widen(guide)
        const grab = await grabWide(v, cam.current, wide)
        const loc = await locateCard(grab.canvas, wide, guide, track.current, v)
        quadRef.current = loc.quad ?? null
        if (loc.moved) track.current = loc.roi
        layout()
        // The whole wide grab once per card, with the edges the locator chose drawn on:
        // how the card sits in the jig is what the locator is judged on at the desk.
        if (i === 0) crops.current.push({ card: idx, i, jpeg: thumb(grab.canvas, 720, 0.6), kind: 'wide' })
        const rec = await recognize(loc.canvas, { ja })
        const cropIndex = crops.current.length
        crops.current.push({ card: idx, i, jpeg: thumb(loc.canvas, 480, 0.5), kind: 'card' })
        // The number corner as the OCR sees it (full resolution): foil and old layouts are
        // worked out on the desk from these, not from the small card crop.
        const cornerIndex = crops.current.length
        const cc = cropCanvas(loc.canvas, { x: 0, y: loc.canvas.height * 0.87, w: loc.canvas.width * 0.6, h: loc.canvas.height * 0.13 }, loc.canvas)
        crops.current.push({ card: idx, i, jpeg: thumb(cc, 150, 0.8), kind: 'corner' })
        // ...and the bottom-right corner: classic Japanese cards print "No.021" there.
        const cr = cropCanvas(loc.canvas, { x: loc.canvas.width * 0.4, y: loc.canvas.height * 0.87, w: loc.canvas.width * 0.6, h: loc.canvas.height * 0.13 }, loc.canvas)
        crops.current.push({ card: idx, i, jpeg: thumb(cr, 150, 0.8), kind: 'corner-right' })
        const best = rec.alternatives[0] ?? null
        const a: Attempt = {
          i, ms: performance.now() - t0, still: grab.still, found: loc.found, tilt: Math.round(loc.tilt * 10) / 10, skew: Math.round(loc.skew * 10) / 10, box: wideBox(loc, wide), quad: wideQuad(loc, wide),
          cardPct: Math.round(loc.roi.w / guide.w * 100),
          ocr: rec.ocr,
          number: rec.parsed.number, total: rec.parsed.total, nameGuess: rec.parsed.nameGuess, setCodes: rec.parsed.setCodes,
          best: rec.card ? { id: rec.card.id, name: rec.card.name, conf: rec.confidence } : best ? { id: best.entry.id, name: best.entry.name, conf: rec.confidence } : null,
          // An unlisted card (nothing expected) is handled right when the scanner commits to nothing.
          hit: card.expected.length ? !!rec.card && card.expected.includes(rec.card.id) : !rec.card,
          alternatives: rec.alternatives.slice(0, 5).map((c) => `${c.entry.id} ${c.score.toFixed(2)}`),
          foil: rec.foil, sharp: rec.sharpness, cropIndex, cornerIndex,
        }
        attempts.push(a)
        setProgress(i + 1)
        setRuns((l) => l.map((r) => (r.index === idx ? { ...r, attempts: [...attempts] } : r)))
        logEvent('bench', `${card.name} #${i + 1} ${a.hit ? 'hit' : a.best ? 'miss ' + a.best.id : 'nothing'} ${Math.round(a.ms)}ms`)
        await new Promise((r) => setTimeout(r, 350))
      }
      // On to the next card: all that is left to do is swap the card and press Scan again
      const next = idx < deck.length - 1 ? idx + 1 : idx
      setIdx(next)
      saveDraft([...runs.filter((r) => r.index !== idx), { ...run, attempts }], next)
    } catch (e: any) {
      toast(e?.message ?? 'Bench read failed')
    } finally {
      setBusy(false)
    }
  }

  const report = () => ({
    ...baseReport(BUILD), id: sessionId.current, source: 'bench',
    camera: camLabel, settings: { preview4k },
    conditions: { lighting, rig, note, endNote },
    attemptsPerCard: BENCH_ATTEMPTS,
    deck: deck.map((c) => ({ name: c.name, number: c.number, expected: c.expected, finish: c.finish })),
    cards: [...runs].sort((a, b) => a.index - b.index).map((r) => ({
      index: r.index, name: r.card.name, number: r.card.number, expected: r.card.expected, finish: r.card.finish, note: r.card.note,
      attempts: r.attempts,
    })),
    cropCount: crops.current.length,
  })

  const send = async () => {
    if (sending) return
    setSending(true)
    try {
      const text = report()
      const images = crops.current
      if (companionPeers() === 0) {
        const file = new File([JSON.stringify({ ...text, cropImages: images })], `bind-bench-${sessionId.current}.json`, { type: 'application/json' })
        const n = navigator as any
        let how = ''
        if (n.share && (!n.canShare || n.canShare({ files: [file] }))) {
          try { await n.share({ files: [file], title: 'Bind bench' }); how = 'shared' } catch (e: any) { how = e?.name === 'AbortError' ? 'share cancelled' : '' }
        }
        if (!how) {
          // No file sharing here: a plain download, which lands in the phone's Downloads folder.
          const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = file.name
          document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove() }, 10_000)
          how = `saved to Downloads as ${file.name}`
        }
        toast(`Desk not linked: ${how}. The run is kept here until the Desk has it.`)
        return
      }
      const ok = await sendCompanion({ type: 'report', report: text })
      let sent = 0
      // The live link drops bursts: one crop every 200 ms, with progress on screen
      for (let k = 0; k < images.length; k++) {
        const c = images[k]
        if (await sendCompanion({ type: 'report-crop', report: { id: sessionId.current, i: k, card: c.card, attempt: c.i, kind: c.kind ?? 'card', jpeg: c.jpeg } })) sent++
        setSentNote(`Sending crops ${k + 1}/${images.length}`)
        await new Promise((r) => setTimeout(r, 200))
      }
      setSentNote(ok ? 'Waiting for the Desk to confirm' : null)
      toast(ok ? `Sent to Desk: ${runs.length} cards, ${sent}/${images.length} crops. The run stays here until the Desk confirms.` : 'Could not reach the Desk: the run is kept here')
    } finally { setSending(false) }
  }

  // ---- deck editing ----
  const removeCard = (i: number) => {
    const next = deck.filter((_, k) => k !== i)
    saveDeck(next)
    setRuns((l) => l.filter((r) => r.index !== i).map((r) => (r.index > i ? { ...r, index: r.index - 1 } : r)))
    if (idx >= next.length) setIdx(Math.max(0, next.length - 1))
  }
  const pickCard = async (id: string) => {
    setAdding(false)
    try {
      const [c] = await Promise.all([getCard(id, { quick: true }), new Promise((r) => setTimeout(r, 340))])
      const options = finishesOf(c)
      setPending({ id, name: `${c.name}${c.lang === 'ja' ? ' (JP)' : ''}`, number: `${c.localId}/${c.setTotal || '?'} · ${printedCode(c.setId).toUpperCase()}`, options, finish: options[0], ...(c.lang === 'ja' ? { lang: 'ja' as const } : {}) })
    } catch { toast('Could not load that card'); backToList() }
  }
  const addPending = () => {
    if (!pending) return
    saveDeck([...deck, { name: pending.name, number: pending.number, expected: [pending.id], finish: pending.finish, ...(pending.lang ? { lang: pending.lang } : {}) }])
    setPending(null); backToList()
  }
  const addUnlisted = () => {
    if (!unlisted || !unlisted.name.trim()) return
    saveDeck([...deck, { name: `${unlisted.name.trim()}${unlisted.ja ? ' (JP)' : ''}`, number: unlisted.number.trim() || '—', expected: [], finish: unlisted.finish, note: 'not in the catalogue', ...(unlisted.ja ? { lang: 'ja' as const } : {}) }])
    setUnlisted(null); backToList()
  }
  const resetDeck = () => { setSettings({ benchCards: null }); setRuns([]); setIdx(0); clearDraft() }
  const discardRun = () => { setRuns([]); crops.current = []; setIdx(0); sessionId.current = Math.random().toString(36).slice(2, 8); clearDraft(); toast('Run discarded') }

  const toggleTorch = async () => { if (cam.current) setTorch(await cam.current.torch(!torch)) }
  const hits = current ? current.attempts.filter((a) => a.hit).length : 0
  const done = runs.filter((r) => r.attempts.length > 0).length

  return (
    <div className="scan">
      <video ref={videoRef} playsInline muted autoPlay />
      {frameBox && <CardOverlay quad={quadScreen} guide={guideScreen} color={busy ? 'var(--new)' : 'var(--accent)'} />}

      <div className="scan__top">
        <button className="iconbtn iconbtn--ghost" style={{ background: 'rgba(7,20,17,.6)' }} onClick={() => nav(-1)} aria-label="Back"><ChevronLeft /></button>
        <div className="scan__status">{camError ? 'No camera' : ready === null ? 'Loading' : ready === false ? 'Offline' : `Bench ${done}/${deck.length}`}</div>
        <div className="row" style={{ gap: 8 }}>
          <button className="iconbtn iconbtn--ghost" style={{ background: 'rgba(7,20,17,.6)' }} onClick={() => setEditing(true)} aria-label="Edit the test deck"><ListChecks /></button>
          <button className="iconbtn iconbtn--ghost" style={{ background: 'rgba(7,20,17,.6)', color: torch ? 'var(--accent)' : undefined }} onClick={toggleTorch} aria-label="Torch" disabled={!cam.current?.hasTorch}>{torch ? <Zap /> : <ZapOff />}</button>
        </div>
      </div>

      {/* Which card to put in, and how the last reads went */}
      <div className="bench__card">
        {card ? (
          <div className="row row--between">
            <button className="iconbtn iconbtn--ghost" onClick={() => setIdx((i) => Math.max(0, i - 1))} disabled={busy || idx === 0} aria-label="Previous card"><ChevronLeft /></button>
            <div style={{ textAlign: 'center', minWidth: 0 }}>
              <div className="muted" style={{ fontSize: 'var(--fs-xs)', fontWeight: 800, letterSpacing: '0.08em', textTransform: 'uppercase' }}>Card {idx + 1} of {deck.length} · {card.finish === 'normal' ? 'standard' : card.finish === 'reverse' ? 'reverse holo' : card.finish}</div>
              <div className="scan__tagname" style={{ fontSize: 'var(--fs-xl)' }}>{card.name}</div>
              <div className="scan__tagsub">{card.number}{card.note ? ` · ${card.note}` : ''}</div>
            </div>
            <button className="iconbtn iconbtn--ghost" onClick={() => setIdx((i) => Math.min(deck.length - 1, i + 1))} disabled={busy || idx === deck.length - 1} aria-label="Next card"><ChevronRight /></button>
          </div>
        ) : <div className="empty">The deck is empty</div>}
        {!focused && (
          <div className="stack" style={{ gap: 8 }}>
            <Segmented id="lighting" value={lighting} onChange={setLighting} options={[{ value: 'overhead', label: 'Overhead' }, { value: 'daylight', label: 'Daylight' }, { value: 'lamp', label: 'Lamp' }, { value: 'dim', label: 'Dim' }]} />
            <Segmented id="rig" value={rig} onChange={setRig} options={[{ value: 'jig', label: 'In the jig' }, { value: 'handheld', label: 'Handheld' }]} />
            <input className="input" placeholder="Anything else about this session (optional)" value={note} onChange={(e) => setNote(e.target.value)} />
          </div>
        )}
        {current && current.attempts.length > 0 && (
          <div className="bench__reads">
            {current.attempts.map((a) => (
              <span key={a.i} className={`chip ${a.hit ? 'chip--collecting' : a.best ? 'chip--not-collecting' : 'chip--outline'}`} style={{ height: 26, fontSize: 'var(--fs-xs)' }}>
                {a.hit ? <Check size={12} strokeWidth={3} /> : <X size={12} strokeWidth={3} />} {a.best ? a.best.name.slice(0, 12) : 'nothing'} · {(a.ms / 1000).toFixed(1)}s{a.foil ? ` · ${a.foil.ratio.toFixed(2)}` : ''}
              </span>
            ))}
            {!busy && <span className="muted" style={{ fontSize: 'var(--fs-xs)', fontWeight: 700 }}>{hits}/{current.attempts.length} right</span>}
          </div>
        )}
        {focused && done > 0 && !busy && (
          <input className="input" placeholder="Anything you noticed while scanning (sent with the report)" value={endNote} onChange={(e) => setEndNote(e.target.value)} />
        )}
        {sentNote && <div className="muted" style={{ fontSize: 'var(--fs-xs)', textAlign: 'center' }}>{sentNote}</div>}
      </div>

      <div className="scan__bottom" style={{ justifyContent: 'center', gap: 10 }}>
        {!focused ? (
          <button className="scan__go" onClick={start} disabled={starting || !!camError || ready === null} aria-label="Start"><Play size={18} strokeWidth={3} /><span>{starting ? 'Focus' : 'Start'}</span></button>
        ) : (
          <button className="scan__go" onClick={scan} disabled={busy || !!camError || !card} aria-label="Scan this card"><Camera size={18} strokeWidth={3} /><span>{busy ? `Reading ${progress}/${BENCH_ATTEMPTS}` : `Scan ×${BENCH_ATTEMPTS}`}</span></button>
        )}
        <button className="btn btn--sm" style={{ background: 'rgba(7,20,17,.8)', color: 'var(--text)' }} onClick={send} disabled={sending || done === 0}>{companionPeers() > 0 ? <Send size={14} /> : <Share2 size={14} />} {sending ? 'Sending' : 'Send to Desk'}</button>
      </div>

      {/* Deck editor */}
      <Sheet open={editing} onClose={() => setEditing(false)}>
        <div className="stack">
          <div className="row row--between">
            <span className="title title--sm">Test deck</span>
            <div className="row" style={{ gap: 6 }}>
              {runs.length > 0 && <button className="btn btn--sm btn--ghost" onClick={discardRun}>Discard run</button>}
              {benchCards && <button className="btn btn--sm btn--ghost" onClick={resetDeck}>Reset</button>}
              <button className="btn btn--sm btn--ghost" onClick={() => { setEditing(false); after(() => setUnlisted({ name: '', number: '', finish: 'normal', ja: false })) }}>Unlisted</button>
              <button className="btn btn--sm btn--accent" onClick={() => { setEditing(false); after(() => setAdding(true)) }}><Plus size={14} /> Add card</button>
            </div>
          </div>
          <div className="stack" style={{ gap: 6 }}>
            {deck.map((c, i) => (
              <div key={`${c.expected[0] ?? c.name}-${i}`} className="row row--between card-panel" style={{ padding: '8px 10px' }}>
                <div style={{ minWidth: 0 }}>
                  <div className="list__title">{i + 1}. {c.name}</div>
                  <div className="list__sub">{c.number} · {c.finish === 'normal' ? 'standard' : c.finish === 'reverse' ? 'reverse holo' : c.finish}{c.note ? ` · ${c.note}` : ''}</div>
                </div>
                <button className="iconbtn iconbtn--ghost" onClick={() => removeCard(i)} aria-label={`Remove ${c.name}`}><Trash2 size={18} /></button>
              </div>
            ))}
          </div>
        </div>
      </Sheet>
      <SearchSheet open={adding} onClose={() => { setAdding(false); backToList() }} onPick={(id) => void pickCard(id)} />
      <Sheet open={!!pending} onClose={() => { setPending(null); backToList() }}>
        {pending && (
          <div className="stack">
            <span className="title title--sm">Which finish is your copy?</span>
            <div><div className="list__title">{pending.name}</div><div className="list__sub">{pending.number}</div></div>
            <Segmented id="pending-finish" value={pending.finish} onChange={(f) => setPending({ ...pending, finish: f })} options={pending.options.map((f) => ({ value: f, label: FINISH_LABEL[f] }))} />
            <button className="btn btn--accent btn--block" onClick={addPending}><Plus size={18} /> Add to the deck</button>
          </div>
        )}
      </Sheet>
      <Sheet open={!!unlisted} onClose={() => { setUnlisted(null); backToList() }}>
        {unlisted && (
          <div className="stack">
            <span className="title title--sm">A card the catalogue lacks</span>
            <p style={{ margin: 0, color: 'var(--muted)', fontSize: 'var(--fs-sm)', lineHeight: 1.3 }}>The scanner cannot match it; the bench records what it reads, and counts a read as right when nothing is committed.</p>
            <input className="input" autoFocus placeholder="Name as printed" value={unlisted.name} onChange={(e) => setUnlisted({ ...unlisted, name: e.target.value })} />
            <input className="input mono" placeholder="Number and set code as printed" value={unlisted.number} onChange={(e) => setUnlisted({ ...unlisted, number: e.target.value })} />
            <Segmented id="unlisted-lang" value={unlisted.ja ? 'ja' : 'en'} onChange={(v) => setUnlisted({ ...unlisted, ja: v === 'ja' })} options={[{ value: 'en', label: 'English' }, { value: 'ja', label: 'Japanese' }]} />
            <Segmented id="unlisted-finish" value={unlisted.finish} onChange={(f) => setUnlisted({ ...unlisted, finish: f })} options={(['normal', 'reverse', 'holo'] as Finish[]).map((f) => ({ value: f, label: FINISH_LABEL[f] }))} />
            <button className="btn btn--accent btn--block" onClick={addUnlisted} disabled={!unlisted.name.trim()}><Plus size={18} /> Add to the deck</button>
          </div>
        )}
      </Sheet>
    </div>
  )
}
