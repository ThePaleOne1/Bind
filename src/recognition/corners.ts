/**
 * Learned corner detector. A small convolutional network (trained on synthetic frames:
 * reference card images rendered onto real jig and table backgrounds under rotation,
 * keystone, sleeves, stacks, glare, blur and fingers; validated against the hand-marked
 * corpus frames) looks at the wide grab at 192×256 and outputs four heatmaps, one per
 * corner. Soft-argmax reads each corner off its map; a short search then snaps every
 * side to the strongest step edge within a couple of pixels at full resolution, since
 * the network's own placement is good to a few pixels and the step is exact.
 *
 * A second, smaller network then refines each corner: it looks at a 64×64 patch of the frame
 * at full resolution around the coarse corner (flipped into a top-left pose so one network
 * serves all four) and places the corner to within a pixel or so. Two passes, since the
 * second starts from a better centre.
 *
 * The runtime (onnxruntime-web) and the models are loaded on first use and kept.
 */
import { locatorOptions, type Quad, type Pt } from './bounds'

const IW = 192, IH = 256, OW = 96, OH = 128

const PATCH = 64, PH = 32          // refiner input and heatmap (stride 2)
// The refiner's input: the 64×64 patch at full resolution and, when CONTEXT is on, the 128×128
// surroundings at half resolution as three more channels (so it can tell the card's corner from
// a sleeve's loose end or a holder's rim close by). Must match the model in public/models.
const CONTEXT = false

let session: any = null
let loading: Promise<any> | null = null
let refiner: any = null
let refLoading: Promise<any> | null = null
const scratch = document.createElement('canvas')
scratch.width = IW; scratch.height = IH
const pscratch = document.createElement('canvas')
pscratch.width = PATCH; pscratch.height = PATCH

async function runtime() {
  const ort = await import('onnxruntime-web')
  // the runtime's wasm comes from the CDN the OCR engine already uses (cached by the service worker)
  ort.env.wasm.wasmPaths = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/'
  ort.env.wasm.numThreads = 1
  return ort
}

async function load(): Promise<any> {
  if (session) return session
  if (!loading) loading = (async () => {
    const ort = await runtime()
    session = await ort.InferenceSession.create(`${import.meta.env.BASE_URL}models/corners.onnx?v=${__BUILD_ID__}`, { executionProviders: ['wasm'] })
    ;(session as any).__ort = ort
    return session
  })()
  return loading
}

async function loadRefiner(): Promise<any> {
  if (refiner) return refiner
  if (!refLoading) refLoading = (async () => {
    const ort = await runtime()
    refiner = await ort.InferenceSession.create(`${import.meta.env.BASE_URL}models/refine.onnx?v=${__BUILD_ID__}`, { executionProviders: ['wasm'] })
    ;(refiner as any).__ort = ort
    return refiner
  })()
  return refLoading
}

/** Soft-argmax over a 7×7 window around the peak of one heatmap (a second blob cannot pull the mean). */
function peak(heat: Float32Array, off: number, w: number, h: number): { x: number; y: number; conf: number } {
  let pk = -1e9, px = 0, py = 0
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const v = heat[off + y * w + x]; if (v > pk) { pk = v; px = x; py = y } }
  let sw = 0, sx = 0, sy = 0
  for (let y = Math.max(0, py - 3); y <= Math.min(h - 1, py + 3); y++) for (let x = Math.max(0, px - 3); x <= Math.min(w - 1, px + 3); x++) {
    const v = Math.exp(40 * (heat[off + y * w + x] - pk)); sw += v; sx += v * (x + 0.5); sy += v * (y + 0.5)
  }
  return { x: sx / sw / w, y: sy / sw / h, conf: Math.max(0, Math.min(1, pk)) }
}

/** True once the model is in memory (the first call to findCorners loads it). */
export const cornersReady = () => !!session

/**
 * The four corners of the card in `frame` (frame pixels, clockwise from top-left), with a
 * confidence per corner (the peak height of its heatmap, 0–1). Null when the runtime or the
 * model cannot be loaded.
 */
export async function findCorners(frame: HTMLCanvasElement): Promise<{ quad: Quad; conf: number[] } | null> {
  let s: any
  try { s = await load() } catch (e) { console.warn('corner model unavailable', e); return null }
  const ort = s.__ort
  const ctx = scratch.getContext('2d', { willReadFrequently: true })!
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(frame, 0, 0, IW, IH)
  const d = ctx.getImageData(0, 0, IW, IH).data
  const input = new Float32Array(3 * IW * IH)
  for (let i = 0, j = 0; i < d.length; i += 4, j++) { input[j] = d[i] / 255; input[IW * IH + j] = d[i + 1] / 255; input[2 * IW * IH + j] = d[i + 2] / 255 }
  const out = await s.run({ frame: new ort.Tensor('float32', input, [1, 3, IH, IW]) })
  const heat: Float32Array = out.heat.data
  const pts: Pt[] = [], conf: number[] = []
  for (let c = 0; c < 4; c++) {
    const p = peak(heat, c * OW * OH, OW, OH)
    pts.push({ x: p.x * frame.width, y: p.y * frame.height }); conf.push(p.conf)
  }
  return { quad: { tl: pts[0], tr: pts[1], br: pts[2], bl: pts[3] }, conf }
}

const FLIPX = [false, true, true, false], FLIPY = [false, false, true, true]   // tl tr br bl → top-left pose

/**
 * Refine each corner of `quad` with the patch network: `passes` rounds of looking at the
 * 64×64 patch around the current estimate. Corners outside the frame are left alone. The
 * quad is returned unchanged when the model cannot be loaded.
 */
export async function refineCorners(frame: HTMLCanvasElement, quad: Quad, passes = 2): Promise<Quad> {
  let s: any
  try { s = await loadRefiner() } catch (e) { console.warn('corner refiner unavailable', e); return quad }
  const ort = s.__ort
  const W = frame.width, H = frame.height
  const pts = [quad.tl, quad.tr, quad.br, quad.bl].map((p) => ({ ...p }))
  const ctx = pscratch.getContext('2d', { willReadFrequently: true })!
  ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high'
  const channels = CONTEXT ? 6 : 3
  for (let pass = 0; pass < passes; pass++) {
    const which: { c: number; cx: number; cy: number }[] = []
    const inputs: Float32Array[] = []
    for (let c = 0; c < 4; c++) {
      const { x, y } = pts[c]
      if (x < -4 || y < -4 || x > W + 4 || y > H + 4) continue
      const cx = Math.round(x), cy = Math.round(y)
      const input = new Float32Array(channels * PATCH * PATCH)
      // the patch, black outside the frame; the source rectangle clipped to the frame so the
      // browser does not stretch a partial crop. `span` frame pixels on a side, drawn into 64.
      const view = (span: number, chan: number) => {
        ctx.fillStyle = '#000'; ctx.fillRect(0, 0, PATCH, PATCH)
        const k = PATCH / span
        const x0 = cx - span / 2, y0 = cy - span / 2
        const sx = Math.max(0, x0), sy = Math.max(0, y0), ex = Math.min(W, x0 + span), ey = Math.min(H, y0 + span)
        if (ex > sx && ey > sy) ctx.drawImage(frame, sx, sy, ex - sx, ey - sy, (sx - x0) * k, (sy - y0) * k, (ex - sx) * k, (ey - sy) * k)
        const d = ctx.getImageData(0, 0, PATCH, PATCH).data
        const base = chan * PATCH * PATCH
        for (let y = 0; y < PATCH; y++) for (let x = 0; x < PATCH; x++) {
          const sxp = FLIPX[c] ? PATCH - 1 - x : x, syp = FLIPY[c] ? PATCH - 1 - y : y
          const i = (syp * PATCH + sxp) * 4, j = y * PATCH + x
          input[base + j] = d[i] / 255; input[base + PATCH * PATCH + j] = d[i + 1] / 255; input[base + 2 * PATCH * PATCH + j] = d[i + 2] / 255
        }
      }
      view(PATCH, 0)
      if (CONTEXT) view(2 * PATCH, 3)
      inputs.push(input); which.push({ c, cx, cy })
    }
    if (!which.length) break
    const batch = new Float32Array(inputs.length * channels * PATCH * PATCH)
    inputs.forEach((v, i) => batch.set(v, i * channels * PATCH * PATCH))
    const out = await s.run({ patch: new ort.Tensor('float32', batch, [inputs.length, channels, PATCH, PATCH]) })
    const heat: Float32Array = out.heat.data
    which.forEach(({ c, cx, cy }, i) => {
      const p = peak(heat, i * PH * PH, PH, PH)
      let dx = p.x * PATCH - PATCH / 2, dy = p.y * PATCH - PATCH / 2
      if (FLIPX[c]) dx = -dx
      if (FLIPY[c]) dy = -dy
      pts[c] = { x: cx + dx, y: cy + dy }
    })
  }
  return { tl: pts[0], tr: pts[1], br: pts[2], bl: pts[3] }
}

/**
 * The card's corners as the scanner uses them: the coarse network, then the patch refiner,
 * then each side snapped to the picture's edge (each stage switchable in locatorOptions).
 * Null when the coarse network is unavailable or unsure of a corner.
 */
/** Frame height the networks were trained and verified at: the corpus frames are 720 tall. */
const WORK_H = 720
const workScratch = typeof document !== 'undefined' ? document.createElement('canvas') : (null as unknown as HTMLCanvasElement)

export async function locateQuad(frame: HTMLCanvasElement): Promise<{ quad: Quad; conf: number[] } | null> {
  // The refiner reads 64-px patches at the frame's own resolution, so a full-resolution
  // still (the phone's wide grab) must be brought to the corpus scale first, else each
  // patch covers a fraction of the card it never saw in training. Results scale back.
  let work = frame, k = 1
  if (Math.abs(frame.height - WORK_H) > WORK_H * 0.1) {
    k = frame.height / WORK_H
    workScratch.width = Math.round(frame.width / k); workScratch.height = WORK_H
    const g = workScratch.getContext('2d', { willReadFrequently: true })!
    g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high'
    g.drawImage(frame, 0, 0, workScratch.width, workScratch.height)
    work = workScratch
  }
  const c = await findCorners(work)
  if (!c || Math.min(...c.conf) < 0.25) return null
  let quad = c.quad
  if (locatorOptions.cnnRefine) quad = await refineCorners(work, quad)
  if (locatorOptions.cnnSnap) quad = snapQuad(work, quad)
  if (k !== 1) {
    const up = (p: Pt): Pt => ({ x: p.x * k, y: p.y * k })
    quad = { tl: up(quad.tl), tr: up(quad.tr), br: up(quad.br), bl: up(quad.bl) }
  }
  return { quad, conf: c.conf }
}

/**
 * Snap each side of `quad` to the strongest step edge within `range` of the card's width
 * along its normal, at the frame's full resolution, and meet the sides at the corners. The
 * networks place a side to within a couple of pixels; the picture says exactly where it is.
 * (Range 0.8%, step threshold 0.02 and 25 samples per side from 3% in were chosen on the
 * hand-marked frames after the refiner: frames passing 16 → 24 of 99.)
 */
/** Signed offset of the found step from the marked edge per side (top, right, bottom, left; + = inside), 540-scale px. */
const SIDE_BIAS = [-0.43, 0.37, 0.98, -0.21]

export function snapQuad(frame: HTMLCanvasElement, quad: Quad, range = 0.008, threshold = 0.02): Quad {
  const w = frame.width, h = frame.height
  const d = frame.getContext('2d', { willReadFrequently: true })!.getImageData(0, 0, w, h).data
  const grey = (x: number, y: number) => {
    const xi = x < 0 ? 0 : x >= w - 1 ? w - 1 : Math.round(x), yi = y < 0 ? 0 : y >= h - 1 ? h - 1 : Math.round(y)
    const i = (yi * w + xi) * 4
    return (d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114) / 255
  }
  const P = [quad.tl, quad.tr, quad.br, quad.bl].map((p) => [p.x, p.y])
  const cw = (Math.hypot(P[1][0] - P[0][0], P[1][1] - P[0][1]) + Math.hypot(P[2][0] - P[3][0], P[2][1] - P[3][1])) / 2
  const cx = P.reduce((a, p) => a + p[0], 0) / 4, cy = P.reduce((a, p) => a + p[1], 0) / 4
  const step = Math.max(0.0015, 0.5 / cw)         // half a pixel
  type Line = { x: number; y: number; dx: number; dy: number; nx: number; ny: number }   // nx, ny: unit normal into the card
  const lines: Line[] = []
  for (let s = 0; s < 4; s++) {
    const a = P[s], b = P[(s + 1) % 4]
    let nx = -(b[1] - a[1]), ny = b[0] - a[0]
    const nl = Math.hypot(nx, ny); nx /= nl; ny /= nl
    const mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2
    if ((cx - mx) * nx + (cy - my) * ny < 0) { nx = -nx; ny = -ny }
    const pts: { x: number; y: number; o: number }[] = []
    for (let k = 0; k < 25; k++) {
      const t = 0.03 + (0.94 * k) / 24
      const px = a[0] + (b[0] - a[0]) * t, py = a[1] + (b[1] - a[1]) * t
      let best = 0, bo: number | null = null
      for (let o = -range; o <= range; o += step) {
        const g = grey(px + nx * (o + 0.003) * cw, py + ny * (o + 0.003) * cw) - grey(px + nx * (o - 0.003) * cw, py + ny * (o - 0.003) * cw)
        const v = Math.abs(g) * (1 - 0.3 * Math.abs(o) / range)     // the strongest step, the nearer the better on a tie
        if (v > best) { best = v; bo = o }
      }
      if (bo != null && best >= threshold) pts.push({ x: px + nx * bo * cw, y: py + ny * bo * cw, o: bo })
    }
    const l = Math.hypot(b[0] - a[0], b[1] - a[1])
    if (pts.length < 4) { lines.push({ x: a[0], y: a[1], dx: (b[0] - a[0]) / l, dy: (b[1] - a[1]) / l, nx, ny }); continue }
    const os = pts.map((p) => p.o).sort((u, v) => u - v), mo = os[Math.floor(os.length / 2)]
    const u = pts.filter((p) => Math.abs(p.o - mo) <= range * 0.5)
    const uu = u.length >= 4 ? u : pts
    const n = uu.length, sx = uu.reduce((q, p) => q + p.x, 0) / n, sy = uu.reduce((q, p) => q + p.y, 0) / n
    let sxx = 0, sxy = 0, syy = 0
    for (const p of uu) { sxx += (p.x - sx) ** 2; sxy += (p.x - sx) * (p.y - sy); syy += (p.y - sy) ** 2 }
    const ang = 0.5 * Math.atan2(2 * sxy, sxx - syy)
    lines.push({ x: sx, y: sy, dx: Math.cos(ang), dy: Math.sin(ang), nx, ny })
  }
  // Where the strongest step sits relative to the card's edge as a person marks it differs a
  // little per side (the bottom edge's step is about a pixel inside the mark, the top's a
  // little outside): the medians over the hand-marked frames, in pixels of a 540-wide frame.
  lines.forEach((L, s) => { const k = SIDE_BIAS[s] * w / 540; L.x -= L.nx * k; L.y -= L.ny * k })
  const meet = (L1: Line, L2: Line): Pt | null => {
    const den = L1.dx * L2.dy - L1.dy * L2.dx
    if (Math.abs(den) < 1e-9) return null
    const t = ((L2.x - L1.x) * L2.dy - (L2.y - L1.y) * L2.dx) / den
    return { x: L1.x + L1.dx * t, y: L1.y + L1.dy * t }
  }
  const tl = meet(lines[3], lines[0]), tr = meet(lines[0], lines[1]), br = meet(lines[1], lines[2]), bl = meet(lines[2], lines[3])
  if (!tl || !tr || !br || !bl) return quad
  const far = [tl, tr, br, bl].some((p, i) => Math.hypot(p.x - P[i][0], p.y - P[i][1]) > cw * 0.03)
  return far ? quad : { tl, tr, br, bl }
}
