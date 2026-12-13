/**
 * Where is the card, really?
 *
 * The guide box is only a hint: as a stack of cards gets shorter the top card sits
 * further from the lens and shrinks in the frame, and out of the jig nobody lines a
 * card up to the millimetre. OCR strips, foil regions and focus bands are all
 * fractions of the card, so a card that fills 90% of the box loses its number, and
 * a card a couple of degrees off square smears a line of digits across its band.
 *
 * Each side of the card is a long straight line. On a small greyscale copy, for a
 * fan of angles around vertical, project the horizontal-gradient mask along lines
 * at that angle (and the vertical-gradient mask along near-horizontal lines): a
 * true edge piles up into a sharp peak at its own angle. The peaks are the side
 * candidates, each with its angle, so a tilted card is found as readily as a
 * square one. Every combination of four sides is intersected into four corners and
 * scored: card shape (63:88), how well the gradient supports each side between its
 * two corners (a jig wall paired with card edges fails there, the edges stopping
 * short of the wall's corner), and, between equals, the outer one (the border's
 * inner line is as straight and as long as the edge). The winning quadrilateral is
 * handed back with the projective map that flattens it, so the crop is read square
 * whatever the tilt.
 */
export interface Rect { x: number; y: number; w: number; h: number }
export interface Pt { x: number; y: number }
/** Corners in frame pixels, clockwise from top-left. */
export interface Quad { tl: Pt; tr: Pt; br: Pt; bl: Pt }
export interface Found {
  /** Axis-aligned bounds of the quad (what the frame on screen follows). */
  rect: Rect
  quad: Quad
  /** Mean rotation of the sides, degrees, clockwise positive. */
  tilt: number
  /** Perspective: how far the opposite sides are from parallel (0 = flat on). */
  skew: number
}

const DW = 160            // analysis width in px
const EDGE = 0.10         // gradient (0–1 luminance) that counts as an edge
const ASPECT = 63 / 88
const ANGLES: number[] = []
for (let a = -20; a <= 20.01; a += 0.5) ANGLES.push(a)   // a hand-held card twenty degrees off square is still found

/** Search knobs, settable from the desk harness to measure variants against the marked corners. */
export const locatorOptions = { angleMode: 'centres' as 'centres' | 'all', centres: 3, pool: 4, peak: 0.35, minSupport: 0.5, refine: true, cnn: true, cnnRefine: true, cnnSnap: false }

const scratch = document.createElement('canvas')
const sctx = scratch.getContext('2d', { willReadFrequently: true })!

/** A side candidate: a line at `pos` (through the frame's mid row/column) tilted by `tan`. */
interface Side { pos: number; tan: number; c: number }

/**
 * Project an edge mask along lines tilted by `tan` from the axis: `vertical` sums
 * each near-vertical line into one bin of the column profile (the line through
 * column x at the middle row), else each near-horizontal line into the row profile.
 */
function project(mask: Uint8Array, w: number, h: number, tan: number, vertical: boolean): Float32Array {
  if (vertical) {
    const prof = new Float32Array(w), cy = h / 2
    for (let y = 1; y < h - 1; y++) {
      const shift = Math.round((y - cy) * tan)
      const row = y * w
      const x0 = Math.max(1, shift), x1 = Math.min(w - 1, w + shift)
      for (let x = x0; x < x1; x++) if (mask[row + x]) prof[x - shift] += 1
    }
    for (let x = 0; x < w; x++) prof[x] /= h - 2
    return prof
  }
  const prof = new Float32Array(h), cx = w / 2
  for (let x = 1; x < w - 1; x++) {
    const shift = Math.round((x - cx) * tan)
    const y0 = Math.max(1, shift), y1 = Math.min(h - 1, h + shift)
    for (let y = y0; y < y1; y++) if (mask[y * w + x]) prof[y - shift] += 1
  }
  for (let y = 0; y < h; y++) prof[y] /= w - 2
  return prof
}

/** Local maxima of a profile in [from, to) above 0.35 coverage, merged into `out` (same position ±3 keeps the stronger). */
function collect(prof: Float32Array, from: number, to: number, tan: number, out: Side[]) {
  for (let i = Math.max(1, from); i < Math.min(prof.length - 1, to); i++) {
    const c = prof[i]
    if (c < locatorOptions.peak || c < prof[i - 1] || c < prof[i + 1]) continue
    const near = out.find((s) => Math.abs(s.pos - i) <= 3)
    if (near) { if (c > near.c) { near.pos = i; near.tan = tan; near.c = c } }
    else out.push({ pos: i, tan, c })
  }
}

/** Fraction of rows (columns) in [a, b) with an edge pixel within ±1 of a side's line. */
function support(mask: Uint8Array, w: number, h: number, side: Side, vertical: boolean, a: number, b: number): number {
  const lo = Math.max(0, Math.floor(a)), hi = Math.min(vertical ? h : w, Math.ceil(b))
  if (hi - lo < 2) return 0
  let n = 0
  if (vertical) {
    const cy = h / 2
    for (let y = lo; y < hi; y++) {
      const x = Math.round(side.pos + (y - cy) * side.tan)
      if (x < 1 || x >= w - 1) continue
      const i = y * w + x
      if (mask[i] || mask[i - 1] || mask[i + 1]) n++
    }
  } else {
    const cx = w / 2
    for (let x = lo; x < hi; x++) {
      const y = Math.round(side.pos + (x - cx) * side.tan)
      if (y < 1 || y >= h - 1) continue
      const i = y * w + x
      if (mask[i] || mask[i - w] || mask[i + w]) n++
    }
  }
  return n / (hi - lo)
}

/**
 * Luminance difference between the strips 2–4 px inside and outside a side's line,
 * averaged over the segment [a, b). A card edge has printed border on one side and
 * table or jig on the other; a jig wall or a sleeve edge has the same material on
 * both, with only a shadow line between.
 */
function contrast(l: Float32Array, w: number, h: number, side: Side, vertical: boolean, inward: 1 | -1, a: number, b: number): number {
  const lo = Math.max(0, Math.floor(a)), hi = Math.min(vertical ? h : w, Math.ceil(b))
  if (hi - lo < 2) return 0
  let sin = 0, sout = 0, n = 0
  if (vertical) {
    const cy = h / 2
    for (let y = lo; y < hi; y++) {
      const x = Math.round(side.pos + (y - cy) * side.tan)
      if (x < 4 || x >= w - 4) continue
      const i = y * w + x
      sin += l[i + 2 * inward] + l[i + 3 * inward] + l[i + 4 * inward]
      sout += l[i - 2 * inward] + l[i - 3 * inward] + l[i - 4 * inward]
      n++
    }
  } else {
    const cx = w / 2
    for (let x = lo; x < hi; x++) {
      const y = Math.round(side.pos + (x - cx) * side.tan)
      if (y < 4 || y >= h - 4) continue
      const i = y * w + x
      sin += l[i + 2 * inward * w] + l[i + 3 * inward * w] + l[i + 4 * inward * w]
      sout += l[i - 2 * inward * w] + l[i - 3 * inward * w] + l[i - 4 * inward * w]
      n++
    }
  }
  return n ? Math.abs(sin - sout) / (3 * n) : 0
}

/** Where a near-vertical and a near-horizontal side cross. */
function cross(v: Side, hz: Side, w: number, h: number): Pt {
  const cx = w / 2, cy = h / 2
  // x = v.pos + (y - cy)·tv ; y = hz.pos + (x - cx)·th
  const x = (v.pos + (hz.pos - cy) * v.tan - cx * v.tan * hz.tan) / (1 - v.tan * hz.tan)
  const y = hz.pos + (x - cx) * hz.tan
  return { x, y }
}

const dist = (a: Pt, b: Pt) => Math.hypot(a.x - b.x, a.y - b.y)

/**
 * Find the card in `frame` (any canvas). `guide` is where the guide box sits inside
 * the frame, in frame pixels: the result must be a plausible card near it.
 */
export function findCard(frame: HTMLCanvasElement, guide: Rect, debug?: Record<string, number>[]): Found | null {
  const scale = DW / frame.width
  const w = DW, h = Math.max(8, Math.round(frame.height * scale))
  if (scratch.width !== w || scratch.height !== h) { scratch.width = w; scratch.height = h }
  sctx.drawImage(frame, 0, 0, w, h)
  const d = sctx.getImageData(0, 0, w, h).data
  const l = new Float32Array(w * h)
  for (let i = 0, j = 0; i < d.length; i += 4, j++) l[j] = (d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114) / 255

  // An edge is a step in any channel: a yellow border on tan cardboard is nearly the
  // same brightness and quite a different blue.
  const mx = new Uint8Array(w * h), my = new Uint8Array(w * h)
  const step = (i: number, k: number) => Math.max(Math.abs(d[(i + k) * 4] - d[(i - k) * 4]), Math.abs(d[(i + k) * 4 + 1] - d[(i - k) * 4 + 1]), Math.abs(d[(i + k) * 4 + 2] - d[(i - k) * 4 + 2])) / 255
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x
      if (step(i, 1) > EDGE) mx[i] = 1
      if (step(i, w) > EDGE) my[i] = 1
    }
  }

  // The card's own angle first: its four edges and every printed line inside it (art
  // box, text frames) pile up at one angle, and the projections are sharpest there.
  // Loose cards fanned out underneath lie at other angles; sides are only taken from
  // within a few degrees of the card's, which keeps their edges out of the running.
  const cols = new Map<number, Float32Array>(), rowsAt = new Map<number, Float32Array>()
  const sharpAt: { deg: number; sharp: number }[] = []
  for (const deg of ANGLES) {
    const tan = Math.tan((deg * Math.PI) / 180)
    const col = project(mx, w, h, tan, true), row = project(my, w, h, tan, false)
    cols.set(deg, col); rowsAt.set(deg, row)
    const peaks = (prof: Float32Array) => { const v: number[] = []; for (let i = 1; i < prof.length - 1; i++) if (prof[i] >= 0.3 && prof[i] >= prof[i - 1] && prof[i] >= prof[i + 1]) v.push(prof[i]); return v.sort((a, b) => b - a).slice(0, 4).reduce((a, b) => a + b, 0) }
    sharpAt.push({ deg, sharp: peaks(col) + peaks(row) })
  }
  // The three sharpest angles at least five degrees apart (the table's edge or the
  // stack underneath can be sharper than the card): each is searched, the best quad wins.
  const centres: number[] = []
  for (const s of [...sharpAt].sort((a, b) => b.sharp - a.sharp)) { if (centres.every((c) => Math.abs(c - s.deg) >= 5)) centres.push(s.deg); if (centres.length === locatorOptions.centres) break }
  if (locatorOptions.angleMode === 'all') { centres.length = 0; centres.push(0) }

  const gw = guide.w * scale, gcx = (guide.x + guide.w / 2) * scale, gcy = (guide.y + guide.h / 2) * scale
  let best: { score: number; q: Quad; L: Side; R: Side; T: Side; B: Side } | null = null
  for (const centre of centres) {
  const lefts: Side[] = [], rights: Side[] = [], tops: Side[] = [], bottoms: Side[] = []
  for (const deg of ANGLES) {
    if (locatorOptions.angleMode !== 'all' && Math.abs(deg - centre) > 4) continue
    const tan = Math.tan((deg * Math.PI) / 180)
    const col = cols.get(deg)!, row = rowsAt.get(deg)!
    collect(col, 0, Math.floor(w * 0.45), tan, lefts)
    collect(col, Math.ceil(w * 0.55), w, tan, rights)
    collect(row, 0, Math.floor(h * 0.45), tan, tops)
    collect(row, Math.ceil(h * 0.55), h, tan, bottoms)
  }
  const top4 = (s: Side[]) => s.sort((a, b) => b.c - a.c).slice(0, locatorOptions.pool)
  const L4 = top4(lefts), R4 = top4(rights), T4 = top4(tops), B4 = top4(bottoms)
  if (!L4.length || !R4.length || !T4.length || !B4.length) continue
  for (const L of L4) for (const R of R4) for (const T of T4) for (const B of B4) {
    const tl = cross(L, T, w, h), tr = cross(R, T, w, h), br = cross(R, B, w, h), bl = cross(L, B, w, h)
    const cw = (dist(tl, tr) + dist(bl, br)) / 2, ch = (dist(tl, bl) + dist(tr, br)) / 2
    if (cw < gw * 0.55 || cw > gw * 1.3) continue
    const aspectErr = Math.abs(cw / Math.max(1, ch) - ASPECT) / ASPECT
    if (aspectErr > 0.06) continue
    // Each side must be there between its two corners (the middle nine tenths: the
    // corners are rounded). A jig wall paired with two card edges fails here, since
    // the card's edge stops short of where the wall would put its corner.
    const trim = 0.05
    const sL = support(mx, w, h, L, true, tl.y + ch * trim, bl.y - ch * trim), sR = support(mx, w, h, R, true, tr.y + ch * trim, br.y - ch * trim)
    const sT = support(my, w, h, T, false, tl.x + cw * trim, tr.x - cw * trim), sB = support(my, w, h, B, false, bl.x + cw * trim, br.x - cw * trim)
    if (Math.min(sL, sR, sT, sB) < locatorOptions.minSupport) continue
    const strength = (sL + sR + sT + sB) / 4
    // Printed card on one side of each line, table on the other: a jig wall or a sleeve
    // edge has the same material both sides and scores little here.
    const con = (
      contrast(l, w, h, L, true, 1, tl.y + ch * trim, bl.y - ch * trim) + contrast(l, w, h, R, true, -1, tr.y + ch * trim, br.y - ch * trim) +
      contrast(l, w, h, T, false, 1, tl.x + cw * trim, tr.x - cw * trim) + contrast(l, w, h, B, false, -1, bl.x + cw * trim, br.x - cw * trim)
    ) / 4
    const cx = (tl.x + tr.x + br.x + bl.x) / 4, cy = (tl.y + tr.y + br.y + bl.y) / 4
    const off = (Math.abs(cx - gcx) + Math.abs(cy - gcy)) / gw     // distance from the guide, in guide widths
    // Of two rectangles equally well supported, the outer one: the border's inner
    // line is as straight and as long as the card's edge, and a crop to it loses the
    // number line printed in the border.
    const score = strength + Math.min(1, con / 0.2) * 0.3 + (cw / gw - 1) * 0.3 - aspectErr * 2 - off * 0.3
    if (debug) debug.push({ score, strength, con, sL, sR, sT, sB, outer: cw / gw - 1, aspectErr, off, l: tl.x / w, t: tl.y / h, r: br.x / w, b: br.y / h, x0: tl.x / w, y0: tl.y / h, x1: tr.x / w, y1: tr.y / h, x2: br.x / w, y2: br.y / h, x3: bl.x / w, y3: bl.y / h })
    if (!best || score > best.score) best = { score, q: { tl, tr, br, bl }, L, R, T, B }
  }
  }
  if (!best) return null

  // The short sides are measured in half-degree steps over a hundred pixels, so a card
  // flat under the lens still comes out with its sides a degree or three from parallel.
  // Below a real keystone, opposite sides are taken as parallel (their mean angle): the
  // warp is then a plain rotation, drawn in one pass, with no false stretch.
  const deg = (t: number) => (Math.atan(t) * 180) / Math.PI
  const skew = (Math.abs(deg(best.L.tan) - deg(best.R.tan)) + Math.abs(deg(best.T.tan) - deg(best.B.tan))) / 2
  if (skew < 2.5) {
    const tv = (best.L.tan + best.R.tan) / 2, th = (best.T.tan + best.B.tan) / 2
    const L = { ...best.L, tan: tv }, R = { ...best.R, tan: tv }, T = { ...best.T, tan: th }, B = { ...best.B, tan: th }
    best = { ...best, L, R, T, B, q: { tl: cross(L, T, w, h), tr: cross(R, T, w, h), br: cross(R, B, w, h), bl: cross(L, B, w, h) } }
  }

  // Back to frame pixels, pulled in by half a percent so the background sliver
  // outside the printed edge stays out of the strips.
  const q = best.q
  const cx = (q.tl.x + q.tr.x + q.br.x + q.bl.x) / 4, cy = (q.tl.y + q.tr.y + q.br.y + q.bl.y) / 4
  const pull = (p: Pt): Pt => ({ x: (cx + (p.x - cx) * 0.99) / scale, y: (cy + (p.y - cy) * 0.99) / scale })
  const coarse: Quad = { tl: pull(q.tl), tr: pull(q.tr), br: pull(q.br), bl: pull(q.bl) }
  const quad = locatorOptions.refine ? refineQuad(frame, coarse) : coarse
  const xs = [quad.tl.x, quad.tr.x, quad.br.x, quad.bl.x], ys = [quad.tl.y, quad.tr.y, quad.br.y, quad.bl.y]
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys)
  // A clockwise turn tips the top edge down to the right (y up with x: positive tan) and
  // the left edge up to the right (x down with y: negative tan).
  const tilt = (deg(best.T.tan) + deg(best.B.tan) - deg(best.L.tan) - deg(best.R.tan)) / 4
  return { rect: { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, quad, tilt, skew }
}

/**
 * Refine a coarse quad against the frame at full resolution. The coarse search works on
 * a 160 px copy and lands on the sleeve's outer rim or the border's inner line as often
 * as on the card's edge: measured against hand-marked corners on 40 jig frames it was
 * 4% wide on 36 of them. Across a true edge the picture has one shape the other lines
 * lack: a step up into a bright, flat run of printed border 0.5–2.5% wide. Along each
 * side, at eleven points, the innermost step edge within ±8% that has such a run just
 * inside it is taken; the points fit a line, the lines meet at the corners. Sides with
 * fewer than three such points keep the coarse line (full-art cards have no border).
 * Mean corner error on the marked jig frames: 4.8% → 3.3% of the card's width.
 */
export function refineQuad(frame: HTMLCanvasElement, quad: Quad): Quad {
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
  const range = 0.08, step = 0.0025
  type Line = { x: number; y: number; dx: number; dy: number }
  const lines: Line[] = []
  for (let s = 0; s < 4; s++) {
    const a = P[s], b = P[(s + 1) % 4]
    let nx = -(b[1] - a[1]), ny = b[0] - a[0]
    const nl = Math.hypot(nx, ny); nx /= nl; ny /= nl
    const mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2
    if ((cx - mx) * nx + (cy - my) * ny < 0) { nx = -nx; ny = -ny }   // inward
    const pts: { x: number; y: number; o: number }[] = []
    for (let t = 0.1; t <= 0.9; t += 0.08) {
      const px = a[0] + (b[0] - a[0]) * t, py = a[1] + (b[1] - a[1]) * t
      const g = (o: number) => grey(px + nx * o * cw, py + ny * o * cw)
      const prof: number[] = [], offs: number[] = []
      for (let o = -range - 0.03; o <= range + 0.03; o += step) { prof.push(g(o)); offs.push(o) }
      let bestO: number | null = null
      for (let i = 2; i < prof.length - 2; i++) {
        const o = offs[i]
        if (o < -range || o > range) continue
        const gr = prof[i + 1] - prof[i - 1], gl = prof[i] - prof[i - 2], gn = prof[i + 2] - prof[i]
        if (!(gr >= 0.04 && gr >= gl && gr >= gn)) continue          // a step up, going in
        let mi = 0, mo = 0, ni = 0, no = 0
        for (let q = 0.005; q <= 0.0251; q += step) { mi += g(o + q); ni++ }
        for (let q = -0.015; q <= -0.0039; q += step) { mo += g(o + q); no++ }
        mi /= ni; mo /= no
        let v = 0
        for (let q = 0.005; q <= 0.0251; q += step) v += (g(o + q) - mi) ** 2
        if (Math.sqrt(v / ni) > 0.07 || mi - mo < 0.04 || mi < 0.35) continue   // bright and flat inside, brighter than outside
        bestO = o                                                          // the innermost such edge wins
      }
      if (bestO != null) pts.push({ x: px + nx * bestO * cw, y: py + ny * bestO * cw, o: bestO })
    }
    const l = Math.hypot(b[0] - a[0], b[1] - a[1])
    if (pts.length < 3) { lines.push({ x: a[0], y: a[1], dx: (b[0] - a[0]) / l, dy: (b[1] - a[1]) / l }); continue }
    const os = pts.map((p) => p.o).sort((u, v) => u - v), mo = os[Math.floor(os.length / 2)]
    const keep = pts.filter((p) => Math.abs(p.o - mo) <= 0.012)
    const u = keep.length >= 3 ? keep : pts
    const n = u.length, sx = u.reduce((q, p) => q + p.x, 0) / n, sy = u.reduce((q, p) => q + p.y, 0) / n
    let sxx = 0, sxy = 0, syy = 0
    for (const p of u) { sxx += (p.x - sx) ** 2; sxy += (p.x - sx) * (p.y - sy); syy += (p.y - sy) ** 2 }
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
  // a refinement that wandered off (a corner more than 12% of the width away) is not trusted
  const far = [tl, tr, br, bl].some((p, i) => Math.hypot(p.x - P[i][0], p.y - P[i][1]) > cw * 0.12)
  return far ? quad : { tl, tr, br, bl }
}

/**
 * The projective map from the unit square onto `quad` (Heckbert): a point (u, v) in
 * [0,1]² lands at ((a·u + b·v + c) / (g·u + h·v + 1), (d·u + e·v + f) / (g·u + h·v + 1)).
 * With g = h = 0 it is affine, which a 2D canvas can draw directly.
 */
export function squareToQuad(q: Quad): { a: number; b: number; c: number; d: number; e: number; f: number; g: number; h: number } {
  const [x0, y0, x1, y1, x2, y2, x3, y3] = [q.tl.x, q.tl.y, q.tr.x, q.tr.y, q.br.x, q.br.y, q.bl.x, q.bl.y]
  const dx1 = x1 - x2, dx2 = x3 - x2, dx3 = x0 - x1 + x2 - x3
  const dy1 = y1 - y2, dy2 = y3 - y2, dy3 = y0 - y1 + y2 - y3
  let g = 0, h = 0
  if (Math.abs(dx3) > 1e-9 || Math.abs(dy3) > 1e-9) {
    const den = dx1 * dy2 - dx2 * dy1
    g = (dx3 * dy2 - dx2 * dy3) / den
    h = (dx1 * dy3 - dx3 * dy1) / den
  }
  return { a: x1 - x0 + g * x1, b: x3 - x0 + h * x3, c: x0, d: y1 - y0 + g * y1, e: y3 - y0 + h * y3, f: y0, g, h }
}
