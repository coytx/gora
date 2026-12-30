/**
 * The drawings of the boards, each built again only for a change it can show.
 *
 * A board takes from the boards of the components it uses, not from the whole canvas, so its drawing is kept until its own nodes, those
 * boards, the variables, the fonts or one of its images change. An agent drawing one element of the UI kit used to throw away the
 * drawings of every screen in sight: a freeze of a third of a second for each of its steps.
 *
 * And a new drawing shares with the old one every part that came out the same (`shareTree`), so React touches only what changed.
 */
import type { Board, CanvasDocument, CanvasNode } from "../../../../../shared/design-canvas/model"
import { renderBoard, type RenderOptions, type RNode } from "../../../../../shared/design-canvas/render"
import type { CanvasTheme } from "../../../../../shared/design-canvas/tokens"
import { timed } from "../../../../lib/native-core/report"
import type { NativeBoards } from "./native-boards"

const same = (a: Record<string, string> | undefined, b: Record<string, string> | undefined): boolean => {
  if (a === b) return true
  if (!a || !b) return false
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every((k) => a[k] === b[k])
}

/** `next`, with every subtree that equals the one at the same place in `prev` replaced by it; `prev` itself when all of it does. */
export function shareTree(prev: RNode | undefined, next: RNode): RNode {
  if (!prev) return next
  const before = prev.children, now = next.children
  let children = now
  let equal = (before?.length ?? 0) === (now?.length ?? 0)
  if (now?.length && before?.length) {
    children = now.map((c, i) => {
      const old = before[i]
      const kept = typeof c === "string" || old === undefined || typeof old === "string" ? c : shareTree(old, c)
      if (kept !== old) equal = false
      return kept
    })
  }
  return equal && prev.tag === next.tag && prev.html === next.html && same(prev.attrs, next.attrs) && same(prev.style, next.style) ? prev : { ...next, children }
}

const wanted = new WeakMap<readonly CanvasNode[], string[]>()
/** The components these nodes are copies of. */
function componentsUsed(nodes: readonly CanvasNode[]): string[] {
  let ids = wanted.get(nodes)
  if (!ids) {
    const found = new Set<string>()
    for (const n of nodes) {
      if (n.componentId) found.add(n.componentId)
      for (const o of Object.values(n.overrides ?? {})) { const id = (o as { componentId?: unknown } | null)?.componentId; if (typeof id === "string") found.add(id) }
    }
    ids = [...found]
    wanted.set(nodes, ids)
  }
  return ids
}

export interface DrawInputs {
  boards: readonly Board[]
  variables: CanvasDocument["variables"]
  theme: CanvasTheme
  media: Readonly<Record<string, string>>
  fonts?: readonly string[]
}

interface Kept {
  nodes: readonly CanvasNode[]
  sources: Array<readonly CanvasNode[]>
  variables: unknown
  theme: CanvasTheme
  fonts: readonly string[] | undefined
  options: RenderOptions
  /** The images the drawing asked for, with what it got. */
  used: Map<string, string | undefined>
  tree: RNode | null
}
const MAX_KEPT = 140

export class TreeCache {
  private kept = new Map<string, Kept>()
  private index: { boards: readonly Board[]; owner: Map<string, Board> } | null = null
  private media: Readonly<Record<string, string>> = {}

  /** `native`: the Rust module behind the switch; without one, or while it cannot answer, the drawing is made here. */
  constructor(private native: NativeBoards | null = null) {}

  private ownerOf(boards: readonly Board[]): Map<string, Board> {
    if (this.index?.boards !== boards) {
      const owner = new Map<string, Board>()
      for (const b of boards) if (b.nodes.some((n) => n.type === "COMPONENT" || n.type === "COMPONENT_SET")) for (const n of b.nodes) if (!owner.has(n.id)) owner.set(n.id, b)
      this.index = { boards, owner }
    }
    return this.index.owner
  }

  /** The boards `board` draws from: those of its components, and of the components inside them. */
  private sourcesOf(board: Board, boards: readonly Board[]): Board[] {
    const owner = this.ownerOf(boards)
    const out = new Set<Board>()
    const visit = (b: Board): void => {
      for (const id of componentsUsed(b.nodes)) {
        const from = owner.get(id)
        if (from && from.header.id !== board.header.id && !out.has(from)) { out.add(from); visit(from) }
      }
    }
    visit(board)
    return [...out]
  }

  private holds(old: Kept, board: Board, sources: readonly Board[], inputs: DrawInputs): boolean {
    return old.nodes === board.nodes && old.variables === inputs.variables && old.theme === inputs.theme && old.fonts === inputs.fonts
      && old.sources.length === sources.length && sources.every((s, i) => s.nodes === old.sources[i]) && [...old.used].every(([ref, url]) => inputs.media[ref] === url)
  }

  /** The drawing the board had before something it draws from changed; null when it is up to date, was never drawn or changed itself. */
  outdated(board: Board, inputs: DrawInputs): RNode | null {
    if (this.native?.mode === "on") {
      const theirs = this.native.outdated(board, inputs)
      if (theirs !== undefined) return theirs
    }
    const old = this.kept.get(board.header.id)
    return old?.tree && old.nodes === board.nodes && old.theme === inputs.theme && !this.holds(old, board, this.sourcesOf(board, inputs.boards), inputs) ? old.tree : null
  }

  private entry(board: Board, inputs: DrawInputs): Kept {
    this.media = inputs.media
    const id = board.header.id
    const sources = this.sourcesOf(board, inputs.boards)
    const old = this.kept.get(id)
    if (old && this.holds(old, board, sources, inputs)) { this.kept.delete(id); this.kept.set(id, old); return old }
    const used = new Map<string, string | undefined>()
    const next: Kept = {
      nodes: board.nodes, sources: sources.map((s) => s.nodes), variables: inputs.variables, theme: inputs.theme, fonts: inputs.fonts, used,
      options: { theme: inputs.theme, doc: { boards: [board, ...sources], variables: inputs.variables }, fonts: inputs.fonts, media: (src) => { const url = this.media[src]; used.set(src, url); return url } },
      tree: null,
    }
    if (old?.tree) next.tree = shareTree(old.tree, renderBoard(board, next.options))
    this.kept.delete(id)
    this.kept.set(id, next)
    while (this.kept.size > MAX_KEPT) this.kept.delete(this.kept.keys().next().value as string)
    return next
  }

  /** What `renderBoard` and `resolveBoard` need for this board: the same object while nothing it depends on changes. */
  options(board: Board, inputs: DrawInputs): RenderOptions { return this.entry(board, inputs).options }

  tree(board: Board, inputs: DrawInputs): RNode {
    const native = this.native
    if (native?.mode === "on") {
      const theirs = native.tree(board, inputs)
      if (theirs) return theirs
    }
    const make = () => { const e = this.entry(board, inputs); return (e.tree ??= renderBoard(board, e.options)) }
    if (native?.mode !== "shadow") return make()
    const mine = timed(make)
    native.compareTree(board, inputs, mine.value, mine.ms)
    return mine.value
  }
}
