/**
 * The capture pipeline shared by the scanner and the test bench: where the guide box
 * is, a full-resolution grab of the region around it, and the card located inside.
 */
import type { CameraHandle } from './camera'
import type { Roi } from './frameAnalyzer'
type Pt2 = { x: number; y: number }
import { captureRoi, grabRegion, cropCanvas, warpCard } from './recognizer'
import { findCard, locatorOptions, type Quad } from './bounds'
import { findCorners, snapQuad } from './corners'

/** Guide region: card aspect 63:88 centred, 74% of the shorter side wide (fractions of the video). */
export function guideRoi(video: HTMLVideoElement | null): Roi {
  if (!video || !video.videoWidth) return { x: 0.2, y: 0.2, w: 0.6, h: 0.6 }
  const vw = video.videoWidth, vh = video.videoHeight
  const el = video.getBoundingClientRect()
  // object-fit: cover → compute visible region of the video in video pixels
  const scale = Math.max(el.width / vw, el.height / vh)
  const visW = el.width / scale, visH = el.height / scale
  const portrait = el.height > el.width
  const cardW = portrait ? visW * 0.74 : visH * 0.62 * (63 / 88)
  const cardH = cardW * (88 / 63)
  return { x: (vw - cardW) / 2 / vw, y: (vh - cardH) / 2 / vh - (portrait ? 0.03 : 0), w: cardW / vw, h: cardH / vh }
}

/** The guide box grown by 15% each side: the region the card is looked for in. */
export function widen(g: Roi): Roi {
  const mx = g.w * 0.15, my = g.h * 0.15
  const x = Math.max(0, g.x - mx), y = Math.max(0, g.y - my)
  return { x, y, w: Math.min(1 - x, g.w + 2 * mx), h: Math.min(1 - y, g.h + 2 * my) }
}

/** Where a point of the video (fractions) lands on screen (the video is object-fit: cover). */
export function pointToScreen(video: HTMLVideoElement, p: { x: number; y: number }): { x: number; y: number } {
  const el = video.getBoundingClientRect()
  const vw = video.videoWidth, vh = video.videoHeight
  const scale = Math.max(el.width / vw, el.height / vh)
  const offX = (el.width - vw * scale) / 2, offY = (el.height - vh * scale) / 2
  return { x: offX + p.x * vw * scale, y: offY + p.y * vh * scale }
}

/** Where a region of the video lands on screen (the video is object-fit: cover). */
export function roiToScreen(video: HTMLVideoElement, r: Roi): { left: number; top: number; width: number; height: number } {
  const el = video.getBoundingClientRect()
  const vw = video.videoWidth, vh = video.videoHeight
  const scale = Math.max(el.width / vw, el.height / vh)
  const offX = (el.width - vw * scale) / 2, offY = (el.height - vh * scale) / 2
  return { left: offX + r.x * vw * scale, top: offY + r.y * vh * scale, width: r.w * vw * scale, height: r.h * vh * scale }
}

// A still from the sensor may arrive in sensor orientation; it is turned upright here
// (software canvas: a 4K rotation is a CPU job and this one is reused).
const uprightCanvas = document.createElement('canvas')
function upright(bmp: ImageBitmap, portrait: boolean): { src: CanvasImageSource; w: number; h: number } {
  const landscape = bmp.width > bmp.height
  if (landscape !== portrait) return { src: bmp, w: bmp.width, h: bmp.height }
  if (uprightCanvas.width !== bmp.height || uprightCanvas.height !== bmp.width) { uprightCanvas.width = bmp.height; uprightCanvas.height = bmp.width }
  const ctx = uprightCanvas.getContext('2d', { willReadFrequently: true })!
  ctx.save(); ctx.translate(bmp.height, 0); ctx.rotate(Math.PI / 2); ctx.drawImage(bmp, 0, 0); ctx.restore()
  return { src: uprightCanvas, w: uprightCanvas.width, h: uprightCanvas.height }
}

/**
 * Full-resolution picture of the wide region: a still from the sensor when the lens
 * can take one (the preview runs at 720p and is too small to read), else the preview.
 */
export async function grabWide(video: HTMLVideoElement, cam: CameraHandle | null, wide: Roi, avoid?: HTMLCanvasElement): Promise<{ canvas: HTMLCanvasElement; still: boolean }> {
  if (cam && cam.canStill()) {
    const bmp = await cam.still()
    if (bmp) {
      const vw = video.videoWidth, vh = video.videoHeight
      const u = upright(bmp, vh > vw)
      // Same horizontal field of view as the preview; a taller still is centred on it.
      const s = u.w / vw
      const y0 = (u.h - vh * s) / 2
      const r = { x: wide.x * vw * s, y: y0 + wide.y * vh * s, w: wide.w * vw * s, h: wide.h * vh * s }
      r.x = Math.max(0, r.x); r.y = Math.max(0, r.y); r.w = Math.min(u.w - r.x, r.w); r.h = Math.min(u.h - r.y, r.h)
      const c = grabRegion(u.src, r, avoid)
      bmp.close()
      return { canvas: c, still: true }
    }
  }
  return { canvas: captureRoi(video, wide, avoid), still: false }
}

export interface Located {
  canvas: HTMLCanvasElement
  found: boolean
  roi: Roi
  moved: boolean
  /** Rotation of the card in the frame (degrees, clockwise), corrected in `canvas`; 0 when not found. */
  tilt: number
  /** Perspective between opposite sides (degrees); 0 when not found. */
  skew: number
  /** The four corners as found, in video fractions, clockwise from top-left; absent when not found. */
  quad?: Quad
}

/**
 * Find the card inside a wide grab and crop it out, flattened: a tilted or
 * keystoned card is warped square before anything reads it. `prev` is where it was
 * last seen (used when the edges cannot be found this time); `roi` in the result is
 * where it is now, in video fractions, and `moved` says it differs from `prev`/the
 * guide by over 1%.
 */
export async function locateCard(frame: HTMLCanvasElement, wide: Roi, guide: Roi, prev: Roi | null, video: HTMLVideoElement, avoid?: HTMLCanvasElement): Promise<Located> {
  const vw = video.videoWidth, vh = video.videoHeight
  const scale = frame.width / (wide.w * vw)
  const toFrame = (r: Roi) => ({ x: (r.x - wide.x) * vw * scale, y: (r.y - wide.y) * vh * scale, w: r.w * vw * scale, h: r.h * vh * scale })
  const guideF = toFrame(guide)
  // The learned detector first (its corners snapped to the picture's edges); the classical
  // search when the model is unavailable or unsure of a corner.
  let found = null as ReturnType<typeof findCard>
  if (locatorOptions.cnn) {
    const c = await findCorners(frame)
    if (c && Math.min(...c.conf) >= 0.25) {
      const quad = snapQuad(frame, c.quad)
      const xs = [quad.tl.x, quad.tr.x, quad.br.x, quad.bl.x], ys = [quad.tl.y, quad.tr.y, quad.br.y, quad.bl.y]
      const deg = (a: Pt2, b: Pt2) => (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI
      const tilt = (deg(quad.tl, quad.tr) + deg(quad.bl, quad.br)) / 2
      found = { rect: { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) }, quad, tilt, skew: Math.abs(deg(quad.tl, quad.tr) - deg(quad.bl, quad.br)) }
    }
  }
  if (!found) found = findCard(frame, guideF)
  const r = found?.rect ?? (prev ? toFrame(prev) : guideF)
  const roi: Roi = found ? { x: wide.x + r.x / scale / vw, y: wide.y + r.y / scale / vh, w: r.w / scale / vw, h: r.h / scale / vh } : (prev ?? guide)
  const cur = prev ?? guide
  const moved = !!found && (Math.abs(roi.x - cur.x) > 0.01 || Math.abs(roi.y - cur.y) > 0.01 || Math.abs(roi.w - cur.w) > 0.01 || Math.abs(roi.h - cur.h) > 0.01)
  // Square to within a third of a degree: a plain crop, since every resampling pass
  // softens the small print a little and there is nothing to straighten.
  const canvas = found && (Math.abs(found.tilt) >= 0.35 || found.skew >= 2.5) ? warpCard(frame, found.quad, avoid) : cropCanvas(frame, r, avoid)
  const toVideo = (p: { x: number; y: number }) => ({ x: wide.x + p.x / scale / vw, y: wide.y + p.y / scale / vh })
  const quad = found ? { tl: toVideo(found.quad.tl), tr: toVideo(found.quad.tr), br: toVideo(found.quad.br), bl: toVideo(found.quad.bl) } : undefined
  return { canvas, found: !!found, roi, moved, tilt: found?.tilt ?? 0, skew: found?.skew ?? 0, quad }
}

/** A small JPEG of a canvas (data URL), for reports. */
export function thumb(src: HTMLCanvasElement, maxH = 640, quality = 0.55): string {
  const sc = Math.min(1, maxH / src.height)
  const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(src.width * sc)); c.height = Math.max(1, Math.round(src.height * sc))
  c.getContext('2d')!.drawImage(src, 0, 0, c.width, c.height)
  return c.toDataURL('image/jpeg', quality)
}
