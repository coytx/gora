import { memo, type CSSProperties } from "react"
import { nodeToHtml, type RNode } from "../../../../../shared/design-canvas/render"

/**
 * A board seen from far: one small picture of it. It is drawn from the laid-out board (its painted boxes, its images, its texts line by line)
 * onto a canvas, out of sight and without React, so the overview of a hundred screens is a hundred images and not a hundred thousand elements.
 */
export interface FarPicture {
  w: number
  h: number
  /** The picture; null where nothing can be drawn (no canvas): the board is a plain sheet then. */
  url: string | null
  background?: string
  radius?: string
  /** Nodes that stay findable (the note markers stand at them). */
  marks: Array<{ id: string; x: number; y: number; w: number; h: number }>
  /** False while an image of the board was still loading: the picture is made again later. */
  complete: boolean
}

/** Picture pixels per board pixel: sharp enough at the scale where the board itself takes over, on a dense screen too. */
const SCALE = 0.3
const MAX_SIDE = 4096
/** Anything smaller than this (board px) is not seen from far. */
const MIN_SIDE = 4

const images = new Map<string, HTMLImageElement>()
/** The loaded image, or null while it is on its way. */
function imageOf(src: string): HTMLImageElement | null {
  let img = images.get(src)
  if (!img) {
    if (images.size > 800) images.clear()
    img = new Image()
    img.src = src
    images.set(src, img)
  }
  return img.complete ? img : null
}

const isColor = (v: string): boolean => !!v && v !== "transparent" && !v.endsWith(", 0)")
/** The colours of a CSS gradient in order, and its direction as a line across the box. */
function gradientOf(ctx: CanvasRenderingContext2D, css: string, x: number, y: number, w: number, h: number): CanvasGradient | string | null {
  const stops = css.match(/#[0-9a-f]{3,8}\b|rgba?\([^)]*\)/gi)
  if (!stops?.length) return null
  if (stops.length === 1) return stops[0]!
  let g: CanvasGradient
  if (/radial-gradient/i.test(css)) g = ctx.createRadialGradient(x + w / 2, y + h / 2, 0, x + w / 2, y + h / 2, Math.max(w, h) / 2)
  else {
    const a = ((Number(/(-?[\d.]+)deg/.exec(css)?.[1] ?? 180) - 90) * Math.PI) / 180
    const r = (Math.abs(Math.cos(a)) * w + Math.abs(Math.sin(a)) * h) / 2
    g = ctx.createLinearGradient(x + w / 2 - Math.cos(a) * r, y + h / 2 - Math.sin(a) * r, x + w / 2 + Math.cos(a) * r, y + h / 2 + Math.sin(a) * r)
  }
  try { stops.forEach((c, i) => g.addColorStop(i / (stops.length - 1), c)) } catch { return null }
  return g
}

/** The text of a node, broken into lines the way its box would. */
function drawText(ctx: CanvasRenderingContext2D, text: string, s: CSSStyleDeclaration, x: number, y: number, w: number, h: number): void {
  const size = parseFloat(s.fontSize) || 14
  const line = parseFloat(s.lineHeight) || size * 1.3
  ctx.font = `${s.fontWeight || 400} ${size}px ${s.fontFamily || "sans-serif"}`
  ctx.textBaseline = "middle"
  const most = Math.max(1, Math.round(h / line))
  const lines: string[] = []
  if (most === 1) lines.push(text.replace(/\s+/g, " "))
  else for (const part of text.split("\n")) {
    let cur = ""
    for (const word of part.split(/\s+/)) {
      const next = cur ? `${cur} ${word}` : word
      if (cur && ctx.measureText(next).width > w + 1) { lines.push(cur); cur = word } else cur = next
      if (lines.length >= most) break
    }
    lines.push(cur)
    if (lines.length >= most) break
  }
  const centre = s.textAlign === "center", right = s.textAlign === "right" || s.textAlign === "end"
  ctx.textAlign = centre ? "center" : right ? "right" : "left"
  const at = centre ? x + w / 2 : right ? x + w : x
  lines.slice(0, most).forEach((l, i) => ctx.fillText(l, at, y + (i + 0.5) * (h / most), Math.max(1, w * 1.05)))
}

/**
 * The picture of a board. `host` is an element of the canvas out of sight: the board is laid out in it for the moment of the drawing, in the
 * same styles as on the canvas. Null while the browser lays nothing out.
 */
export function pictureOf(tree: RNode, host: HTMLElement, keep: ReadonlySet<string>): FarPicture | null {
  host.innerHTML = nodeToHtml(tree)
  try {
    const root = host.firstElementChild as HTMLElement | null
    const o = root?.getBoundingClientRect()
    if (!root || !o || !(o.width > 0) || !(o.height > 0)) return null
    const w = o.width, h = o.height
    const scale = Math.min(SCALE, MAX_SIDE / h, MAX_SIDE / w)
    const own = getComputedStyle(root)
    const out: FarPicture = { w, h, url: null, background: isColor(own.backgroundColor) ? own.backgroundColor : undefined, radius: own.borderRadius && own.borderRadius !== "0px" ? own.borderRadius : undefined, marks: [], complete: true }
    const canvas = document.createElement("canvas")
    canvas.width = Math.max(1, Math.round(w * scale))
    canvas.height = Math.max(1, Math.round(h * scale))
    let ctx: CanvasRenderingContext2D | null = null
    try { ctx = canvas.getContext("2d", { alpha: true }) } catch { /* no canvas here */ }
    ctx?.scale(scale, scale)
    for (const el of [root, ...Array.from(root.querySelectorAll<HTMLElement>("div, img, svg"))]) {
      const id = el.dataset.id
      const kept = !!id && keep.has(id)
      if (!ctx && !kept) continue
      const r = el.getBoundingClientRect()
      const x = r.left - o.left, y = r.top - o.top
      if (kept) out.marks.push({ id: id!, x, y, w: r.width, h: r.height })
      if (!ctx || r.width < MIN_SIDE || r.height < MIN_SIDE / 2 || x > w || y > h || x + r.width < 0 || y + r.height < 0) continue
      const s = getComputedStyle(el)
      if (s.visibility === "hidden" && el !== root && el.style.visibility === "hidden") continue
      ctx.globalAlpha = Math.min(1, Math.max(0, opacityOf(el, root)))
      if (ctx.globalAlpha === 0) continue
      if (el.tagName === "IMG") {
        const img = imageOf((el as HTMLImageElement).src)
        if (!img) { out.complete = false; continue }
        if (!img.naturalWidth) continue
        // cover: the middle of the image fills the box
        const k = Math.max(r.width / img.naturalWidth, r.height / img.naturalHeight), sw = r.width / k, sh = r.height / k
        const contain = s.objectFit === "contain" || s.objectFit === "scale-down"
        if (contain) { const c = Math.min(r.width / img.naturalWidth, r.height / img.naturalHeight), iw = img.naturalWidth * c, ih = img.naturalHeight * c; ctx.drawImage(img, x + (r.width - iw) / 2, y + (r.height - ih) / 2, iw, ih) }
        else ctx.drawImage(img, (img.naturalWidth - sw) / 2, (img.naturalHeight - sh) / 2, sw, sh, x, y, r.width, r.height)
        continue
      }
      if (el.tagName.toLowerCase() === "svg") {
        const color = s.color
        // an icon is a small mark of its colour
        if (r.width <= 40 && isColor(color)) { ctx.globalAlpha *= 0.55; ctx.fillStyle = color; ctx.fillRect(x + r.width * 0.2, y + r.height * 0.2, r.width * 0.6, r.height * 0.6) }
        continue
      }
      if (el.dataset.t === "TEXT") {
        const inner = (el.firstElementChild as HTMLElement | null) ?? el
        const is = getComputedStyle(inner), text = el.textContent ?? ""
        if (text.trim() && isColor(is.color)) { ctx.fillStyle = is.color; drawText(ctx, text, is, x, y, r.width, r.height) }
        continue
      }
      const clipped = s.getPropertyValue("background-clip") === "text" || s.getPropertyValue("-webkit-background-clip") === "text"
      const fill = clipped ? null : s.backgroundImage !== "none" && /gradient/.test(s.backgroundImage) ? gradientOf(ctx, s.backgroundImage, x, y, r.width, r.height) : isColor(s.backgroundColor) ? s.backgroundColor : null
      const radius = Math.min(parseFloat(s.borderTopLeftRadius) || 0, r.width / 2, r.height / 2)
      if (fill) {
        ctx.fillStyle = fill
        if (radius > 3 && typeof ctx.roundRect === "function") { ctx.beginPath(); ctx.roundRect(x, y, r.width, r.height, radius); ctx.fill() } else ctx.fillRect(x, y, r.width, r.height)
      }
      const border = parseFloat(s.borderTopWidth) || 0
      if (border > 0 && s.borderTopStyle !== "none" && isColor(s.borderTopColor)) { ctx.strokeStyle = s.borderTopColor; ctx.lineWidth = Math.max(border, 1.5); ctx.strokeRect(x + border / 2, y + border / 2, r.width - border, r.height - border) }
    }
    if (ctx) { try { const url = canvas.toDataURL("image/webp", 0.85); if (url.length > 32) out.url = url } catch { /* an image of another origin: the sheet alone */ } }
    return out
  } finally {
    host.innerHTML = ""
  }
}

/** The opacity an element is seen with: its own and that of everything it is inside of. */
function opacityOf(el: HTMLElement, root: HTMLElement): number {
  let v = 1
  for (let e: HTMLElement | null = el; e; e = e === root ? null : e.parentElement) { const own = e.style.opacity; if (own) v *= Number(own) }
  return Number.isFinite(v) ? v : 1
}

export const FarBoard = memo(function FarBoard({ picture }: { picture: FarPicture }) {
  const sheet: CSSProperties = { position: "relative", overflow: "hidden", contain: "strict", width: picture.w, height: picture.h, borderRadius: picture.radius, backgroundColor: picture.background }
  return (
    <div style={sheet} data-testid="canvas-far">
      {picture.url ? <img src={picture.url} alt="" draggable={false} decoding="async" style={{ display: "block", width: "100%", height: "100%", maxWidth: "none" }} /> : null}
      {picture.marks.map((m) => <div key={m.id} data-id={m.id} style={{ position: "absolute", left: m.x, top: m.y, width: m.w, height: m.h }} />)}
    </div>
  )
})

/** Runs when the browser has a moment; the returned function takes it back. */
export function onIdle(run: () => void): () => void {
  if (typeof requestIdleCallback === "function") { const h = requestIdleCallback(() => run(), { timeout: 200 }); return () => cancelIdleCallback(h) }
  const h = window.setTimeout(run, 16)
  return () => window.clearTimeout(h)
}
