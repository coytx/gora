/**
 * One board as a page for the browser, for `design.canvasView` and `design.canvasShot`: built by `gora-core` when the switch is
 * on (it holds the document and the fonts), else here.
 */
import type { Board } from "../../../shared/design-canvas/model"
import { NativeError, nativeModeFor } from "../native"
import { noteFallback } from "../native/health"
import { canvasCore } from "./canvas-core"
import { mediaOfBoards, readCanvasShared } from "./canvas-store"
import { boardPage, type BoardPage } from "./canvas-tool-render"
import { projectFonts } from "./figma-fonts"

export interface ViewedBoard { w: number | undefined; h: number | undefined; page: () => Promise<BoardPage> }
/** `rev` names what is drawn (a key of kept pictures); `board` is null when there is no such board. */
export interface BoardSource { rev: string; board: () => Promise<ViewedBoard | null> }

interface Seen { rootId: string; w: number | null; h: number | null; hug: boolean }

/** `all`: the pictures of every board go into the page, not only of this one and of the boards its instances come from. */
export async function boardSource(root: string, id: string, theme: "light" | "dark", all = false): Promise<BoardSource> {
  if (nativeModeFor("canvas", "canvas.viewPage") === "on") {
    try {
      const { value } = await canvasCore<{ rev: string }>("canvas.revision", { root })
      return { rev: value.rev, board: () => fromCore(root, id, theme, all) }
    } catch (error) {
      if (!(error instanceof NativeError)) throw error
      noteFallback("canvas")
    }
  }
  return here(root, id, theme, all)
}

async function fromCore(root: string, id: string, theme: "light" | "dark", all: boolean): Promise<ViewedBoard | null> {
  const ask = (probe: boolean) => canvasCore<Seen>("canvas.viewPage", { root, id, theme, all, probe })
  try {
    const { value } = await ask(true)
    return {
      w: value.w ?? undefined, h: value.h ?? undefined,
      page: async () => {
        try {
          const { value: seen, body } = await ask(false)
          return { html: body.toString("utf8"), rootId: seen.rootId, width: Math.max(1, Math.round(seen.w ?? 1)), h: seen.h ?? undefined, hugV: seen.hug }
        } catch (error) {
          // the process may have ended between the two asks
          if (!(error instanceof NativeError) || error.code === "RENDER") throw error
          noteFallback("canvas")
          const own = await (await here(root, id, theme, all)).board()
          if (!own) throw error
          return own.page()
        }
      },
    }
  } catch (error) {
    if (!(error instanceof NativeError)) throw error
    if (error.code === "NOT_FOUND") return null
    if (error.code === "RENDER") throw new Error(error.message)
    noteFallback("canvas")
    return (await here(root, id, theme, all)).board()
  }
}

async function here(root: string, id: string, theme: "light" | "dark", all: boolean): Promise<BoardSource> {
  const { rev, loaded } = await readCanvasShared(root)
  return {
    rev,
    board: async () => {
      const board = loaded.doc.boards.find((b) => b.header.id === id)
      if (!board) return null
      const top = board.nodes[0]
      return {
        w: top?.w, h: top?.h,
        page: async () => {
          // the images of this board and of the boards its instances come from, not of the whole canvas
          const shown: Board[] = all ? loaded.doc.boards : [board, ...loaded.doc.boards.filter((b) => b !== board && b.nodes.some((n) => n.type === "COMPONENT" || n.type === "COMPONENT_SET"))]
          const media = await mediaOfBoards(root, shown)
          const pf = await projectFonts(root)
          return boardPage(board, { theme, doc: loaded.doc, media: (src: string) => media[src], fonts: pf.families, extraFontCss: pf.css })
        },
      }
    },
  }
}
