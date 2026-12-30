/**
 * Picking a direction: its picture becomes a board of the canvas (a FRAME of the device's width with the picture filling it) on
 * the «Экраны» page, and the generation remembers which board it became. The picture is the canvas image the editor already knows
 * (`media/<hash>.png`); the HTML stays in `refs/` and is named in the board's `gora.data`, so the next screen is built on it.
 */
import { CANVAS_DIR, CANVAS_LIMITS, serializeIndex } from "../../../../shared/design-canvas/format"
import type { Board, CanvasIndex, CanvasNode } from "../../../../shared/design-canvas/model"
import { DESIGN_DEVICES } from "../../../../shared/plugin-ext"
import { canvasCore, canvasWrite } from "../canvas-core"
import { readCanvas, writeCanvasMedia, writeParsedBoard } from "../canvas-store"
import { DesignStoreError, withDesignLock, writeDesignAtomic } from "../store"
import { pngSize } from "./snapshot"
import { readShot, readMeta, updateMeta } from "./store"

// i18n-ignore: canvas data (the name of the page, as the canvas tool writes it)
const PAGE_SCREENS = { id: "screens", name: "Экраны", dir: "screens" }
const SCREEN_RE = /^screen:[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9.-]*$/

type PickOptions = { name?: string; screen?: string; pluginName?: string }

/** One step: it reads the canvas, places the board beside the others and writes, so nothing may be written in between. */
export const pickDirection = (root: string, genId: string, index: number, options: PickOptions): Promise<{ boardId: string }> =>
  withDesignLock(root, () => pickLocked(root, genId, index, options))

async function pickLocked(root: string, genId: string, index: number, options: PickOptions): Promise<{ boardId: string }> {
  const meta = await readMeta(root, genId)
  if (!meta) throw new DesignStoreError("INVALID", "no such generation")
  const direction = meta.directions.find((item) => item.index === index)
  if (!direction || direction.state !== "ready") throw new DesignStoreError("INVALID", "this direction is not ready")
  if (options.screen !== undefined && !SCREEN_RE.test(options.screen)) throw new DesignStoreError("INVALID", "a screen is screen:<app>/<slug>")
  const png = await readShot(root, genId, index, "shot")
  if (!png) throw new DesignStoreError("INVALID", "this direction has no picture")
  const size = pngSize(png)
  const device = DESIGN_DEVICES[meta.device]
  const w = device.w
  // The picture is as tall as the page was drawn; the board keeps its proportions.
  const h = size && size.w > 0 ? Math.max(1, Math.min(4000, Math.round((w * size.h) / size.w))) : device.h
  const ref = await writeCanvasMedia(root, png, "png")
  const boardId = `p:${genId}:${index}`
  const loaded = await readCanvas(root)
  const pageExists = loaded.doc.index.pages.some((page) => page.id === PAGE_SCREENS.id)
  if (!pageExists) {
    const index2: CanvasIndex = { ...loaded.doc.index, pages: [...loaded.doc.index.pages, PAGE_SCREENS] }
    const rel = `${CANVAS_DIR}/index.json`, text = serializeIndex(index2)
    await canvasWrite("canvas.writeDesignFile", async () => { await canvasCore("canvas.writeDesignFile", { root, rel, maxBytes: CANVAS_LIMITS.metaBytes }, { body: Buffer.from(text) }) },
      () => withDesignLock(root, () => writeDesignAtomic(root, rel, text, CANVAS_LIMITS.metaBytes)))
  }
  const dir = (loaded.doc.index.pages.find((page) => page.id === PAGE_SCREENS.id) ?? PAGE_SCREENS).dir
  // To the right of the boards that are there (the same board picked again keeps its place).
  const others = loaded.doc.boards.filter((board) => board.header.page === PAGE_SCREENS.id && board.header.id !== boardId)
  const same = loaded.doc.boards.find((board) => board.header.id === boardId)
  const x = same ? same.header.x : others.reduce((right, board) => Math.max(right, board.header.x + (board.nodes[0]?.w ?? 0)), -80) + 80
  const y = same ? same.header.y : 0
  // Node ids are unique across the whole canvas (the editor looks nodes up by id over every board), so they carry the generation.
  const frameId = `f-${genId}-${index}`
  const frame: CanvasNode = {
    id: frameId, type: "FRAME", name: options.name?.trim() || meta.brief.replace(/\s+/g, " ").slice(0, 60), x: 0, y: 0, w, h, clipsContent: true,
    gora: { data: { plugin: meta.plugin, genId, direction: index, ref: `refs/${genId}/${index}` } },
  }
  // i18n-ignore: canvas data (a layer name: a flat picture, not editable layers)
  const image: CanvasNode = { id: `s-${genId}-${index}`, type: "RECTANGLE", name: "Снимок", p: frameId, x: 0, y: 0, w, h, fills: [{ type: "IMAGE", imageRef: ref, scaleMode: "FILL" }] }
  const board: Board = {
    header: { id: boardId, name: frame.name, page: PAGE_SCREENS.id, x, y, dev: meta.device, status: "draft", ...(options.screen ? { screen: options.screen } : {}) },
    nodes: [frame, image],
  }
  await writeParsedBoard(root, dir, board)
  await updateMeta(root, genId, (m) => { m.pickedBoardId = boardId; m.pickedIndex = index })
  return { boardId }
}
