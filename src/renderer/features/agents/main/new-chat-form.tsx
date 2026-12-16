"use client"

import { useT } from "../../../lib/i18n"
import { openRuntimeProjectFolder } from "../../../lib/project-folder-picker"

import { useVirtualizer } from "@tanstack/react-virtual"
import { useAtom, useAtomValue, useSetAtom } from "jotai"
import { FolderOpen, Plus } from "../../../icons/gora"
import { buildBranchRows } from "./branch-picker-rows"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { Button } from "../../../components/ui/button"
import { IconAction } from "../../../components/ui/icon-action"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../../../components/ui/dropdown-menu"
import {
  AttachIcon,
  BranchIcon,
  CheckIcon,
  IconChevronDown,
  SearchIcon,
} from "../../../components/ui/icons"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "../../../components/ui/popover"
import { cn } from "../../../lib/utils"
import {
  agentsDebugModeAtom,
  justCreatedIdsAtom,
  lastSelectedAgentIdAtom,
  lastSelectedCodexModelIdAtom,
  lastSelectedCodexThinkingAtom,
  lastSelectedBranchesAtom,
  lastSelectedModelIdAtom,
  lastSelectedRepoAtom,
  lastSelectedWorkModeAtom,
  selectedAgentChatIdAtom,
  selectedDraftIdAtom,
  selectedProjectAtom,
  getNextMode,
  type AgentMode,
} from "../atoms"
import { OPENROUTER_BASE_URL, openRouterShortLabel } from "../../../lib/openrouter"
import { ProjectSelector } from "../components/project-selector"
import { ProjectIcon } from "../../../components/ui/project-icon"
import { resolveNewWorkspaceProject, selectedProjectFrom } from "../lib/project-selection"
import { rememberCreatedInitialTurn } from "../lib/initial-chat-turn"
import { plainMentionText } from "../../../../shared/mention-title"
import { markChatCreated } from "../lib/created-chats"
import { WorkModeSelector } from "../components/work-mode-selector"
import {
  agentsSettingsDialogOpenAtom,
  agentsSettingsDialogActiveTabAtom,
  cursorModelAtom,
  defaultAgentModeAtom,
  defaultWorkspaceCodexModelIdAtom,
  defaultWorkspaceCodexThinkingAtom,
  defaultWorkspaceCursorModelIdAtom,
  defaultWorkspaceModelIdAtom,
  defaultWorkspaceProviderAtom,
  hiddenModelsAtom,
} from "../../../lib/atoms"
// Desktop uses real tRPC
import { toast } from "sonner"
import { confirmSend } from "../lib/send-guard"
import { trpc } from "../../../lib/trpc"
import { BUILTIN_SLASH_COMMANDS } from "../commands"
import { useAgentsFileUpload } from "../hooks/use-agents-file-upload"
import { toDataFileParts, type DataFilePart } from "../lib/file-parts"
import { useComposer } from "../hooks/use-composer"
import { SecretCaptureOffer } from "../ui/secret-capture-popover"
import { ComposerPopovers } from "../components/composer-popovers"
import { usePastedTextFiles } from "../hooks/use-pasted-text-files"
import { useFocusInputOnEnter } from "../hooks/use-focus-input-on-enter"
import { useToggleFocusOnCmdEsc } from "../hooks/use-toggle-focus-on-cmd-esc"
import {
  AgentsMentionsEditor,
  MENTION_PREFIXES,
  type AgentsMentionsEditorHandle,
} from "../mentions"
import { AgentFileItem } from "../ui/agent-file-item"
import { AgentImageItem } from "../ui/agent-image-item"
import { AgentPastedTextItem } from "../ui/agent-pasted-text-item"
import { AgentsHeaderControls } from "../ui/agents-header-controls"
import { VoiceWaveIndicator } from "../ui/voice-wave-indicator"
// import { CreateBranchDialog } from "@/app/(alpha)/agents/{components}/create-branch-dialog"
import {
  PromptInput,
  PromptInputActions,
  PromptInputContextItems,
} from "../../../components/ui/prompt-input"
import { agentsSidebarOpenAtom, agentsUnseenChangesAtom } from "../atoms"
import { AgentSendButton } from "../components/agent-send-button"
import { AgentModelSelector, cursorModelShortLabel } from "../components/agent-model-selector"
import { usePhoneShell } from "../../mobile-shell/viewport"
import { PhoneAgentModelPicker, PhoneMicButton, PhonePlusButton } from "../../mobile-shell/phone/areas/chat/phone-composer"
import { useClaudeModels } from "../hooks/use-claude-models"
import { useCodexModels } from "../hooks/use-codex-models"
import { selectedCodexModel as resolveSelectedCodexModel, visibleCodexModels } from "../lib/codex-model-catalog"
import { selectedClaudeModel } from "../lib/claude-model-catalog"
import { CreateBranchDialog } from "../components/create-branch-dialog"
import { useProviderAvailability } from "../hooks/use-provider-availability"
import { formatTimeAgo } from "../utils/format-time-ago"
import {
  loadGlobalDrafts,
  saveGlobalDrafts,
  generateDraftId,
  deleteNewChatDraft,
  markDraftVisible,
  type DraftProject,
} from "../lib/drafts"
import {
  type CodexThinkingLevel,
} from "../lib/models"
import { chatProviderStatus, type ChatProviderId } from "../lib/chat-provider"
import { isOpenAICompatibleProviderId } from "../../../../shared/openai-compatible"
import { useOpenAICompatibleModel } from "../hooks/use-openai-compatible-model"
import { buildProviderSelectionState, getNewChatModel } from "../lib/provider-selection"
import { Lock } from "../../../icons/gora"
import { splitByVisibility } from "../../project-orchestrator/project-visibility"
import { ProjectsBrowser } from "../../work-projects/projects-browser"
// import type { PlanType } from "@/lib/config/subscription-plans"
type PlanType = string

// Claude model catalog available to the new chat
function useAvailableModels() {
  const catalog = useClaudeModels()
  return { models: catalog.models, catalog }
}

// Agent providers
const agents: {
  id: ChatProviderId
  name: string
  hasModels?: boolean
  disabled?: boolean
}[] = [
  { id: "cursor", name: "Cursor CLI", hasModels: true },
  { id: "claude-code", name: "Claude Code", hasModels: true },
  { id: "codex", name: "OpenAI Codex" },
  { id: "opencode", name: "OpenCode", hasModels: true },
  { id: "qwen", name: "Qwen Code", hasModels: true },
  { id: "kimi", name: "Kimi" },
]

export function NewChatForm() {
  const t = useT()
  // Phone shell: the composer is the Claude-style card (+, model pill, mic, send); every desktop path below is unchanged
  const phone = usePhoneShell()
  const ModelSelector = phone ? PhoneAgentModelPicker : AgentModelSelector
  // UNCONTROLLED: just track if editor has content for send button
  const [hasContent, setHasContent] = useState(false)
  const [selectedChatId, setSelectedChatId] = useAtom(selectedAgentChatIdAtom)
  const [selectedDraftId, setSelectedDraftId] = useAtom(selectedDraftIdAtom)
  const [sidebarOpen, setSidebarOpen] = useAtom(agentsSidebarOpenAtom)

  // Current draft ID being edited (generated when user starts typing in empty form)
  const currentDraftIdRef = useRef<string | null>(null)
  const unseenChanges = useAtomValue(agentsUnseenChangesAtom)

  // Check if any chat has unseen changes
  const hasAnyUnseenChanges = unseenChanges.size > 0
  const [lastSelectedRepo, setLastSelectedRepo] = useAtom(lastSelectedRepoAtom)
  const [selectedProject, setSelectedProject] = useAtom(selectedProjectAtom)

  // A hidden Home is still a valid app bootstrap selection, but cannot receive code work.
  const { data: projectsList } =
    trpc.projects.list.useQuery()
  const { data: registeredProjects } =
    trpc.projects.list.useQuery({ includeInternal: true })

  const { project: validatedProject, clearSelection } = useMemo(
    () => resolveNewWorkspaceProject(selectedProject, projectsList, registeredProjects),
    [selectedProject, projectsList, registeredProjects],
  )

  // Clear invalid project from storage
  useEffect(() => {
    if (clearSelection) setSelectedProject(null)
  }, [clearSelection, setSelectedProject])
  // The picker is the projects browser on desktop and web; the phone shell keeps its plain list
  const projectBrowser = !validatedProject && !phone && Boolean(projectsList && projectsList.length > 0)
  const setLastSelectedAgentId = useSetAtom(lastSelectedAgentIdAtom)
  const setLastSelectedModelId = useSetAtom(lastSelectedModelIdAtom)
  // Defaults for new workspaces (Settings → Preferences). lastSelected* is
  // still updated when the user changes the picker so in-chat continuity works.
  const defaultWorkspaceProvider = useAtomValue(defaultWorkspaceProviderAtom)
  const defaultWorkspaceModelId = useAtomValue(defaultWorkspaceModelIdAtom)
  const defaultWorkspaceCodexModelId = useAtomValue(
    defaultWorkspaceCodexModelIdAtom,
  )
  const defaultWorkspaceCodexThinking = useAtomValue(
    defaultWorkspaceCodexThinkingAtom,
  )
  const defaultWorkspaceCursorModelId = useAtomValue(
    defaultWorkspaceCursorModelIdAtom,
  )
  // Mode for new chat - uses user's default preference directly
  // Note: defaultAgentMode is initialized synchronously via atomWithStorage with getOnInit: true
  const defaultAgentMode = useAtomValue(defaultAgentModeAtom)
  const [agentMode, setAgentMode] = useState<AgentMode>(() => defaultAgentMode)
  // Toggle mode helper
  const toggleMode = useCallback(() => {
    setAgentMode(getNextMode)
  }, [])
  const [workMode, setWorkMode] = useAtom(lastSelectedWorkModeAtom)
  const debugMode = useAtomValue(agentsDebugModeAtom)
  const providerAvailabilityQuery = useProviderAvailability()
  const providerAvailability = providerAvailabilityQuery.data
  const customClaudeConfig = providerAvailability?.customModel
  const hasCustomClaudeConfig = Boolean(customClaudeConfig)
  const isClaudeConnected =
    providerAvailability?.providers["claude-code"].available === true
  const setSettingsDialogOpen = useSetAtom(agentsSettingsDialogOpenAtom)
  const setSettingsActiveTab = useSetAtom(agentsSettingsDialogActiveTabAtom)
  const setJustCreatedIds = useSetAtom(justCreatedIdsAtom)
  const [repoSearchQuery, setRepoSearchQuery] = useState("")
  const [createBranchDialogOpen, setCreateBranchDialogOpen] = useState(false)

  // Parse owner/repo from GitHub URL
  const parseGitHubUrl = (url: string) => {
    const match = url.match(/(?:github\.com\/)?([^\/]+)\/([^\/\s#?]+)/)
    if (!match) return null
    return `${match[1]}/${match[2].replace(/\.git$/, "")}`
  }
  const providerSelection = useMemo(
    () =>
      buildProviderSelectionState(
        providerAvailability,
        defaultWorkspaceProvider,
      ),
    [defaultWorkspaceProvider, providerAvailability],
  )
  const enabledAgents = useMemo(
    () =>
      [...agents, ...(providerAvailability?.openaiCompatible ?? []).map(provider => ({ id: provider.id, name: provider.name, hasModels: true, disabled: !provider.enabled })),
        // Antigravity, Grok and the owner's own ACP agents; OpenCode and Qwen Code are in the list above.
        ...(providerAvailability?.acpAgents ?? []).filter(agent => agent.id.startsWith("acp:")).map(agent => ({ id: agent.id as ChatProviderId, name: agent.label, hasModels: true, disabled: !agent.available }))].filter(
        (agent) =>
          !agent.disabled &&
          providerSelection.selectableProviderIds.includes(agent.id),
      ),
    [providerSelection.selectableProviderIds, providerAvailability?.openaiCompatible, providerAvailability?.acpAgents],
  )
  const resolvedDefaultProvider = providerSelection.selectedProviderId
  const fallbackAgent =
    agents.find((agent) => agent.id === "cursor") ?? agents[0]!
  const [selectedAgent, setSelectedAgent] = useState(
    () =>
      enabledAgents.find((agent) => agent.id === resolvedDefaultProvider) ||
      fallbackAgent,
  )
  const directModel = useOpenAICompatibleModel(selectedAgent.id)
  const selectedProviderAvailable = chatProviderStatus(providerAvailability, selectedAgent.id)?.available === true

  const availableModels = useAvailableModels()
  const [lastSelectedCodexModelId, setLastSelectedCodexModelId] = useAtom(
    lastSelectedCodexModelIdAtom,
  )
  const [lastSelectedCodexThinking, setLastSelectedCodexThinking] = useAtom(
    lastSelectedCodexThinkingAtom,
  )
  const [cursorModel, setCursorModel] = useAtom(cursorModelAtom)

  const [selectedModelId, setSelectedModelId] = useState(defaultWorkspaceModelId)
  const selectedModel = useMemo(
    () => selectedClaudeModel(availableModels.models, selectedModelId),
    [availableModels.models, selectedModelId],
  )

  // Apply settings defaults when they change (and on mount). Picker edits update
  // lastSelected* / local state only — they must not re-trigger these effects.
  // enabledAgents is rebuilt whenever provider status refetches; only reset the
  // picker when the Settings default changes or the current pick disappears.
  const appliedDefaultProviderRef = useRef<string | null | undefined>(undefined)
  useEffect(() => {
    const defaultChanged =
      appliedDefaultProviderRef.current !== resolvedDefaultProvider
    const currentStillAvailable = enabledAgents.some(
      (agent) => agent.id === selectedAgent.id,
    )
    if (!defaultChanged && currentStillAvailable) return
    appliedDefaultProviderRef.current = resolvedDefaultProvider
    const nextAgent =
      enabledAgents.find((agent) => agent.id === resolvedDefaultProvider) ||
      fallbackAgent
    setSelectedAgent(nextAgent)
    if (resolvedDefaultProvider) {
      setLastSelectedAgentId(resolvedDefaultProvider)
    }
    // selectedAgent intentionally omitted: picker edits must not re-trigger this.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    enabledAgents,
    fallbackAgent,
    resolvedDefaultProvider,
    setLastSelectedAgentId,
  ])

  useEffect(() => {
    setSelectedModelId(defaultWorkspaceModelId)
    setLastSelectedModelId(defaultWorkspaceModelId)
  }, [defaultWorkspaceModelId, setLastSelectedModelId])

  useEffect(() => {
    setLastSelectedCodexModelId(defaultWorkspaceCodexModelId)
  }, [defaultWorkspaceCodexModelId, setLastSelectedCodexModelId])

  useEffect(() => {
    setLastSelectedCodexThinking(defaultWorkspaceCodexThinking)
  }, [defaultWorkspaceCodexThinking, setLastSelectedCodexThinking])

  useEffect(() => {
    const next =
      !defaultWorkspaceCursorModelId ||
      defaultWorkspaceCursorModelId === "auto" ||
      defaultWorkspaceCursorModelId === "default"
        ? "default[]"
        : defaultWorkspaceCursorModelId
    setCursorModel(next)
  }, [defaultWorkspaceCursorModelId, setCursorModel])

  const hiddenModels = useAtomValue(hiddenModelsAtom)
  const codexCatalog = useCodexModels(selectedAgent.id === "codex")
  const codexUiModels = useMemo(
    () => visibleCodexModels(codexCatalog.models, hiddenModels),
    [codexCatalog.models, hiddenModels],
  )
  const selectedCodexModel = useMemo(
    () => resolveSelectedCodexModel(lastSelectedCodexModelId, lastSelectedCodexThinking, codexCatalog.models, codexCatalog.defaultModelId),
    [lastSelectedCodexModelId, lastSelectedCodexThinking, codexCatalog.models, codexCatalog.defaultModelId],
  )
  // Effort is already part of the account's exact ACP model ID. Keep legacy
  // separate values for old selections without materializing a guessed variant.
  const selectedCodexThinking = lastSelectedCodexThinking as CodexThinkingLevel

  const selectedChatModel = useMemo(() => getNewChatModel(selectedAgent.id, {
    claudeModelId: selectedModel?.id,
    codexModelId: selectedCodexModel.id,
    codexThinking: selectedCodexThinking,
    cursorModel,
    customModel: customClaudeConfig?.model,
    openAICompatibleModel: directModel.modelId,
  }), [
    selectedAgent.id,
    directModel.modelId,
    selectedCodexModel.id,
    selectedCodexThinking,
    cursorModel,
    customClaudeConfig?.model,
    selectedModel?.id,
  ])

  const selectedModelLabel = useMemo(() => {
    if (selectedAgent.id === "kimi") return "Kimi"

    if (selectedAgent.id === "codex") {
      return selectedCodexModel.name
    }

    if (selectedAgent.id === "cursor") {
      return cursorModelShortLabel(cursorModel)
    }

    if (hasCustomClaudeConfig) {
      // OpenRouter config: show the actual model instead of the generic «Своя модель»
      if (
        customClaudeConfig?.baseUrl === OPENROUTER_BASE_URL &&
        customClaudeConfig.model
      ) {
        return openRouterShortLabel(customClaudeConfig.model)
      }
      return t("chat.newChat.customModel")
    }

    if (!selectedModel) {
      return t("chat.newChat.pickModel")
    }

    return selectedModel.name
  }, [
    selectedAgent.id,
    selectedCodexModel.name,
    cursorModel,
    hasCustomClaudeConfig,
    customClaudeConfig?.baseUrl,
    customClaudeConfig?.model,
    selectedModel,
  ])
  const [repoPopoverOpen, setRepoPopoverOpen] = useState(false)
  const [branchPopoverOpen, setBranchPopoverOpen] = useState(false)
  const [lastSelectedBranches, setLastSelectedBranches] = useAtom(
    lastSelectedBranchesAtom,
  )
  const [branchSearch, setBranchSearch] = useState("")
  const [selectedBranchType, setSelectedBranchType] = useState<
    "local" | "remote" | undefined
  >(undefined)

  // Get/set selected branch for current project (persisted per project)
  const selectedBranch = validatedProject?.id
    ? lastSelectedBranches[validatedProject.id]?.name || ""
    : ""
  const setSelectedBranch = useCallback(
    (branch: string, type?: "local" | "remote") => {
      if (validatedProject?.id && type) {
        setLastSelectedBranches((prev) => ({
          ...prev,
          [validatedProject.id]: { name: branch, type },
        }))
        setSelectedBranchType(type)
      }
    },
    [validatedProject?.id, setLastSelectedBranches],
  )
  const branchListRef = useRef<HTMLDivElement>(null)
  const editorRef = useRef<AgentsMentionsEditorHandle>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  // Restore selectedBranchType from persisted storage when project changes
  useEffect(() => {
    if (validatedProject?.id) {
      const stored = lastSelectedBranches[validatedProject.id]
      if (stored?.type) {
        setSelectedBranchType(stored.type)
      } else {
        setSelectedBranchType(undefined)
      }
    } else {
      setSelectedBranchType(undefined)
    }
  }, [validatedProject?.id, lastSelectedBranches])

  // File upload hook
  const {
    images,
    files,
    handleAddAttachments,
    removeImage,
    removeFile,
    clearImages,
    clearFiles,
    isUploading,
  } = useAgentsFileUpload()

  // Pasted text files - use a stable temp ID for new chat
  const tempPastedIdRef = useRef(`new-chat-${Date.now()}`)
  const {
    pastedTexts,
    addPastedText,
    removePastedText,
    clearPastedTexts,
  } = usePastedTextFiles(tempPastedIdRef.current)

  // File contents cache - stores content for file mentions (keyed by mentionId)
  // This content gets added to the prompt when sending, without showing a separate card
  const fileContentsRef = useRef<Map<string, string>>(new Map())


  // Mode tooltip state (floating tooltip like canvas)
  const [modeTooltip, setModeTooltip] = useState<{
    visible: boolean
    position: { top: number; left: number }
    mode: "agent" | "plan"
  } | null>(null)
  const tooltipTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const hasShownTooltipRef = useRef(false)
  const [modeDropdownOpen, setModeDropdownOpen] = useState(false)

  useEffect(() => {
    if (!modeDropdownOpen) {
      setModeTooltip(null)
    }
  }, [modeDropdownOpen])
  const [isModelDropdownOpen, setIsModelDropdownOpen] = useState(false)


  // Shift+Tab handler for mode switching (now handled inside input component via onShiftTab prop)

  // Keyboard shortcut: Enter to focus input when not already focused
  useFocusInputOnEnter(editorRef)

  // Keyboard shortcut: Cmd+Esc to toggle focus/blur
  useToggleFocusOnCmdEsc(editorRef)

  // Fetch repos from team
  // Desktop: no remote repos, we use local projects
  const reposData = { repositories: [] }
  const isLoadingRepos = false

  // Memoize repos arrays to prevent useEffect from running on every keystroke
  // Apply debug mode simulations
  const repos = useMemo(() => {
    if (debugMode.enabled && debugMode.simulateNoRepos) {
      return []
    }
    return reposData?.repositories || []
  }, [reposData?.repositories, debugMode.enabled, debugMode.simulateNoRepos])

  const readyRepos = useMemo(() => {
    if (debugMode.enabled && debugMode.simulateNoReadyRepos) {
      return []
    }
    return repos.filter((r) => r.sandbox_status === "ready")
  }, [repos, debugMode.enabled, debugMode.simulateNoReadyRepos])

  const notReadyRepos = useMemo(
    () => repos.filter((r) => r.sandbox_status !== "ready"),
    [repos],
  )

  // Use state to avoid hydration mismatch
  const [resolvedRepo, setResolvedRepo] = useState<(typeof repos)[0] | null>(
    null,
  )

  // Derive selected repo from saved or first available (client-side only)
  // Now includes all repos, not just ready ones
  useEffect(() => {
    if (lastSelectedRepo) {
      // For public imports, use lastSelectedRepo directly (it won't be in repos list)
      if (lastSelectedRepo.isPublicImport) {
        setResolvedRepo({
          id: lastSelectedRepo.id,
          name: lastSelectedRepo.name,
          full_name: lastSelectedRepo.full_name,
          sandbox_status: lastSelectedRepo.sandbox_status || "not_setup",
        } as (typeof repos)[0])
        return
      }

      // Look in all repos by id or full_name
      // Only compare IDs when lastSelectedRepo.id is non-empty (old localStorage data might have empty id)
      const stillExists = repos.find(
        (r) =>
          (lastSelectedRepo.id && r.id === lastSelectedRepo.id) ||
          r.full_name === lastSelectedRepo.full_name,
      )
      if (stillExists) {
        setResolvedRepo(stillExists)
        return
      }
    }

    if (repos.length === 0) {
      setResolvedRepo(null)
      return
    }

    // Auto-save first repo if none saved (prefer ready repos, then any)
    if (!lastSelectedRepo && repos.length > 0) {
      const firstRepo = readyRepos[0] || repos[0]
      setLastSelectedRepo({
        id: firstRepo.id,
        name: firstRepo.name,
        full_name: firstRepo.full_name,
        sandbox_status: firstRepo.sandbox_status,
      })
    }

    setResolvedRepo(readyRepos[0] || repos[0] || null)
  }, [lastSelectedRepo, repos, readyRepos, setLastSelectedRepo])

  // Desktop: fetch branches from local git repository
  const branchesQuery = trpc.changes.getBranches.useQuery(
    { worktreePath: validatedProject?.path || "" },
    {
      enabled: !!validatedProject?.path,
      staleTime: 30_000, // Cache for 30 seconds
    },
  )

  const fetchRemoteMutation = trpc.changes.fetchRemote.useMutation()

  // Manual refresh branches
  const handleRefreshBranches = useCallback(() => {
    if (validatedProject?.path) {
      fetchRemoteMutation.mutate(
        { worktreePath: validatedProject.path },
        {
          onSuccess: () => {
            branchesQuery.refetch()
          },
          onError: (error) => {
            console.error("Failed to fetch remote branches:", error)
          },
        },
      )
    }
  }, [validatedProject?.path, fetchRemoteMutation, branchesQuery])

  // Stable ref for handleRefreshBranches to avoid re-running effects on every render
  const handleRefreshBranchesRef = useRef(handleRefreshBranches)
  handleRefreshBranchesRef.current = handleRefreshBranches

  // Transform branch data to match web app format
  const branches = useMemo(() => {
    if (!branchesQuery.data) return []

    const { local, remote, defaultBranch } = branchesQuery.data
    const result: Array<{
      name: string
      type: "local" | "remote"
      protected: boolean
      isDefault: boolean
      committedAt: string | null
      authorName: null
    }> = []

    // Add local branches
    for (const { branch, lastCommitDate } of local) {
      result.push({
        name: branch,
        type: "local",
        protected: false,
        isDefault: branch === defaultBranch,
        committedAt: lastCommitDate
          ? new Date(lastCommitDate).toISOString()
          : null,
        authorName: null,
      })
    }

    // Add remote branches
    for (const name of remote) {
      result.push({
        name: name,
        type: "remote",
        protected: false,
        isDefault: name === defaultBranch,
        committedAt: null,
        authorName: null,
      })
    }

    // Sort: default first, then local, then remote, alphabetically
    return result.sort((a, b) => {
      if (a.isDefault && !b.isDefault) return -1
      if (!a.isDefault && b.isDefault) return 1
      if (a.type !== b.type) return a.type === "local" ? -1 : 1
      return a.name.localeCompare(b.name)
    })
  }, [branchesQuery.data])

  const [taskBranchesOpen, setTaskBranchesOpen] = useState(false)
  // Rows: default and open-work branches first, task branches in a group.
  const branchRows = useMemo(
    () =>
      buildBranchRows(branches, {
        checkedOut: branchesQuery.data?.checkedOutBranches ?? {},
        search: branchSearch,
        selected: selectedBranch || null,
        groupOpen: taskBranchesOpen,
      }),
    [branches, branchesQuery.data?.checkedOutBranches, branchSearch, selectedBranch, taskBranchesOpen],
  )

  // Virtualizer for branch list - only active when popover is open
  const branchVirtualizer = useVirtualizer({
    count: branchRows.length,
    getScrollElement: () => branchListRef.current,
    estimateSize: () => 28, // Each item is h-7 (28px)
    overscan: 5,
    enabled: branchPopoverOpen, // Only virtualize when popover is open
  })

  // Force virtualizer to re-measure when popover opens
  useEffect(() => {
    if (branchPopoverOpen) {
      // Small delay to ensure ref is attached
      const timer = setTimeout(() => {
        branchVirtualizer.measure()
      }, 0)
      return () => clearTimeout(timer)
    }
  }, [branchPopoverOpen])

  // Format relative time for branches (reuse shared utility)
  const formatRelativeTime = (dateString: string | null): string => {
    if (!dateString) return ""
    return formatTimeAgo(dateString)
  }

  // Set default branch when project/branches change (only if no saved branch for this project)
  useEffect(() => {
    if (
      branchesQuery.data?.defaultBranch &&
      validatedProject?.id &&
      !selectedBranch
    ) {
      // Find the default branch in the branches list to get its type
      // Prefer local over remote if both exist
      const defaultBranchObj = branches.find(
        (b) => b.name === branchesQuery.data.defaultBranch && b.isDefault && b.type === "local",
      ) || branches.find(
        (b) => b.name === branchesQuery.data.defaultBranch && b.isDefault && b.type === "remote",
      )
      // Fallback to "local" if branch not found in list (shouldn't happen but prevents empty selector)
      const branchType = defaultBranchObj?.type || "local"
      setSelectedBranch(
        branchesQuery.data.defaultBranch,
        branchType,
      )
    }
  }, [
    branchesQuery.data?.defaultBranch,
    validatedProject?.id,
    selectedBranch,
    setSelectedBranch,
    branches,
  ])

  // Auto-focus input when NewChatForm is shown (when clicking "New Chat")
  useEffect(() => {
    // Small delay to ensure DOM is ready and animations complete
    const timeoutId = setTimeout(() => {
      editorRef.current?.focus()
    }, 150)

    return () => clearTimeout(timeoutId)
  }, []) // Run on mount

  // Track last saved text to avoid unnecessary updates
  const lastSavedTextRef = useRef<string>("")

  // Track previous draft ID to detect when switching away from a draft
  const prevSelectedDraftIdRef = useRef<string | null>(null)

  // Restore draft when a specific draft is selected from sidebar
  // Or clear editor when "New Workspace" is clicked (selectedDraftId becomes null)
  useEffect(() => {
    const hadDraftBefore = prevSelectedDraftIdRef.current !== null
    prevSelectedDraftIdRef.current = selectedDraftId

    if (!selectedDraftId) {
      // No draft selected - only clear if we had a draft before (user clicked "New Workspace")
      // Don't clear if user is currently typing (currentDraftIdRef has a value)
      if (hadDraftBefore) {
        currentDraftIdRef.current = null
        lastSavedTextRef.current = ""
        if (editorRef.current) {
          editorRef.current.clear()
          setHasContent(false)
        }

        // Fetch remote branches in background when starting new workspace
        if (validatedProject?.path) {
          handleRefreshBranchesRef.current()
        }
      }
      return
    }

    const globalDrafts = loadGlobalDrafts()
    const draft = globalDrafts[selectedDraftId]
    if (draft?.text) {
      currentDraftIdRef.current = selectedDraftId
      lastSavedTextRef.current = draft.text // Initialize to prevent immediate re-save

      // Try to set value immediately if editor is ready
      if (editorRef.current) {
        editorRef.current.setValue(draft.text)
        setHasContent(true)
      } else {
        // Fallback: wait for editor to initialize (rare case)
        const timeoutId = setTimeout(() => {
          editorRef.current?.setValue(draft.text)
          setHasContent(true)
        }, 50)
        return () => clearTimeout(timeoutId)
      }
    }
  }, [selectedDraftId, validatedProject?.path])

  // Mark draft as visible when component unmounts (user navigates away)
  // This ensures the draft only appears in the sidebar after leaving the form
  useEffect(() => {
    return () => {
      // On unmount, mark current draft as visible so it appears in sidebar
      if (currentDraftIdRef.current) {
        markDraftVisible(currentDraftIdRef.current)
      }
    }
  }, [])

  // Filter all repos by search (combined list) and sort by preview status
  const filteredRepos = repos
    .filter(
      (repo) =>
        repo.name.toLowerCase().includes(repoSearchQuery.toLowerCase()) ||
        repo.full_name.toLowerCase().includes(repoSearchQuery.toLowerCase()),
    )
    .sort((a, b) => {
      // 1. Repos with preview (sandbox_status === "ready") come first
      const aHasPreview = a.sandbox_status === "ready"
      const bHasPreview = b.sandbox_status === "ready"
      if (aHasPreview && !bHasPreview) return -1
      if (!aHasPreview && bHasPreview) return 1

      // 2. Sort by last commit date (pushed_at) - most recent first
      const aDate = a.pushed_at ? new Date(a.pushed_at).getTime() : 0
      const bDate = b.pushed_at ? new Date(b.pushed_at).getTime() : 0
      return bDate - aDate
    })

  // Create chat mutation (real tRPC)
  const utils = trpc.useUtils()
  const createChatMutation = trpc.chats.create.useMutation({
    onSuccess: (data, variables) => {
      if (variables.initialMessage || variables.initialMessageParts?.length) {
        rememberCreatedInitialTurn(data.subChats?.[0])
      }
      // Clear editor, images, files, pasted texts, and file contents cache only on success
      editorRef.current?.clear()
      clearImages()
      clearFiles()
      clearPastedTexts()
      fileContentsRef.current.clear()
      clearCurrentDraft()
      // Selected before the list has the chat: the stale-selection check has to know it is on its way
      markChatCreated(data.id)
      utils.chats.list.invalidate()
      utils.projectOrchestrator.overview.invalidate()
      setSelectedChatId(data.id)
      // Track this chat and its first subchat as just created for typewriter effect
      const ids = [data.id]
      if (data.subChats?.[0]?.id) {
        ids.push(data.subChats[0].id)
      }
      setJustCreatedIds((prev) => new Set([...prev, ...ids]))
    },
    onError: (error) => {
      toast.error(error.message)
    },
  })

  // Open folder mutation for selecting a project
  const openFolder = trpc.projects.openFolder.useMutation({
    onSuccess: (project) => {
      if (project) {
        // Optimistically update the projects list cache to prevent "Select repo" flash
        // This ensures validatedProject can find the new project immediately
        utils.projects.list.setData(undefined, (oldData) => {
          if (!oldData) return [project]
          // Check if project already exists (reopened existing project)
          const exists = oldData.some((p) => p.id === project.id)
          if (exists) {
            // Update existing project's timestamp
            return oldData.map((p) =>
              p.id === project.id ? { ...p, updatedAt: project.updatedAt } : p,
            )
          }
          // Add new project at the beginning
          return [project, ...oldData]
        })

        setSelectedProject(selectedProjectFrom(project))
      }
    },
  })

  const handleOpenFolder = async () => {
    await openRuntimeProjectFolder((input) => openFolder.mutateAsync(input))
  }

  const trpcUtils = trpc.useUtils()

  const handleSend = useCallback(async () => {
    // Get value from uncontrolled editor
    let message = editorRef.current?.getValue() || ""

    if (!selectedProviderAvailable) {
      setSettingsActiveTab("providers")
      setSettingsDialogOpen(true)
      return
    }

    if (isOpenAICompatibleProviderId(selectedAgent.id) && !selectedChatModel) {
      toast.error(t("chat.newChat.pickConnectionModel"))
      return
    }

    // Allow send if there's text, images, files, or pasted text files
    const hasText = message.trim().length > 0
    const hasImages = images.filter((img) => !img.isLoading && img.url).length > 0
    const hasFiles = files.filter((f) => !f.isLoading).length > 0
    const hasPastedTexts = pastedTexts.length > 0

    if ((!hasText && !hasImages && !hasFiles && !hasPastedTexts) || !validatedProject) {
      return
    }
    // A file still uploading, or a pasted API key (lib/send-guard.ts): the message stays in the editor.
    if (!(await confirmSend(editorRef.current, message))) return

    // Check if message is a slash command with arguments (e.g. "/hello world")
    // Note: 's' flag makes '.' match newlines, so multi-line arguments are captured
    const slashMatch = message.match(/^\/(\S+)\s*(.*)$/s)
    if (slashMatch) {
      const [, commandName, args] = slashMatch

      // Check if it's a builtin command - if so, don't process as custom command
      const builtinNames = new Set(
        BUILTIN_SLASH_COMMANDS.map((cmd) => cmd.name),
      )
      if (!builtinNames.has(commandName)) {
        // This is a custom command - load content and replace $ARGUMENTS
        try {
          const commands = await trpcUtils.commands.list.fetch({
            projectPath: validatedProject?.path,
          })
          const cmd = commands.find((c) => c.name.toLowerCase() === commandName.toLowerCase())

          if (cmd) {
            const { content } = await trpcUtils.commands.getContent.fetch({
              path: cmd.path,
            })
            // Replace $ARGUMENTS with the provided args
            message = content.replace(/\$ARGUMENTS/g, args.trim())
          }
        } catch (error) {
          console.error("Failed to process custom command:", error)
          // Fall through with original message
        }
      }
    }

    // Build message parts array (images first, then text, then hidden file contents)
    type MessagePart =
      | { type: "text"; text: string }
      | {
          type: "data-image"
          data: {
            url: string
            mediaType?: string
            filename?: string
            base64Data?: string
          }
        }
      | DataFilePart
      | {
          type: "file-content"
          filePath: string
          content: string
        }

    const parts: MessagePart[] = images
      .filter((img) => !img.isLoading && img.url)
      .map((img) => ({
        type: "data-image" as const,
        data: {
          url: img.url!,
          mediaType: img.mediaType,
          filename: img.filename,
          base64Data: img.base64Data,
        },
      }))
    parts.push(...toDataFileParts(files))

    // Add pasted text as pasted mentions (format: pasted:size:preview|filepath)
    // Using | as separator since filepath can contain colons
    let finalMessage = message.trim()
    if (pastedTexts.length > 0) {
      const pastedMentions = pastedTexts
        .map((pt) => {
          // Sanitize preview to remove special characters that break mention parsing
          const sanitizedPreview = pt.preview.replace(/[:\[\]|]/g, "")
          const prefix = pt.kind === "chatHistory" ? MENTION_PREFIXES.CHAT_HISTORY : MENTION_PREFIXES.PASTED
          return `@[${prefix}${pt.size}:${sanitizedPreview}|${pt.filePath}]`
        })
        .join(" ")
      finalMessage = pastedMentions + (finalMessage ? " " + finalMessage : "")
    }

    if (finalMessage) {
      parts.push({ type: "text" as const, text: finalMessage })
    }

    // Add cached file contents as hidden parts (sent to agent but not displayed in UI)
    // These are from dropped text files - content is embedded so agent sees it immediately
    if (fileContentsRef.current.size > 0) {
      for (const [mentionId, content] of fileContentsRef.current.entries()) {
        // Extract file path from mentionId (file:local:path or file:external:path)
        const filePath = mentionId.replace(/^file:(local|external):/, "")
        parts.push({
          type: "file-content" as const,
          filePath,
          content,
        })
      }
    }

    // Create chat with selected project, branch, and initial message
    createChatMutation.mutate({
      projectId: validatedProject.id,
      name: plainMentionText(message).slice(0, 50) || message.trim().slice(0, 50), // Use first 50 chars as chat name
      provider: selectedAgent.id,
      model: selectedChatModel,
      initialMessageParts: parts.length > 0 ? parts : undefined,
      baseBranch:
        workMode === "worktree" ? selectedBranch || undefined : undefined,
      branchType:
        workMode === "worktree" ? selectedBranchType : undefined,
      useWorktree: workMode === "worktree",
      mode: agentMode,
    })
    // Editor, images, files, and pasted texts are cleared in onSuccess callback
  }, [
    validatedProject,
    createChatMutation,
    hasContent,
    selectedBranch,
    selectedBranchType,
    workMode,
    images,
    files,
    pastedTexts,
    selectedChatModel,
    selectedAgent.id,
    selectedProviderAvailable,
    agentMode,
    setSettingsActiveTab,
    setSettingsDialogOpen,
    trpcUtils,
  ])


  // Save draft to localStorage when content changes
  const handleContentChange = useCallback(
    (hasContent: boolean) => {
      setHasContent(hasContent)
      const text = editorRef.current?.getValue() || ""

      // Skip if text hasn't changed
      if (text === lastSavedTextRef.current) {
        return
      }
      lastSavedTextRef.current = text

      const globalDrafts = loadGlobalDrafts()

      if (text.trim() && validatedProject) {
        // If no current draft ID, create a new one
        if (!currentDraftIdRef.current) {
          currentDraftIdRef.current = generateDraftId()
        }

        const key = currentDraftIdRef.current
        globalDrafts[key] = {
          text,
          updatedAt: Date.now(),
          project: {
            id: validatedProject.id,
            name: validatedProject.name,
            path: validatedProject.path,
            gitOwner: validatedProject.gitOwner,
            gitRepo: validatedProject.gitRepo,
            gitProvider: validatedProject.gitProvider,
          },
        }
        saveGlobalDrafts(globalDrafts)
      } else if (currentDraftIdRef.current) {
        // Text is empty - delete the current draft
        deleteNewChatDraft(currentDraftIdRef.current)
        currentDraftIdRef.current = null
      }
    },
    [validatedProject],
  )

  // Clear current draft when chat is created
  const clearCurrentDraft = useCallback(() => {
    if (!currentDraftIdRef.current) return

    deleteNewChatDraft(currentDraftIdRef.current)
    currentDraftIdRef.current = null
    setSelectedDraftId(null)
  }, [setSelectedDraftId])

  // Content of dropped text files, keyed by mention id (added to the prompt on send)
  const cacheFileContent = useCallback((mentionId: string, content: string) => {
    fileContentsRef.current.set(mentionId, content)
  }, [])

  // Shared composer behaviour: @ mentions, / commands, voice, paste, drag-and-drop
  const composer = useComposer({
    editorRef,
    projectPath: validatedProject?.path,
    canMention: !!validatedProject,
    projectId: validatedProject?.id ?? null,
    onAddAttachments: handleAddAttachments,
    onAddPastedText: addPastedText,
    onCacheFileContent: cacheFileContent,
    mode: agentMode,
    onModeChange: setAgentMode,
    onClearCommand: () => editorRef.current?.clear(),
    voiceDisabled: isUploading,
    onTranscribed: () => setHasContent(true),
    logTag: "NewChatForm",
  })
  const {
    isVoiceRecording,
    voiceAudioLevel,
    isTranscribing,
    isVoiceAvailable,
    handleVoiceMouseDown,
    handleVoiceMouseUp,
    handleVoiceMouseLeave,
    handleMentionTrigger,
    handleCloseTrigger,
    handleSlashTrigger,
    handleCloseSlashTrigger,
    handlePaste,
    secretCapture,
    isDragOver,
    handleDragOver,
    handleDragLeave,
    handleDrop,
  } = composer

  // Focus state for ring
  const [isFocused, setIsFocused] = useState(false)

  // Context items for images, files, and pasted text files
  const contextItems =
    images.length > 0 || files.length > 0 || pastedTexts.length > 0 ? (
      <div className="flex flex-wrap items-center gap-2">
        {(() => {
          // Build allImages array for gallery navigation
          const allImages = images
            .filter((img) => img.url && !img.isLoading)
            .map((img) => ({
              id: img.id,
              filename: img.filename,
              url: img.url,
            }))

          return images.map((img, idx) => (
            <AgentImageItem
              key={img.id}
              id={img.id}
              filename={img.filename}
              url={img.url}
              isLoading={img.isLoading}
              onRemove={() => removeImage(img.id)}
              allImages={allImages}
              imageIndex={idx}
            />
          ))
        })()}
        {files.map((f) => (
          <AgentFileItem
            key={f.id}
            id={f.id}
            filename={f.filename}
            url={f.url || ""}
            size={f.size}
            isLoading={f.isLoading}
            onRemove={() => removeFile(f.id)}
          />
        ))}
        {pastedTexts.map((pt) => (
          <AgentPastedTextItem
            key={pt.id}
            filePath={pt.filePath}
            filename={pt.filename}
            size={pt.size}
            preview={pt.preview}
            onRemove={() => removePastedText(pt.id)}
          />
        ))}
      </div>
    ) : null

  // Handle container click to focus editor
  const handleContainerClick = useCallback((e: React.MouseEvent) => {
    if (
      e.target === e.currentTarget ||
      !(e.target as HTMLElement).closest("button, [contenteditable]")
    ) {
      editorRef.current?.focus()
    }
  }, [])

  return (
    <div className="flex h-full flex-col relative">
      {/* Header */}
      {!projectBrowser && (
        <div className="gora-drag-region flex-shrink-0 flex min-h-10 items-center justify-between bg-background px-1">
          <div className="flex-1 min-w-0 flex items-center gap-2">
            <AgentsHeaderControls
              isSidebarOpen={sidebarOpen}
              onToggleSidebar={() => setSidebarOpen((prev) => !prev)}
              hasUnseenChanges={hasAnyUnseenChanges}
            />
          </div>
        </div>
      )}

      <div className={cn("flex flex-1 overflow-y-auto relative", projectBrowser ? "min-h-0 items-stretch" : "items-center justify-center")}>
        <div className={cn("w-full relative z-10", projectBrowser ? "flex min-h-0 flex-col" : "max-w-2xl space-y-4 md:space-y-6 px-4")}>
          {/* Title - only show when project is selected */}
          {validatedProject && (
            <div className="text-center">
              <h1 className="text-display md:text-masthead font-medium md:tracking-tight">
                {t("chat.newChat.title", { project: validatedProject.name })}
              </h1>
            </div>
          )}

          {/* Input Area or Select Repo State */}
          {projectBrowser ? (
            // No project chosen yet: the projects browser (search, sections, compact tiles); adding a folder sits in its header
            <ProjectsBrowser
              title={t("macDock.projectsBrowser.pickTitle")}
              autoFocusSearch
              onPick={(project) => setSelectedProject(selectedProjectFrom(project))}
              headerLead={<AgentsHeaderControls />}
              headerActions={(
                <Button variant="ghost" size="icon" className="h-7 w-7 rounded-full text-muted-foreground hover:bg-foreground/5 hover:text-foreground" onClick={handleOpenFolder} disabled={openFolder.isPending} aria-label={t("chat.newChat.addProject")} title={t("chat.newChat.addProject")}>
                  <FolderOpen className="h-4 w-4" />
                </Button>
              )}
            />
          ) : !validatedProject ? (
            // No project chosen yet: the projects that exist come first (one click to continue in one of them), adding
            // another folder is the secondary action. With no project at all the only way forward is the folder button.
            <div className="flex flex-col items-center gap-4">
              {projectsList && projectsList.length > 0 && (
                <div className="w-full max-w-sm space-y-2" data-testid="new-chat-project-choices">
                  <h1 className="text-center text-title font-medium">{t("chat.newChat.pickProject")}</h1>
                  <div className="flex flex-col gap-1">
                    {(() => {
                      const choice = (project: (typeof projectsList)[number]) => (
                      <button
                        key={project.id}
                        type="button"
                        onClick={() => setSelectedProject(selectedProjectFrom(project))}
                        className="flex min-h-10 items-center gap-2.5 rounded-md border border-border bg-background px-3 py-1.5 text-left transition-colors duration-150 hover:bg-foreground/5"
                      >
                        <ProjectIcon project={project} className="h-6 w-6" />
                        <span className="flex min-w-0 flex-1 flex-col items-start">
                          <span className="text-body font-medium text-foreground">{project.name}</span>
                          <span className="max-w-full truncate text-meta text-muted-foreground">{project.path}</span>
                        </span>
                      </button>
                      )
                      const { normal, private: hidden } = splitByVisibility(projectsList, (project) => project.visibility)
                      return <>
                        {normal.map(choice)}
                        {hidden.length > 0 && <div className="flex items-center gap-1.5 px-1 pt-2 text-meta text-muted-foreground"><Lock className="h-3 w-3" />{t("macDock.projects.private.sectionLabel")}</div>}
                        {hidden.map(choice)}
                      </>
                    })()}
                  </div>
                </div>
              )}
              <button
                onClick={handleOpenFolder}
                disabled={openFolder.isPending}
                className={cn(
                  "h-8 px-3 rounded-md text-body font-medium transition-colors duration-150 disabled:opacity-50 disabled:cursor-not-allowed",
                  projectsList && projectsList.length > 0
                    ? "border border-border bg-background text-foreground hover:bg-foreground/5"
                    : "bg-primary text-primary-foreground hover:bg-primary/90 shadow-[0_0_0_0.5px_rgb(23,23,23),inset_0_0_0_1px_rgba(255,255,255,0.14)]",
                )}
              >
                {openFolder.isPending ? t("chat.newChat.opening") : projectsList && projectsList.length > 0 ? t("chat.newChat.addProject") : t("chat.newChat.pickRepo")}
              </button>
            </div>
          ) : (
            // Project selected - show input form
            <div
              className="relative w-full"
              onDragOver={handleDragOver}
              onDragLeave={handleDragLeave}
              onDrop={handleDrop}
            >
              {!selectedProviderAvailable && (
                <div
                  className="mb-3 rounded-lg border border-warning/30 bg-warning/10 p-3 text-center"
                  role="alert"
                >
                  <p className="text-body font-medium">{t("chat.newChat.noProvider")}</p>
                  <p className="mt-1 text-meta text-muted-foreground">
                    {t("chat.newChat.noProviderBody")}
                  </p>
                  <Button
                    className="mt-3"
                    size="sm"
                    onClick={() => {
                      setSettingsActiveTab("providers")
                      setSettingsDialogOpen(true)
                    }}
                  >
                    {t("chat.newChat.providerSettings")}
                  </Button>
                </div>
              )}
              <div
                className="relative w-full cursor-text"
                onClick={handleContainerClick}
              >
                <PromptInput
                  className={cn(
                    "border bg-input-background relative z-10 p-2 rounded-lg transition-[border-color,box-shadow] duration-150",
                    phone && "gora-pc",
                    isDragOver && "ring-2 ring-primary/50 border-primary/50",
                    isFocused && !isDragOver && "border-foreground/20",
                  )}
                  maxHeight={240}
                  onSubmit={handleSend}
                  contextItems={contextItems}
                >
                  <PromptInputContextItems />
                  <SecretCaptureOffer capture={secretCapture} />
                  <div className="relative">
                    <AgentsMentionsEditor
                      ref={editorRef}
                      onTrigger={handleMentionTrigger}
                      onCloseTrigger={handleCloseTrigger}
                      onSlashTrigger={handleSlashTrigger}
                      onCloseSlashTrigger={handleCloseSlashTrigger}
                      onContentChange={handleContentChange}
                      onSubmit={handleSend}
                      onShiftTab={toggleMode}
                      placeholder={t("chat.newChat.message")}
                      className="bg-transparent max-h-[240px] overflow-y-auto p-1 min-h-[44px]"
                      onPaste={handlePaste}
                      disabled={
                        createChatMutation.isPending ||
                        !selectedProviderAvailable
                      }
                      onFocus={() => setIsFocused(true)}
                      onBlur={() => setIsFocused(false)}
                    />
                  </div>
                  <PromptInputActions className="w-full">
                    <div className="flex items-center gap-1 flex-1 min-w-0">
                      {phone && (
                        <PhonePlusButton
                          onAttach={() => fileInputRef.current?.click()}
                          attachDisabled={images.length >= 5 && files.length >= 10}
                          mode={{ value: agentMode === "plan" ? "plan" : "agent", onChange: setAgentMode }}
                        />
                      )}
                      {/* Mode toggle (Agent/Plan); on the phone it is in the «+» sheet */}
                      {!phone && (
                      <DropdownMenu
                        open={modeDropdownOpen}
                        onOpenChange={(open) => {
                          setModeDropdownOpen(open)
                          if (!open) {
                            if (tooltipTimeoutRef.current) {
                              clearTimeout(tooltipTimeoutRef.current)
                              tooltipTimeoutRef.current = null
                            }
                            setModeTooltip(null)
                            hasShownTooltipRef.current = false
                          }
                        }}
                      >
                        <DropdownMenuTrigger className="flex items-center gap-2 px-2 py-1 text-body text-muted-foreground hover:text-foreground transition-[background-color,color] duration-150 ease-out rounded-md hover:bg-muted/50">
                          <span>{agentMode === "plan" ? t("chat.newChat.modePlan") : t("chat.newChat.modeAgent")}</span>
                          <IconChevronDown className="h-3 w-3 shrink-0 text-muted-foreground" />
                        </DropdownMenuTrigger>
                        <DropdownMenuContent
                          align="start"
                          sideOffset={6}
                          className="!min-w-[116px] !w-[116px]"
                          onCloseAutoFocus={(e) => e.preventDefault()}
                        >
                          <DropdownMenuItem
                            onClick={() => {
                              // Clear tooltip before closing dropdown (onMouseLeave won't fire)
                              if (tooltipTimeoutRef.current) {
                                clearTimeout(tooltipTimeoutRef.current)
                                tooltipTimeoutRef.current = null
                              }
                              setModeTooltip(null)
                              setAgentMode("agent")
                              setModeDropdownOpen(false)
                            }}
                            className="justify-between gap-2"
                            onMouseEnter={(e) => {
                              if (tooltipTimeoutRef.current) {
                                clearTimeout(tooltipTimeoutRef.current)
                                tooltipTimeoutRef.current = null
                              }
                              const rect =
                                e.currentTarget.getBoundingClientRect()
                              const showTooltip = () => {
                                setModeTooltip({
                                  visible: true,
                                  position: {
                                    top: rect.top,
                                    left: rect.right + 8,
                                  },
                                  mode: "agent",
                                })
                                hasShownTooltipRef.current = true
                                tooltipTimeoutRef.current = null
                              }
                              if (hasShownTooltipRef.current) {
                                showTooltip()
                              } else {
                                tooltipTimeoutRef.current = setTimeout(
                                  showTooltip,
                                  1000,
                                )
                              }
                            }}
                            onMouseLeave={() => {
                              if (tooltipTimeoutRef.current) {
                                clearTimeout(tooltipTimeoutRef.current)
                                tooltipTimeoutRef.current = null
                              }
                              setModeTooltip(null)
                            }}
                          >
                            <span>{t("chat.newChat.modeAgent")}</span>
                            {agentMode !== "plan" && (
                              <CheckIcon className="h-4 w-4 ml-auto shrink-0" />
                            )}
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            onClick={() => {
                              // Clear tooltip before closing dropdown (onMouseLeave won't fire)
                              if (tooltipTimeoutRef.current) {
                                clearTimeout(tooltipTimeoutRef.current)
                                tooltipTimeoutRef.current = null
                              }
                              setModeTooltip(null)
                              setAgentMode("plan")
                              setModeDropdownOpen(false)
                            }}
                            className="justify-between gap-2"
                            onMouseEnter={(e) => {
                              if (tooltipTimeoutRef.current) {
                                clearTimeout(tooltipTimeoutRef.current)
                                tooltipTimeoutRef.current = null
                              }
                              const rect = e.currentTarget.getBoundingClientRect()
                              const showTooltip = () => {
                                setModeTooltip({
                                  visible: true,
                                  position: {
                                    top: rect.top,
                                    left: rect.right + 8,
                                  },
                                  mode: "plan",
                                })
                                hasShownTooltipRef.current = true
                                tooltipTimeoutRef.current = null
                              }
                              if (hasShownTooltipRef.current) {
                                showTooltip()
                              } else {
                                tooltipTimeoutRef.current = setTimeout(
                                  showTooltip,
                                  1000,
                                )
                              }
                            }}
                            onMouseLeave={() => {
                              if (tooltipTimeoutRef.current) {
                                clearTimeout(tooltipTimeoutRef.current)
                                tooltipTimeoutRef.current = null
                              }
                              setModeTooltip(null)
                            }}
                          >
                            <span>{t("chat.newChat.modePlan")}</span>
                            {agentMode === "plan" && (
                              <CheckIcon className="h-4 w-4 ml-auto shrink-0" />
                            )}
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                        {modeTooltip?.visible &&
                          createPortal(
                            <div
                              className="fixed z-[100000]"
                              style={{
                                top: modeTooltip.position.top + 14,
                                left: modeTooltip.position.left,
                                transform: "translateY(-50%)",
                              }}
                            >
                              <div
                                data-tooltip="true"
                                className="relative rounded-lg bg-popover px-3 py-1 text-meta text-popover-foreground max-w-[148px]"
                              >
                                <span>
                                  {modeTooltip.mode === "agent"
                                    ? t("chat.newChat.modeAgentHint")
                                    : t("chat.newChat.modePlanHint")}
                                </span>
                              </div>
                            </div>,
                            document.body,
                          )}
                      </DropdownMenu>
                      )}

                      <div className="group/model-controls flex min-w-0 items-center gap-1">
                        {enabledAgents.length > 0 ? (
                          <ModelSelector
                          open={isModelDropdownOpen}
                          onOpenChange={setIsModelDropdownOpen}
                          selectedAgentId={selectedAgent.id}
                          routing={{ mode: "mark" }}
                          onSelectedAgentIdChange={(provider) => {
                            const nextAgent =
                              enabledAgents.find((agent) => agent.id === provider) ||
                              fallbackAgent
                            setSelectedAgent(nextAgent)
                            setLastSelectedAgentId(provider)
                          }}
                          selectedModelLabel={selectedModelLabel}
                          onOpenModelsSettings={() => {
                            setSettingsActiveTab("providers")
                            setSettingsDialogOpen(true)
                          }}
                          claude={{
                            models: availableModels.models.filter((m) => !hiddenModels.includes(m.id)),
                            catalog: availableModels.catalog,
                            selectedModelId: selectedModel?.id,
                            onSelectModel: (modelId) => {
                              const model =
                                availableModels.models.find((m) => m.id === modelId)
                              if (!model) return
                              setSelectedModelId(model.id)
                              setLastSelectedModelId(model.id)
                            },
                            hasCustomModelConfig: hasCustomClaudeConfig,
                            isConnected: isClaudeConnected,
                          }}
                          codex={{
                            models: codexUiModels,
                            selectedModelId: selectedCodexModel.id,
                            catalog: codexCatalog,
                            showThinking: false,
                            onSelectModel: (modelId) => {
                              if (!codexUiModels.some(model => model.id === modelId)) return
                              setLastSelectedCodexModelId(modelId)
                            },
                            selectedThinking: selectedCodexThinking,
                            onSelectThinking: setLastSelectedCodexThinking,
                            isConnected:
                              providerAvailability?.providers.codex.available ===
                              true,
                          }}
                          />
                        ) : (
                          <button
                            type="button"
                            className="rounded-md px-2 py-1 text-body font-medium text-foreground hover:bg-muted/50"
                            onClick={() => {
                              setSettingsActiveTab("providers")
                              setSettingsDialogOpen(true)
                            }}
                          >
                            {t("chat.newChat.connectProvider")}
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center gap-1 ml-auto flex-shrink-0">
                      {/* Hidden file input */}
                      <input
                        type="file"
                        ref={fileInputRef}
                        hidden
                        multiple
                        onChange={(e) => {
                          // Same path as a drop: images attach, other files become chips the agent can open.
                          const inputFiles = Array.from(e.target.files || [])
                          void composer.addFiles(inputFiles)
                          e.target.value = "" // Reset to allow same file selection
                        }}
                      />
                      {/* Voice wave indicator or Attachment button */}
                      {isVoiceRecording ? (
                        <VoiceWaveIndicator isRecording={isVoiceRecording} audioLevel={voiceAudioLevel} />
                      ) : (
                        !phone && (
                          <IconAction
                            label={t("chat.newChat.attachFile")}
                            onClick={() => fileInputRef.current?.click()}
                            disabled={images.length >= 5 && files.length >= 10}
                          >
                            <AttachIcon className="h-4 w-4" />
                          </IconAction>
                        )
                      )}
                      {phone && (
                        <PhoneMicButton available={isVoiceAvailable} recording={isVoiceRecording} transcribing={isTranscribing} onStart={handleVoiceMouseDown} onStop={handleVoiceMouseUp} />
                      )}
                      <div className="ml-1">
                        <AgentSendButton
                          isStreaming={false}
                          isSubmitting={
                            createChatMutation.isPending || isUploading
                          }
                          disabled={Boolean(
                            !hasContent || !validatedProject || isUploading ||
                            !selectedProviderAvailable ||
                            (isOpenAICompatibleProviderId(selectedAgent.id) && !selectedChatModel),
                          )}
                          onClick={handleSend}
                          mode={agentMode}
                          hasContent={hasContent}
                          showVoiceInput={isVoiceAvailable && !phone}
                          className={phone ? "gora-pc-send" : undefined}
                          isRecording={isVoiceRecording}
                          isTranscribing={isTranscribing}
                          onVoiceMouseDown={handleVoiceMouseDown}
                          onVoiceMouseUp={handleVoiceMouseUp}
                          onVoiceMouseLeave={handleVoiceMouseLeave}
                        />
                      </div>
                    </div>
                  </PromptInputActions>
                </PromptInput>

                {/* Project, Work Mode, and Branch selectors - directly under input */}
                <div className="group/row mt-1 md:mt-2 ml-1 flex items-center gap-2">
                  <ProjectSelector />

                  {/* Work mode selector - between project and branch */}
                  {validatedProject && (
                    <WorkModeSelector
                      value={workMode}
                      onChange={setWorkMode}
                      disabled={createChatMutation.isPending}
                    />
                  )}

                  {/* Branch selector - only visible when worktree mode is selected */}
                  {validatedProject && workMode === "worktree" && (
                    (() => {
                      const branchNode = (
                      <Popover
                        open={branchPopoverOpen}
                        onOpenChange={(open) => {
                          if (!open) {
                            setBranchSearch("") // Clear search on close
                          }
                          setBranchPopoverOpen(open)
                        }}
                      >
                        <PopoverTrigger asChild>
                          <button
                            className="flex items-center gap-2 px-2 py-1 text-body text-muted-foreground hover:text-foreground transition-[background-color,color] duration-150 ease-out rounded-md hover:bg-muted/50"
                            disabled={branchesQuery.isLoading}
                          >
                            <BranchIcon className="w-4 h-4" />
                            <span className="truncate max-w-[100px]">
                              {selectedBranch ||
                                branchesQuery.data?.defaultBranch ||
                                "main"}
                            </span>
                            <IconChevronDown className="w-3 h-3 text-muted-foreground" />
                          </button>
                        </PopoverTrigger>
                        <PopoverContent className="w-80 p-0" align="start">
                          {/* Search input with Create button */}
                          <div className="flex items-center gap-2 h-7 px-2 mx-1 my-1 rounded-md bg-muted/50">
                            <SearchIcon className="h-4 w-4 shrink-0 text-muted-foreground" />
                            <input
                              type="text"
                              placeholder={t("chat.newChat.searchBranches")}
                              value={branchSearch}
                              onChange={(e) => setBranchSearch(e.target.value)}
                              className="flex-1 bg-transparent text-body outline-none placeholder:text-muted-foreground"
                              autoFocus
                            />
                            <IconAction
                              label={t("chat.newChat.createBranch")}
                              size="sm"
                              onClick={(e) => {
                                e.preventDefault()
                                e.stopPropagation()
                                setCreateBranchDialogOpen(true)
                                setBranchPopoverOpen(false)
                              }}
                            >
                              <Plus className="h-3 w-3" />
                            </IconAction>
                          </div>

                          {/* Virtualized branch list */}
                          {branchRows.length === 0 ? (
                            <div className="py-6 text-center text-body text-muted-foreground">
                              {t("chat.newChat.noBranches")}
                            </div>
                          ) : (
                            <div
                              ref={branchListRef}
                              className="overflow-auto py-1 scrollbar-hide"
                              style={{
                                height: Math.min(
                                  branchRows.length * 32 + 8,
                                  300,
                                ),
                              }}
                            >
                              <div
                                style={{
                                  height: `${branchVirtualizer.getTotalSize()}px`,
                                  width: "100%",
                                  position: "relative",
                                }}
                              >
                                {branchVirtualizer
                                  .getVirtualItems()
                                  .map((virtualItem) => {
                                    const row = branchRows[virtualItem.index]
                                    if (row.kind === "group") {
                                      return (
                                        <button
                                          key="task-branches"
                                          type="button"
                                          onClick={() => setTaskBranchesOpen((v) => !v)}
                                          className="flex items-center gap-2 w-[calc(100%-8px)] mx-1 px-2 text-body text-left absolute left-0 top-0 rounded-md cursor-default select-none outline-none text-muted-foreground hover:bg-muted hover:text-foreground"
                                          style={{
                                            height: `${virtualItem.size}px`,
                                            transform: `translateY(${virtualItem.start}px)`,
                                          }}
                                        >
                                          <IconChevronDown className={cn("h-3 w-3 shrink-0 transition-transform", !row.open && "-rotate-90")} />
                                          <span className="truncate">{t("chat.newChat.taskBranches", { count: row.count })}</span>
                                        </button>
                                      )
                                    }
                                    const branch = row.branch
                                    const isSelected =
                                      (selectedBranch === branch.name &&
                                        selectedBranchType === branch.type) ||
                                      (!selectedBranch && branch.isDefault && branch.type === "local")
                                    return (
                                      <button
                                        key={`${branch.type}-${branch.name}`}
                                        title={branch.name}
                                        onClick={() => {
                                          setSelectedBranch(branch.name, branch.type)
                                          setBranchPopoverOpen(false)
                                          setBranchSearch("")
                                        }}
                                        className={cn(
                                          "flex items-center gap-2 w-[calc(100%-8px)] mx-1 px-2 text-body text-left absolute left-0 top-0 rounded-md cursor-default select-none outline-none transition-colors",
                                          isSelected
                                            ? "bg-muted text-foreground"
                                            : "hover:bg-muted hover:text-foreground",
                                        )}
                                        style={{
                                          height: `${virtualItem.size}px`,
                                          transform: `translateY(${virtualItem.start}px)`,
                                        }}
                                      >
                                        <BranchIcon className="h-4 w-4 text-muted-foreground shrink-0" />
                                        <span className="truncate flex-1">
                                          {branch.name}
                                        </span>
                                        <span className="font-mono text-meta text-muted-foreground shrink-0">
                                          {branch.type === "local" ? t("chat.newChat.branchLocal") : t("chat.newChat.branchRemote")}
                                        </span>
                                        {branch.committedAt && (
                                          <span className="text-meta text-muted-foreground shrink-0">
                                            {formatRelativeTime(
                                              branch.committedAt,
                                            )}
                                          </span>
                                        )}
                                        {branch.isDefault && (
                                          <span className="font-mono text-meta text-muted-foreground shrink-0">
                                            {t("chat.newChat.branchDefault")}
                                          </span>
                                        )}
                                        {isSelected && (
                                          <CheckIcon className="h-4 w-4 shrink-0 ml-auto" />
                                        )}
                                      </button>
                                    )
                                  })}
                              </div>
                            </div>
                          )}
                        </PopoverContent>
                      </Popover>
                      )
                      const isNonDefaultBranch = (!!selectedBranch && selectedBranch !== (branchesQuery.data?.defaultBranch || "main") && selectedBranch !== "master")
                      return isNonDefaultBranch || branchPopoverOpen ? (branchNode) : (
                        <span className="hidden group-hover/row:inline-flex group-focus-within/row:inline-flex">{branchNode}</span>
                      )
                    })()
                  )}

                  {/* Create Branch Dialog */}
                  {validatedProject && (
                    <CreateBranchDialog
                      open={createBranchDialogOpen}
                      onOpenChange={setCreateBranchDialogOpen}
                      projectPath={validatedProject.path}
                      branches={branches}
                      defaultBranch={
                        branchesQuery.data?.defaultBranch || "main"
                      }
                      onBranchCreated={(branchName) => {
                        setSelectedBranch(branchName, "local")
                      }}
                    />
                  )}
                </div>

                {/* Worktree config banner - moved to corner banner below */}

                <ComposerPopovers
                  composer={composer}
                  projectPath={validatedProject?.path}
                  mentionEnabled={!!validatedProject}
                  mode={agentMode}
                  disabledCommands={["clear"]}
                />
              </div>
            </div>
          )}
        </div>
      </div>

    </div>
  )
}
