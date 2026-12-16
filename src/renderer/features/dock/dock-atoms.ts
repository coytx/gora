/**
 * Dock state in jotai (spec section 6).
 *
 * - `gora:dock:v1` (profile-scoped, shared by the windows of a profile): the
 *   layout of each project, `hub` for Hub. Read with `dockStateAtomFamily`.
 * - `gora:dock:chat:v1`: content per chat (selected diff file, open file and
 *   its history, preview URL…), at most 200 chats. `dockChatContentAtomFamily`.
 * - Runtime only: maximized dock, level-C side, dots, focus requests.
 *
 * The layout is written only through `dockDispatchAtom` (wrapped by `useDock`),
 * so no stray setter can toggle a dock on its own (rule 14).
 */
import { atom, type Getter, type Setter } from "jotai"
import { atomFamily, atomWithStorage, createJSONStorage } from "jotai/utils"
import { atomWithProfileStorage, profileStorage, readProfileItem, writeProfileItem } from "../../lib/profile-storage"
import { getProfileKey, LOCAL_PROFILE_KEY } from "../../lib/runtime-target"
import { readWindowProfileItem, removeWindowProfileItem } from "../../lib/window-storage"
import {
  type DockAction,
  type DockChatContent,
  type DockChatStore,
  type DockContext,
  type DockId,
  type DockLevel,
  type DockReveal,
  type DockState,
  type DockStore,
  type NarrowSide,
  type TabId,
  NO_PROJECT_DOCK_KEY,
  RIGHT_DOCK_SELECTOR,
  adoptSeed,
  applyReveal,
  dockReducer,
  emptyDockChatStore,
  emptyDockStore,
  isApplicable,
  isTabShown,
  layoutForProject,
  sanitizeDockChatStore,
  sanitizeDockStore,
  updateChatContent,
  withProjectLayout,
} from "./dock-model"
import { type DockMigrationIO, type LegacyKey, migrateDockStorage } from "./migrate"
import { dockV2ActivateAtom, dockV2ShownAtom } from "./dock-v2-runtime"

export const DOCK_STORAGE_KEY = "gora:dock:v1"
export const DOCK_CHAT_STORAGE_KEY = "gora:dock:chat:v1"
/** The one-time hint after the layouts were reset to the new default: `pending` until the owner dismisses it. */
export const DOCK_HINT_STORAGE_KEY = "gora:dock:hint:v3"

/** The old atoms are gone, so the migration removes the old keys once the new one is written. */
export const DOCK_REMOVE_LEGACY_KEYS = true

// ============================================================================
// Migration (runs before the first read of `gora:dock:v1` per profile)
// ============================================================================

function browserStorage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage
  } catch {
    return null
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/** localStorage IO for the migration: window keys of every window of this profile. */
export function browserDockMigrationIO(storage: Storage): DockMigrationIO {
  const removeEverywhere = (legacy: LegacyKey) => {
    if (legacy.scope === "plain") {
      storage.removeItem(legacy.key)
      return
    }
    removeWindowProfileItem(legacy.key)
    const profileKey = getProfileKey()
    const key = escapeRegExp(legacy.key)
    const scoped = new RegExp(`^[^:]+:${escapeRegExp(profileKey)}:${key}$`)
    const unscoped = profileKey === LOCAL_PROFILE_KEY ? new RegExp(`^[^:]+:${key}$`) : null
    const doomed: string[] = []
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i)
      if (k && (scoped.test(k) || unscoped?.test(k))) doomed.push(k)
    }
    for (const k of doomed) storage.removeItem(k)
  }
  return {
    readTarget: () => readProfileItem(DOCK_STORAGE_KEY, storage),
    writeTarget: (value) => writeProfileItem(DOCK_STORAGE_KEY, value, storage),
    readLegacy: (legacy) => (legacy.scope === "window" ? readWindowProfileItem(legacy.key) : storage.getItem(legacy.key)),
    removeLegacy: removeEverywhere,
  }
}

const migratedProfiles = new Set<string>()

/** Run the dock migration once per profile and session. Never throws. */
export function ensureDockMigration(): void {
  let profileKey: string
  try {
    profileKey = getProfileKey()
  } catch {
    return
  }
  if (migratedProfiles.has(profileKey)) return
  migratedProfiles.add(profileKey)
  const storage = browserStorage()
  if (!storage) return
  try {
    const result = migrateDockStorage(browserDockMigrationIO(storage), { removeLegacy: DOCK_REMOVE_LEGACY_KEYS })
    if (result.error) {
      migratedProfiles.delete(profileKey)
      console.warn("[dock] migration failed, old keys kept:", result.error)
    }
  } catch (error) {
    migratedProfiles.delete(profileKey)
    console.warn("[dock] migration failed:", error)
  }
}

/** Tests only. */
export function resetDockMigrationForTests(): void {
  migratedProfiles.clear()
}

// ============================================================================
// Persisted atoms
// ============================================================================

const dockStoreStorage = createJSONStorage<DockStore>(() => ({
  getItem: (key) => {
    ensureDockMigration()
    return profileStorage.getItem(key)
  },
  setItem: (key, value) => profileStorage.setItem(key, value),
  removeItem: (key) => profileStorage.removeItem(key),
  subscribe: profileStorage.subscribe,
}))

const dockChatStorage = createJSONStorage<DockChatStore>(() => profileStorage)

/** Raw `gora:dock:v1`. Internal: write through `dockDispatchAtom`. */
const dockStoreRawAtom = atomWithStorage<DockStore>(DOCK_STORAGE_KEY, emptyDockStore(), dockStoreStorage, {
  getOnInit: true,
})

/** `gora:dock:v1`, sanitized (read-only). */
export const dockStoreAtom = atom((get) => sanitizeDockStore(get(dockStoreRawAtom)))

const dockChatStoreRawAtom = atomWithStorage<DockChatStore>(
  DOCK_CHAT_STORAGE_KEY,
  emptyDockChatStore(),
  dockChatStorage,
  { getOnInit: true },
)

/** `gora:dock:chat:v1`, sanitized (read-only). */
export const dockChatStoreAtom = atom((get) => sanitizeDockChatStore(get(dockChatStoreRawAtom)))

export type DockHintState = "none" | "pending" | "shown"

/** The one-time hint: `pending` after the saved layouts were reset to the new default, `shown` once dismissed. */
export const dockHintAtom = atomWithProfileStorage<DockHintState>(DOCK_HINT_STORAGE_KEY, "none", { getOnInit: true })

// ============================================================================
// Runtime atoms (never persisted)
// ============================================================================

interface DockRuntime {
  maximized: DockId | null
  narrowSide: NarrowSide
}

/** A narrow row shows the chat until the owner asks for the panel: the dock is open by default and must not hide the chat. */
const DEFAULT_RUNTIME: DockRuntime = { maximized: null, narrowSide: "chat" }

const dockRuntimeAtom = atom<Record<string, DockRuntime>>({})

/** Unseen-activity dots per project: a new background task, a new plan (rule 9). */
const dockDotsRawAtom = atom<Record<string, Partial<Record<TabId, true>>>>({})

export const dockDotsAtomFamily = atomFamily((projectKey: string) =>
  atom((get) => get(dockDotsRawAtom)[projectKey] ?? {}),
)

/** Set by the dock after «Открыть X»: the tab takes focus and shows `reveal`. */
export interface DockFocusRequest {
  projectKey: string
  chatId: string | null
  tab: TabId
  reveal?: DockReveal
  /** Increments on every request, so the same tab can be focused twice. */
  nonce: number
}

const dockFocusRequestRawAtom = atom<DockFocusRequest | null>(null)
export const dockFocusRequestAtom = atom((get) => get(dockFocusRequestRawAtom))

// ============================================================================
// Scope: which project/chat the dock belongs to right now
// ============================================================================

export interface DockScope {
  /** `dockProjectKey(projectId, hub)`. */
  projectKey: string
  chatId: string | null
  ctx: DockContext
}

const dockScopeRawAtom = atom<DockScope>({ projectKey: NO_PROJECT_DOCK_KEY, chatId: null, ctx: {} })

/** The scope the active chat (or Hub) provided; actions without an explicit project use it. */
export const dockScopeAtom = atom(
  (get) => get(dockScopeRawAtom),
  (get, set, incoming: DockScope) => {
    const prev = get(dockScopeRawAtom)
    // The level comes from the layout measurement (`dockLevelWriteAtom`); a scope without one keeps it.
    const next: DockScope =
      incoming.ctx.level === undefined && prev.ctx.level !== undefined
        ? { ...incoming, ctx: { ...incoming.ctx, level: prev.ctx.level } }
        : incoming
    // The migrated seed goes to the first project that shows a dock, and only to it (section 6)
    const adopted = adoptSeed(get(dockStoreAtom), next.projectKey)
    if (adopted) set(dockStoreRawAtom, adopted)
    if (
      prev.projectKey === next.projectKey &&
      prev.chatId === next.chatId &&
      !!prev.ctx.hub === !!next.ctx.hub &&
      !!prev.ctx.hasWorktree === !!next.ctx.hasWorktree &&
      !!prev.ctx.hasPlan === !!next.ctx.hasPlan &&
      !!prev.ctx.hasStructure === !!next.ctx.hasStructure &&
      !!prev.ctx.hasArtifact === !!next.ctx.hasArtifact &&
      prev.ctx.level === next.ctx.level
    ) {
      return
    }
    set(dockScopeRawAtom, next)
  },
)

// ============================================================================
// Derived state per project
// ============================================================================

function readState(get: Getter, projectKey: string): DockState {
  const layout = layoutForProject(get(dockStoreAtom), projectKey)
  const runtime = get(dockRuntimeAtom)[projectKey] ?? DEFAULT_RUNTIME
  return { layout, maximized: runtime.maximized, narrowSide: runtime.narrowSide }
}

/** Layout + runtime of a project (read-only). */
export const dockStateAtomFamily = atomFamily((projectKey: string) => atom((get) => readState(get, projectKey)))

/** Content of one chat (read-only); write through `dockChatContentWriteAtom`. */
export const dockChatContentAtomFamily = atomFamily((chatId: string) =>
  atom((get): DockChatContent => get(dockChatStoreAtom).chats[chatId] ?? {}),
)

/** Update one chat's content (moves it to the front of the 200-chat window). */
export const dockChatContentWriteAtom = atom(
  null,
  (get, set, arg: { chatId: string; update: (prev: DockChatContent) => DockChatContent }) => {
    set(dockChatStoreRawAtom, updateChatContent(get(dockChatStoreAtom), arg.chatId, arg.update))
  },
)

// ============================================================================
// The one writer
// ============================================================================

export type DockCommand = DockAction & {
  /** Default: the current scope's project. */
  projectKey?: string
  /** Default: the current scope's context. */
  ctx?: DockContext
  /** Default: the current scope's chat (for `reveal`). */
  chatId?: string | null
  /** open/toggle: what the tab should select (rule 10). */
  reveal?: DockReveal
  /** open/toggle: request focus for the tab (default true, rule 3c). */
  focus?: boolean
}

export interface DockCommandResult {
  changed: boolean
  /** For tab actions: the tab is on screen afterwards. */
  shown?: boolean
}

let focusNonce = 0

function setDot(get: Getter, set: Setter, projectKey: string, tab: TabId, on: boolean) {
  const all = get(dockDotsRawAtom)
  const current = all[projectKey] ?? {}
  if (!!current[tab] === on) return
  const next = { ...current }
  if (on) next[tab] = true
  else delete next[tab]
  set(dockDotsRawAtom, { ...all, [projectKey]: next })
}

/**
 * Apply a dock action. `useDock()` wraps this; outside React (agents-actions)
 * call `appStore.set(dockDispatchAtom, { type: "toggle", tab: "terminal" })`.
 */
export const dockDispatchAtom = atom(null, (get, set, command: DockCommand): DockCommandResult => {
  const scope = get(dockScopeRawAtom)
  const projectKey = command.projectKey ?? scope.projectKey
  const givenCtx = command.ctx ?? scope.ctx
  // An artifact card opens the tab for the artifact it carries: the chat's record is written below, so the tab applies already
  // (the scope catches up one render later); the plan card does the same by passing `hasPlan`
  const baseCtx: DockContext =
    command.reveal?.kind === "artifact" && !givenCtx.hub && (command.type === "open" || command.type === "toggle") ? { ...givenCtx, hasArtifact: true } : givenCtx
  // The free layout answers «which tab is on screen» itself (the engine reports it)
  // Once the engine of this project has reported what it shows, that is the answer; before it (the chat is still
  // loading) the model's own view stands in
  const engineShown = get(dockV2ShownAtom)[projectKey]
  const ctx: DockContext = engineShown ? { ...baseCtx, v2Shown: engineShown } : baseCtx
  const chatId = command.chatId !== undefined ? command.chatId : scope.chatId
  const { reveal, focus } = command
  // The extra command fields are ignored by the reducer.
  const action: DockAction = command
  const prev = readState(get, projectKey)
  const next = dockReducer(prev, action, ctx)

  if (next.layout !== prev.layout) {
    set(dockStoreRawAtom, withProjectLayout(get(dockStoreAtom), projectKey, next.layout))
  }
  if (next.maximized !== prev.maximized || next.narrowSide !== prev.narrowSide) {
    set(dockRuntimeAtom, {
      ...get(dockRuntimeAtom),
      [projectKey]: { maximized: next.maximized, narrowSide: next.narrowSide },
    })
  }

  // A dot means «new since this tab was last on screen»: whatever brought it on screen clears it
  const dots = get(dockDotsRawAtom)[projectKey]
  if (dots) {
    for (const tab of Object.keys(dots) as TabId[]) {
      if (isTabShown(next, tab, ctx)) setDot(get, set, projectKey, tab, false)
    }
  }

  const result: DockCommandResult = { changed: next !== prev }
  if (action.type === "open" || action.type === "toggle" || action.type === "setActive") {
    const tab = action.tab
    // The engine has not seen this change yet, so its list of shown tabs is stale: the tab is on screen when it
    // applies and the command did not hide it (a toggle of a tab that was shown)
    const shown = engineShown
      ? isApplicable(tab, ctx) && !(action.type === "toggle" && isTabShown(prev, tab, ctx))
      : isTabShown(next, tab, ctx)
    result.shown = shown
    if (engineShown && shown) set(dockV2ActivateAtom, { projectKey, tab, nonce: ++focusNonce })
    if (shown) {
      if (reveal && chatId) {
        set(dockChatStoreRawAtom, updateChatContent(get(dockChatStoreAtom), chatId, (c) => applyReveal(c, reveal)))
      }
      if (action.type !== "setActive" && focus !== false) {
        set(dockFocusRequestRawAtom, { projectKey, chatId, tab, reveal, nonce: ++focusNonce })
      }
    }
  }
  return result
})

/** Light or clear a tab's dot (a new background task, a new plan). Opening the tab clears it. */
export const dockDotWriteAtom = atom(
  null,
  (get, set, arg: { tab: TabId; on: boolean; projectKey?: string }) => {
    setDot(get, set, arg.projectKey ?? get(dockScopeRawAtom).projectKey, arg.tab, arg.on)
  },
)

/** What the last fit of a project measured: its level and whether the right dock was in it. */
const dockLastFitAtom = atom<{ projectKey: string; level: DockLevel; rightOpen: boolean } | null>(null)

/** The side of «Чат | Панель» that holds the focus: the dock only when the focus is inside it. */
export function focusedNarrowSide(doc: Document | null = typeof document === "undefined" ? null : document): NarrowSide {
  const active = doc?.activeElement
  return active instanceof Element && active.closest(RIGHT_DOCK_SELECTOR) ? "dock" : "chat"
}

export interface DockLevelReport {
  level: DockLevel
  /** The right dock is part of this fit (open). Default: unknown, treated as «was not open». */
  rightOpen?: boolean
  /** Level C after a resize: the side to show. Default: the side that holds the focus. */
  focusSide?: NarrowSide
}

/**
 * The level `fitLayout` reported, kept in the scope so «visible» follows level C.
 *
 * Entering C because the row got narrower while the right dock was already open (a window drag, the projects list
 * coming back) keeps the side that holds the focus, the chat by default: the owner may be typing. Entering C because
 * the dock was just opened keeps what the open set (the dock side), so the open is seen.
 */
export const dockLevelWriteAtom = atom(null, (get, set, report: DockLevel | DockLevelReport) => {
  const { level, rightOpen = false, focusSide } = typeof report === "string" ? { level: report } as DockLevelReport : report
  const scope = get(dockScopeRawAtom)
  const last = get(dockLastFitAtom)
  const sameProject = last?.projectKey === scope.projectKey
  if (sameProject && last.level !== "C" && last.rightOpen && level === "C" && rightOpen) {
    const side = focusSide ?? focusedNarrowSide()
    const runtime = get(dockRuntimeAtom)[scope.projectKey] ?? DEFAULT_RUNTIME
    if (runtime.narrowSide !== side) {
      set(dockRuntimeAtom, { ...get(dockRuntimeAtom), [scope.projectKey]: { ...runtime, narrowSide: side } })
    }
  }
  if (!sameProject || last.level !== level || last.rightOpen !== rightOpen) {
    set(dockLastFitAtom, { projectKey: scope.projectKey, level, rightOpen })
  }
  if (scope.ctx.level === level) return
  set(dockScopeRawAtom, { ...scope, ctx: { ...scope.ctx, level } })
})
