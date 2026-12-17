/**
 * The browser side of the `canvas` tool: lay a board out in headless Chromium and take its measurements (boxes of every node, the
 * glyph size of every text) and its picture, with optional numbered marks on the nodes so an agent can say "mark 7" and a model
 * without eyes can read a map. The same page the editor draws (`boardDocumentHtml`), no network.
 */
import { captureDetailed, findBrowser, type BrowserInstall } from "../chat-files/screenshot-tool"
import { canvasFontCss } from "../presentations/fonts"
import type { Box } from "../../../shared/design-canvas/geometry"
import type { Board, CanvasNode } from "../../../shared/design-canvas/model"
import { boardDocumentHtml, type RenderOptions } from "../../../shared/design-canvas/render"
import type { TextMetric } from "../../../shared/design-canvas/check"

const MEASURE = `(() => { const root = document.querySelector('[data-board]'); const o = root.getBoundingClientRect(); const boxes = {}; const text = {};
root.querySelectorAll('[data-id]').forEach((e) => { const r = e.getBoundingClientRect(); boxes[e.dataset.id] = [r.left - o.left, r.top - o.top, r.width, r.height];
const t = e.querySelector(':scope > [data-text]'); if (t) text[e.dataset.id] = [t.scrollWidth, t.scrollHeight, e.clientWidth, e.clientHeight] });
boxes[root.dataset.id] = [0, 0, o.width, o.height]; return { boxes, text } })()`

/** What the browser side takes besides the render options: the pixel ratio of the picture (the boxes stay in CSS pixels). */
export type MeasureOptions = RenderOptions & { scale?: number; /** @font-face of the project's downloaded fonts (`projectFonts`), added to the page next to Geist; their families go in `fonts`. */ extraFontCss?: string }

export interface BoardMeasure { png: Buffer; boxes: Record<string, Box>; text: Record<string, TextMetric>; width: number; height: number }

const MAX_H = 6000

/** Boards whose height hugs the content are laid out tall first, then taken again at their real height. */
export async function measureBoardFull(board: Board, options: MeasureOptions = {}, browser: BrowserInstall | null = findBrowser()): Promise<BoardMeasure> {
  if (!browser) throw new Error("no headless browser is installed on this machine")
  const { scale, extraFontCss, ...renderOptions } = options
  const html = boardDocumentHtml(board, { ...renderOptions, fontCss: canvasFontCss() + (extraFontCss ?? "") })
  const root = board.nodes[0]!
  const width = Math.max(1, Math.round(root.w ?? 1))
  const hugV = root.layoutSizingVertical === "HUG" || !(root.h && root.h > 0)
  const take = async (height: number) => {
    const { png, evaluated } = await captureDetailed({ target: { kind: "html", html }, width, height, fullPage: false, allowFile: () => false, isAllowedUrlHost: async () => false, timeoutMs: 60_000, evaluate: MEASURE, ...(scale && scale > 1 ? { scale } : {}) }, browser)
    const raw = evaluated as { boxes: Record<string, number[]>; text: Record<string, number[]> }
    const boxes: Record<string, Box> = {}
    for (const [id, b] of Object.entries(raw.boxes)) boxes[id] = { x: b[0]!, y: b[1]!, w: b[2]!, h: b[3]! }
    const text: Record<string, TextMetric> = {}
    for (const [id, t] of Object.entries(raw.text)) text[id] = { sw: t[0]!, sh: t[1]!, cw: t[2]!, ch: t[3]! }
    return { png, boxes, text }
  }
  let m = await take(hugV ? MAX_H : Math.max(1, Math.round(root.h ?? 1)))
  let height = Math.round(m.boxes[root.id]?.h ?? root.h ?? 1)
  if (hugV) { height = Math.max(1, Math.min(MAX_H, height)); m = await take(height) }
  return { ...m, width, height }
}

const isLeafy = (n: CanvasNode): boolean => n.type === "TEXT" || n.type === "INSTANCE" || !!n.gora?.role || !!n.gora?.icon || (n.interactions?.length ?? 0) > 0 || (n.fills ?? []).some((f) => f.type === "IMAGE")

/** The nodes that get a mark: things with text, a role, a link, an icon or a picture, in drawing order, at most `cap`. A child of a pressable node is part of it. */
export function markable(board: Board, boxes: Record<string, Box>, cap = 40): CanvasNode[] {
  const byId = new Map(board.nodes.map((n) => [n.id, n] as const))
  const hidden = (n: CanvasNode): boolean => { for (let c: CanvasNode | undefined = n; c; c = c.p !== undefined ? byId.get(c.p) : undefined) if (c.visible === false) return true; return false }
  const inPressable = (n: CanvasNode): boolean => { for (let c = n.p !== undefined ? byId.get(n.p) : undefined; c; c = c.p !== undefined ? byId.get(c.p) : undefined) if (c.gora?.role === "button" || c.gora?.role === "link" || c.gora?.role === "tab") return true; return false }
  return board.nodes.filter((n, i) => i > 0 && isLeafy(n) && !!boxes[n.id] && !hidden(n) && !inPressable(n)).slice(0, cap)
}

/** A copy of the board with numbered badges at the top-left corner of the marked nodes. */
export function withMarks(board: Board, marks: ReadonlyArray<{ n: number; box: Box }>): Board {
  const root = board.nodes[0]!
  const extra: CanvasNode[] = []
  for (const { n, box } of marks) {
    // beside the box (to its left), else above it, so the label stays readable
    let x = box.x - 22, y = box.y + Math.max(0, Math.min(box.h - 20, (box.h - 20) / 2))
    if (x < 1) { x = box.x; y = box.y - 22 }
    if (y < 1) { x = Math.max(1, box.x + box.w + 2); y = Math.max(1, box.y) }
    x = Math.max(1, Math.min((root.w ?? 390) - 21, x))
    extra.push({ id: `mk${n}`, type: "ELLIPSE", name: `mark ${n}`, p: root.id, x, y, w: 20, h: 20, layoutPositioning: "ABSOLUTE", fills: [{ type: "SOLID", color: "#e5484d" }], strokes: [{ type: "SOLID", color: "#ffffff" }], strokeWeight: 1.5 } as CanvasNode)
    extra.push({ id: `mt${n}`, type: "TEXT", name: `mark ${n}`, p: root.id, x, y: y + 3, w: 20, h: 14, layoutPositioning: "ABSOLUTE", characters: String(n), style: { fontFamily: "PT Sans", fontWeight: 700, fontSize: 11, textAlignHorizontal: "CENTER", textAutoResize: "NONE" }, fills: [{ type: "SOLID", color: "#ffffff" }] } as CanvasNode)
  }
  return { ...board, nodes: [...board.nodes, ...extra] }
}

const escHtml = (s: string): string => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!)
export interface SheetItem { png: Buffer; width: number; height: number; label: string }

/** All the boards of a page side by side in one picture (a contact sheet): a few columns, the name under each, boards scaled to one cell width. */
export async function contactSheetPng(items: readonly SheetItem[], theme: "light" | "dark", browser: BrowserInstall | null = findBrowser()): Promise<{ png: Buffer; width: number; height: number }> {
  if (!browser) throw new Error("no headless browser is installed on this machine")
  const cols = Math.min(items.length, items.length <= 3 ? 3 : 6)
  const cell = items.length <= 3 ? 260 : 195
  const gap = 12, label = 22, pad = 16
  const scaled = items.map((i) => Math.round((i.height * cell) / Math.max(1, i.width)))
  const rows = Math.ceil(items.length / cols)
  let height = pad * 2
  for (let r = 0; r < rows; r++) height += Math.max(...scaled.slice(r * cols, r * cols + cols)) + label + gap
  const width = pad * 2 + cols * cell + (cols - 1) * gap
  const dark = theme === "dark"
  const cells = items.map((i, k) => `<div style="width:${cell}px"><img src="data:image/png;base64,${i.png.toString("base64")}" style="display:block;width:${cell}px;height:${scaled[k]}px;border-radius:6px;outline:1px solid ${dark ? "#3a3d45" : "#d4d7de"}"><div style="height:${label}px;line-height:${label}px;font:600 11px 'PT Sans',sans-serif;color:${dark ? "#c8ccd4" : "#3a3f4b"};white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escHtml(i.label)}</div></div>`).join("")
  const html = `<!doctype html><meta charset="utf-8"><body style="margin:0;background:${dark ? "#0b0c0e" : "#eceef2"}"><div style="padding:${pad}px;display:grid;grid-template-columns:repeat(${cols},${cell}px);gap:${gap}px;align-items:start">${cells}</div>`
  const { png } = await captureDetailed({ target: { kind: "html", html }, width, height, fullPage: false, allowFile: () => false, isAllowedUrlHost: async () => false, timeoutMs: 60_000 }, browser)
  return { png, width, height }
}
