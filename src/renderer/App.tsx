import { handleRunStatusChanged } from "./features/agents/lib/run-status-cache"
import "./lib/perf/start"
import { MacExecutorSurface } from "./features/mac-executor"
import { useModelsConfigSync } from "./features/settings/models/use-models-config"
import { ServerProjectDirectoryDialog } from "./components/server-project-directory-dialog"
import { NewProjectDialog } from "./components/new-project-dialog"
import { ProjectQuickSettings } from "./features/work-projects/project-quick-settings"
import { ProjectPublishDialog } from "./features/project-publish/publish-dialog"
import { Provider as JotaiProvider, useAtom, useAtomValue, useSetAtom } from "jotai"
import { ThemeProvider, useTheme } from "next-themes"
import { useEffect, useMemo, useRef, useState } from "react"
import { useGlassEffect } from "./lib/glass"
import { Toaster } from "sonner"
import { TooltipProvider } from "./components/ui/tooltip"
import { ConfirmDialogHost } from "./components/ui/confirm-dialog"
import { TRPCProvider, getQueryClient } from "./contexts/TRPCProvider"
import { installFocusRefresh } from "./features/agents/lib/focus-refresh"
import { profileStorageKey } from "./lib/profile-storage"
import { installTranscriptLifecycle } from "./features/agents/lib/transcript-lifecycle"
import { WindowProvider, getInitialWindowParams } from "./contexts/WindowContext"
import {
  selectedProjectAtom,
  selectedAgentChatIdAtom,
  rootViewAtom,
} from "./features/agents/atoms"
import { useAgentSubChatStore } from "./features/agents/stores/sub-chat-store"
import { AgentsLayout } from "./features/layout/agents-layout"
import { ConnectProvidersPage } from "./features/onboarding"
import { BugReportHost } from "./features/bug-report/bug-report-dialog"
import { ReportBugButton } from "./features/bug-report/report-bug-button"
import { OnboardingOverlays, OnboardingWizard, decideOnboardingShell, onboardingController, useOnboarding, wizardOwnsAiScreen } from "./features/onboarding/onboarding-gate"
import { dotIndex } from "./features/onboarding/wizard-steps"
import { stepBefore } from "../shared/onboarding"
import { ensureDockMigration } from "./features/dock/dock-atoms"
import { appStore } from "./lib/jotai-store"
import { VSCodeThemeProvider } from "./lib/themes/theme-provider"
import { trpc } from "./lib/trpc"
import { useT } from "./lib/i18n"
import { useSyncInterfaceLocale } from "./lib/i18n-sync"
import { HOME_WAIT_TIMEOUT_MS, decideHomeGate, homeRoleOf } from "./lib/home-gate"
import {
  useProviderAvailability,
  useProviderStatusSubscription,
} from "./features/agents/hooks/use-provider-availability"
import { useProjectOrchestratorEvents } from "./features/project-orchestrator/hooks"
import { useLimitAlerts } from "./features/limits/limit-alerts"
import { useProviderCredentialMigration } from "./features/agents/hooks/use-provider-credential-migration"
import { getSelectableChatProviderIds } from "../shared/provider-policy"
import { isProfileFenced, isServerTargetBlocked, useRuntimeTarget } from "./lib/runtime-target"
import { useRuntimeCacheResync } from "./lib/runtime-resync"
import { useResetStoresOnProfileChange } from "./features/agents/stores/profile-reset"
import { ServerOfflineScreen } from "./components/server-offline-screen"
import { ServerLinkBanner } from "./components/server-link-banner"
import { isServerLinkDown } from "./lib/tunnel-online"
import { TransferredProfileScreen } from "./components/transferred-profile-screen"

/**
 * Custom Toaster that adapts to theme
 */
function ThemedToaster() {
  const { resolvedTheme } = useTheme()
  useGlassEffect()

  return (
    <Toaster
      position="bottom-right"
      theme={resolvedTheme as "light" | "dark" | "system"}
      closeButton
    />
  )
}

/**
 * Runtime gate (server-runtime slice S10, plan §6.3). With a server target that
 * is not connected, nothing profile-dependent may run — no provider probe, no
 * `projects.ensureHome`, no `chats.ensureMain`, no Spaces bootstrap — so the
 * connected tree is not mounted until the first successful connection. After
 * that, an outage covers the running app with the same screen instead of
 * unmounting it: in-memory drafts and open tabs survive, nothing local is
 * created. The local runtime is never gated — except a local profile fenced by a
 * verified transfer (5.2): it has no local database at all, so only the
 * "connect to your server" screen is mounted.
 */
export function AppContent() {
  const runtime = useRuntimeTarget()
  useRuntimeCacheResync()
  const onboardingSnapshot = useOnboarding()
  const runtimeKind = runtime.target?.kind === "server" ? "server" : "local"
  if (runtime.target && isProfileFenced(runtime.target)) {
    return <TransferredProfileScreen target={runtime.target} />
  }
  const blocked = isServerTargetBlocked(runtime.target)
  if (blocked && !runtime.connectedOnce) {
    return <ServerOfflineScreen target={runtime.target} />
  }
  // First run: screens 1 to 4 and the local check own the window; the rest is drawn around the real app.
  const shell = decideOnboardingShell(onboardingSnapshot, runtimeKind)
  if (shell === "loading") return <div className="h-screen w-screen bg-background" />
  if (shell === "wizard") return <OnboardingWizard state={onboardingSnapshot.state!} runtime={runtimeKind} />
  return (
    <>
      <ConnectedAppContent />
      {/* A dropped link is a banner over live cached data; only what needs the owner covers the app. */}
      {blocked && (isServerLinkDown(runtime.target) ? <ServerLinkBanner /> : <ServerOfflineScreen target={runtime.target} overlay />)}
    </>
  )
}

/**
 * Main content router - decides which page to show based on onboarding state.
 * Home-agent flow: after provider auth, auto-bootstrap a Home workspace and
 * enter the app (dashboard by default). No "Select repository" gate.
 */
function ConnectedAppContent() {
  const t = useT()
  // Settings → Модели: the shared default drives this Mac's new-chat defaults.
  useModelsConfigSync()
  useSyncInterfaceLocale()
  const [selectedProject, setSelectedProject] = useAtom(selectedProjectAtom)
  const setRootView = useSetAtom(rootViewAtom)
  const setSelectedChatId = useSetAtom(selectedAgentChatIdAtom)
  const { setActiveSubChat, addToOpenSubChats, setChatId } =
    useAgentSubChatStore()
  const ensureHomeStarted = useRef(false)
  const [homeWaitTimedOut, setHomeWaitTimedOut] = useState(false)
  const [homeWaitAttempt, setHomeWaitAttempt] = useState(0)
  // Screen 5 of the first-run wizard is this page, so the wizard decides when it ends.
  const onboardingSnapshot = useOnboarding()
  const wizardRuntime = useRuntimeTarget().target?.kind === "server" ? "server" : "local"
  const wizardAi = wizardOwnsAiScreen(onboardingSnapshot, wizardRuntime)

  // Apply initial window params (chatId/subChatId) when opening via "Open in new window"
  useEffect(() => {
    const params = getInitialWindowParams()
    if (params.chatId) {
      console.log(
        "[App] Opening chat from window params:",
        params.chatId,
        params.subChatId,
      )
      setSelectedChatId(params.chatId)
      setChatId(params.chatId)
      if (params.subChatId) {
        addToOpenSubChats(params.subChatId)
        setActiveSubChat(params.subChatId)
      }
    }
  }, [setSelectedChatId, setChatId, addToOpenSubChats, setActiveSubChat])

  // Claim the initially selected chat to prevent duplicate windows.
  useEffect(() => {
    if (!window.desktopApi?.claimChat) return
    const currentChatId = appStore.get(selectedAgentChatIdAtom)
    if (!currentChatId) return
    window.desktopApi.claimChat(currentChatId).then((result) => {
      if (!result.ok) {
        setSelectedChatId(null)
      }
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const credentialMigration = useProviderCredentialMigration()
  const providerAvailability = useProviderAvailability()
  // Single app-wide providers.onChanged subscription (invalidates the cache).
  useProviderStatusSubscription()
  useProjectOrchestratorEvents()
  // Usage limits: a toast when a provider crosses 80 % / 95 % of a window.
  useLimitAlerts()

  const { data: projects, isLoading: isLoadingProjects, isFetching: isFetchingProjects } =
    trpc.projects.list.useQuery({ includeInternal: true })
  const { data: visibleProjects } = trpc.projects.list.useQuery()
  // Who this device is: only the owner has the Home project; a member role lands on the projects shared with it.
  const me = trpc.runtimeTarget.access.me.useQuery(undefined, { retry: false, staleTime: 60_000, refetchOnWindowFocus: false })
  const homeRole = homeRoleOf(me)
  const utils = trpc.useUtils()

  useEffect(() => {
    return window.desktopApi?.onWorkspacesChanged?.(() => {
      void utils.chats.list.invalidate()
    })
  }, [utils])

  useEffect(() => {
    return window.desktopApi?.onRunStatusChanged?.(event => handleRunStatusChanged(event, utils))
  }, [utils])

  // A transcript written by any client or channel (Telegram, phone, CLI, task notes): the same refresh as for a run.
  useEffect(() => {
    return window.desktopApi?.onChatMessagesChanged?.(event => handleRunStatusChanged({ chatId: event.chatId, subChatId: event.subChatId }, utils))
  }, [utils])

  // Back on the screen: events may have been missed while the window slept.
  useEffect(() => installFocusRefresh(utils, getQueryClient()), [utils])

  const ensureHome = trpc.projects.ensureHome.useMutation({
    onSuccess: (project) => {
      if (!project) return
      utils.projects.list.invalidate()
      setSelectedProject({
        id: project.id,
        name: project.name,
        path: project.path,
        gitRemoteUrl: project.gitRemoteUrl,
        gitProvider: project.gitProvider as
          | "github"
          | "gitlab"
          | "bitbucket"
          | null,
        gitOwner: project.gitOwner,
        gitRepo: project.gitRepo,
      })
      // Home agent lands on the personal dashboard, not the coding workspace.
      setRootView("dashboard")
    },
  })

  const validatedProject = useMemo(() => {
    if (!selectedProject) return null
    if (isLoadingProjects) return selectedProject
    if (!projects) return null
    const exists = projects.some((p) => p.id === selectedProject.id) || visibleProjects?.some((p) => p.id === selectedProject.id)
    return exists ? selectedProject : null
  }, [selectedProject, projects, visibleProjects, isLoadingProjects])

  const liveProviderReady = getSelectableChatProviderIds(providerAvailability.data).length > 0
  // Latch: once a provider has been available, stay in the app. A transient
  // zero-provider refetch must not unmount the whole layout (chats surface
  // their own "provider unavailable" errors instead).
  const [providerReadyLatched, setProviderReadyLatched] = useState(false)
  useEffect(() => {
    if (liveProviderReady) setProviderReadyLatched(true)
  }, [liveProviderReady])
  const providerReady = liveProviderReady || providerReadyLatched
  // First run (no provider at launch): stay on the connect screen until the
  // user presses Continue, so several providers can be connected in one go.
  const [connectScreenOpen, setConnectScreenOpen] = useState<boolean | null>(null)
  // «Пропустить пока»: on to the app with no provider (a server connection or Settings → Providers comes later)
  const [connectSkipped, setConnectSkipped] = useState(false)
  useEffect(() => {
    if (connectScreenOpen !== null || !providerAvailability.data) return
    setConnectScreenOpen(!liveProviderReady)
  }, [connectScreenOpen, providerAvailability.data, liveProviderReady])

  // After provider auth: auto-create/select the Home workspace — no repo picker.
  useEffect(() => {
    if ((!providerReady && !connectSkipped) || connectScreenOpen || wizardAi || isLoadingProjects) return
    if (validatedProject) return
    // Not the owner (or not known yet): never bootstrap Home, it is invisible to a member role.
    if (homeRole !== "owner") return
    if (ensureHomeStarted.current || ensureHome.isPending) return
    ensureHomeStarted.current = true
    console.log("[App] Bootstrapping Home workspace for home agent")
    ensureHome.mutate()
  }, [
    providerReady,
    connectSkipped,
    connectScreenOpen,
    wizardAi,
    isLoadingProjects,
    validatedProject,
    homeRole,
    ensureHome,
  ])

  const gate = decideHomeGate({
    role: homeRole,
    hasValidProject: Boolean(validatedProject),
    visibleCount: visibleProjects?.length ?? 0,
    projectsLoading: isLoadingProjects || isFetchingProjects,
    ensure: ensureHome.isPending ? "pending" : ensureHome.isError ? "error" : ensureHome.isSuccess ? "success" : "idle",
    timedOut: homeWaitTimedOut,
  })

  // A member device with no selected project: the first project it can see.
  const firstVisible = visibleProjects?.[0]
  useEffect(() => {
    if (gate !== "pick-visible" || !firstVisible) return
    setSelectedProject({
      id: firstVisible.id,
      name: firstVisible.name,
      path: firstVisible.path,
      gitRemoteUrl: firstVisible.gitRemoteUrl,
      gitProvider: firstVisible.gitProvider as "github" | "gitlab" | "bitbucket" | null,
      gitOwner: firstVisible.gitOwner,
      gitRepo: firstVisible.gitRepo,
    })
    // The personal dashboard and its hub chat are the owner's; a member role works in the project.
    setRootView("workspace")
  }, [gate, firstVisible, setSelectedProject, setRootView])

  // Safety net: a spinner that runs too long becomes an error with Retry.
  useEffect(() => {
    if (gate !== "wait") return
    const timer = setTimeout(() => setHomeWaitTimedOut(true), HOME_WAIT_TIMEOUT_MS)
    return () => clearTimeout(timer)
  }, [gate, homeWaitAttempt])

  if (credentialMigration.error) {
    return (
      <div className="h-screen w-screen flex flex-col items-center justify-center gap-3 bg-background px-6 text-center">
        <div className="text-body text-destructive">
          {t("core.app.credentialsFailed")}
        </div>
        <div className="max-w-md text-meta text-muted-foreground">
          {credentialMigration.error}
        </div>
      </div>
    )
  }

  if (!credentialMigration.complete || providerAvailability.isLoading) {
    return (
      <div className="h-screen w-screen flex items-center justify-center bg-background text-body text-muted-foreground">
        {t("core.app.protectingProviders")}
      </div>
    )
  }

  // Connecting providers is the owner's: a member role is refused the providers area, so it never waits on this screen.
  if (homeRole === "owner" && ((!providerReady && !connectSkipped) || connectScreenOpen || wizardAi)) {
    const state = onboardingSnapshot.state
    const finishAi = () => { if (wizardAi) void onboardingController.update({ step: "tour" }) }
    const back = wizardAi && state ? stepBefore("ai", state, wizardRuntime) : null
    const onServer = wizardRuntime === "server" || state?.placement === "rent" || state?.placement === "own" || state?.placement === "existing"
    return (
      <ConnectProvidersPage
        onContinue={() => { setConnectScreenOpen(false); finishAi() }}
        onSkip={() => { setConnectSkipped(true); setConnectScreenOpen(false); finishAi() }}
        wizard={wizardAi && state ? {
          ...dotIndex("ai", state.placement, wizardRuntime),
          onBack: back ? () => void onboardingController.update({ step: back }) : null,
          notes: [...(onServer ? [t("onboarding.ai.serverNote")] : []), ...(state.audience === "team" ? [t("onboarding.ai.teamNote")] : [])],
        } : undefined}
      />
    )
  }

  // Brief wait while Home workspace is created (no SelectRepoPage); a member role never waits for it.
  if (gate !== "app") {
    const errMsg =
      gate !== "error"
        ? null
        : ensureHome.error instanceof Error
          ? ensureHome.error.message
          : t("core.app.unknownError")
    const retry = () => {
      ensureHomeStarted.current = false
      ensureHome.reset()
      setHomeWaitTimedOut(false)
      setHomeWaitAttempt((n) => n + 1)
      void utils.projects.list.invalidate()
      void me.refetch()
    }
    const rolePreset = (me.data as { role?: { preset?: string } } | undefined)?.role?.preset ?? "custom"
    const title =
      gate === "limited"
        ? t("core.app.roleLimited", { role: t(`settingsSystem.access.roles.${rolePreset}`) })
        : gate === "home-hidden"
          ? t("core.app.homeHidden")
          : gate === "timeout"
            ? t("core.app.homeTimeout")
            : gate === "error"
              ? t("core.app.homeFailed")
              : homeRole === "member"
                ? t("common.loading")
                : t("core.app.homePreparing")
    return (
      <div className="h-screen w-screen flex flex-col items-center justify-center gap-3 bg-background px-6 text-center" data-home-gate={gate}>
        <div className={gate === "wait" || gate === "pick-visible" ? "text-body text-muted-foreground" : "max-w-md text-body text-foreground"}>{title}</div>
        {errMsg && (
          <div className="max-w-md text-meta text-destructive/90 font-mono break-all">
            {errMsg}
          </div>
        )}
        {gate === "limited" ? (
          <button type="button" onClick={() => window.location.reload()} className="h-8 px-3 rounded-md bg-primary text-primary-foreground text-body">
            {t("core.app.reload")}
          </button>
        ) : null}
        {gate === "error" || gate === "timeout" || gate === "home-hidden" ? (
          <button type="button" onClick={retry} className="h-8 px-3 rounded-md bg-primary text-primary-foreground text-body">
            {t("common.retry")}
          </button>
        ) : null}
        {gate === "error" || gate === "timeout" ? <ReportBugButton error={errMsg} /> : null}
      </div>
    )
  }

  return (
    <>
      <AgentsLayout />
      <OnboardingOverlays />
    </>
  )
}

export function App() {
  // Query cache and tRPC client are per profile: a target change remounts
  // them, so no response, cache entry or in-flight call of the previous
  // profile can be applied to the new one (server-runtime S10).
  const { profileKey } = useRuntimeTarget()
  useResetStoresOnProfileChange()
  // The old panel keys move into the dock layout once per profile, before anything reads the dock (spec section 6).
  // Idempotent and cheap after the first call.
  if (profileKey) ensureDockMigration()
  // Saved transcripts follow the profile: other profiles' caches are swept, a change or a sign-out clears this one.
  if (profileKey) installTranscriptLifecycle()
  return (
    <WindowProvider>
      <JotaiProvider store={appStore}>
        <ThemeProvider attribute="class" defaultTheme="system" enableSystem>
          <VSCodeThemeProvider>
            <TooltipProvider delayDuration={100}>
              <TRPCProvider key={profileKey ?? "unresolved"} persistKey={profileKey ? profileStorageKey("rq-lists:v1", profileKey) : undefined}>
                <div
                  data-agents-page
                  className="h-screen w-screen bg-transparent text-foreground overflow-hidden"
                >
                  <AppContent />
                </div>
                <ServerProjectDirectoryDialog />
                <NewProjectDialog />
                <ProjectQuickSettings />
                <ProjectPublishDialog />
                <MacExecutorSurface />
                <ThemedToaster />
                <ConfirmDialogHost />
                <BugReportHost />
              </TRPCProvider>
            </TooltipProvider>
          </VSCodeThemeProvider>
        </ThemeProvider>
      </JotaiProvider>
    </WindowProvider>
  )
}
