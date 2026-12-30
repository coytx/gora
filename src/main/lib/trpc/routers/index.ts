import { router } from "../index"
import { projectsRouter } from "./projects"
import { chatsRouter } from "./chats"
import { claudeRouter } from "./claude"
import { claudeCodeRouter } from "./claude-code"
import { githubAuthRouter } from "./github-auth"
import { projectPublishRouter } from "./project-publish"
import { claudeSettingsRouter } from "./claude-settings"
import { codexRouter } from "./codex"
import { mcpPolicyRouter } from "./mcp-policy"
import { terminalRouter } from "./terminal"
import { externalRouter } from "./external"
import { filesRouter } from "./files"
import { debugRouter } from "./debug"
import { skillsRouter } from "./skills"
import { i18nRouter } from "./i18n"
import { agentsRouter } from "./agents"
import { agentToolsRouter, agentToolsLocalRouter } from "./agent-tools"
import { subagentsRouter } from "./subagents"
import { serviceJobsRouter } from "./service-jobs"
import { worktreeConfigRouter } from "./worktree-config"
import { mobilePreviewRouter } from "./mobile-preview"
import { mobileEmulatorRouter } from "./mobile-emulator"
import { previewRouter } from "./preview"
import { previewHostRouter } from "./preview-host"
import { previewVersionRouter } from "./preview-version"
import { resultsRouter } from "./results"
import { macMirrorRouter } from "./mac-mirror"
import { agentProcessesRouter } from "./agent-processes"
import { janitorRouter } from "./janitor"
import { kanbanRouter } from "./kanban"
import { passportRouter } from "./passport"
import { waitingRouter } from "./waiting"
import { pushRouter } from "./push"
import { goalBoardRouter } from "./goal-board"
import { structureRouter } from "./structure"
import { designRouter } from "./design"
import { designImportInboxRouter } from "./design-import-inbox"
import { designFigmaRouter } from "./design-figma"
import { projectBranchesRouter } from "./project-branches"
import { agentSnapRouter } from "./agent-snap"
import { commandsRouter } from "./commands"
import { voiceRouter } from "./voice"
import { egressProxyRouter } from "./egress-proxy"
import { pluginsRouter } from "./plugins"
import { acpEngineRouter } from "./acp-engine"
import { superpowersRouter } from "./superpowers"
import { diaryRouter } from "./diary"
import { documentChatRouter } from "./document-chat"
import { spaceLibraryRouter } from "./space-library"
import { videoDiaryRouter } from "./video-diary"
import { calendarRouter } from "./calendar"
import { habitsRouter } from "./habits"
import { goalsRouter } from "./goals"
import { dayAnalyticsRouter } from "./day-analytics"
import { englishLessonRouter, languageLessonRouter } from "./english-lesson"
import { modelsRouter } from "./models"
import { modulesRouter } from "./modules"
import { financeRouter } from "./finance"
import { boardsRouter } from "./boards"
import { peopleRouter } from "./people"
import { memoryRouter } from "./memory"
import { chatModesRouter } from "./chat-modes"
import { goraAgentsRouter } from "./gora-agents"
import { experiencesRouter } from "./experiences"
import { providersRouter } from "./providers"
import { openaiCompatibleRouter } from "./openai-compatible"
import { localModelsRouter } from "./local-models"
import { createGitRouter } from "../../git"
import { projectOrchestratorRouter } from "./project-orchestrator"
import { serversRouter } from "./servers"
import { verifyRouter } from "./verify"
import { sessionPanelRouter } from "./session-panel"
import { secretsRouter } from "./secrets"
import { automationsRouter } from "./automations"
import { studioRouter } from "./studio"
import { agentToolsetsRouter } from "./agent-toolsets"
import { pairingRouter } from "./pairing"
import { updatesRouter } from "./updates"
import { acpAgentsRouter } from "./acp-agents"
import { acpSpecsRouter } from "./acp-specs"
import { providerConnectRouter } from "./provider-connect"
import { runsRouter } from "./runs"
import { limitsRouter } from "./limits"
import { systemRouter } from "./system"
import { assetsRouter } from "./assets"
import { chatFilesRouter } from "./chat-files"
import { artifactsRouter } from "./artifacts"
import { presentationsRouter } from "./presentations"
import { vaultStoreRouter } from "./vault-store"
import { vaultDisclosureRouter } from "./vault-disclosure"
import { privateExecutionRouter } from "./private-execution"
import { createMacExecutorRouter } from "./mac-executor"
import { macExecutorLocalRouter } from "./mac-executor-local"
import { createFinderRouter, createSharedFilesRouter } from "./finder"
import { fileManagerRouter } from "./file-manager"
import { deviceActionsRouter, remindersRouter } from "./reminders"
import { telegramRouter } from "./telegram"
import { telegramBusinessRouter } from "./telegram-business"
import { whatsappBusinessRouter } from "./whatsapp-business"
import { getServerExecutorEndpoint, getSharedFileIndex, getPrivateFinder, getGoraDrive } from "./runtime-services"
import { getRuntime } from "../../../runtime"

// The background runners (project orchestrator) are started by `startBackgroundRunners` in
// src/main/bootstrap/domain-runtime.ts, shared by the desktop and the server.

/**
 * Create the main app router. Procedures resolve windows through the tRPC
 * context (`ctx.getWindow`), so the router itself needs no window getter.
 */
export function createAppRouter() {
  return router({
    projects: projectsRouter,
    chats: chatsRouter,
    claude: claudeRouter,
    providerConnect: providerConnectRouter,
    claudeCode: claudeCodeRouter,
    githubAuth: githubAuthRouter,
    projectPublish: projectPublishRouter,
    claudeSettings: claudeSettingsRouter,
    codex: codexRouter,
    mcpPolicy: mcpPolicyRouter,
    terminal: terminalRouter,
    external: externalRouter,
    files: filesRouter,
    debug: debugRouter,
    skills: skillsRouter,
    i18n: i18nRouter,
    agents: agentsRouter,
    agentTools: agentToolsRouter,
    agentToolsLocal: agentToolsLocalRouter,
    subagents: subagentsRouter,
    serviceJobs: serviceJobsRouter,
    worktreeConfig: worktreeConfigRouter,
    preview: previewRouter,
    mobilePreview: mobilePreviewRouter,
    mobileEmulator: mobileEmulatorRouter,
    previewHost: previewHostRouter,
    previewVersion: previewVersionRouter,
    results: resultsRouter,
    sessionPanel: sessionPanelRouter,
    macMirror: macMirrorRouter,
    kanban: kanbanRouter,
    agentProcesses: agentProcessesRouter,
    janitor: janitorRouter,
    passport: passportRouter,
    waiting: waitingRouter,
    push: pushRouter,
    goalBoard: goalBoardRouter,
    structure: structureRouter,
    design: designRouter,
    designImportInbox: designImportInboxRouter,
    designFigma: designFigmaRouter,
    projectBranches: projectBranchesRouter,
    agentSnap: agentSnapRouter,
    commands: commandsRouter,
    voice: voiceRouter,
    egressProxy: egressProxyRouter,
    plugins: pluginsRouter,
    acpEngine: acpEngineRouter,
    superpowers: superpowersRouter,
    diary: diaryRouter,
    documentChat: documentChatRouter,
    spaceLibrary: spaceLibraryRouter,
    videoDiary: videoDiaryRouter,
    calendar: calendarRouter,
    habits: habitsRouter,
    goals: goalsRouter,
    analytics: dayAnalyticsRouter,
    englishLesson: englishLessonRouter,
    languageLesson: languageLessonRouter,
    models: modelsRouter,
    modules: modulesRouter,
    finance: financeRouter,
    boards: boardsRouter,
    people: peopleRouter,
    memory: memoryRouter,
    chatModes: chatModesRouter,
    goraAgents: goraAgentsRouter,
    experiences: experiencesRouter,
    providers: providersRouter,
  openaiCompatible: openaiCompatibleRouter,
    localModels: localModelsRouter,
    projectOrchestrator: projectOrchestratorRouter,
    servers: serversRouter,
    verify: verifyRouter,
    secrets: secretsRouter,
    automations: automationsRouter,
    studio: studioRouter,
    agentToolsets: agentToolsetsRouter,
    pairing: pairingRouter,
    updates: updatesRouter,
    acpAgents: acpAgentsRouter,
    acpSpecs: acpSpecsRouter,
    // Durable agent runs (start / attach / cancel), server-runtime S11
    runs: runsRouter,
    limits: limitsRouter,
    // One cheap answer for the status bar: memory, runs, terminals, MCP, servers
    system: systemRouter,
    // Portable asset metadata (bytes via gora-asset:// and GET /assets/:id), server-runtime S15
    assets: assetsRouter,
    // Files an agent hands over (path → asset) and documents the owner attaches in the composer
    chatFiles: chatFilesRouter,
    artifacts: artifactsRouter,
    presentations: presentationsRouter,
    vaultStore: vaultStoreRouter,
    vaultDisclosure: vaultDisclosureRouter,
    privateExecution: privateExecutionRouter,
    macExecutor: createMacExecutorRouter(getServerExecutorEndpoint),
    macExecutorLocal: macExecutorLocalRouter,
    finder: createFinderRouter({ getPrivate: getPrivateFinder, getDrive: getGoraDrive, reveal: path => getRuntime().native.openPath(path) }),
    sharedFiles: createSharedFilesRouter(getSharedFileIndex),
    fileManager: fileManagerRouter,
    reminders: remindersRouter,
    telegram: telegramRouter,
    telegramBusiness: telegramBusinessRouter,
    whatsappBusiness: whatsappBusinessRouter,
    deviceActions: deviceActionsRouter,
    // Git operations - named "changes" to match Superset API
    changes: createGitRouter(),
  })
}

/**
 * Export the router type for client usage
 */
export type AppRouter = ReturnType<typeof createAppRouter>
