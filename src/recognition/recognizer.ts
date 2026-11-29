import { loadIndex, getCard } from '../api/tcgdex'
import type { CardRecord } from '../data/types'
import { readPrimary, readBottom, debugBands } from './ocr'
import { matchCards, parseOcr, digitRuns, numberSimilarity, illustratorEvidence, type Candidate, type Parsed } from './matcher'
import { similarity } from '../utils/text'
import type { Roi } from './frameAnalyzer'
import { sharpnessOf } from './focus'
import { readFoil, type FoilRead } from './foil'
import { squareToQuad, type Quad } from './bounds'

export interface Recognition {
  card: CardRecord | null
  confidence: number
  alternatives: Candidate[]
  parsed: Parsed
  ocr: { top: string; bottom: string; corner: string }
  ms: number
  /** Time spent inside the OCR workers (part of ms). */
  ocrMs?: number
  sharpness: number
  /** Nothing printed in the frame (empty jig, table): OCR was skipped. */
  empty?: boolean
  foil?: FoilRead
  bands?: { top: string; bottom: string; corner: string; code?: string } // preprocessed band images (debug)
}

/**
 * Grab the guide region of the live video for reading.
 *
 * Two reusable software canvases (a fresh GPU canvas per grab is 14 MB at 4K and the
 * phone reclaims them slowly). Software on purpose: the one drawImage(video) is the
 * only GPU round-trip; every band crop after it is CPU → CPU. The card is capped at
 * MAX_CAPTURE_H tall, which still leaves the name band ~170 px tall before OCR
 * resampling; 4K would give 2200 px of card and nothing to show for it.
 * `avoid` is a canvas still in use (the previous grab being compared against).
 */
const MAX_CAPTURE_H = 1800
const slots: HTMLCanvasElement[] = []
/** A pixel rectangle of any image source (video frame, full-resolution still) into a reusable canvas. */
export function grabRegion(src: CanvasImageSource, r: { x: number; y: number; w: number; h: number }, avoid?: HTMLCanvasElement): HTMLCanvasElement {
  if (slots.length < 2) { slots.push(document.createElement('canvas')); slots.push(document.createElement('canvas')) }
  const c = slots[0] === avoid ? slots[1] : slots[0]
  const sw = Math.max(1, Math.round(r.w)), sh = Math.max(1, Math.round(r.h))
  const scale = Math.min(1, MAX_CAPTURE_H / sh)
  const w = Math.max(1, Math.round(sw * scale)), h = Math.max(1, Math.round(sh * scale))
  if (c.width !== w || c.height !== h) { c.width = w; c.height = h }
  const ctx = c.getContext('2d', { willReadFrequently: true })!
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(src, r.x, r.y, sw, sh, 0, 0, w, h)
  return c
}
export function captureRoi(video: HTMLVideoElement, roi: Roi, avoid?: HTMLCanvasElement): HTMLCanvasElement {
  const vw = video.videoWidth, vh = video.videoHeight
  return grabRegion(video, { x: roi.x * vw, y: roi.y * vh, w: roi.w * vw, h: roi.h * vh }, avoid)
}

/** Crop a rectangle (frame pixels) out of a grabbed frame into a reusable software canvas. */
const cropSlots: HTMLCanvasElement[] = []
export function cropCanvas(src: HTMLCanvasElement, r: { x: number; y: number; w: number; h: number }, avoid?: HTMLCanvasElement): HTMLCanvasElement {
  if (cropSlots.length < 2) { cropSlots.push(document.createElement('canvas')); cropSlots.push(document.createElement('canvas')) }
  const c = cropSlots[0] === avoid ? cropSlots[1] : cropSlots[0]
  const w = Math.max(1, Math.round(r.w)), h = Math.max(1, Math.round(r.h))
  if (c.width !== w || c.height !== h) { c.width = w; c.height = h }
  const ctx = c.getContext('2d', { willReadFrequently: true })!
  ctx.drawImage(src, r.x, r.y, r.w, r.h, 0, 0, w, h)
  return c
}

/**
 * The card inside `quad` (frame pixels, clockwise from top-left) drawn flat into a
 * reusable software canvas at the card's true 63:88 shape. A plain tilt is an affine
 * map and the canvas draws it in one resampling pass; real perspective (the lens not
 * square to the card) goes through a projective inverse map with bilinear sampling.
 */
export function warpCard(src: HTMLCanvasElement, quad: Quad, avoid?: HTMLCanvasElement): HTMLCanvasElement {
  if (cropSlots.length < 2) { cropSlots.push(document.createElement('canvas')); cropSlots.push(document.createElement('canvas')) }
  const c = cropSlots[0] === avoid ? cropSlots[1] : cropSlots[0]
  const len = (p: { x: number; y: number }, q: { x: number; y: number }) => Math.hypot(p.x - q.x, p.y - q.y)
  const W = Math.max(1, Math.round((len(quad.tl, quad.tr) + len(quad.bl, quad.br)) / 2))
  const H = Math.max(1, Math.round((W * 88) / 63))
  if (c.width !== W || c.height !== H) { c.width = W; c.height = H }
  const ctx = c.getContext('2d', { willReadFrequently: true })!
  const m = squareToQuad(quad)
  if (Math.abs(m.g) + Math.abs(m.h) < 0.004) {
    // source = [a/W b/H; d/W e/H]·(i, j) + (c, f); the canvas wants the inverse (source → output).
    const a = m.a / W, b = m.b / H, d = m.d / W, e = m.e / H
    const det = a * e - b * d || 1e-9
    const ia = e / det, ib = -b / det, id = -d / det, ie = a / det
    ctx.imageSmoothingQuality = 'high'
    ctx.setTransform(ia, id, ib, ie, -(ia * m.c + ib * m.f), -(id * m.c + ie * m.f))
    ctx.drawImage(src, 0, 0)
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    return c
  }
  const xs = [quad.tl.x, quad.tr.x, quad.br.x, quad.bl.x], ys = [quad.tl.y, quad.tr.y, quad.br.y, quad.bl.y]
  const bx = Math.max(0, Math.floor(Math.min(...xs)) - 1), by = Math.max(0, Math.floor(Math.min(...ys)) - 1)
  const bw = Math.min(src.width - bx, Math.ceil(Math.max(...xs)) + 2 - bx), bh = Math.min(src.height - by, Math.ceil(Math.max(...ys)) + 2 - by)
  const sd = src.getContext('2d', { willReadFrequently: true })!.getImageData(bx, by, bw, bh).data
  const out = ctx.createImageData(W, H), od = out.data
  const xmax = bw - 2, ymax = bh - 2
  for (let j = 0; j < H; j++) {
    const v = (j + 0.5) / H
    for (let i = 0; i < W; i++) {
      const u = (i + 0.5) / W
      const den = m.g * u + m.h * v + 1
      let x = (m.a * u + m.b * v + m.c) / den - bx, y = (m.d * u + m.e * v + m.f) / den - by
      if (x < 0) x = 0; else if (x > xmax) x = xmax
      if (y < 0) y = 0; else if (y > ymax) y = ymax
      const x0 = x | 0, y0 = y | 0, fx = x - x0, fy = y - y0
      const p00 = (y0 * bw + x0) * 4, p01 = p00 + 4, p10 = p00 + bw * 4, p11 = p10 + 4
      const w00 = (1 - fx) * (1 - fy), w01 = fx * (1 - fy), w10 = (1 - fx) * fy, w11 = fx * fy
      const o = (j * W + i) * 4
      od[o] = sd[p00] * w00 + sd[p01] * w01 + sd[p10] * w10 + sd[p11] * w11
      od[o + 1] = sd[p00 + 1] * w00 + sd[p01 + 1] * w01 + sd[p10 + 1] * w10 + sd[p11 + 1] * w11
      od[o + 2] = sd[p00 + 2] * w00 + sd[p01 + 2] * w01 + sd[p10 + 2] * w10 + sd[p11 + 2] * w11
      od[o + 3] = 255
    }
  }
  ctx.putImageData(out, 0, 0)
  return c
}

export async function setNameOf(setId: string): Promise<string> {
  const idx = await loadIndex()
  return idx.sets[setId]?.name ?? setId.toUpperCase()
}

/** Standard deviation of brightness over the card region (0–1). A printed card is busy; a bare jig or table is flat. */
const small = document.createElement('canvas')
small.width = 48; small.height = 64
const smallCtx = small.getContext('2d', { willReadFrequently: true })!
export function contrastOf(card: HTMLCanvasElement): number {
  smallCtx.drawImage(card, 0, 0, 48, 64)
  const d = smallCtx.getImageData(0, 0, 48, 64).data
  let s = 0, s2 = 0
  const n = d.length / 4
  for (let i = 0; i < d.length; i += 4) { const v = (d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114) / 255; s += v; s2 += v * v }
  const m = s / n
  return Math.sqrt(Math.max(0, s2 / n - m * m))
}
export const MIN_CONTRAST = 0.06

const EMPTY: Omit<Recognition, 'ms' | 'sharpness'> = {
  card: null, confidence: 0, alternatives: [],
  parsed: { number: null, total: null, numberWeak: false, numberPadded: false, numberAlts: [], nameGuess: '', illustratorGuess: null, setCodes: [] },
  ocr: { top: '', bottom: '', corner: '' },
}

/**
 * Recognise a card. With `prior` (a failed attempt on an earlier frame of the same
 * card) the OCR text of both frames is pooled: foil makes digits come out differently
 * each frame, so two noisy reads give the number and illustrator matching more to go on.
 */
export async function recognize(card: HTMLCanvasElement, opts: { debug?: boolean; prior?: Recognition; prefer?: Set<string>; ja?: boolean } = {}): Promise<Recognition> {
  const t0 = performance.now()
  // Nothing printed in the frame (empty jig, table): skip the OCR, which is slow on noise.
  if (contrastOf(card) < MIN_CONTRAST) {
    const out: Recognition = { ...EMPTY, ms: performance.now() - t0, sharpness: 0, empty: true }
    if (opts.debug) out.bands = debugBands(card)
    return out
  }
  // Phase 1: name band + number corner (parallel). That settles most modern cards.
  const t1 = performance.now()
  const [index, primary] = await Promise.all([loadIndex(), readPrimary(card)])
  let ocrMs = performance.now() - t1
  const prior = opts.prior?.ocr
  const join = (a: string, b?: string) => (b ? `${a} ${b}` : a)
  const ocr = { top: join(primary.top, prior?.top), bottom: prior?.bottom ?? '', corner: join(primary.corner, prior?.corner) }
  let parsed = parseOcr(ocr)
  let m = matchCards(parsed, index, { prefer: opts.prefer, ja: opts.ja })
  // Phase 2: the wide bottom band, only when the corner did not settle it
  // (number missing, weak match, or two cards within reach of each other).
  const settled = m.best && m.confidence >= 0.8 && !(m.alternatives[1] && m.alternatives[1].score >= m.best.score - 0.12)
  if (!settled) {
    const t2 = performance.now()
    ocr.bottom = join(await readBottom(card), prior?.bottom)
    ocrMs += performance.now() - t2
    parsed = parseOcr(ocr)
    m = matchCards(parsed, index, { prefer: opts.prefer, ja: opts.ja })
  }
  let best = m.best
  let confidence = m.confidence

  // Several cards within reach of each other (same name, number unreadable): rank them
  // by the noisy digit runs and the illustrator credit, and commit when one stands out.
  let alternatives = m.alternatives
  const close = m.alternatives.filter((a) => best && a.score >= best.score - 0.12).slice(0, 40)
  if (best && close.length > 1 && confidence < 0.8) {
    const { ranked, pick } = await tieBreak(ocr, close, opts.prefer)
    alternatives = [...ranked.map((r) => r.c), ...m.alternatives.filter((a) => !close.includes(a))]
    if (pick) { best = pick.c; confidence = Math.max(confidence, pick.s >= 0.7 ? 0.9 : 0.8) }
  }

  let cardRec: CardRecord | null = null
  if (best && confidence >= 0.5) {
    cardRec = await getCard(best.entry.id, { quick: true }).catch(() => null)
  }
  const out: Recognition = { card: cardRec, confidence, alternatives, parsed, ocr, ms: performance.now() - t0, ocrMs, sharpness: sharpnessOf(card), foil: readFoil(card) }
  if (opts.debug) out.bands = debugBands(card)
  return out
}

export interface Ranked { c: Candidate; num: number; ill: number; s: number }

/**
 * Rank look-alike candidates by (a) how well each card's number fits the digit runs
 * the OCR produced, with cheap costs for the usual digit confusions, and (b) whether
 * the card's illustrator shows up in the bottom text. Picks the top one only when it
 * clearly beats the runner-up.
 */
export async function tieBreak(ocr: { corner: string; bottom: string }, close: Candidate[], prefer?: Set<string>): Promise<{ ranked: Ranked[]; pick: Ranked | null }> {
  const runs = digitRuns(`${ocr.corner} ${ocr.bottom}`)
  const text = `${ocr.bottom} ${ocr.corner}`
  // Number fit first (no network), then the illustrator credit for the few that fit best:
  // each of those needs the card's details, a fetch on slow data when not cached.
  const byNum = close.map((c) => ({ c, num: numberSimilarity(runs, c.entry.n, c.entry.total) + (prefer?.has(c.entry.set) ? 0.08 : 0) })).sort((a, b) => b.num - a.num)
  const top = byNum.slice(0, 4)
  const details = await Promise.all(top.map((t) => getCard(t.c.entry.id, { quick: true }).catch(() => null)))
  const ranked: Ranked[] = byNum.map((t, i) => {
    const illRaw = i < top.length ? illustratorEvidence(text, details[i]?.illustrator) : 0
    const ill = illRaw >= 0.5 ? illRaw : 0
    return { c: t.c, num: t.num, ill, s: 0.65 * t.num + 0.35 * ill }
  }).sort((a, b) => b.s - a.s)
  const [t, u] = ranked
  // Commit only on a number that really fits the digits read (a loose fit to junk picked
  // Poké Ball 079 over 080 and a promo Mimikyu over the set print), or on the illustrator.
  // ...and the digits actually read must contain the number or the set size as printed:
  // the confusion costs otherwise let a copyright-line fragment fit anything.
  const verbatim = (c: Candidate) => { const n = c.entry.n.replace(/^[A-Z]+/, '').padStart(3, '0'), tot = String(c.entry.total).padStart(3, '0'); return runs.some((r) => r.includes(n) || r.includes(tot)) }
  // The illustrator route needs a real match of the credit and a fair number fit: a half
  // match on a garbled credit beside a loose fit committed a Sentret for a Meowstic.
  const sure = t && ((t.num >= 0.85 && verbatim(t.c)) || (t.ill >= 0.6 && t.num >= 0.6))
  const pick = t && sure && t.s >= 0.45 && (!u || t.s - u.s >= 0.1) ? t : null
  return { ranked, pick }
}

/** True when the OCR found essentially nothing (no number, no candidate), or the frame was empty. */
export function isBlank(r: Recognition): boolean {
  return !!r.empty || (!r.parsed.number && r.alternatives.length === 0)
}

/** Prefer the attempt that read a collector number; otherwise the more confident one. */
export function betterOf(a: Recognition, b: Recognition): Recognition {
  if (a.card && !b.card) return a
  if (b.card && !a.card) return b
  if (a.parsed.number && !b.parsed.number) return a
  if (b.parsed.number && !a.parsed.number) return b
  return b.confidence > a.confidence ? b : a
}
