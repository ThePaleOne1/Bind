/**
 * Learned corner detector. A small convolutional network (trained on synthetic frames:
 * reference card images rendered onto real jig and table backgrounds under rotation,
 * keystone, sleeves, stacks, glare, blur and fingers; validated against the hand-marked
 * corpus frames) looks at the wide grab at 192×256 and outputs four heatmaps, one per
 * corner. Soft-argmax reads each corner off its map; a short search then snaps every
 * side to the strongest step edge within a couple of pixels at full resolution, since
 * the network's own placement is good to a few pixels and the step is exact.
 *
 * The runtime (onnxruntime-web) and the model are loaded on first use and kept.
 */
import type { Quad, Pt } from './bounds'

const IW = 192, IH = 256, OW = 96, OH = 128

let session: any = null
let loading: Promise<any> | null = null
const scratch = document.createElement('canvas')
scratch.width = IW; scratch.height = IH

async function load(): Promise<any> {
  if (session) return session
  if (!loading) loading = (async () => {
    const ort = await import('onnxruntime-web')
    const base = import.meta.env.BASE_URL
    // the runtime's wasm comes from the CDN the OCR engine already uses (cached by the service worker)
    void base
    ort.env.wasm.wasmPaths = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/'
    ort.env.wasm.numThreads = 1
    session = await ort.InferenceSession.create(`${base}models/corners.onnx`, { executionProviders: ['wasm'] })
    ;(session as any).__ort = ort
    return session
  })()
  return loading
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
    const off = c * OW * OH
    // soft-argmax around the peak (a 7×7 window keeps a second blob from pulling the mean)
    let pk = -1e9, px = 0, py = 0
    for (let y = 0; y < OH; y++) for (let x = 0; x < OW; x++) { const v = heat[off + y * OW + x]; if (v > pk) { pk = v; px = x; py = y } }
    let sw = 0, sx = 0, sy = 0
    for (let y = Math.max(0, py - 3); y <= Math.min(OH - 1, py + 3); y++) for (let x = Math.max(0, px - 3); x <= Math.min(OW - 1, px + 3); x++) {
      const w = Math.exp(40 * (heat[off + y * OW + x] - pk)); sw += w; sx += w * (x + 0.5); sy += w * (y + 0.5)
    }
    pts.push({ x: (sx / sw / OW) * frame.width, y: (sy / sw / OH) * frame.height })
    conf.push(Math.max(0, Math.min(1, pk)))
  }
  return { quad: { tl: pts[0], tr: pts[1], br: pts[2], bl: pts[3] }, conf }
}

/**
 * Snap each side of `quad` to the strongest step edge within `range` of the card's width
 * along its normal, at the frame's full resolution, and meet the sides at the corners. The
 * network places a side to within a few pixels; the picture says exactly where it is.
 */
export function snapQuad(frame: HTMLCanvasElement, quad: Quad, range = 0.012): Quad {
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
  type Line = { x: number; y: number; dx: number; dy: number }
  const lines: Line[] = []
  for (let s = 0; s < 4; s++) {
    const a = P[s], b = P[(s + 1) % 4]
    let nx = -(b[1] - a[1]), ny = b[0] - a[0]
    const nl = Math.hypot(nx, ny); nx /= nl; ny /= nl
    const mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2
    if ((cx - mx) * nx + (cy - my) * ny < 0) { nx = -nx; ny = -ny }
    const pts: { x: number; y: number; o: number }[] = []
    for (let t = 0.1; t <= 0.9; t += 0.08) {
      const px = a[0] + (b[0] - a[0]) * t, py = a[1] + (b[1] - a[1]) * t
      let best = 0, bo: number | null = null
      for (let o = -range; o <= range; o += step) {
        const g = grey(px + nx * (o + 0.003) * cw, py + ny * (o + 0.003) * cw) - grey(px + nx * (o - 0.003) * cw, py + ny * (o - 0.003) * cw)
        const v = Math.abs(g) * (1 - 0.3 * Math.abs(o) / range)     // the strongest step, the nearer the better on a tie
        if (v > best) { best = v; bo = o }
      }
      if (bo != null && best >= 0.03) pts.push({ x: px + nx * bo * cw, y: py + ny * bo * cw, o: bo })
    }
    const l = Math.hypot(b[0] - a[0], b[1] - a[1])
    if (pts.length < 4) { lines.push({ x: a[0], y: a[1], dx: (b[0] - a[0]) / l, dy: (b[1] - a[1]) / l }); continue }
    const os = pts.map((p) => p.o).sort((u, v) => u - v), mo = os[Math.floor(os.length / 2)]
    const u = pts.filter((p) => Math.abs(p.o - mo) <= range * 0.5)
    const uu = u.length >= 4 ? u : pts
    const n = uu.length, sx = uu.reduce((q, p) => q + p.x, 0) / n, sy = uu.reduce((q, p) => q + p.y, 0) / n
    let sxx = 0, sxy = 0, syy = 0
    for (const p of uu) { sxx += (p.x - sx) ** 2; sxy += (p.x - sx) * (p.y - sy); syy += (p.y - sy) ** 2 }
    const ang = 0.5 * Math.atan2(2 * sxy, sxx - syy)
    lines.push({ x: sx, y: sy, dx: Math.cos(ang), dy: Math.sin(ang) })
  }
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
