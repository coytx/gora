/**
 * Dock model: the right dock of a chat (spec «Правая часть в режиме разработки», sections 2, 5 and 6).
 *
 * Pure: no React, no storage (the tab labels read the interface language through `translate`). `dockReducer` is the
 * only function that changes a layout, `resolveDock` derives what is on screen for a context (Hub, working copy,
 * plan), and `fitLayout` turns that into pixel zones for a work row R × H, including the narrow-window levels A/B/C.
 *
 * The right dock is one column: the tabs on top (Сведения, Изменения, Файлы, Превью, План) fill the space, and under
 * them sit the collapsible sections «Фоновые задачи» and «Терминал», each with a one-line header. There is no dock
 * under the chat any more.
 *
 * Rules kept here (section 2):
 * - a fixed catalog of seven tabs, each with one home; opening shows a tab and creates nothing;
 * - inapplicable tabs are hidden but keep their place; the upper half whose active tab is hidden shows its first
 *   applicable one;
 * - open X opens the dock at the remembered size and activates the tab, or expands its section; nothing else changes;
 * - pressing the key of a tab on screen hides its container (the dock for an upper tab, the section for a section);
 * - the visible width is `clamp(saved, 320, R − chatMin)`: fitting never writes the saved size, only `resize` (a drag)
 *   does.
 */

import { translate } from "../../lib/i18n"
import type { ChatFileRef } from "../../../shared/chat-files"

// ============================================================================
// Ids and catalog
// ============================================================================

export type DockId = "right"
/** The collapsible sections under the tabs, top to bottom. */
export type SectionId = "tasks" | "terminal"
export type ContainerId = "right.upper" | "section.tasks" | "section.terminal"
export type TabId = "details" | "changes" | "files" | "preview" | "results" | "goal" | "structure" | "artifact" | "verify" | "plan" | "tasks" | "terminal"
/** The tabs with a ⌘⌥<digit> key. */
export type RightTabId = Exclude<TabId, "terminal">
/** The tabs of the strip on top (outside Hub). */
export type UpperTabId = Exclude<TabId, SectionId>
/** A: everything fits; B: the projects list is folded to the rail; C: «Чат | Панель». */
export type DockLevel = "A" | "B" | "C"
/** Level C: which side of «Чат | Панель» fills the row. */
export type NarrowSide = "chat" | "dock"

export const SECTION_IDS: readonly SectionId[] = ["tasks", "terminal"]

/**
 * DOM markers of the dock. «Превью» is laid over the right dock from a layer of the row (a webview never moves),
 * so that layer counts as part of the right dock for focus and Esc.
 */
export const RIGHT_DOCK_SELECTOR = "[data-right-dock], [data-right-dock-overlay]"
export const DOCK_ELEMENT_SELECTOR = RIGHT_DOCK_SELECTOR

export interface DockTabSpec {
  id: TabId
  /** Chrome label in the current language (a getter). */
  label: string
  home: ContainerId
  /** ⌘⌥<digit> (section 4); null for the terminal (⌘J). */
  digit: number | null
  /** Shown only with a working copy, only with a plan of the active sub-chat, only when the project has the backend structure on, or always. */
  requires: "worktree" | "plan" | "structure" | "artifact" | null
  /** Present in Hub (rule 16: Hub has only «Фоновые»). */
  inHub: boolean
}

/** Catalog order is also the tab order of the strip and the order of the sections. */
// `label` is a getter: it reads the interface language when it is used, never at import.
const tabSpec = (id: TabId, rest: Omit<DockTabSpec, "id" | "label">): DockTabSpec => ({
  id,
  get label() { return translate(`macDock.dock.tab.${id}`) },
  ...rest,
})

export const DOCK_TABS: readonly DockTabSpec[] = [
  // The session panel (Среда, Контекст, Коннекторы): about the chat itself, so it needs no working copy and is in Hub too
  tabSpec("details", { home: "right.upper", digit: 1, requires: null, inHub: true }),
  tabSpec("changes", { home: "right.upper", digit: 2, requires: "worktree", inHub: false }),
  tabSpec("files", { home: "right.upper", digit: 3, requires: "worktree", inHub: false }),
  tabSpec("preview", { home: "right.upper", digit: 5, requires: "worktree", inHub: false }),
  // The project's feed of finished tasks: about the whole project, so it needs no working copy and has no key
  tabSpec("results", { home: "right.upper", digit: null, requires: null, inHub: false }),
  // The project's goal board, next to the feed of results: about the whole project, so no working copy needed
  tabSpec("goal", { home: "right.upper", digit: null, requires: null, inHub: false }),
  // The backend structure of the project (plan and code as cards): shown only while the project's toggle is on
  tabSpec("structure", { home: "right.upper", digit: null, requires: "structure", inHub: false }),
  // The artifact an agent published, opened from its chat card: beside the chat, like Claude's artifact panel. It applies only to a chat
  // that has one open (like «План»), so another chat of the project never shows an empty tab
  tabSpec("artifact", { home: "right.upper", digit: null, requires: "artifact", inHub: false }),
  // The verification ledger of the project (what `verify` passed, what is stale or failed, the time it saved): about the whole project
  tabSpec("verify", { home: "right.upper", digit: null, requires: null, inHub: false }),
  tabSpec("plan", { home: "right.upper", digit: 6, requires: "plan", inHub: false }),
  tabSpec("tasks", { home: "section.tasks", digit: 4, requires: null, inHub: true }),
  // The terminal runs in the chat's working copy: without one there is nothing to open
  tabSpec("terminal", { home: "section.terminal", digit: null, requires: "worktree", inHub: false }),
]

export const DOCK_TAB_IDS: readonly TabId[] = DOCK_TABS.map((t) => t.id)
export const UPPER_TAB_IDS: readonly UpperTabId[] = DOCK_TABS.filter((t) => t.home === "right.upper").map(
  (t) => t.id as UpperTabId,
)

const TAB_BY_ID = new Map<TabId, DockTabSpec>(DOCK_TABS.map((t) => [t.id, t]))

export function dockTab(id: TabId): DockTabSpec {
  return TAB_BY_ID.get(id)!
}

export function isTabId(value: unknown): value is TabId {
  return typeof value === "string" && TAB_BY_ID.has(value as TabId)
}

export function isSectionId(value: unknown): value is SectionId {
  return value === "tasks" || value === "terminal"
}

export function isUpperTabId(value: unknown): value is UpperTabId {
  return isTabId(value) && !isSectionId(value)
}

/** The tab bound to ⌘⌥<digit>, or null. */
export function tabForDigit(digit: number): RightTabId | null {
  const spec = DOCK_TABS.find((t) => t.digit === digit)
  return spec ? (spec.id as RightTabId) : null
}

// ============================================================================
// Sizes (section 2, 5)
// ============================================================================

export const DOCK_SIZES = {
  rightDefault: 480,
  rightMin: 320,
  rightMax: 900,
  /** The tabs on top always keep at least this much. */
  upperMin: 200,
  /** The one-line header of a section; a collapsed section is only this. */
  sectionHeader: 32,
  /** An expanded section, header included, is never lower than this. */
  sectionMin: 120,
  sectionDefault: { tasks: 240, terminal: 280 } as Readonly<Record<SectionId, number>>,
  chatMinBase: 400,
  chatMinPerPane: 300,
  /** Level B: the projects list comes back once this much spare room exists. */
  projectsRestoreMargin: 40,
} as const

/** `chatMin = max(400, 300 × split panes)`. */
export function chatMinFor(panes = 1): number {
  const n = Number.isFinite(panes) ? Math.max(1, Math.floor(panes)) : 1
  return Math.max(DOCK_SIZES.chatMinBase, DOCK_SIZES.chatMinPerPane * n)
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max))
}

// ============================================================================
// Layout and state
// ============================================================================

export interface DockSectionLayout {
  /** Expanded (the header only otherwise). */
  open: boolean
  /** Saved height with the header; only `resize` changes it. */
  height: number
}

/** What is remembered per project (`gora:dock:v1`, section 6). */
export interface DockLayout {
  v: 1
  right: {
    open: boolean
    /** Saved width; only `resize` changes it. */
    width: number
    activeUpper: UpperTabId | null
  }
  sections: Record<SectionId, DockSectionLayout>
}

/** Layout plus what is never remembered: maximized dock, level-C side. */
export interface DockState {
  layout: DockLayout
  maximized: DockId | null
  narrowSide: NarrowSide
}

/** What the active chat or Hub offers right now. */
export interface DockContext {
  hub?: boolean
  /** The chat has a working copy: «Изменения», «Файлы», «Превью», «Терминал». */
  hasWorktree?: boolean
  /** The active sub-chat has a plan: «План». */
  hasPlan?: boolean
  /** The project has «Структура бэкенда» switched on: «Структура». */
  hasStructure?: boolean
  /** The chat has an artifact open in its panel (`artifact.assetId` of the chat's content): «Артефакт». */
  hasArtifact?: boolean
  /** The level `fitLayout` reported last; level C decides what «visible» means. */
  level?: DockLevel
  /**
   * The free layout (v2) is on: the tabs that are the active tab of a group on screen, as the engine reports them.
   * Which tab is on screen is then the engine's answer, not the v1 layout's `activeUpper` and sections.
   */
  v2Shown?: readonly TabId[]
}

export function defaultDockLayout(): DockLayout {
  return {
    v: 1,
    // Open by default: the session panel is the first thing a chat shows beside it
    right: { open: true, width: DOCK_SIZES.rightDefault, activeUpper: "details" },
    sections: {
      tasks: { open: false, height: DOCK_SIZES.sectionDefault.tasks },
      terminal: { open: false, height: DOCK_SIZES.sectionDefault.terminal },
    },
  }
}

export function defaultDockState(layout: DockLayout = defaultDockLayout()): DockState {
  return { layout, maximized: null, narrowSide: "dock" }
}

/** Static bounds a saved size may take (the dynamic row budget is applied in `fitLayout`). */
export function clampSavedWidth(width: number): number {
  return Math.round(clamp(width, DOCK_SIZES.rightMin, DOCK_SIZES.rightMax))
}

export function clampSavedSectionHeight(height: number): number {
  return Math.round(Math.max(height, DOCK_SIZES.sectionMin))
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value)
}

/**
 * Tolerant parse of a stored layout: unknown fields dropped, bad values defaulted.
 *
 * A layout saved before the sections (a lower half and a dock under the chat) is carried over: an expanded lower
 * half expands «Фоновые задачи», an open bottom dock expands «Терминал» at its height and opens the right dock, so
 * whoever had the terminal at the bottom finds it in the sidebar. Tabs moved to the lower half go back on top.
 */
export function sanitizeDockLayout(raw: unknown): DockLayout {
  const d = defaultDockLayout()
  if (!raw || typeof raw !== "object") return d
  const r = raw as Record<string, any>
  const right = r.right && typeof r.right === "object" ? r.right : {}
  let open = typeof right.open === "boolean" ? right.open : d.right.open
  const sections = { tasks: { ...d.sections.tasks }, terminal: { ...d.sections.terminal } }
  if (r.sections && typeof r.sections === "object") {
    for (const id of SECTION_IDS) {
      const s = r.sections[id]
      if (!s || typeof s !== "object") continue
      if (typeof s.open === "boolean") sections[id].open = s.open
      if (finite(s.height)) sections[id].height = clampSavedSectionHeight(s.height)
    }
  } else {
    // The layout of the lower half and the bottom dock (before the sections)
    if (right.lowerCollapsed === false) sections.tasks.open = true
    const bottom = r.bottom && typeof r.bottom === "object" ? r.bottom : null
    if (bottom) {
      if (finite(bottom.height)) sections.terminal.height = clampSavedSectionHeight(bottom.height)
      if (bottom.open === true) {
        sections.terminal.open = true
        open = true
      }
    }
  }
  return {
    v: 1,
    right: {
      open,
      width: finite(right.width) ? clampSavedWidth(right.width) : d.right.width,
      activeUpper: isUpperTabId(right.activeUpper) ? right.activeUpper : d.right.activeUpper,
    },
    sections,
  }
}

// ============================================================================
// Store schema (`gora:dock:v1`)
// ============================================================================

/** `gora:dock:v1`: layouts keyed by projectId (`hub` for Hub). */
export interface DockStore {
  v: 1
  projects: Record<string, DockLayout>
  /**
   * The layout migrated from the pre-dock keys (section 6). It belongs to the
   * project the owner opens first after the migration (`adoptSeed`), then it is
   * gone: every other project starts from the default.
   */
  seed?: DockLayout
}

export const HUB_DOCK_KEY = "hub"
/** A chat without a project (should not happen in the workspace view). */
export const NO_PROJECT_DOCK_KEY = "none"

export function dockProjectKey(projectId: string | null | undefined, hub = false): string {
  if (hub) return HUB_DOCK_KEY
  return projectId ? projectId : NO_PROJECT_DOCK_KEY
}

/** Hub's dock context (rule 16): the right dock with «Фоновые» only. */
export const HUB_DOCK_CTX: DockContext = { hub: true }

/**
 * The Hub dock's context for a control outside the Hub row (the «Фоновые задачи» link). While the Hub chat is on
 * screen its row reports the measured level into the scope; taking it keeps «shown» and the toggle on level C
 * («Чат | Панель») as the dock itself and ⌘⌥4 do. Pure.
 */
export function hubDockContext(scope: { projectKey: string; ctx: DockContext }): DockContext {
  const level = scope.projectKey === HUB_DOCK_KEY ? scope.ctx.level : undefined
  return level ? { ...HUB_DOCK_CTX, level } : HUB_DOCK_CTX
}

export function emptyDockStore(): DockStore {
  return { v: 1, projects: {} }
}

export function sanitizeDockStore(raw: unknown): DockStore {
  if (!raw || typeof raw !== "object") return emptyDockStore()
  const r = raw as Record<string, any>
  const projects: Record<string, DockLayout> = {}
  if (r.projects && typeof r.projects === "object") {
    for (const [key, layout] of Object.entries(r.projects)) projects[key] = sanitizeDockLayout(layout)
  }
  const store: DockStore = { v: 1, projects }
  if (r.seed && typeof r.seed === "object") store.seed = sanitizeDockLayout(r.seed)
  return store
}

/** The layout a project shows: its own, else the migrated seed, else the default. */
export function layoutForProject(store: DockStore, projectKey: string): DockLayout {
  const own = store.projects[projectKey]
  if (own) return own
  if (store.seed && projectKey !== HUB_DOCK_KEY) return store.seed
  return defaultDockLayout()
}

/**
 * Hand the migrated seed to the first real project that shows a dock: it becomes that project's own layout (unless
 * it already has one) and leaves the store, so projects opened later start from the default (section 6). Hub and
 * a chat without a project never take it. Null: nothing to change.
 */
export function adoptSeed(store: DockStore, projectKey: string): DockStore | null {
  if (!store.seed || projectKey === HUB_DOCK_KEY || projectKey === NO_PROJECT_DOCK_KEY) return null
  const { seed, ...rest } = store
  return { ...rest, projects: store.projects[projectKey] ? store.projects : { ...store.projects, [projectKey]: seed } }
}

export function withProjectLayout(store: DockStore, projectKey: string, layout: DockLayout): DockStore {
  return { ...store, projects: { ...store.projects, [projectKey]: layout } }
}

// ============================================================================
// Applicability and containers
// ============================================================================

export function isApplicable(tab: TabId, ctx: DockContext = {}): boolean {
  const spec = dockTab(tab)
  if (ctx.hub) return spec.inHub
  if (spec.requires === "worktree") return !!ctx.hasWorktree
  if (spec.requires === "plan") return !!ctx.hasPlan
  if (spec.requires === "artifact") return !!ctx.hasArtifact
  // «Структура» is offered in every project (its tab turns the project's structure on); it used to appear only once
  // the switch deep in Settings was on, so nobody found it
  if (spec.requires === "structure") return true
  return true
}

/** The container a tab lives in. In Hub «Фоновые» is the only tab and sits on top, as a tab. */
export function containerOf(tab: TabId, ctx: DockContext = {}): ContainerId {
  if (ctx.hub && tab === "tasks") return "right.upper"
  return dockTab(tab).home
}

/** The section a container is, or null for the tabs on top. */
export function sectionOf(container: ContainerId): SectionId | null {
  return container === "section.tasks" ? "tasks" : container === "section.terminal" ? "terminal" : null
}

/** Applicable tabs of a container in catalog order. */
export function containerTabs(container: ContainerId, ctx: DockContext = {}): TabId[] {
  return DOCK_TAB_IDS.filter((tab) => isApplicable(tab, ctx) && containerOf(tab, ctx) === container)
}

/** The active tab of a container: the stored one when applicable and still there, else the first applicable. */
export function activeTabOf(layout: DockLayout, container: ContainerId, ctx: DockContext = {}): TabId | null {
  const tabs = containerTabs(container, ctx)
  if (tabs.length === 0) return null
  const stored = container === "right.upper" ? layout.right.activeUpper : sectionOf(container)
  return stored && tabs.includes(stored) ? stored : tabs[0]
}

// ============================================================================
// Resolved view
// ============================================================================

export interface DockHalfView {
  container: ContainerId
  tabs: TabId[]
  active: TabId | null
}

export interface DockSectionView {
  id: SectionId
  /** The section's tab (the same id). */
  tab: TabId
  /** Expanded. */
  open: boolean
  /** Saved height with the header. */
  height: number
}

export interface DockView {
  maximized: DockId | null
  narrowSide: NarrowSide
  right: {
    /** Open and has at least one tab or section. */
    open: boolean
    width: number
    upper: DockHalfView
    /** The applicable sections, top to bottom. */
    sections: DockSectionView[]
  }
}

export function resolveDock(state: DockState, ctx: DockContext = {}): DockView {
  const { layout } = state
  const upperTabs = containerTabs("right.upper", ctx)
  const sections: DockSectionView[] = SECTION_IDS.filter(
    (id) => isApplicable(id, ctx) && containerOf(id, ctx) === `section.${id}`,
  ).map((id) => ({ id, tab: id, open: layout.sections[id].open, height: layout.sections[id].height }))
  return {
    maximized: state.maximized,
    narrowSide: state.narrowSide,
    right: {
      open: layout.right.open && upperTabs.length + sections.length > 0,
      width: layout.right.width,
      upper: { container: "right.upper", tabs: upperTabs, active: activeTabOf(layout, "right.upper", ctx) },
      sections,
    },
  }
}

function rightOnScreen(state: DockState, view: DockView, ctx: DockContext): boolean {
  return view.right.open && !(ctx.level === "C" && state.narrowSide === "chat")
}

/**
 * Is the container on screen? Level C shows only one side. For a section this means «expanded», not «a header».
 */
export function isContainerVisible(state: DockState, container: ContainerId, ctx: DockContext = {}): boolean {
  const view = resolveDock(state, ctx)
  if (!rightOnScreen(state, view, ctx)) return false
  if (container === "right.upper") return view.right.upper.tabs.length > 0
  const section = view.right.sections.find((s) => `section.${s.id}` === container)
  return !!section && section.open
}

/** Containers with content on screen; a collapsed section is reported as "section.<id>:header". */
export function visibleContainers(state: DockState, ctx: DockContext = {}): string[] {
  const view = resolveDock(state, ctx)
  if (!rightOnScreen(state, view, ctx)) return []
  const out: string[] = []
  if (view.right.upper.tabs.length > 0) out.push("right.upper")
  for (const s of view.right.sections) out.push(s.open ? `section.${s.id}` : `section.${s.id}:header`)
  return out
}

/** The tab is the active tab of a visible container. */
export function isTabShown(state: DockState, tab: TabId, ctx: DockContext = {}): boolean {
  if (!isApplicable(tab, ctx)) return false
  if (ctx.v2Shown) return ctx.v2Shown.includes(tab) && rightOnScreen(state, resolveDock(state, ctx), ctx)
  const container = containerOf(tab, ctx)
  return isContainerVisible(state, container, ctx) && activeTabOf(state.layout, container, ctx) === tab
}

// ============================================================================
// Reducer
// ============================================================================

export type DockAction =
  /** Rule 3: shows the tab (opens the dock, activates it or expands its section). */
  | { type: "open"; tab: TabId }
  /** Rule 4: hides the container when the tab is on screen, else opens it. */
  | { type: "toggle"; tab: TabId }
  /** ⌘⇧\ and the header button «Правая панель». */
  | { type: "toggleDock"; dock: DockId }
  /** ✕ in the dock header. */
  | { type: "close"; dock: DockId }
  /** A click on a tab or on a collapsed section's header. */
  | { type: "setActive"; tab: TabId }
  /** A click on a section header (no value: toggle). */
  | { type: "toggleSection"; section: SectionId; open?: boolean }
  /** A drag: the only action that writes saved sizes. */
  | { type: "resize"; width?: number; sections?: Partial<Record<SectionId, number>> }
  /** ⌘⇧↩ / Esc. `null` returns; a dock id maximizes it (opening it). */
  | { type: "maximize"; dock: DockId | null }
  | { type: "toggleMaximize"; dock: DockId }
  /** Double click on an edge resets that size; no target resets the whole layout. */
  | { type: "reset"; target?: DockId | SectionId }
  /** Level C switch «Чат | Панель». */
  | { type: "setNarrowSide"; side: NarrowSide }

function withRight(layout: DockLayout, patch: Partial<DockLayout["right"]>): DockLayout {
  return { ...layout, right: { ...layout.right, ...patch } }
}

function withSection(layout: DockLayout, id: SectionId, patch: Partial<DockSectionLayout>): DockLayout {
  return { ...layout, sections: { ...layout.sections, [id]: { ...layout.sections[id], ...patch } } }
}

/** A tab of the strip on top: every upper tab, and «Фоновые» in Hub (where it sits beside the session panel). */
function onTop(tab: TabId, ctx: DockContext): boolean {
  return isUpperTabId(tab) || (!!ctx.hub && tab === "tasks")
}

function openTab(state: DockState, tab: TabId, ctx: DockContext): DockState {
  if (!isApplicable(tab, ctx)) return state
  let layout = state.layout
  if (!layout.right.open) layout = withRight(layout, { open: true })
  const section = sectionOf(containerOf(tab, ctx))
  if (section) {
    if (!layout.sections[section].open) layout = withSection(layout, section, { open: true })
  } else if (layout.right.activeUpper !== tab && onTop(tab, ctx)) {
    layout = withRight(layout, { activeUpper: tab as UpperTabId })
  }
  if (layout === state.layout && state.narrowSide === "dock") return state
  return { ...state, layout, narrowSide: "dock" }
}

function hideContainer(state: DockState, container: ContainerId): DockState {
  const section = sectionOf(container)
  if (section) return { ...state, layout: withSection(state.layout, section, { open: false }) }
  return {
    ...state,
    layout: withRight(state.layout, { open: false }),
    maximized: state.maximized === "right" ? null : state.maximized,
  }
}

export function dockReducer(state: DockState, action: DockAction, ctx: DockContext = {}): DockState {
  switch (action.type) {
    case "open":
      return openTab(state, action.tab, ctx)

    case "toggle": {
      if (!isApplicable(action.tab, ctx)) return state
      // With the free layout the whole dock hides, whichever group the tab sits in (there are no sections)
      if (isTabShown(state, action.tab, ctx)) return hideContainer(state, ctx.v2Shown ? "right.upper" : containerOf(action.tab, ctx))
      return openTab(state, action.tab, ctx)
    }

    case "toggleDock": {
      // The right dock on screen hides, whatever it holds (rule 13)
      const view = resolveDock(state, ctx)
      if (rightOnScreen(state, view, ctx)) return hideContainer(state, "right.upper")
      return {
        ...state,
        layout: state.layout.right.open ? state.layout : withRight(state.layout, { open: true }),
        narrowSide: "dock",
      }
    }

    case "close": {
      if (!state.layout.right.open && state.maximized !== "right") return state
      return hideContainer(state, "right.upper")
    }

    case "setActive": {
      const tab = action.tab
      if (!isApplicable(tab, ctx)) return state
      const section = sectionOf(containerOf(tab, ctx))
      if (section) {
        if (state.layout.sections[section].open) return state
        return { ...state, layout: withSection(state.layout, section, { open: true }) }
      }
      if (state.layout.right.activeUpper === tab || !onTop(tab, ctx)) return state
      return { ...state, layout: withRight(state.layout, { activeUpper: tab as UpperTabId }) }
    }

    case "toggleSection": {
      const id = action.section
      if (!isApplicable(id, ctx) || containerOf(id, ctx) !== `section.${id}`) return state
      const open = action.open ?? !state.layout.sections[id].open
      if (open === state.layout.sections[id].open) return state
      return { ...state, layout: withSection(state.layout, id, { open }) }
    }

    case "resize": {
      let layout = state.layout
      if (finite(action.width)) {
        const width = clampSavedWidth(action.width)
        if (width !== layout.right.width) layout = withRight(layout, { width })
      }
      for (const id of SECTION_IDS) {
        const value = action.sections?.[id]
        if (!finite(value)) continue
        const height = clampSavedSectionHeight(value)
        if (height !== layout.sections[id].height) layout = withSection(layout, id, { height })
      }
      return layout === state.layout ? state : { ...state, layout }
    }

    case "maximize": {
      if (action.dock === null) return state.maximized === null ? state : { ...state, maximized: null }
      if (state.maximized === action.dock) return state
      const layout = state.layout.right.open ? state.layout : withRight(state.layout, { open: true })
      return { ...state, layout, maximized: action.dock, narrowSide: "dock" }
    }

    case "toggleMaximize":
      return dockReducer(state, { type: "maximize", dock: state.maximized === action.dock ? null : action.dock }, ctx)

    case "reset": {
      const d = defaultDockLayout()
      const target = action.target
      if (target === "right") {
        return state.layout.right.width === d.right.width
          ? state
          : { ...state, layout: withRight(state.layout, { width: d.right.width }) }
      }
      if (isSectionId(target)) {
        return state.layout.sections[target].height === d.sections[target].height
          ? state
          : { ...state, layout: withSection(state.layout, target, { height: d.sections[target].height }) }
      }
      return defaultDockState(d)
    }

    case "setNarrowSide":
      return state.narrowSide === action.side ? state : { ...state, narrowSide: action.side }
  }
}

// ============================================================================
// Fit: pixel zones for a work row (sections 2 and 5)
// ============================================================================

/** A zone in work-row coordinates. `hidden`: keep it mounted at this size with `visibility:hidden`. */
export interface DockZone {
  x: number
  y: number
  w: number
  h: number
  hidden: boolean
}

export interface FitOptions {
  /** Width the projects list frees when it folds to the rail (0 or absent: nothing to fold). */
  projectsWidth?: number
  /** The projects list is folded by level B right now, so R already includes `projectsWidth`. */
  projectsAutoCollapsed?: boolean
  /** The owner brought the list back with ⌘\ while folded: never fold it again, go to C instead. */
  projectsUserExpanded?: boolean
}

export interface SectionFit {
  id: SectionId
  /** Drawn height with the header. */
  h: number
  /** Drawn expanded. */
  expanded: boolean
  /** Saved as expanded, drawn as a header because the dock is too low (not saved). */
  forcedCollapsed: boolean
}

/**
 * The drawn heights of the sections in a dock of `height` px. A collapsed section is its header. Expanded ones get
 * their saved height; when that does not fit above `upperMin` for the tabs, they shrink in proportion down to
 * `sectionMin`, and when even that does not fit the lowest expanded one folds to its header (not saved). Pure.
 */
export function fitSections(
  height: number,
  sections: ReadonlyArray<Pick<DockSectionView, "id" | "open" | "height">>,
  reserve: number = DOCK_SIZES.upperMin,
): SectionFit[] {
  const S = DOCK_SIZES
  const budget = Math.max(0, Math.floor(height) - reserve)
  const expanded = sections.map((s) => s.open)
  for (;;) {
    const open = sections.filter((_, i) => expanded[i])
    const avail = budget - (sections.length - open.length) * S.sectionHeader
    const want = open.map((s) => Math.max(S.sectionMin, Math.round(s.height)))
    const total = want.reduce((a, b) => a + b, 0)
    let heights: number[] | null = null
    if (total <= avail) heights = want
    else if (open.length * S.sectionMin <= avail) {
      const extra = total - open.length * S.sectionMin
      const room = avail - open.length * S.sectionMin
      heights = want.map((w) => S.sectionMin + Math.floor(((w - S.sectionMin) * room) / Math.max(1, extra)))
    }
    if (heights || open.length === 0) {
      let k = 0
      return sections.map((s, i) => {
        const on = expanded[i]
        const h = on ? heights![k++] : S.sectionHeader
        return { id: s.id, h, expanded: on, forcedCollapsed: s.open && !on }
      })
    }
    // Fold the lowest expanded section and try again
    expanded[expanded.lastIndexOf(true)] = false
  }
}

export interface DockFit {
  level: DockLevel
  /** Row width the zones are laid out in (R, or R + projectsWidth when B folds the list now). */
  row: number
  height: number
  chatMin: number
  /** Level B: the projects list should be folded to the rail; false: unfold it if B folded it. */
  autoCollapseProjects: boolean
  /** Level C: show the «Чат | Панель» switch in the header. */
  narrowToggle: boolean
  chat: DockZone
  right: {
    /** Visible width: `clamp(saved, 320, R − chatMin)` (≤ 900); the whole row in C or maximized. */
    width: number
    upper: DockZone
    /** The sections under the tabs, top to bottom, with their zones. */
    sections: Array<SectionFit & { zone: DockZone }>
  } | null
}

function zone(x: number, y: number, w: number, h: number, hidden = false): DockZone {
  return { x, y, w, h, hidden }
}

/**
 * Lay out the chat and the right dock in a work row `R × H`.
 *
 * Levels (section 5), with `need = chatMin + 320`:
 * - A: `R ≥ need` (or the right dock is closed): the dock only narrows to 320.
 * - B: `R < need`, the dock is open and folding the projects list makes it fit:
 *   `autoCollapseProjects` and the zones are laid out for `R + projectsWidth`.
 *   While folded, the list comes back once `R − projectsWidth ≥ need + 40`.
 * - C: still no room (or the owner unfolded the list): chat and dock take
 *   the whole row in turn (`view.narrowSide`), the other side is hidden.
 *
 * Saved sizes are never written here.
 */
export function fitLayout(R: number, H: number, chatMin: number, view: DockView, opts: FitOptions = {}): DockFit {
  const S = DOCK_SIZES
  const measured = Math.max(0, Math.floor(R))
  const height = Math.max(0, Math.floor(H))
  const projectsWidth = Math.max(0, Math.floor(opts.projectsWidth ?? 0))
  const need = chatMin + S.rightMin
  const rightWanted = view.right.open

  let level: DockLevel = "A"
  let row = measured
  let autoCollapseProjects = false

  if (rightWanted && view.maximized === "right") {
    // A maximized dock takes the whole row anyway: leave the projects list as it is.
    autoCollapseProjects = !!opts.projectsAutoCollapsed
  } else if (rightWanted) {
    if (opts.projectsAutoCollapsed) {
      const unfolded = measured - projectsWidth
      if (projectsWidth > 0 && unfolded >= need + S.projectsRestoreMargin) {
        row = unfolded
      } else if (measured >= need) {
        level = "B"
        autoCollapseProjects = true
      } else {
        level = "C"
        autoCollapseProjects = true
      }
    } else if (measured >= need) {
      level = "A"
    } else if (projectsWidth > 0 && !opts.projectsUserExpanded && measured + projectsWidth >= need) {
      level = "B"
      autoCollapseProjects = true
      row = measured + projectsWidth
    } else {
      level = "C"
      if (projectsWidth > 0 && !opts.projectsUserExpanded) {
        autoCollapseProjects = true
        row = measured + projectsWidth
      }
    }
  } else if (opts.projectsAutoCollapsed) {
    // Nothing needs the room: give the list back.
    row = Math.max(0, measured - projectsWidth)
  }

  const narrow = level === "C"
  const dockSide = view.narrowSide === "dock"

  let right: DockFit["right"] = null
  let chatWidth = row
  if (rightWanted) {
    const width = narrow || view.maximized === "right"
      ? row
      : Math.round(clamp(view.right.width, S.rightMin, Math.min(S.rightMax, row - chatMin)))
    const sideBySide = !narrow && view.maximized !== "right"
    const x = sideBySide ? row - width : 0
    if (sideBySide) chatWidth = row - width
    const hidden = narrow && !dockSide
    const fits = fitSections(height, view.right.sections, view.right.upper.tabs.length > 0 ? S.upperMin : 0)
    const sectionsHeight = fits.reduce((sum, s) => sum + s.h, 0)
    const upperHeight = Math.max(0, height - sectionsHeight)
    let y = upperHeight
    const sections = fits.map((s) => {
      const z = zone(x, y, width, s.h, hidden)
      y += s.h
      return { ...s, zone: z }
    })
    right = { width, upper: zone(x, 0, width, upperHeight, hidden), sections }
  }

  const chatHidden = (narrow && dockSide && rightWanted) || view.maximized === "right"
  const chat = zone(0, 0, chatWidth, height, chatHidden)

  return { level, row, height, chatMin, autoCollapseProjects, narrowToggle: narrow, chat, right }
}

/** The zones that are on screen (not hidden), for overlap checks and debugging. */
export function visibleZones(fit: DockFit): Array<{ id: string; zone: DockZone }> {
  const all: Array<{ id: string; zone: DockZone | null }> = [
    { id: "chat", zone: fit.chat },
    { id: "right.upper", zone: fit.right?.upper ?? null },
    ...(fit.right?.sections ?? []).map((s) => ({ id: `section.${s.id}`, zone: s.zone })),
  ]
  return all.filter((z): z is { id: string; zone: DockZone } => !!z.zone && !z.zone.hidden && z.zone.w > 0 && z.zone.h > 0)
}

// ============================================================================
// Content per chat (`gora:dock:chat:v1`, section 6)
// ============================================================================

/** What a link from the chat selects when it opens a tab (rule 10). */
export type DockReveal =
  /** A task card → «Фоновые» with that task. */
  | { kind: "task"; taskId: string }
  /** A plan card → «План». */
  | { kind: "plan"; planPath?: string }
  /** A git badge → «Изменения» with that file. */
  | { kind: "change"; path: string }
  /** A file link or ⌘P → «Файлы»; `fromChanges` keeps «← Изменения» to the same selection. */
  | { kind: "file"; path: string; line?: number; fromChanges?: boolean }
  /** A file an agent sent (or a path it wrote) → «Файлы», shown from the asset store, not from the working copy. */
  | { kind: "asset"; asset: ChatFileRef }
  /** A published artifact (`gora-asset://` of a `chat-artifact` version) → «Артефакт», shown in its own panel. */
  | { kind: "artifact"; assetId: string }

export interface DockChatContent {
  changes?: {
    selectedFile?: string | null
    segment?: "changes" | "history"
    commitDraft?: string
  }
  files?: {
    openFile?: string | null
    /** A file from chat (asset store): shown instead of `openFile` while set. */
    openAsset?: ChatFileRef | null
    /** ‹ › history of opened files. */
    history?: string[]
    historyIndex?: number
    expanded?: string[]
    /** «← Изменения»: the diff selection the file was opened from. */
    backToChanges?: string | null
  }
  preview?: { url?: string | null }
  /** The artifact the «Артефакт» tab shows: the asset id of one of its versions (the viewer resolves the rest). */
  artifact?: { assetId: string | null }
  tasks?: { selectedTaskId?: string | null }
}

export interface DockChatStore {
  v: 1
  /** Most recently used first; at most `DOCK_CHAT_LIMIT` entries. */
  order: string[]
  chats: Record<string, DockChatContent>
}

export const DOCK_CHAT_LIMIT = 200
export const FILES_HISTORY_LIMIT = 50

export function emptyDockChatStore(): DockChatStore {
  return { v: 1, order: [], chats: {} }
}

export function sanitizeDockChatStore(raw: unknown): DockChatStore {
  if (!raw || typeof raw !== "object") return emptyDockChatStore()
  const r = raw as Record<string, any>
  const chats: Record<string, DockChatContent> =
    r.chats && typeof r.chats === "object" ? (r.chats as Record<string, DockChatContent>) : {}
  const order = Array.isArray(r.order) ? r.order.filter((id: unknown): id is string => typeof id === "string" && id in chats) : []
  for (const id of Object.keys(chats)) if (!order.includes(id)) order.push(id)
  return trimChatStore({ v: 1, order, chats })
}

function trimChatStore(store: DockChatStore, limit = DOCK_CHAT_LIMIT): DockChatStore {
  if (store.order.length <= limit) return store
  const order = store.order.slice(0, limit)
  const chats: Record<string, DockChatContent> = {}
  for (const id of order) chats[id] = store.chats[id]
  return { v: 1, order, chats }
}

/** Write one chat's content and move it to the front; the oldest chats beyond the limit are evicted. */
export function updateChatContent(
  store: DockChatStore,
  chatId: string,
  update: (prev: DockChatContent) => DockChatContent,
  limit = DOCK_CHAT_LIMIT,
): DockChatStore {
  const prev = store.chats[chatId] ?? {}
  const next = update(prev)
  const order = [chatId, ...store.order.filter((id) => id !== chatId)]
  return trimChatStore({ v: 1, order, chats: { ...store.chats, [chatId]: next } }, limit)
}

/** Apply a reveal from a chat link to that chat's content. */
export function applyReveal(content: DockChatContent, reveal: DockReveal): DockChatContent {
  switch (reveal.kind) {
    case "task":
      return { ...content, tasks: { ...content.tasks, selectedTaskId: reveal.taskId } }
    case "plan":
      return content
    case "change":
      return { ...content, changes: { ...content.changes, selectedFile: reveal.path, segment: "changes" } }
    case "asset":
      return { ...content, files: { ...content.files, openAsset: reveal.asset, backToChanges: null } }
    case "artifact":
      return { ...content, artifact: { assetId: reveal.assetId } }
    case "file": {
      const files = content.files ?? {}
      const history = files.history ?? []
      const index = files.historyIndex ?? history.length - 1
      let nextHistory = history
      let nextIndex = index
      if (history[index] !== reveal.path) {
        nextHistory = [...history.slice(0, index + 1), reveal.path].slice(-FILES_HISTORY_LIMIT)
        nextIndex = nextHistory.length - 1
      }
      return {
        ...content,
        files: {
          ...files,
          openFile: reveal.path,
          openAsset: null,
          history: nextHistory,
          historyIndex: nextIndex,
          backToChanges: reveal.fromChanges ? (content.changes?.selectedFile ?? null) : null,
        },
      }
    }
  }
}

/** ‹ › in «Файлы»: step through the chat's file history. */
export function stepFilesHistory(content: DockChatContent, delta: -1 | 1): DockChatContent {
  const files = content.files ?? {}
  const history = files.history ?? []
  if (history.length === 0) return content
  const index = clamp((files.historyIndex ?? history.length - 1) + delta, 0, history.length - 1)
  if (index === files.historyIndex) return content
  return { ...content, files: { ...files, historyIndex: index, openFile: history[index], openAsset: null, backToChanges: null } }
}

/** The tab a reveal belongs to. */
export function tabForReveal(reveal: DockReveal): RightTabId {
  switch (reveal.kind) {
    case "task":
      return "tasks"
    case "plan":
      return "plan"
    case "artifact":
      return "artifact"
    case "change":
      return "changes"
    case "file":
    case "asset":
      return "files"
  }
}
