import type { Pt } from '../recognition/bounds'

/** Four screen points, clockwise from top-left. */
export type ScreenQuad = [Pt, Pt, Pt, Pt]

const SHADE = 'rgba(3, 10, 8, 0.55)'

/**
 * The card's outline on the camera view, drawn as the quadrilateral the locator found:
 * a tilted or keystoned card shows exactly where its corners were read. Everything
 * outside the shape is dimmed. Before anything is found, `guide` (an upright rectangle
 * where the card should go) stands in, dashed.
 */
export function CardOverlay({ quad, guide, color, found = false, dashed = false }: {
  quad: ScreenQuad | null
  guide: ScreenQuad | null
  /** Stroke for the corner marks (and the outline once found). */
  color: string
  /** The outline takes the colour too (the card just scanned); otherwise a faint line. */
  found?: boolean
  dashed?: boolean
}) {
  const shape = quad ?? guide
  if (!shape) return null
  const pts = shape.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')
  const mask = `M-9999 -9999 H 19999 V 19999 H -9999 Z M ${shape.map((p) => `${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' L ')} Z`
  // Corner marks: a short stroke along each of the two edges meeting at the corner, so
  // they lie on the card's real edges whatever its angle.
  const marks = shape.map((c, i) => {
    const prev = shape[(i + 3) % 4], next = shape[(i + 1) % 4]
    const along = (to: Pt) => {
      const dx = to.x - c.x, dy = to.y - c.y, len = Math.hypot(dx, dy) || 1
      const l = Math.min(26, len * 0.3)
      return { x: c.x + (dx / len) * l, y: c.y + (dy / len) * l }
    }
    const a = along(prev), b = along(next)
    return `${a.x.toFixed(1)},${a.y.toFixed(1)} ${c.x.toFixed(1)},${c.y.toFixed(1)} ${b.x.toFixed(1)},${b.y.toFixed(1)}`
  })
  const outline = quad && !dashed ? (found ? color : 'rgba(233, 245, 240, 0.45)') : 'rgba(233, 245, 240, 0.3)'
  return (
    <svg className="scan__overlay" aria-hidden>
      <path d={mask} fill={SHADE} fillRule="evenodd" />
      <polygon points={pts} fill="none" stroke={outline} strokeWidth={found ? 3 : 2} strokeLinejoin="round" strokeDasharray={!quad || dashed ? '8 8' : undefined} style={{ transition: 'stroke 0.2s' }} />
      {marks.map((m, i) => (
        <polyline key={i} points={m} fill="none" stroke={color} strokeWidth={4} strokeLinecap="round" strokeLinejoin="round" style={{ transition: 'stroke 0.2s' }} />
      ))}
    </svg>
  )
}

/** The four corners of a video region on screen (the video is object-fit: cover). */
export function roiToQuad(video: HTMLVideoElement, r: { x: number; y: number; w: number; h: number }): ScreenQuad {
  const el = video.getBoundingClientRect()
  const vw = video.videoWidth, vh = video.videoHeight
  const scale = Math.max(el.width / vw, el.height / vh)
  const offX = (el.width - vw * scale) / 2, offY = (el.height - vh * scale) / 2
  const x0 = offX + r.x * vw * scale, y0 = offY + r.y * vh * scale, x1 = x0 + r.w * vw * scale, y1 = y0 + r.h * vh * scale
  return [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }]
}
