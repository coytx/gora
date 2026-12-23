/**
 * How much a screen asks of the person who looks at it: the rules that count what an art director sees at once and a neat layout hides.
 *   menu-load   a side menu of more than 10 places, a row of more than 7 tabs
 *   filter-load three or more rows of tabs, chips and segments over one list
 *   flat-scale  a tall page where nothing is really large: no place to start looking
 * They read the resolved tree, so a menu that is a component counts too. Pure TypeScript.
 */
import type { Issue } from "./check"
import type { Box } from "./geometry"
import { isPressable } from "./lint"
import type { Board, CanvasDocument, CanvasNode } from "./model"
import { resolveBoard, type ResolvedTree } from "./render"

export const MAX_MENU = 10
export const MAX_TABS = 7
const WIDE = 900

const shown = (t: ResolvedTree): boolean => t.n.visible !== false
const isRow = (n: CanvasNode): boolean => n.layoutMode === "HORIZONTAL"
/** The texts under a node (at most a few: only their number and length matter). */
function textsOf(t: ResolvedTree, out: string[] = []): string[] {
  if (!shown(t) || out.length > 4) return out
  if (t.n.type === "TEXT") out.push((t.n.characters ?? "").trim())
  for (const k of t.kids) textsOf(k, out)
  return out
}
const COUNT = /^(?:[+\d][\d\s.,+]*[%kкmм]?|live|new|beta|новое?)$/i // i18n-ignore: a match on drawn text
/** One short label, with at most a counter or a mark beside it. */
function isLabel(t: ResolvedTree, max: number): boolean {
  if (!shown(t) || (t.n.h ?? 0) > 56) return false
  const words = textsOf(t).filter((x) => x !== "")
  const names = words.filter((x) => !COUNT.test(x))
  return names.length === 1 && words.length <= 2 && names[0]!.length <= max && !names[0]!.includes("\n")
}

/** A row of short labels one of which can be pressed (or which is a kit element of choice): tabs, chips, a segment. */
function choiceRow(t: ResolvedTree): number {
  if (!isRow(t.n) || !shown(t)) return 0
  const kids = t.kids.filter(shown)
  const labels = kids.filter((k) => isLabel(k, 22))
  if (labels.length < 3 || labels.length < kids.length - 1) return 0
  const named = /tab|chip|segment|filter|вклад|фильтр|переключ/i.test(t.n.name) // i18n-ignore: a match on layer names
  return named || labels.some((k) => isPressable(k.n) || /tab|chip|segment/i.test(k.n.name)) ? labels.length : 0
}

export function loadIssues(input: { board: Board; doc?: Pick<CanvasDocument, "boards" | "variables">; boxes?: Record<string, Box> }): Issue[] {
  const { board, doc, boxes } = input
  const root = board.nodes[0]
  if (!root || root.type === "COMPONENT" || root.type === "COMPONENT_SET") return []
  let tree: ResolvedTree
  try { tree = resolveBoard(board, { ...(doc ? { doc } : {}) }) } catch { return [] }
  const out: Issue[] = []
  const add = (rule: Issue["rule"], severity: Issue["severity"], n: CanvasNode, message: string): void => { out.push({ rule, severity, id: n.id, name: n.name, message }) }
  const W = root.w ?? 390
  const H = boxes?.[root.id]?.h ?? root.h ?? 844

  // a narrow column of short labels is a menu
  const items = (t: ResolvedTree): number => (isLabel(t, 26) && (t.n.type === "INSTANCE" || isRow(t.n) || isPressable(t.n)) ? 1 : shown(t) ? t.kids.reduce((s, k) => s + items(k), 0) : 0)
  const rows: Array<{ n: CanvasNode; count: number; y?: number; x?: number; w?: number }> = []
  const walk = (t: ResolvedTree, inMenu: boolean): void => {
    if (!shown(t)) return
    const w = boxes?.[t.n.id]?.w ?? t.n.w ?? 0
    let menu = inMenu
    if (!inMenu && W >= WIDE && t.n !== root && t.n.layoutMode === "VERTICAL" && w > 0 && w <= 320) {
      const count = items(t)
      if (count > MAX_MENU) {
        menu = true
        add("menu-load", "error", t.n, `a menu of ${count} places: nobody reads it, and it says the product has no main thing. Keep the 5 a person comes for; the rest goes inside them, behind one «more» or into the search (see places of the plan)`)
      }
    }
    const count = menu ? 0 : choiceRow(t)
    if (count) {
      const b = boxes?.[t.n.id]
      rows.push({ n: t.n, count, ...(b ? { y: b.y, x: b.x, w: b.w } : {}) })
      if (count > MAX_TABS) add("menu-load", "error", t.n, `${count} tabs in one row: ${MAX_TABS} is the most, 3-5 is good. Keep what most people press, put the rest behind one «more»`)
      return
    }
    for (const k of t.kids) walk(k, menu)
  }
  walk(tree, false)

  // three of them one over the other: the person has to set up a list before reading it
  const placed = rows.filter((r) => r.y !== undefined).sort((a, b) => a.y! - b.y!)
  for (let i = 0; i < placed.length; i++) {
    const first = placed[i]!
    const near = placed.filter((r) => r.y! >= first.y! && r.y! - first.y! <= 220 && r.x! < first.x! + first.w! && r.x! + r.w! > first.x!)
    const levels = near.filter((r, j) => j === 0 || r.y! - near[j - 1]!.y! > 12)
    if (levels.length >= 3) {
      add("filter-load", "error", first.n, `${levels.length} rows of tabs and filters over one list (${levels.map((r) => r.n.id).join(" ")}): keep one row, put the others behind one filter button`)
      break
    }
  }

  // nothing large on a tall page
  if (W >= WIDE && H >= 1800) {
    let largest = 0
    const sizes = new Map<number, number>()
    const scan = (t: ResolvedTree): void => {
      if (!shown(t)) return
      if (t.n.type === "TEXT") { const f = t.n.style?.fontSize ?? 16; largest = Math.max(largest, f); sizes.set(f, (sizes.get(f) ?? 0) + (t.n.characters ?? "").length) }
      for (const k of t.kids) scan(k)
    }
    scan(tree)
    const body = [...sizes.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 16
    if (largest > 0 && largest < body * 4) add("flat-scale", "warn", root, `the largest type is ${largest}px over a body of ${body}px on a page ${Math.round(H)}px high: everything speaks at one volume. On a page that has to win somebody the first screen has one thing 6-10 times the body`)
  }
  return out
}
