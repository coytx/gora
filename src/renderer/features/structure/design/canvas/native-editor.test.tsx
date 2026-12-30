// @vitest-environment jsdom
/** A drag, an Alt drag and the keys in the editor, with the switch on and in shadow: what is saved is what the TypeScript saves. */
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { fixtureMedia, loadFixtures } from "../../../../../shared/design-canvas/__tests__/fixtures"
import type { Board, CanvasNode } from "../../../../../shared/design-canvas/model"
import { isIdentity, linOf } from "../../../../../shared/design-canvas/transform"
import { loadNative } from "../../../../lib/native-core/load"
import { NATIVE_MODE_KEY, type NativeMode } from "../../../../lib/native-core/mode"
import { firstDifference, nativeStats, resetNativeStats } from "../../../../lib/native-core/report"
import { CanvasEditorView, type CanvasEditorViewProps } from "./canvas-editor-view"
import { asSaved, withoutNewIds } from "./native-boards"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const fx = loadFixtures()
const first = fx.board("1:1")
const nodes = new Map(fx.doc.boards.flatMap((b) => b.nodes.map((n) => [n.id, n] as const)))
/** A plain child of the first board with a box of its own. */
const target = first.nodes.find((n) => n.p === "1:1" && n.x !== undefined && n.w !== undefined && isIdentity(linOf(n)) && !n.locked && n.visible !== false) as CanvasNode

beforeAll(async () => { await loadNative() })

let root: Root
let host: HTMLDivElement
beforeEach(() => {
  host = document.body.appendChild(document.createElement("div"))
  root = createRoot(host)
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} })
  Object.assign(HTMLElement.prototype, { setPointerCapture: () => {}, hasPointerCapture: () => false })
  // the browser lays out in the app: here every node sits where the file says
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const n = nodes.get((this as HTMLElement).dataset?.id ?? "")
    const r = n && !(this as HTMLElement).dataset.board ? { left: n.x ?? 0, top: n.y ?? 0, width: n.w ?? 10, height: n.h ?? 10 } : { left: 0, top: 0, width: 1000, height: 800 }
    return { ...r, x: r.left, y: r.top, right: r.left + r.width, bottom: r.top + r.height, toJSON: () => ({}) } as DOMRect
  })
  vi.spyOn(console, "debug").mockImplementation(() => {})
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  localStorage.clear()
  resetNativeStats()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function drag(mode: NativeMode, keys: { altKey?: boolean; shiftKey?: boolean } = {}): Board {
  localStorage.setItem(NATIVE_MODE_KEY, mode)
  const onEdit = vi.fn()
  const props: CanvasEditorViewProps = {
    doc: fx.doc, media: { "media/fixture-wide.png": fixtureMedia("media/fixture-wide.png")! }, fontCss: "", readOnly: false, dirty: new Set(), v1: new Set(),
    onEdit, onUndo: vi.fn(), onRedo: vi.fn(), canUndo: false, canRedo: false, onSave: vi.fn(), theme: "light", onTheme: vi.fn(), initialView: { x: 0, y: 0, zoom: 1 },
  }
  act(() => root.render(<CanvasEditorView key={`${mode}${JSON.stringify(keys)}`} {...props} />))
  const el = host.querySelector<HTMLElement>(`[data-board-wrap="1:1"] [data-id="${target.id}"]`)!
  const fire = (type: string, at: number) => act(() => { el.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0, clientX: 100 + at, clientY: 100 + at / 2, ...keys })) })
  fire("pointerdown", 0)
  for (const at of [10, 23, 47]) fire("pointermove", at)
  fire("pointerup", 47)
  expect(onEdit).toHaveBeenCalledTimes(1)
  return onEdit.mock.calls[0]![1] as Board
}

describe("the editor with the module", () => {
  it.each([["move", {}], ["Shift", { shiftKey: true }], ["Alt", { altKey: true }]] as const)("%s drag saves what the TypeScript saves", (_name, keys) => {
    const plain = drag("off", keys)
    expect(firstDifference(asSaved(first), asSaved(plain))).not.toBeNull()
    const on = drag("on", keys)
    expect(firstDifference(asSaved(withoutNewIds(first, plain)), asSaved(withoutNewIds(first, on)))).toBeNull()
  })

  it("shadow: every move and drawing of a drag is the same in the module", () => {
    drag("shadow")
    expect(nativeStats().get("dragMove")).toMatchObject({ runs: 3, differs: 0, failures: 0 })
    expect(nativeStats().get("render")).toMatchObject({ differs: 0, failures: 0 })
    resetNativeStats()
    drag("shadow", { altKey: true })
    expect(nativeStats().get("duplicateNodes")).toMatchObject({ runs: 1, differs: 0, failures: 0 })
    expect(nativeStats().get("dragMove")).toMatchObject({ runs: 3, differs: 0, failures: 0 })
  })
})
