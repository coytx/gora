"use client"

import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { useHubModelPurpose } from "../settings/models/use-models-config"
import { atom, useAtom, useAtomValue } from "jotai"
import { dockScopeAtom } from "../dock/dock-atoms"
import { HUB_DOCK_KEY, hubDockContext } from "../dock/dock-model"
import { useDock } from "../dock/use-dock"
import { trpc } from "../../lib/trpc"
import { useT } from "../../lib/i18n"
import { profileStorage } from "../../lib/profile-storage"
import { getProfileKey } from "../../lib/runtime-target"
import { activeHubModeIdAtom } from "../agents/atoms"
import { ChatView } from "../agents/main/active-chat"
import { ChatOpenSkeleton } from "../agents/ui/chat-open-skeleton"
import { useDockHotkeys } from "../agents/main/chat-docks"
import { IconAction } from "../../components/ui/icon-action"
import { BackgroundTasks, BackgroundTasksRunning } from "../../icons/gora"
import { useAgentSubChatStore } from "../agents/stores/sub-chat-store"
import { useChatViewVisible } from "../agents/context/chat-view-visibility"
import { useBackgroundTasks } from "../background-tasks/use-background-tasks"
import { HUB_TASKS_EMPTY_GRACE_MS, shouldFoldEmptyHubTasks } from "./hub-tasks-panel"
import { DashboardSidebarToggle } from "./dashboard-sidebar-toggle"
import { NavigationButtons } from "../layout/dashboard-navigation"
import { readHubOpenMemory, rememberHubOpenMemory } from "./hub-open-memory"
import { readHubSelection, rememberHubSelection } from "./hub-selection-storage"
import { resolveHubOpenSubChatId } from "./hub-chat-selection"
import { ClearChatMenu } from "../agents/ui/clear-chat-menu"
import { HubSubagentsButton } from "./hub-subagents-button"
import { isSubagentItem } from "../background-tasks/subagent-list"
import { TelegramMirrorToggle } from "../agents/ui/telegram-mirror-toggle"
import { HubModeEditor } from "./hub-mode-editor"
import { HubModeSwitcher } from "./hub-mode-switcher"
import { HubSnake } from "./hub-snake"
import { hubModeItems, resolveHubModeSelection } from "./hub-mode-selection"
import { usePhoneShell } from "../mobile-shell/viewport"
import { PhoneHubTitle } from "../mobile-shell/phone/areas/chat/hub-title"

/**
 * In-memory cache of the Hub chat id (session-scoped). ensureMain is a
 * mutation that touches the DB, so we only call it once per app session.
 * Keyed by `${profileKey}:${scope}` so a server profile never reuses the
 * local profile's Hub chat id (server-runtime S10).
 */
const hubMainChatIdAtom = atom<Record<string, string>>({})
const hubCacheKey = (scope: string) => `${getProfileKey()}:${scope}`

/**
 * Hub chat chrome: the personality title above the feed (in the feed's own
 * column, no bar and no line) and, only while background tasks run, a quiet
 * «Фоновые задачи · N». The sections live in the rail, not here.
 */
export function HubChatView() {
  const t = useT()
  const scope = trpc.diary.draftScope.useQuery()
  // What the last run opened: the Hub shows its stored chat at once; the server's answers are checked in the background.
  const [remembered] = useState(() => readHubOpenMemory(profileStorage))
  const scopeValue = scope.data ?? remembered?.scope
  if (!scopeValue) {
    if (scope.isError) return <div className="p-6 text-body text-muted-foreground">{t("hub.chat.profileFailed")}</div>
    return <ChatOpenSkeleton withHeader />
  }
  return (
    <ProfileHubChatView
      key={scopeValue}
      scope={scopeValue}
      rememberedChatId={remembered?.scope === scopeValue ? remembered.chatId : null}
    />
  )
}

function ProfileHubChatView({ scope, rememberedChatId }: { scope: string; rememberedChatId: string | null }) {
  const t = useT()
  const phone = usePhoneShell()
  const [cachedHubChats, setCachedHubChats] = useAtom(hubMainChatIdAtom)
  // Verified this session (by ensureMain), else the one remembered from the last run, which ensureMain then confirms.
  const sessionHubChatId = cachedHubChats[hubCacheKey(scope)] ?? null
  const cachedHubChatId = sessionHubChatId ?? rememberedChatId
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  // profileStorage namespaces the persisted selection by profile (legacy key migrates once).
  const pinnedSelection = useRef(readHubSelection(profileStorage, scope))
  const setChatId = useAgentSubChatStore((s) => s.setChatId)
  const addToOpenSubChats = useAgentSubChatStore((s) => s.addToOpenSubChats)
  const setActiveSubChat = useAgentSubChatStore((s) => s.setActiveSubChat)
  const [activeModeId, setActiveModeId] = useAtom(activeHubModeIdAtom)
  const started = useRef(false)
  // The Hub stays mounted behind the workspace view; it may only drive the
  // shared sub-chat store while it is the visible view.
  const visible = useChatViewVisible()
  const visibleRef = useRef(visible)
  visibleRef.current = visible
  const pendingHydration = useRef<(() => void) | null>(null)
  const [editorOpen, setEditorOpen] = useState(false)
  const [editingMode, setEditingMode] = useState<{
    id: string
    name: string
    systemPrompt: string
  } | null>(null)

  const modesQuery = trpc.chatModes.list.useQuery(undefined, {
    staleTime: 30_000,
    retry: 2,
  })
  // The server's active mode is what the next turn uses: the header follows it
  // (another window, the phone or another profile may have changed it) and
  // only an explicit choice here writes it.
  const activeModeQuery = trpc.chatModes.getActive.useQuery(undefined, {
    staleTime: 0,
    refetchOnWindowFocus: true,
    retry: 2,
  })
  const utils = trpc.useUtils()
  const setActiveMutation = trpc.chatModes.setActive.useMutation()
  const [pendingModeId, setPendingModeId] = useState<string | null>(null)
  const shownModeId = resolveHubModeSelection({
    modeIds: (modesQuery.data ?? []).map((m) => m.id),
    serverActiveId: activeModeQuery.isSuccess ? activeModeQuery.data?.id ?? null : undefined,
    pendingId: pendingModeId,
    localId: activeModeId,
  })
  useEffect(() => {
    if (shownModeId && shownModeId !== activeModeId) setActiveModeId(shownModeId)
  }, [shownModeId, activeModeId, setActiveModeId])
  // A personality the cached list does not know yet (just created, or made on
  // another device): fetch the list again once instead of waiting 30 s.
  const listRefetchedFor = useRef<string | null>(null)
  const shownMissing = Boolean(shownModeId && modesQuery.isSuccess && !modesQuery.data?.some((m) => m.id === shownModeId))
  useEffect(() => {
    if (!shownMissing || !shownModeId || listRefetchedFor.current === shownModeId) return
    listRefetchedFor.current = shownModeId
    void utils.chatModes.list.invalidate()
  }, [shownMissing, shownModeId, utils])
  const chooseMode = (id: string) => {
    setPendingModeId(id)
    setActiveModeId(id)
    setActiveMutation.mutate({ id }, {
      onSettled: () => {
        void utils.chatModes.getActive.invalidate().finally(() => {
          if (mounted.current) setPendingModeId((current) => (current === id ? null : current))
        })
      },
    })
  }

  const ensureMain = trpc.chats.ensureMain.useMutation({
    onSuccess: (chat) => {
      if (!mounted.current || !chat?.id) return
      rememberHubOpenMemory(profileStorage, { scope, chatId: chat.id })
      // The remembered chat was already showing: it stays only when its open tab is the one the Hub should show
      // (an empty tab remembered from Cmd+T, /clear or another device must not hide the saved conversation).
      const shownSubChatId = useAgentSubChatStore.getState().activeSubChatId
      const confirmedRemembered = chat.id === rememberedChatId && shownSubChatId !== null && shownSubChatId === resolveHubOpenSubChatId({
        pinnedSubChatId: shownSubChatId,
        canonicalSubChatId: chat.canonicalSubChatId,
        persistedActiveSubChatId: shownSubChatId,
        subChats: chat.subChats ?? [],
      })
      // Do NOT write the Hub id into selectedAgentChatIdAtom: Hub chats are
      // excluded from chats.list, so the workspace stale-selection guard would
      // reset it and wipe the sub-chat store. ChatView receives chatId as a prop.
      setCachedHubChats(previous => ({ ...previous, [hubCacheKey(scope)]: chat.id }))
      const hydrate = () => {
        const saved = pinnedSelection.current
        setChatId(chat.id)
        // setChatId synchronously loads this Hub's persisted tab state. Reading
        // before it would inspect whichever workspace happened to be open.
        const persistedActiveSubChatId =
          useAgentSubChatStore.getState().activeSubChatId
        const pinned = saved?.chatId === chat.id ? saved.subChatId : null
        const canonicalSubChatId = resolveHubOpenSubChatId({
          pinnedSubChatId: pinned,
          canonicalSubChatId: chat.canonicalSubChatId,
          persistedActiveSubChatId,
          subChats: chat.subChats ?? [],
        })
        if (canonicalSubChatId) {
          // Hub hides the normal tab selector. Explicitly replace a stale
          // localStorage selection so an empty tab cannot mask saved history.
          addToOpenSubChats(canonicalSubChatId)
          setActiveSubChat(canonicalSubChatId)
          pinnedSelection.current = { chatId: chat.id, subChatId: canonicalSubChatId }
          rememberHubSelection(profileStorage, scope, chat.id, useAgentSubChatStore.getState())
        }
      }
      if (confirmedRemembered) return
      if (visibleRef.current) hydrate()
      else pendingHydration.current = hydrate
    },
  })

  useEffect(() => {
    if (started.current || ensureMain.isPending || ensureMain.data) return
    started.current = true
    // Verified this session: nothing to ask. Remembered from the last run: ask in the background.
    if (sessionHubChatId) return
    ensureMain.mutate()
  }, [ensureMain, sessionHubChatId])

  // Take over the shared sub-chat store only while visible (revisits restore
  // this Hub's persisted tab state without re-running ensureMain).
  useLayoutEffect(() => {
    if (!visible) return
    if (pendingHydration.current) {
      const hydrate = pendingHydration.current
      pendingHydration.current = null
      hydrate()
      return
    }
    if (cachedHubChatId && useAgentSubChatStore.getState().chatId !== cachedHubChatId) {
      const selected = pinnedSelection.current
      setChatId(cachedHubChatId)
      if (selected?.chatId === cachedHubChatId) {
        addToOpenSubChats(selected.subChatId)
        setActiveSubChat(selected.subChatId)
      }
    }
  }, [visible, cachedHubChatId, setChatId, addToOpenSubChats, setActiveSubChat])

  useEffect(() => {
    if (!cachedHubChatId) return
    return useAgentSubChatStore.subscribe(state => {
      if (!visibleRef.current || state.chatId !== cachedHubChatId || !state.activeSubChatId) return
      pinnedSelection.current = { chatId: cachedHubChatId, subChatId: state.activeSubChatId }
      rememberHubSelection(profileStorage, scope, cachedHubChatId, state)
    })
  }, [cachedHubChatId, scope])

  const chatId = ensureMain.data?.id ?? cachedHubChatId
  // Settings → Модели → «Ассистент» (or the default) for the assistant chat.
  const activeHubSubChatId = useAgentSubChatStore(state => state.chatId === chatId ? state.activeSubChatId : null)
  useHubModelPurpose(activeHubSubChatId)
  const modes = hubModeItems(modesQuery.data, activeModeQuery.data)

  // A remembered chat keeps showing while ensureMain fails in the background; the error screen is for no chat at all.
  if (ensureMain.isError && !chatId) {
    const msg =
      ensureMain.error instanceof Error
        ? ensureMain.error.message
        : t("hub.chat.openFailed")
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
        <div className="text-body text-muted-foreground">{msg}</div>
        <button
          type="button"
          onClick={() => {
            started.current = false
            ensureMain.reset()
            ensureMain.mutate()
          }}
          className="h-8 rounded-md bg-primary px-3 text-body text-primary-foreground"
        >
          {t("common.retry")}
        </button>
      </div>
    )
  }

  if (!chatId) return <ChatOpenSkeleton withHeader />

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      {/* Title row: back / forward at the panel's left edge, the mode title over the feed's own column (the middle track is
          the feed's width, the side tracks share the rest; a narrow window lets the buttons push the title right). No bar,
          no line. The feed starts below it and fades out under its top edge. */}
      {phone ? (
        <PhoneHubTitle
          modes={modes}
          activeModeId={shownModeId ?? activeModeId}
          loading={modesQuery.isLoading}
          onSelect={chooseMode}
          onCreate={() => { setEditingMode(null); setEditorOpen(true) }}
          onEdit={(mode) => { setEditingMode(mode); setEditorOpen(true) }}
          chatId={chatId}
          subChatId={activeHubSubChatId}
        />
      ) : (
      <div className="shrink-0 pt-1.5">
        <div className="gora-drag-region grid h-10 w-full grid-cols-[minmax(max-content,1fr)_minmax(0,42rem)_minmax(max-content,1fr)] items-center">
          <div className="flex items-center gap-0.5 pl-2">
            <NavigationButtons />
            <DashboardSidebarToggle />
          </div>
          <div className="flex min-w-0 items-center gap-2 px-2">
          <div className="flex min-w-0 items-center gap-2">
            <HubModeSwitcher
              modes={modes}
              activeModeId={shownModeId ?? activeModeId}
              loading={modesQuery.isLoading}
              mark={<HubSnake chatId={chatId} />}
              onSelect={chooseMode}
              onCreate={() => {
                setEditingMode(null)
                setEditorOpen(true)
              }}
              onEdit={(mode) => {
                setEditingMode(mode)
                setEditorOpen(true)
              }}
            />
          </div>

          <div className="ml-auto flex shrink-0 items-center">
            <HubBackgroundTasksLink chatId={chatId} />
          </div>
          </div>
          <div data-no-drag="" data-hub-chat-actions="" className="flex items-center justify-end gap-0.5 pl-2 pr-2">
            <HubSubagentsButton chatId={chatId} />
            <TelegramMirrorToggle chatId={chatId} />
            <ClearChatMenu subChatId={activeHubSubChatId} />
          </div>
        </div>
      </div>
      )}

      <div className="relative min-h-0 flex-1">
        <ChatView
          chatId={chatId}
          isSidebarOpen={false}
          onToggleSidebar={() => {}}
          hubMode
        />
      </div>

      <HubModeEditor
        open={editorOpen}
        mode={editingMode}
        onClose={() => setEditorOpen(false)}
        onCreated={chooseMode}
        onDeleted={(id) => {
          // Deleting the active mode makes the server fall back to «Основной».
          if (activeModeId === id) setActiveModeId(null)
          void utils.chatModes.getActive.invalidate()
        }}
      />
    </div>
  )
}

/**
 * «Фоновые задачи» as the dock's tasks icon with the running count; shown only while tasks run or the dock shows
 * them. Hub's dock (rule 16), in the level the Hub row measured, so «shown» and the toggle follow level C
 * («Чат | Панель») as ⌘⌥4 does.
 */
function HubBackgroundTasksLink({ chatId }: { chatId: string }) {
  const t = useT()
  const scope = useAtomValue(dockScopeAtom)
  const ctx = hubDockContext(scope)
  const { isShown, togglePanel, closeDock } = useDock({ projectKey: HUB_DOCK_KEY, ctx, chatId: null })
  const open = isShown("tasks")
  const visible = useChatViewVisible()
  const { running, finished } = useBackgroundTasks(chatId, { enabled: visible })
  // An empty «Фоновые задачи» panel took a third of the window: fold it once when there is nothing to show
  const folded = useRef(false)
  const fold = shouldFoldEmptyHubTasks({ open, running: running.length, finished: finished.length, alreadyFolded: folded.current })
  useEffect(() => {
    if (!visible || !fold) return
    const timer = setTimeout(() => {
      folded.current = true
      closeDock("right")
    }, HUB_TASKS_EMPTY_GRACE_MS)
    return () => clearTimeout(timer)
  }, [visible, fold, closeDock])
  const hotkeys = useDockHotkeys()
  // Sub-agents have their own button next to it: this one counts project tasks and shells only
  const own = running.filter((item) => !isSubagentItem(item)).length
  if (own === 0 && !open) return null
  return (
    <IconAction
      label={t("hub.chat.backgroundTasks")}
      shortcut={hotkeys.tabs.tasks || undefined}
      badge={own}
      pressed={open}
      onClick={() => togglePanel("tasks")}
    >
      {own > 0 ? <BackgroundTasksRunning /> : <BackgroundTasks />}
    </IconAction>
  )
}
