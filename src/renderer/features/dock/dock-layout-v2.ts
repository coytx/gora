/**
 * Dock layout v2: the free arrangement of the panels of a project (drag a tab to another group, split an area).
 *
 * Pure: no React, no dockview, no storage. The arrangement is our own small tree, not dockview's JSON, so a dockview
 * upgrade can never break a saved layout, and the migration and the operations are testable without a DOM.
 *
 * - `LayoutNode`: a group of tabs (one strip, one active tab) or a split of nodes along one axis. `size` is a
 *   relative weight, only the ratios mean something.
 * - `ProjectLayoutV2`: the tree of the tabs that apply right now plus `parked`, where an inapplicable tab sat (the
 *   tab «Изменения» leaves a chat without a working copy and comes back to the same group), and the side the chat
 *   is on (`left`: the chat on the left and the dock on the right, as before).
 * - Whether the dock is open, how wide it is, and the maximized/narrow runtime stay in the v1 model (`dock-model.ts`):
 *   v2 only decides what is inside the dock area.
 * - The key is `gora:dock:v2`. `gora:dock:v1` is never written by v2, so rolling back to an older build keeps its layout.
 *   A project without a v2 layout starts from the default; a layout of an older generation (`gen`) is replaced by the
 *   default once, when it is read (the one-time hint then tells the owner).
 */
import {
  type TabId,
  DOCK_TAB_IDS,
  dockTab,
  isTabId,
  isApplicable,
  type DockContext,
} from "./dock-model"

export const DOCK_V2_STORAGE_KEY = "gora:dock:v2"

export type SplitDir = "row" | "col"
export type ChatSide = "left" | "right"

export interface GroupNode {
  t: "g"
  tabs: TabId[]
  active?: TabId
}

export interface SplitItem {
  n: LayoutNode
  /** Relative weight along the axis of the split */
  size: number
}

export interface SplitNode {
  t: "s"
  dir: SplitDir
  items: SplitItem[]
}

export type LayoutNode = GroupNode | SplitNode

export type ParkEdge = "left" | "right" | "above" | "below"

/** Where a parked tab sat: the other tabs of its group, in order, and its index among them. */
export interface ParkHint {
  peers: TabId[]
  index: number
  /**
   * For a group that goes away whole: the tab of a group next to it, on which side of that group it sat, and its share
   * of the split. Gives the group back its place when none of its tabs is left to join.
   */
  at?: { ref: TabId; edge: ParkEdge; share: number }
}

export type RailSide = "left" | "right"

/**
 * A group folded to an icon rail: its tabs (kept in order, with the active one), the edge of the rail it sits on, and
 * where its group sat (`at`) so «Закрепить» puts it back in the same place.
 */
export interface RailEntry {
  side: RailSide
  tabs: TabId[]
  active?: TabId
  at?: ParkHint["at"]
}

export const MAX_RAILS = 8

/**
 * The generation of the arrangement. A layout saved before it (no `gen`, or an older one) is replaced by the default once
 * when it is read. Generation 3 brought one row of named tabs and closed tabs (`closed`). Generation 4 opens the dock with
 * «Сессия» alone: every other tab starts under «+», so the layouts saved with seven open tabs go back to the default once.
 */
export const LAYOUT_GEN = 4

export interface ProjectLayoutV2 {
  v: 2
  /** Which generation of the dock arranged it; see `LAYOUT_GEN` */
  gen: number
  tree: LayoutNode | null
  /** Groups folded to a rail. Their tabs are not in `tree`; the engine draws them as icons at the edge of the dock */
  rails: RailEntry[]
  parked: Partial<Record<TabId, ParkHint>>
  /** Tabs the owner closed (or that start closed): not in the tree, not on a rail, listed under «+». State is kept. */
  closed: TabId[]
  chatSide: ChatSide
  /** Set once the session panel («Сведения» became «Сессия», open by default) was brought into this layout; a later close stays closed */
  ses?: 1
  /** Counts the writes of this project's layout; of two copies the higher one is newer (several windows) */
  rev: number
}

export interface DockStoreV2 {
  v: 2
  projects: Record<string, ProjectLayoutV2>
}

/** The order of tabs in a strip (the catalog's order is the order of the keys, not of the strip). */
export const TAB_ORDER: readonly TabId[] = ["details", "preview", "changes", "files", "terminal", "tasks", "plan", "results", "goal", "structure", "artifact", "verify"]
/** The one tab a project's dock starts with: the session panel. */
export const DEFAULT_OPEN: readonly TabId[] = ["details"]
/**
 * Tabs that start closed, in strip order; «+» and every «open this tab» path (a file link, the preview an agent
 * started, a plan card, a hotkey) bring them back, and what the owner opened stays open for that project.
 */
export const DEFAULT_CLOSED: readonly TabId[] = ["preview", "changes", "files", "terminal", "tasks", "plan", "results", "goal", "structure", "artifact", "verify"]
/** Tabs introduced after layouts were already saved: a saved layout without them gets them closed. */
const ADDED_CLOSED: readonly TabId[] = ["artifact", "verify"]
/** Weights used where a group is added next to another (a fold coming back, a restored split). */
export const DEFAULT_UPPER_SIZE = 7
export const DEFAULT_LOWER_SIZE = 3

const MAX_DEPTH = 8

function finitePositive(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
}

// ============================================================================
// Tree helpers
// ============================================================================

export const group = (tabs: TabId[], active?: TabId): GroupNode =>
  active && tabs.includes(active) ? { t: "g", tabs, active } : { t: "g", tabs }

export const split = (dir: SplitDir, items: SplitItem[]): SplitNode => ({ t: "s", dir, items })

/** Every tab of the tree, left to right and top to bottom. */
export function treeTabs(tree: LayoutNode | null): TabId[] {
  if (!tree) return []
  if (tree.t === "g") return [...tree.tabs]
  return tree.items.flatMap((item) => treeTabs(item.n))
}

export function treeGroups(tree: LayoutNode | null): GroupNode[] {
  if (!tree) return []
  if (tree.t === "g") return [tree]
  return tree.items.flatMap((item) => treeGroups(item.n))
}

/**
 * Empty groups go, a split with one child becomes that child, a split inside a split of the same direction is merged
 * into it (weights scaled so the ratios stay). Returns null for an empty tree. Pure, does not mutate.
 */
export function normalizeTree(node: LayoutNode | null): LayoutNode | null {
  if (!node) return null
  if (node.t === "g") {
    if (node.tabs.length === 0) return null
    return node.active && node.tabs.includes(node.active) ? node : group(node.tabs)
  }
  const items: SplitItem[] = []
  for (const item of node.items) {
    const child = normalizeTree(item.n)
    if (!child) continue
    const size = finitePositive(item.size) ? item.size : 1
    if (child.t === "s" && child.dir === node.dir) {
      const total = child.items.reduce((sum, c) => sum + c.size, 0) || 1
      for (const c of child.items) items.push({ n: c.n, size: (size * c.size) / total })
    } else {
      items.push({ n: child, size })
    }
  }
  if (items.length === 0) return null
  if (items.length === 1) return items[0].n
  return split(node.dir, items)
}

function sameNode(a: LayoutNode, b: LayoutNode): boolean {
  if (a.t === "g" || b.t === "g") {
    return a.t === "g" && b.t === "g" && a.active === b.active && a.tabs.length === b.tabs.length && a.tabs.every((t, i) => t === b.tabs[i])
  }
  if (a.dir !== b.dir || a.items.length !== b.items.length) return false
  const ta = a.items.reduce((s, i) => s + i.size, 0) || 1
  const tb = b.items.reduce((s, i) => s + i.size, 0) || 1
  return a.items.every((item, i) => {
    const other = b.items[i]
    // Ratios within a pixel of rounding are the same layout (a drag that ended where it began)
    return Math.abs(item.size / ta - other.size / tb) < 0.004 && sameNode(item.n, other.n)
  })
}

/** Same arrangement: same groups, tab order, active tabs and size ratios (within rounding). */
export function treesEqual(a: LayoutNode | null, b: LayoutNode | null): boolean {
  if (!a || !b) return a === b
  return sameNode(a, b)
}

/** Without the active marks: does the arrangement of tabs differ, whatever is selected? */
export function sameArrangement(a: LayoutNode | null, b: LayoutNode | null): boolean {
  const strip = (n: LayoutNode | null): LayoutNode | null =>
    !n ? null : n.t === "g" ? { t: "g", tabs: n.tabs } : { t: "s", dir: n.dir, items: n.items.map((i) => ({ n: strip(i.n)!, size: i.size })) }
  return treesEqual(strip(a), strip(b))
}

function mapGroups(node: LayoutNode, fn: (g: GroupNode) => GroupNode): LayoutNode {
  if (node.t === "g") return fn(node)
  return { ...node, items: node.items.map((item) => ({ ...item, n: mapGroups(item.n, fn) })) }
}

// ============================================================================
// Sanitize (a stored tree is data, never trusted)
// ============================================================================

function sanitizeNode(raw: unknown, seen: Set<TabId>, depth: number): LayoutNode | null {
  if (!raw || typeof raw !== "object" || depth > MAX_DEPTH) return null
  const r = raw as Record<string, unknown>
  if (r.t === "g") {
    const tabs: TabId[] = []
    if (Array.isArray(r.tabs)) {
      for (const tab of r.tabs) {
        if (isTabId(tab) && !seen.has(tab)) {
          seen.add(tab)
          tabs.push(tab)
        }
      }
    }
    return tabs.length === 0 ? null : group(tabs, isTabId(r.active) ? r.active : undefined)
  }
  if (r.t === "s" && (r.dir === "row" || r.dir === "col") && Array.isArray(r.items)) {
    const items: SplitItem[] = []
    for (const item of r.items) {
      if (!item || typeof item !== "object") continue
      const child = sanitizeNode((item as Record<string, unknown>).n, seen, depth + 1)
      if (!child) continue
      const size = (item as Record<string, unknown>).size
      items.push({ n: child, size: finitePositive(size) ? size : 1 })
    }
    return items.length === 0 ? null : split(r.dir, items)
  }
  return null
}

export function sanitizeTree(raw: unknown): LayoutNode | null {
  return normalizeTree(sanitizeNode(raw, new Set(), 0))
}

function sanitizeAt(raw: unknown, self: readonly TabId[]): ParkHint["at"] | undefined {
  const at = raw as Record<string, unknown> | undefined
  if (!at || typeof at !== "object") return undefined
  if (!isTabId(at.ref) || self.includes(at.ref)) return undefined
  if (at.edge !== "left" && at.edge !== "right" && at.edge !== "above" && at.edge !== "below") return undefined
  const share = typeof at.share === "number" && Number.isFinite(at.share) ? Math.min(0.8, Math.max(0.1, at.share)) : 0.3
  return { ref: at.ref, edge: at.edge, share }
}

/** Rails are data too: unknown tabs and tabs the tree already holds are dropped, an empty rail goes. */
function sanitizeRails(raw: unknown, taken: Set<TabId>): RailEntry[] {
  const out: RailEntry[] = []
  if (!Array.isArray(raw)) return out
  for (const item of raw) {
    if (out.length >= MAX_RAILS) break
    if (!item || typeof item !== "object") continue
    const r = item as Record<string, unknown>
    const tabs: TabId[] = []
    if (Array.isArray(r.tabs)) {
      for (const tab of r.tabs) {
        if (isTabId(tab) && !taken.has(tab)) {
          taken.add(tab)
          tabs.push(tab)
        }
      }
    }
    if (tabs.length === 0) continue
    const entry: RailEntry = { side: r.side === "left" ? "left" : "right", tabs }
    if (isTabId(r.active) && tabs.includes(r.active)) entry.active = r.active
    const at = sanitizeAt(r.at, tabs)
    if (at) entry.at = at
    out.push(entry)
  }
  return out
}

function sanitizeParked(raw: unknown): ProjectLayoutV2["parked"] {
  const out: ProjectLayoutV2["parked"] = {}
  if (!raw || typeof raw !== "object") return out
  for (const [tab, hint] of Object.entries(raw as Record<string, unknown>)) {
    if (!isTabId(tab) || !hint || typeof hint !== "object") continue
    const h = hint as Record<string, unknown>
    const peers = Array.isArray(h.peers) ? h.peers.filter((p): p is TabId => isTabId(p) && p !== tab) : []
    const index = typeof h.index === "number" && Number.isFinite(h.index) ? Math.max(0, Math.floor(h.index)) : 0
    const parkedHint: ParkHint = { peers, index }
    const at = h.at as Record<string, unknown> | undefined
    if (at && isTabId(at.ref) && at.ref !== tab && (at.edge === "left" || at.edge === "right" || at.edge === "above" || at.edge === "below")) {
      const share = typeof at.share === "number" && Number.isFinite(at.share) ? Math.min(0.8, Math.max(0.1, at.share)) : 0.3
      parkedHint.at = { ref: at.ref, edge: at.edge, share }
    }
    out[tab] = parkedHint
  }
  return out
}

/** Tolerant parse of one stored project layout; null when it is not a v2 layout at all. */
export function sanitizeProjectLayoutV2(raw: unknown): ProjectLayoutV2 | null {
  if (!raw || typeof raw !== "object") return null
  const r = raw as Record<string, unknown>
  if (r.v !== 2) return null
  const rev = typeof r.rev === "number" && Number.isFinite(r.rev) && r.rev >= 0 ? Math.floor(r.rev) : 0
  const chatSide: ChatSide = r.chatSide === "right" ? "right" : "left"
  // An older generation: the default arrangement replaces it (the chat's side is kept; width and open state live in v1)
  if (r.gen !== LAYOUT_GEN) return { ...defaultLayoutV2(), chatSide, rev: rev + 1 }
  const tree = sanitizeTree(r.tree)
  const taken = new Set(treeTabs(tree))
  const rails = sanitizeRails(r.rails, taken)
  const parked = sanitizeParked(r.parked)
  const closed = sanitizeClosed(r.closed, taken)
  // A tab added after this layout was saved starts closed (it is in «+»), not squeezed into the owner's arrangement
  for (const tab of ADDED_CLOSED) {
    if (!taken.has(tab) && !closed.includes(tab) && !(tab in parked) && !rails.some((rail) => rail.tabs.includes(tab))) closed.push(tab)
  }
  // The session panel arrived open: a layout saved before it keeps «Сведения» in «+», so it comes into the strip once
  const sessionPanel = r.ses === 1 ? closed : closed.filter((tab) => tab !== "details")
  return {
    v: 2,
    gen: LAYOUT_GEN,
    tree,
    rails,
    parked,
    closed: sessionPanel,
    chatSide,
    ses: 1,
    rev,
  }
}

function sanitizeClosed(raw: unknown, taken: ReadonlySet<TabId>): TabId[] {
  const out: TabId[] = []
  if (!Array.isArray(raw)) return out
  for (const tab of raw) if (isTabId(tab) && !taken.has(tab) && !out.includes(tab)) out.push(tab)
  return out
}

/** How many stored project layouts are of an older generation (they were replaced by the default). */
export function countOldGenLayouts(raw: unknown): number {
  const projects = raw && typeof raw === "object" ? (raw as Record<string, unknown>).projects : null
  if (!projects || typeof projects !== "object") return 0
  return Object.values(projects as Record<string, unknown>).filter((p) => {
    const r = p as Record<string, unknown> | null
    return !!r && typeof r === "object" && r.v === 2 && r.gen !== LAYOUT_GEN
  }).length
}

export function emptyDockStoreV2(): DockStoreV2 {
  return { v: 2, projects: {} }
}

/** Layouts kept per profile: the most recently changed ones */
export const DOCK_V2_MAX_PROJECTS = 200

/**
 * Tolerant parse of `gora:dock:v2`. A broken project entry is dropped (it then derives from v1 again), the rest stays.
 * `null` for text that is not a v2 store (damaged, or a version from the future): the caller starts empty.
 */
export function sanitizeDockStoreV2(raw: unknown): DockStoreV2 | null {
  if (!raw || typeof raw !== "object") return null
  const r = raw as Record<string, unknown>
  if (r.v !== 2) return null
  const projects: Record<string, ProjectLayoutV2> = {}
  if (r.projects && typeof r.projects === "object") {
    for (const [key, value] of Object.entries(r.projects as Record<string, unknown>)) {
      const layout = sanitizeProjectLayoutV2(value)
      if (layout) projects[key] = layout
    }
  }
  const keys = Object.keys(projects)
  if (keys.length > DOCK_V2_MAX_PROJECTS) {
    keys.sort((a, b) => projects[b].rev - projects[a].rev)
    const kept: Record<string, ProjectLayoutV2> = {}
    for (const key of keys.slice(0, DOCK_V2_MAX_PROJECTS)) kept[key] = projects[key]
    return { v: 2, projects: kept }
  }
  return { v: 2, projects }
}

export function parseDockStoreV2(text: string | null): { store: DockStoreV2; damaged: boolean; future: boolean; migrated: boolean } {
  if (text === null) return { store: emptyDockStoreV2(), damaged: false, future: false, migrated: false }
  try {
    const json = JSON.parse(text) as unknown
    const store = sanitizeDockStoreV2(json)
    if (store) return { store, damaged: false, future: false, migrated: countOldGenLayouts(json) > 0 }
    // A newer build wrote it: read-only here, defaults in memory, never overwritten
    const v = json && typeof json === "object" ? (json as Record<string, unknown>).v : undefined
    if (typeof v === "number" && v > 2) return { store: emptyDockStoreV2(), damaged: false, future: true, migrated: false }
  } catch {
    // fall through
  }
  return { store: emptyDockStoreV2(), damaged: true, future: false, migrated: false }
}

// ============================================================================
// Default layout, reset, chat side
// ============================================================================

const orderIndex = (tab: TabId) => TAB_ORDER.indexOf(tab)

/** Applicable tabs in strip order for a context. */
export function applicableTabs(ctx: DockContext): TabId[] {
  return TAB_ORDER.filter((tab) => isApplicable(tab, ctx))
}

/** `tabs` in strip order. */
export function inStripOrder(tabs: readonly TabId[]): TabId[] {
  return TAB_ORDER.filter((t) => tabs.includes(t))
}

/** The default tree for the given tabs: one group, no lower group; the tabs that start closed are left out. */
export function defaultTree(tabs: readonly TabId[] = DOCK_TAB_IDS): LayoutNode | null {
  const open = DEFAULT_OPEN.filter((t) => tabs.includes(t))
  return open.length ? group(open, open[0]) : null
}

export function defaultLayoutV2(): ProjectLayoutV2 {
  return { v: 2, gen: LAYOUT_GEN, tree: defaultTree(), rails: [], parked: {}, closed: [...DEFAULT_CLOSED], chatSide: "left", ses: 1, rev: 0 }
}

/** «Сбросить раскладку»: the default arrangement; the tabs that do not apply are parked by `reconcileTabs`. */
export function resetLayoutV2(prev: ProjectLayoutV2): ProjectLayoutV2 {
  return { ...defaultLayoutV2(), chatSide: prev.chatSide, rev: prev.rev + 1 }
}

export function withChatSide(layout: ProjectLayoutV2, chatSide: ChatSide): ProjectLayoutV2 {
  return layout.chatSide === chatSide ? layout : { ...layout, chatSide, rev: layout.rev + 1 }
}

export function withTree(layout: ProjectLayoutV2, tree: LayoutNode | null): ProjectLayoutV2 {
  return { ...layout, tree: normalizeTree(tree), rev: layout.rev + 1 }
}

// ============================================================================
// The layout of a project
// ============================================================================

/**
 * The layout a project shows: its own v2 layout, else the default. (The arrangement of the old v1 dock means nothing to
 * generation 3: the open state and width of the dock stay in v1, the tabs start from the default.)
 */
export function layoutV2ForProject(store: DockStoreV2, projectKey: string): ProjectLayoutV2 {
  return store.projects[projectKey] ?? defaultLayoutV2()
}

export function withProjectLayoutV2(store: DockStoreV2, projectKey: string, layout: ProjectLayoutV2): DockStoreV2 {
  return { ...store, projects: { ...store.projects, [projectKey]: layout } }
}

/** Of two copies of one project's layout (two windows) the one with the higher `rev`; a tie keeps the local one. */
export function newerLayout(local: ProjectLayoutV2 | undefined, incoming: ProjectLayoutV2 | undefined): ProjectLayoutV2 | undefined {
  if (!incoming) return local
  if (!local) return incoming
  return incoming.rev > local.rev ? incoming : local
}

// ============================================================================
// Which tabs are in the tree: park the ones that do not apply, bring the ones that do back
// ============================================================================

function groupOf(tree: LayoutNode | null, tab: TabId): GroupNode | null {
  return treeGroups(tree).find((g) => g.tabs.includes(tab)) ?? null
}

function removeTab(tree: LayoutNode, tab: TabId): LayoutNode | null {
  return normalizeTree(
    mapGroups(tree, (g) => {
      if (!g.tabs.includes(tab)) return g
      const rest = g.tabs.filter((t) => t !== tab)
      // The tab that was shown leaves: its neighbour on the right (else on the left) takes over
      const at = g.tabs.indexOf(tab)
      return group(rest, g.active === tab ? (rest[at] ?? rest[at - 1]) : g.active)
    }),
  )
}

function insertInGroup(tree: LayoutNode, target: GroupNode, tab: TabId, index: number): LayoutNode {
  return mapGroups(tree, (g) => {
    if (g !== target) return g
    const tabs = [...g.tabs]
    tabs.splice(Math.min(Math.max(0, index), tabs.length), 0, tab)
    return group(tabs, g.active)
  })
}

/** Which group is next to `target` and on which side of it `target` sat, by tabs that are still wanted. */
function edgeOf(tree: LayoutNode, target: GroupNode, wanted: ReadonlySet<TabId>): ParkHint["at"] {
  const walk = (node: LayoutNode): ParkHint["at"] | undefined => {
    if (node.t === "g") return undefined
    const index = node.items.findIndex((item) => treeGroups(item.n).includes(target))
    if (index < 0) return undefined
    if (node.items[index].n.t === "s") return walk(node.items[index].n) // a deeper split owns it
    const total = node.items.reduce((sum, item) => sum + item.size, 0) || 1
    const share = node.items[index].size / total
    for (let d = 1; d < node.items.length; d++) {
      for (const j of [index - d, index + d]) {
        const sibling = node.items[j]
        const ref = sibling && treeTabs(sibling.n).find((t) => wanted.has(t))
        if (!ref) continue
        const before = j < index
        const edge: ParkEdge = node.dir === "row" ? (before ? "right" : "left") : before ? "below" : "above"
        return { ref, edge, share }
      }
    }
    return undefined
  }
  return walk(tree)
}

/** A new group with `tab` next to the group of `ref`, on `edge`, taking `share` of the room. */
function insertBeside(tree: LayoutNode, ref: TabId, edge: ParkEdge, tab: TabId, share: number): LayoutNode | null {
  return insertGroupBeside(tree, ref, edge, group([tab], tab), share)
}

/** The same with a whole group: next to the group of `ref`, on `edge`, taking `share` of the room. */
function insertGroupBeside(tree: LayoutNode, ref: TabId, edge: ParkEdge, fresh: GroupNode, share: number): LayoutNode | null {
  const axis: SplitDir = edge === "left" || edge === "right" ? "row" : "col"
  const first = edge === "left" || edge === "above"
  const walk = (node: LayoutNode): LayoutNode | null => {
    if (node.t === "g") {
      if (!node.tabs.includes(ref)) return null
      const items: SplitItem[] = [{ n: node, size: 1 - share }]
      items.splice(first ? 0 : 1, 0, { n: fresh, size: share })
      return split(axis, items)
    }
    for (let i = 0; i < node.items.length; i++) {
      const child = node.items[i].n
      if (node.dir === axis && child.t === "g" && child.tabs.includes(ref)) {
        const others = node.items.reduce((sum, item) => sum + item.size, 0)
        const size = (share / (1 - share)) * others
        const items = [...node.items]
        items.splice(first ? i : i + 1, 0, { n: fresh, size })
        return { ...node, items }
      }
      const replaced = walk(child)
      if (replaced) return { ...node, items: node.items.map((item, j) => (j === i ? { ...item, n: replaced } : item)) }
    }
    return null
  }
  return walk(tree)
}

/** Where a tab goes when nothing remembers its place: into the first group, at its place in the strip order. */
function placeDefault(tree: LayoutNode | null, tab: TabId): LayoutNode {
  if (!tree) return group([tab], tab)
  const target = treeGroups(tree)[0]
  if (!target) return group([tab], tab)
  const index = target.tabs.filter((t) => orderIndex(t) < orderIndex(tab)).length
  return insertInGroup(tree, target, tab, index)
}

/**
 * Make the tree hold exactly the tabs that apply. A tab that no longer applies leaves its group and is parked with the
 * tabs it sat among (and, when its whole group goes, which group it sat next to); when it applies again it goes back
 * among those tabs, or its group comes back to the same side of the same neighbour, or (nothing left to go by) it takes
 * its default place. Returns the same object when nothing changes.
 */
export function reconcileTabs(layout: ProjectLayoutV2, applicable: readonly TabId[]): ProjectLayoutV2 {
  // A closed tab is kept out of the tree like one that does not apply (and comes back to its place the same way)
  const wanted = new Set(applicable.filter((t) => !layout.closed.includes(t)))
  const original = layout.tree
  let tree = layout.tree
  let parked = layout.parked
  let changed = false

  // Hints are taken from the tree as it was, so tabs parked together know each other
  for (const tab of treeTabs(original)) {
    if (wanted.has(tab)) continue
    const g = groupOf(original, tab)!
    const hint: ParkHint = { peers: g.tabs.filter((t) => t !== tab), index: g.tabs.indexOf(tab) }
    const at = edgeOf(original!, g, wanted)
    if (at) hint.at = at
    parked = { ...parked, [tab]: hint }
    tree = tree ? removeTab(tree, tab) : null
    changed = true
  }

  const onRails = new Set(layout.rails.flatMap((r) => r.tabs))
  for (const tab of TAB_ORDER) {
    if (!wanted.has(tab) || treeTabs(tree).includes(tab) || onRails.has(tab)) continue
    const hint = parked[tab]
    let next: LayoutNode | null = null
    if (hint && tree) {
      const peerGroup = hint.peers.map((p) => groupOf(tree, p)).find((g) => g)
      if (peerGroup) {
        // Among the peers that are there, at the place it had among them
        const before = hint.peers.slice(0, hint.index).filter((p) => peerGroup.tabs.includes(p)).length
        next = insertInGroup(tree, peerGroup, tab, before)
      } else if (hint.at && treeTabs(tree).includes(hint.at.ref)) {
        next = insertBeside(tree, hint.at.ref, hint.at.edge, tab, hint.at.share)
      }
    }
    tree = next ?? placeDefault(tree, tab)
    if (hint) {
      const { [tab]: _gone, ...rest } = parked
      parked = rest
    }
    changed = true
  }

  if (!changed) return layout
  return { ...layout, tree: normalizeTree(tree), parked, rev: layout.rev + 1 }
}

// ============================================================================
// Rails: fold a group to an icon strip at the edge of the dock, bring it back
// ============================================================================

/** The tabs of a rail entry that apply to this chat, in order (the rest stay saved, unseen). */
export function railTabs(entry: RailEntry, applicable: readonly TabId[]): TabId[] {
  return entry.tabs.filter((t) => applicable.includes(t))
}

/** A group can fold only while another group stays in the dock (an empty dock has nothing to peek over). */
export function canCollapse(layout: ProjectLayoutV2, tab: TabId): boolean {
  return treeGroups(layout.tree).length > 1 && treeTabs(layout.tree).includes(tab) && layout.rails.length < MAX_RAILS
}

/**
 * Fold the group of `tab` to a rail on `side`. The group's place is remembered (which group it sat next to, on which
 * side, with which share), so `expandRail` puts it back there. Same object when it cannot fold.
 */
export function collapseGroup(layout: ProjectLayoutV2, tab: TabId, side: RailSide): ProjectLayoutV2 {
  if (!canCollapse(layout, tab)) return layout
  const tree = layout.tree!
  const g = groupOf(tree, tab)!
  const rest = new Set(treeTabs(tree).filter((t) => !g.tabs.includes(t)))
  const entry: RailEntry = { side, tabs: [...g.tabs] }
  if (g.active) entry.active = g.active
  const at = edgeOf(tree, g, rest)
  if (at) entry.at = at
  const next = normalizeTree(mapGroups(tree, (x) => (x === g ? group([]) : x)))
  return { ...layout, tree: next, rails: [...layout.rails, entry], rev: layout.rev + 1 }
}

/**
 * «Закрепить»: the rail's group goes back to the place it had, next to the same neighbour; when that neighbour is gone
 * it takes a third of the room below the rest. Same object for an index with no rail.
 */
export function expandRail(layout: ProjectLayoutV2, index: number): ProjectLayoutV2 {
  const entry = layout.rails[index]
  if (!entry) return layout
  const rails = layout.rails.filter((_, i) => i !== index)
  const fresh = group([...entry.tabs], entry.active)
  let tree: LayoutNode | null
  if (!layout.tree) tree = fresh
  else {
    const placed = entry.at && treeTabs(layout.tree).includes(entry.at.ref) ? insertGroupBeside(layout.tree, entry.at.ref, entry.at.edge, fresh, entry.at.share) : null
    tree = placed ?? split("col", [{ n: layout.tree, size: DEFAULT_UPPER_SIZE }, { n: fresh, size: DEFAULT_LOWER_SIZE }])
  }
  return { ...layout, tree: normalizeTree(tree), rails, rev: layout.rev + 1 }
}

/** Remember which tab of a rail group is the one to show first. */
export function withRailActive(layout: ProjectLayoutV2, index: number, tab: TabId): ProjectLayoutV2 {
  const entry = layout.rails[index]
  if (!entry || !entry.tabs.includes(tab) || entry.active === tab) return layout
  return { ...layout, rails: layout.rails.map((r, i) => (i === index ? { ...r, active: tab } : r)), rev: layout.rev + 1 }
}

/** Index of the rail that holds `tab`, or -1. */
export function railIndexOf(layout: ProjectLayoutV2, tab: TabId): number {
  return layout.rails.findIndex((r) => r.tabs.includes(tab))
}

/** Every tab in one group, catalog order: what a narrow window shows (the saved layout stays untouched). */
export function singleGroupTree(tabs: readonly TabId[], active?: TabId): LayoutNode | null {
  const ordered = inStripOrder(tabs)
  return ordered.length ? group(ordered, active && ordered.includes(active) ? active : ordered[0]) : null
}

/** The label of a tab for the title a group strip shows (the catalog's own). */
export function tabLabel(tab: TabId): string {
  return dockTab(tab).label
}

// ============================================================================
// Closed tabs: close, reopen
// ============================================================================

/** The closed tabs that apply to this chat, in strip order: what «+» lists. */
export function closedTabs(layout: ProjectLayoutV2, applicable: readonly TabId[]): TabId[] {
  return inStripOrder(layout.closed.filter((t) => applicable.includes(t)))
}

/** The tab of a group the owner can close: it is in the tree (a folded tab is closed by unfolding first). */
export function canCloseTab(layout: ProjectLayoutV2, tab: TabId): boolean {
  return treeTabs(layout.tree).includes(tab)
}

/** Close a tab: it leaves its group (its place is remembered for «+») and is listed as closed. Same object when it cannot. */
export function closeTab(layout: ProjectLayoutV2, tab: TabId, applicable: readonly TabId[]): ProjectLayoutV2 {
  if (!canCloseTab(layout, tab)) return layout
  const next = reconcileTabs({ ...layout, closed: [...layout.closed.filter((t) => t !== tab), tab] }, applicable)
  return { ...next, rev: next.rev === layout.rev ? layout.rev + 1 : next.rev }
}

/**
 * Reopen a closed tab: it goes back to the place it had (else the first group). With `into` (a tab of the group whose «+»
 * was pressed) it joins that group at the end instead. The caller activates it.
 */
export function openClosedTab(layout: ProjectLayoutV2, tab: TabId, applicable: readonly TabId[], into?: TabId): ProjectLayoutV2 {
  if (!layout.closed.includes(tab)) return layout
  const base = reconcileTabs({ ...layout, closed: layout.closed.filter((t) => t !== tab) }, applicable)
  let tree = base.tree
  const target = into && into !== tab && tree ? groupOf(tree, into) : null
  if (tree && target && !target.tabs.includes(tab)) {
    const without = removeTab(tree, tab)
    const dest = without && groupOf(without, into!)
    if (without && dest) tree = insertInGroup(without, dest, tab, dest.tabs.length)
  }
  return { ...base, tree: normalizeTree(tree), rev: Math.max(base.rev, layout.rev + 1) }
}
