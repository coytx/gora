/**
 * The server PNG of a board: the SAME `boardDocumentHtml` tree the editor's React comes from, with the embedded presentation font,
 * taken by the headless Chromium of the screenshot tool (no network: only data: resources load). One board, its own size, scale 1.
 * `measureBoard` takes the real boxes of every node from that page (what the browser laid out), for the fidelity checks.
 */
import { captureDetailed, findBrowser, type BrowserInstall } from "../chat-files/screenshot-tool"
import { canvasFontCss } from "../presentations/fonts"
import type { Board } from "../../../shared/design-canvas/model"
import { boardDocumentHtml, type RenderOptions } from "../../../shared/design-canvas/render"

export interface MeasuredBoard { png: Buffer; boxes: Record<string, { x: number; y: number; w: number; h: number }>; blocked: string[]; scriptRan: boolean }

const MEASURE = `(() => { const root = document.querySelector('[data-board]'); const o = root.getBoundingClientRect(); const boxes = {}; root.querySelectorAll('[data-id]').forEach((e) => { const r = e.getBoundingClientRect(); boxes[e.dataset.id] = [r.left - o.left, r.top - o.top, r.width, r.height] }); boxes[root.dataset.id] = [0, 0, o.width, o.height]; return { boxes, ran: typeof window.__gora_ran !== 'undefined' } })()`

/** The boxes (browser layout) and the PNG of a board, and what the page tried to load from the net (always empty). */
export async function measureBoard(board: Board, options: RenderOptions & { extraFontCss?: string } = {}, browser: BrowserInstall | null = findBrowser()): Promise<MeasuredBoard> {
  if (!browser) throw new Error("no headless browser is installed on this machine")
  const { extraFontCss, ...renderOptions } = options
  const html = boardDocumentHtml(board, { ...renderOptions, fontCss: canvasFontCss() + (extraFontCss ?? "") })
  const root = board.nodes[0]!
  return measureHtml(html, { width: Math.max(1, Math.round(root.w ?? 1)), height: Math.max(1, Math.round(root.h ?? 1)) }, browser)
}

/** [`measureBoard`] of a page that is already built. */
export async function measureHtml(html: string, size: { width: number; height: number }, browser: BrowserInstall | null = findBrowser()): Promise<MeasuredBoard> {
  const { png, evaluated, blocked } = await captureBoard(html, size, browser)
  const raw = evaluated as { boxes: Record<string, number[]>; ran: boolean }
  const boxes: MeasuredBoard["boxes"] = {}
  for (const [id, b] of Object.entries(raw.boxes)) boxes[id] = { x: b[0]!, y: b[1]!, w: b[2]!, h: b[3]! }
  return { png, boxes, blocked, scriptRan: raw.ran }
}

/** The page photographed with what its layout script found: nothing but `data:` loads. */
export async function captureBoard(html: string, size: { width: number; height: number }, browser: BrowserInstall | null = findBrowser()): Promise<{ png: Buffer; evaluated: unknown; blocked: string[] }> {
  if (!browser) throw new Error("no headless browser is installed on this machine")
  const blocked: string[] = []
  const { png, evaluated } = await captureDetailed({
    target: { kind: "html", html },
    ...size,
    fullPage: false,
    allowFile: () => false,
    isAllowedUrlHost: async () => false,
    timeoutMs: 60_000,
    evaluate: MEASURE,
    onBlocked: (u) => blocked.push(u),
  }, browser)
  return { png, evaluated, blocked }
}

export async function renderBoardPng(board: Board, options: RenderOptions & { extraFontCss?: string } = {}, browser: BrowserInstall | null = findBrowser()): Promise<Buffer> {
  return (await measureBoard(board, options, browser)).png
}
