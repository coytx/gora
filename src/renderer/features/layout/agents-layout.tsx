import { useCallback, useEffect, useState, useMemo, useRef } from "react"
import { useAtom, useAtomValue, useSetAtom } from "jotai"
import { toast } from "sonner"
import { hasMacChrome, isDesktopApp } from "../../lib/utils/platform"

import {
  agentsSidebarOpenAtom,
  agentsSettingsDialogActiveTabAtom,
  agentsSettingsDialogOpenAtom,
  apiKeyOnboardingCompletedAtom,
  billingMethodAtom,
  claudeLoginModalConfigAtom,
  codexOnboardingCompletedAtom,
  isDesktopAtom,
  isFullscreenAtom,
  anthropicOnboardingCompletedAtom,
  customHotkeysAtom,
  betaKanbanEnabledAtom,
} from "../../lib/atoms"
import { requestSettingsExit } from "../settings/settings-editing"
import { selectedAgentChatIdAtom, selectedProjectAtom, selectedDraftIdAtom, showNewChatFormAtom, desktopViewAtom, fileSearchDialogOpenAtom, rootViewAtom } from "../agents/atoms"
import { trpc } from "../../lib/trpc"
import { useAgentsHotkeys } from "../agents/lib/agents-hotkeys-manager"
import { toggleSearchAtom } from "../agents/search"
import { ClaudeLoginModal } from "../../components/dialogs/claude-login-modal"
import { CodexLoginModal } from "../../components/dialogs/codex-login-modal"
import { TooltipProvider } from "../../components/ui/tooltip"
import { AgentsSidebar } from "../sidebar/agents-sidebar"
import { MainSidebar } from "../sidebar/main-sidebar"
import { StatusBar } from "../status-bar/status-bar"
import { GlobalSearch } from "../search/global-search"
import { AgentsContent } from "../agents/ui/agents-content"
import { WindowsTitleBar } from "../../components/windows-title-bar"
import { useAgentSubChatStore } from "../agents/stores/sub-chat-store"
import { QueueProcessor } from "../agents/components/queue-processor"
import { AgentSnapCapture } from "../results/agent-snap-capture"
import { ResultCapture } from "../results/result-capture"
import { PassportDialog } from "../results/passport-dialog"
import { useHabitReminders } from "../life/use-habit-reminders"
import { isModuleOn } from "../../../shared/modules"
import { modulesConfigAtom } from "../modules/modules-state"
import { useModulesConfigSync } from "../modules/use-modules-config"
import { useReminderNotifier } from "../reminders/use-reminder-notifier"
import { useQuestionNotifier } from "../agents/hooks/use-question-notifier"
import { useAutomationNotifier } from "../automations/use-automation-notifier"
import { useHaptic } from "../agents/hooks/use-haptic"
import { translate } from "../../lib/i18n"
import { useMacLights } from "./window-chrome"
import { useWorkspaceHotkeys } from "./use-workspace-hotkeys"
import { DashboardNavigationEffects } from "./dashboard-navigation"
import { ContentHost, MobileChrome } from "../mobile-shell/mobile-shell"
import { mobileDrawerOpenAtom, useSidebarFold } from "../mobile-shell/state"

// ============================================================================
// Constants
// ============================================================================

// ============================================================================
// Component
// ============================================================================

export function AgentsLayout() {
  // No useHydrateAtoms - desktop doesn't need SSR, atomWithStorage handles persistence

  // Global desktop/fullscreen state - initialized here at root level
  const [isDesktop, setIsDesktop] = useAtom(isDesktopAtom)
  const [isFullscreen, setIsFullscreen] = useAtom(isFullscreenAtom)

  // Initialize isDesktop on mount
  useEffect(() => {
    setIsDesktop(isDesktopApp())
  }, [setIsDesktop])

  // Subscribe to fullscreen changes from Electron
  useEffect(() => {
    if (
      !isDesktop ||
      typeof window === "undefined" ||
      !window.desktopApi?.windowIsFullscreen
    )
      return

    // Get initial fullscreen state
    window.desktopApi.windowIsFullscreen().then(setIsFullscreen)

    // In dev mode, HMR breaks IPC event subscriptions, so we poll instead
    const isDev = import.meta.env.DEV
    if (isDev) {
      const interval = setInterval(() => {
        window.desktopApi?.windowIsFullscreen?.().then(setIsFullscreen)
      }, 300)
      return () => clearInterval(interval)
    }

    // In production, use events (more efficient)
    const unsubscribe = window.desktopApi.onFullscreenChange?.(setIsFullscreen)
    return unsubscribe
  }, [isDesktop, setIsFullscreen])

  const [sidebarOpen, setSidebarOpen] = useAtom(agentsSidebarOpenAtom)
  const sidebarFold = useSidebarFold()
  const sidebarFoldRef = useRef(sidebarFold)
  sidebarFoldRef.current = sidebarFold
  const drawerOpen = useAtomValue(mobileDrawerOpenAtom)
  const setSettingsActiveTab = useSetAtom(agentsSettingsDialogActiveTabAtom)
  const setSettingsDialogOpen = useSetAtom(agentsSettingsDialogOpenAtom)
  const desktopView = useAtomValue(desktopViewAtom)
  const rootView = useAtomValue(rootViewAtom)
  // Habit reminder notifications must fire regardless of the visible section.
  const modulesConfig = useAtomValue(modulesConfigAtom)
  useModulesConfigSync()
  // Habits are the growth module's: no habit reminders while it is off. Reminders are core.
  useHabitReminders(isModuleOn(modulesConfig, "growth"))
  useReminderNotifier()
  useAutomationNotifier()
  useQuestionNotifier()
  const setFileSearchDialogOpen = useSetAtom(fileSearchDialogOpenAtom)
  const [selectedChatId, setSelectedChatId] = useAtom(selectedAgentChatIdAtom)
  const [selectedProject, setSelectedProject] = useAtom(selectedProjectAtom)
  const setSelectedDraftId = useSetAtom(selectedDraftIdAtom)
  const setShowNewChatForm = useSetAtom(showNewChatFormAtom)
  const betaKanbanEnabled = useAtomValue(betaKanbanEnabledAtom)
  const setDesktopView = useSetAtom(desktopViewAtom)
  const setAnthropicOnboardingCompleted = useSetAtom(
    anthropicOnboardingCompletedAtom
  )
  const setApiKeyOnboardingCompleted = useSetAtom(apiKeyOnboardingCompletedAtom)
  const setCodexOnboardingCompleted = useSetAtom(codexOnboardingCompletedAtom)
  const setBillingMethod = useSetAtom(billingMethodAtom)
  const claudeLoginModalConfig = useAtomValue(claudeLoginModalConfigAtom)

  // Fetch projects to validate selectedProject exists
  const { data: projects, isLoading: isLoadingProjects } =
    trpc.projects.list.useQuery({ includeInternal: true })
  const { data: visibleProjects } = trpc.projects.list.useQuery()

  // Validated project - only valid if exists in DB
  // While loading, trust localStorage value to prevent clearing on app restart
  const validatedProject = useMemo(() => {
    if (!selectedProject) return null
    // While loading, trust localStorage value to prevent flicker and clearing
    if (isLoadingProjects) return selectedProject
    // After loading, validate against DB
    if (!projects) return null
    const exists = projects.some((p) => p.id === selectedProject.id) || visibleProjects?.some((p) => p.id === selectedProject.id)
    return exists ? selectedProject : null
  }, [selectedProject, projects, visibleProjects, isLoadingProjects])

  // Clear invalid project from storage (only after loading completes)
  useEffect(() => {
    if (
      selectedProject &&
      projects &&
      !isLoadingProjects &&
      !validatedProject
    ) {
      setSelectedProject(null)
    }
  }, [
    selectedProject,
    projects,
    isLoadingProjects,
    validatedProject,
    setSelectedProject,
  ])

  // One window frame in every mode: the stage (the window) with the main sidebar and the work surface as islands on it.
  // The projects column is gone: the sidebar lists the projects and the open one's chats, the header switches chats.
  const isSettingsView = desktopView === "settings"
  const compactDashboardNavigation = !isSettingsView && rootView === "dashboard"
  const showProjectsBridge = !isSettingsView && !compactDashboardNavigation
  const setChatId = useAgentSubChatStore((state) => state.setChatId)

  // Desktop user state
  const [desktopUser, setDesktopUser] = useState<{
    id: string
    email: string
    name: string | null
    imageUrl: string | null
    username: string | null
  } | null>(null)

  // Fetch desktop user on mount
  useEffect(() => {
    async function fetchUser() {
      if (window.desktopApi?.getUser) {
        const user = await window.desktopApi.getUser()
        setDesktopUser(user)
      }
    }
    fetchUser()
  }, [])

  // The old projects column is gone, but its «open» flag is still what the hotkey (toggle-sidebar) and the chat headers flip.
  // Turning it off now folds / unfolds the main sidebar, and the flag stays on so no header offers a button that does nothing.
  const sidebarShimReady = useRef(false)
  useEffect(() => {
    const ready = sidebarShimReady.current
    sidebarShimReady.current = true
    if (sidebarOpen) return
    setSidebarOpen(true)
    if (ready) sidebarFoldRef.current.toggle()
  }, [sidebarOpen, setSidebarOpen])

  // Worktree setup failures from main process
  useEffect(() => {
    if (typeof window === "undefined") return
    const desktopApi = window.desktopApi as any
    if (!desktopApi?.onWorktreeSetupFailed) return

    const unsubscribe = desktopApi.onWorktreeSetupFailed((payload: { kind: "create-failed" | "setup-failed" | "git-missing"; message: string; projectId: string }) => {
      // No Git on this computer: a clear sentence instead of «spawn git ENOENT» and a stack
      const errorMessage = payload.kind === "git-missing" ? translate("shell.layout.gitMissingBody") : payload.message.replace(/\s+/g, " ").trim()
      const title =
        payload.kind === "git-missing"
          ? translate("shell.layout.gitMissing")
          : payload.kind === "create-failed"
            ? translate("shell.layout.worktreeCreateFailed")
            : translate("shell.layout.worktreeSetupFailed")

      toast.error(title, {
        description: errorMessage || undefined,
        duration: 10000,
        action: {
          label: translate("shell.layout.openSettings"),
          onClick: () => {
            const projectMatch = projects?.find((project) => project.id === payload.projectId)
            if (projectMatch) {
              setSelectedProject(projectMatch as any)
            }
            setSettingsActiveTab("projects")
            setSettingsDialogOpen(true)
          },
        },
      })
    })

    return unsubscribe
  }, [projects, setSelectedProject, setSettingsActiveTab, setSettingsDialogOpen])

  // Clear sub-chat store when no chat is selected. In dashboard mode the Hub
  // owns the sub-chat store without touching selectedAgentChatIdAtom, so
  // leave it alone there.
  useEffect(() => {
    if (!selectedChatId && rootView !== "dashboard") {
      setChatId(null)
    }
  }, [selectedChatId, setChatId, rootView])

  // Chat search toggle
  const toggleChatSearch = useSetAtom(toggleSearchAtom)

  // ⌘Z (undo of an archive) and ⌘K (the work projects search): the keys the projects column used to own
  useWorkspaceHotkeys()

  // Custom hotkeys config
  const customHotkeysConfig = useAtomValue(customHotkeysAtom)

  // Initialize hotkeys manager
  useAgentsHotkeys({
    setSelectedChatId,
    setSelectedDraftId,
    setShowNewChatForm,
    setDesktopView,
    setSidebarOpen,
    setSettingsActiveTab,
    setFileSearchDialogOpen,
    toggleChatSearch,
    selectedChatId,
    customHotkeysConfig,
    betaKanbanEnabled,
  })

  // macOS, not fullscreen: the traffic lights sit on the window itself, so they get a zone of their own and the left column starts under it
  const macLights = useMacLights()
  const handleCloseSidebar = useCallback(() => {
    setSidebarOpen(false)
  }, [setSidebarOpen])

  // Mode hotkeys: ⌘1 = Projects, ⌘2 = Sections (Hub), ⌘D = toggle. The rail owns the buttons, the layout owns the keys.
  const setRootView = useSetAtom(rootViewAtom)
  const { trigger: triggerHaptic } = useHaptic()
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return
      const key = e.key.toLowerCase()
      if (key !== "1" && key !== "2" && key !== "d") return
      // ⌘D belongs to the editors there (CodeMirror: select next match)
      if (key === "d" && (e.target as HTMLElement | null)?.closest?.(".cm-editor, input, textarea")) return
      e.preventDefault()
      // Leaving Settings with unsaved changes asks first; a refusal cancels the whole switch
      if (desktopView === "settings" && !requestSettingsExit()) return
      triggerHaptic("light")
      setDesktopView(null)
      setSidebarOpen(true)
      if (key === "d") setRootView((prev) => (prev === "dashboard" ? "workspace" : "dashboard"))
      else setRootView(key === "1" ? "workspace" : "dashboard")
    }
    window.addEventListener("keydown", onKeyDown, true)
    return () => window.removeEventListener("keydown", onKeyDown, true)
  }, [setRootView, setDesktopView, setSidebarOpen, triggerHaptic, desktopView])

  return (
    <TooltipProvider delayDuration={300}>
      {/* Global queue processor - handles message queues for all sub-chats */}
      <QueueProcessor />
      <ResultCapture />
      <AgentSnapCapture />
      <PassportDialog />
      <GlobalSearch />
      <ClaudeLoginModal
        hideCustomModelSettingsLink={
          claudeLoginModalConfig.hideCustomModelSettingsLink
        }
        autoStartAuth={claudeLoginModalConfig.autoStartAuth}
      />
      <CodexLoginModal />
      <div
        className="flex flex-col w-full h-full relative overflow-hidden bg-stage select-none"
        data-dashboard-titlebar
        data-mac-lights={macLights || undefined}
        data-mac-chrome={hasMacChrome() || undefined}
      >
        {/* Windows Title Bar (only shown on Windows with frameless window) */}
        <WindowsTitleBar />
        {/* macOS draws its own window buttons (inside the sidebar); the strip of stage above the panels still drags the window */}
        {macLights && <div className="gora-stage-drag" aria-hidden="true" />}
        <DashboardNavigationEffects />
        <div className="flex min-h-0 flex-1 overflow-hidden" data-dashboard-surface>
          {/* One sidebar in the Hub, in Settings and in the projects workspace */}
          <div className="gora-sidebar-slot" data-open={drawerOpen || undefined}>
            <MainSidebar user={desktopUser} />
          </div>
          {/* The projects column is no longer drawn. Its code still hosts the workspace's global ⌘E (archive the
              open chat) and its dialogs, so it stays mounted while the workspace is shown. It renders no tree (headless): the project/chat list and its polling live in MainSidebar. */}
          {showProjectsBridge && (
            <div hidden aria-hidden="true">
              <AgentsSidebar desktopUser={desktopUser} onToggleSidebar={handleCloseSidebar} headless />
            </div>
          )}

          {/* Main Content: the work surface (a panel island) */}
          <div className="gora-main-surface flex-1 overflow-hidden flex flex-col min-w-0">
            <ContentHost>
              <AgentsContent />
            </ContentHost>
          </div>
        </div>
        {/* The status bar: a strip of the stage under the panels (limits on the left, the runtime's state on the right) */}
        <StatusBar />
        {/* Tablet and phone only (renders nothing from 1024px): the tablet drawer backdrop; on a phone the shell chrome (bar, agents pill, sheets, history) */}
        <MobileChrome />
      </div>
    </TooltipProvider>
  )
}
