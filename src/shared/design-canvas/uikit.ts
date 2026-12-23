/**
 * The project's own UI kit: the page «UI-кит» of the canvas. An element is born there as a component, is looked at beside the rest of the
 * kit, and only then stands on a screen as an instance. Two questions the `canvas` tool asks before it lets nodes onto a screen:
 *   unseenComponents  which placed components nobody has looked at since they were last changed
 *   rawElements       which elements were drawn by hand on the screen instead of in the kit
 * Pure TypeScript.
 */
import type { Board, CanvasNode } from "./model"

export const UI_KIT_PAGE = "components"
const isComp = (n: CanvasNode): boolean => n.type === "COMPONENT" || n.type === "COMPONENT_SET"
/** A board of the project's kit: on the kit page, or an older board that holds components and is no screen. */
export const isUiKitBoard = (b: Board): boolean => b.header.page === UI_KIT_PAGE || (b.header.page !== "kit" && b.header.page !== "v1" && !b.header.screen && b.nodes.some(isComp))

export interface KitItem { id: string; name: string; w: number; h: number; /** An older board that holds several components: it stands after the single ones. */ sheet: boolean }
const KIT_GAP = 64
/** Room over an element for its name. */
const KIT_NAME = 56
/**
 * Where each element of the kit stands: on shelves, like with like («Кнопка главная» beside «Кнопка тихая»), small ones first, the older
 * sheets last. The files keep whatever place they were drawn at: they come from several pages and may lie on each other.
 */
export function arrangeKit(items: readonly KitItem[]): Map<string, { x: number; y: number }> {
  const kind = (i: KitItem): string => `${i.sheet ? 1 : 0}${i.name.trim().split(/[\s·:/]+/)[0]!.toLowerCase()}`
  const tall = new Map<string, number>()
  for (const i of items) tall.set(kind(i), Math.max(tall.get(kind(i)) ?? 0, i.h))
  const sorted = [...items].sort((a, b) => Number(a.sheet) - Number(b.sheet) || tall.get(kind(a))! - tall.get(kind(b))! || kind(a).localeCompare(kind(b)) || a.h - b.h || a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
  const cell = (i: KitItem): number => Math.max(i.w, 200)
  const area = items.reduce((sum, i) => sum + (cell(i) + KIT_GAP) * (i.h + KIT_GAP + KIT_NAME), 0)
  const width = Math.max(1440, Math.sqrt(area * 1.6), ...items.map(cell))
  const out = new Map<string, { x: number; y: number }>()
  let x = 0, y = 0, shelf = 0
  let sheets = false
  for (const i of sorted) {
    if (x > 0 && (x + cell(i) > width || i.sheet !== sheets)) { x = 0; y += shelf + KIT_GAP + KIT_NAME; shelf = 0 }
    sheets = i.sheet
    out.set(i.id, { x, y })
    x += cell(i) + KIT_GAP
    shelf = Math.max(shelf, i.h)
  }
  return out
}

const kidsMap = (nodes: readonly CanvasNode[]): Map<string, CanvasNode[]> => {
  const m = new Map<string, CanvasNode[]>()
  for (const n of nodes) if (n.p !== undefined) { const l = m.get(n.p); if (l) l.push(n); else m.set(n.p, [n]) }
  return m
}
const under = (kids: Map<string, CanvasNode[]>, n: CanvasNode): CanvasNode[] => { const out = [n]; for (let i = 0; i < out.length; i++) out.push(...(kids.get(out[i]!.id) ?? [])); return out }

/** Every component of a board with a hash of what it looks like: a change of one does not make the others unseen. */
export function componentRevs(board: Board, hash: (nodes: CanvasNode[]) => string): Record<string, string> {
  const kids = kidsMap(board.nodes)
  const out: Record<string, string> = {}
  for (const n of board.nodes) if (isComp(n)) {
    const sub = under(kids, n)
    // where it stands on the kit board is not how it looks
    out[n.id] = hash([{ ...sub[0]!, x: 0, y: 0, p: undefined } as CanvasNode, ...sub.slice(1)])
  }
  return out
}

/** The components placed by these nodes that were not looked at in both themes as they are now. */
export function unseenComponents(boards: readonly Board[], nodes: readonly CanvasNode[], builtin: (id: string) => boolean, hash: (nodes: CanvasNode[]) => string): Array<{ id: string; name: string; board: Board }> {
  const out = new Map<string, { id: string; name: string; board: Board }>()
  for (const n of nodes) {
    const id = n.type === "INSTANCE" ? n.componentId : undefined
    if (!id || builtin(id) || out.has(id)) continue
    const board = boards.find((b) => b.nodes.some((x) => x.id === id && isComp(x)))
    if (!board || board.header.page === "kit") continue
    const rev = componentRevs(board, hash)[id]
    const seen = board.header.qa?.comps
    if (seen?.light?.[id] === rev && seen?.dark?.[id] === rev) continue
    out.set(id, { id, name: board.nodes.find((x) => x.id === id)!.name, board })
  }
  return [...out.values()]
}

const PRESS = new Set(["button", "tab", "input", "switch", "checkbox", "radio", "chip"])
const painted = (n: CanvasNode): boolean => (n.fills ?? []).some((p) => p.visible !== false) || (n.strokes ?? []).some((p) => p.visible !== false)
const rounded = (n: CanvasNode): boolean => (n.cornerRadius ?? 0) > 0 || (n.rectangleCornerRadii ?? []).some((r) => r > 0)
/** Lettering of a poster: such a frame is a scene, not an element. */
const POSTER = 40

export interface RawElement { id: string; name: string; why: string }
/** Elements drawn by hand among `fresh`, the outermost ones: a control, a card, a row that repeats. Layout frames, headings and scenes are fine. */
export function rawElements(board: Board, fresh: readonly CanvasNode[]): RawElement[] {
  const kids = kidsMap(board.nodes)
  const isNew = new Set(fresh.map((n) => n.id))
  const root = board.nodes[0]
  const out: RawElement[] = []
  const shape = (n: CanvasNode): string => `${n.type}${n.layoutMode ?? ""}(${(kids.get(n.id) ?? []).map(shape).join(",")})`
  const visit = (n: CanvasNode): void => {
    if (n.visible === false || n.type === "INSTANCE") return
    if (n !== root && isNew.has(n.id)) {
      const sub = under(kids, n)
      const texts = sub.filter((x) => x.type === "TEXT")
      if (n.gora?.role && PRESS.has(n.gora.role)) { out.push({ id: n.id, name: n.name, why: `a ${n.gora.role}` }); return }
      const own = !sub.some((x) => x.type === "INSTANCE")
      const poster = texts.some((x) => (x.style?.fontSize ?? 0) >= POSTER)
      if (own && !poster && n.type === "FRAME" && texts.length > 0 && painted(n) && rounded(n)) { out.push({ id: n.id, name: n.name, why: "a card" }); return }
    }
    const list = kids.get(n.id) ?? []
    const groups = new Map<string, CanvasNode[]>()
    for (const k of list) {
      if (!isNew.has(k.id) || k.type === "TEXT" || k.type === "INSTANCE") continue
      const sub = under(kids, k)
      if (sub.length < 3 || sub.some((x) => x.type === "INSTANCE") || !sub.some((x) => x.type === "TEXT")) continue
      const s = shape(k)
      const l = groups.get(s); if (l) l.push(k); else groups.set(s, [k])
    }
    const repeated = new Set<string>()
    for (const l of groups.values()) if (l.length >= 3) { out.push({ id: l[0]!.id, name: l[0]!.name, why: `${l.length} of the same in a row` }); for (const k of l) repeated.add(k.id) }
    for (const k of list) if (!repeated.has(k.id)) visit(k)
  }
  if (root) visit(root)
  return out
}
