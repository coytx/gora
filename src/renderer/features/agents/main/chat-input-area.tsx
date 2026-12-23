"use client"

import { hasPrimaryModifier } from "../../../lib/utils/platform"
import { useT } from "../../../lib/i18n"
import { useAtom, useAtomValue, useSetAtom } from "jotai"
import { ModelDefaultFooter } from "../../settings/models/model-default-footer"
import { choiceFromSelection, useChatModelChoice } from "../../settings/models/use-models-config"
import { RefreshCw } from "../../../icons/gora"
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react"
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
  CheckIcon,
  IconSpinner,
  OriginalMCPIcon,
  SettingsIcon,
} from "../../../components/ui/icons"
import { Kbd } from "../../../components/ui/kbd"
import {
  PromptInput,
  PromptInputActions,
  PromptInputContextItems,
} from "../../../components/ui/prompt-input"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "../../../components/ui/tooltip"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "../../../components/ui/popover"
import {
  agentsSettingsDialogActiveTabAtom,
  agentsSettingsDialogOpenAtom,
  cursorModelAtom,
  hiddenModelsAtom,
} from "../../../lib/atoms"
import { OPENROUTER_BASE_URL, openRouterShortLabel } from "../../../lib/openrouter"
import { trpc, trpcClient } from "../../../lib/trpc"
import { useChatMeta } from "../lib/chat-meta"
import { cn } from "../../../lib/utils"
import {
  subChatCodexModelIdAtomFamily,
  subChatCodexThinkingAtomFamily,
  subChatModelIdAtomFamily,
  getNextMode,
  type AgentMode,
  type SubChatFileChange,
} from "../atoms"
import { useSubChatMode } from "../lib/sub-chat-state"
import { canSwitchComposerMode, resolveComposerMode } from "../lib/hub-mode"
import { useComposer } from "../hooks/use-composer"
import { SecretCaptureOffer } from "../ui/secret-capture-popover"
import { ComposerPopovers } from "../components/composer-popovers"
import { AgentModelSelector, cursorModelShortLabel } from "../components/agent-model-selector"
import { usePhoneShell } from "../../mobile-shell/viewport"
import { PhoneAgentModelPicker, PhoneMicButton, PhonePlusButton } from "../../mobile-shell/phone/areas/chat/phone-composer"
import { OPEN_MODEL_MENU_EVENT, type OpenModelMenuDetail } from "../lib/model-menu-event"
import { LimitsIndicator, useLimitHint } from "../../limits/limits-indicator"
import { PickerTrigger } from "../components/model-picker-parts"
import { useClaudeModels } from "../hooks/use-claude-models"
import { useCodexModels } from "../hooks/use-codex-models"
import { selectedCodexModel as resolveSelectedCodexModel, visibleCodexModels } from "../lib/codex-model-catalog"
import { selectedClaudeModel } from "../lib/claude-model-catalog"
import { AgentSendButton } from "../components/agent-send-button"
import type { UploadedFile, UploadedImage } from "../hooks/use-agents-file-upload"
import {
  clearSubChatDraft,
  saveSubChatDraftWithAttachments,
} from "../lib/drafts"
import {
  type CodexThinkingLevel,
} from "../lib/models"
import type { DiffTextContext, SelectedTextContext } from "../lib/queue-utils"
import {
  AgentsMentionsEditor,
  type AgentsMentionsEditorHandle,
} from "../mentions"
import { AgentContextIndicator, type MessageTokenData } from "../ui/agent-context-indicator"
import { AgentDiffTextContextItem } from "../ui/agent-diff-text-context-item"
import { AgentFileItem } from "../ui/agent-file-item"
import { AgentImageItem } from "../ui/agent-image-item"
import { AgentPastedTextItem } from "../ui/agent-pasted-text-item"
import { AgentTextContextItem } from "../ui/agent-text-context-item"
import { VoiceWaveIndicator } from "../ui/voice-wave-indicator"
import { StepsLine } from "../../dock/tabs/steps-line"
import { McpStatusDot } from "../../../components/dialogs/settings-tabs/agents-mcp-tab"
import type { PastedTextFile } from "../hooks/use-pasted-text-files"
import { useProviderAvailability } from "../hooks/use-provider-availability"
import { chatProviderStatus, selectableChatProviders, type ChatProviderId } from "../lib/chat-provider"
import { chatReasoningAtomFamily } from "../lib/chat-reasoning"
import { useTaskChatReasoning } from "../hooks/use-task-chat-reasoning"
import { useTaskForChat } from "../../project-orchestrator/task-for-chat"
import { isOpenAICompatibleProviderId } from "../../../../shared/openai-compatible"
import { toast } from "sonner"

const NO_COMPACT = ["compact"]

// Claude model catalog available to this chat
function useAvailableModels() {
  const catalog = useClaudeModels()
  return { models: catalog.models, catalog }
}

export interface ChatInputAreaProps {
  // Editor ref - passed from parent for external access
  editorRef: React.RefObject<AgentsMentionsEditorHandle | null>
  // File input ref - for attachment button
  fileInputRef: React.RefObject<HTMLInputElement | null>
  // Core callbacks
  onSend: () => void
  onForceSend: () => void // Opt+Enter: stop stream and send immediately, bypassing queue
  onStop: () => Promise<void>
  onCompact: () => void
  onCreateNewSubChat?: () => void
  onModeChange?: (newMode: AgentMode) => void
  // State from parent
  isStreaming: boolean
  isCompacting: boolean
  // File uploads
  images: UploadedImage[]
  files: UploadedFile[]
  onAddAttachments: (files: File[]) => void
  onRemoveImage: (id: string) => void
  onRemoveFile: (id: string) => void
  isUploading: boolean
  // Text context from selected assistant message text
  textContexts: SelectedTextContext[]
  onRemoveTextContext: (id: string) => void
  // Diff text context from selected diff sidebar text
  diffTextContexts?: DiffTextContext[]
  onRemoveDiffTextContext?: (id: string) => void
  // Pasted text files (large pasted text saved as files)
  pastedTexts?: PastedTextFile[]
  onAddPastedText?: (text: string) => Promise<void>
  onRemovePastedText?: (id: string) => void
  // Callback to cache file content for dropped text files (content added to prompt on send)
  onCacheFileContent?: (mentionId: string, content: string) => void
  // Pre-computed token data for context indicator (avoids passing messages array)
  messageTokenData: MessageTokenData
  // Context
  subChatId: string
  parentChatId: string
  provider?: ChatProviderId
  repository?: string
  projectPath?: string
  /** The chat's project (scope «this project» for a pasted key). */
  projectId?: string | null
  changedFiles: SubChatFileChange[]
  // Mobile
  // Queue - for sending from queue when input is empty
  queueLength?: number
  onSendFromQueue?: (itemId: string) => void
  firstQueueItemId?: string
  // Callback to notify parent when input has content (for custom text with questions)
  onInputContentChange?: (hasContent: boolean) => void
  // Callback to send message with question answer (Enter sends immediately, not to queue)
  onSubmitWithQuestionAnswer?: () => void
  // Callback to switch provider for brand new (empty) sub-chats
  onProviderChange?: (provider: ChatProviderId) => void
  // Callback to continue chat with a different provider (creates new sub-chat with history)
  onContinueWithProvider?: (provider: ChatProviderId) => void
  // Whether this sub-chat tab is the active/visible one (prevents window-level hotkeys in background tabs)
  isActive?: boolean
  // Hub (personal assistant) chat: no coding mode switch and no context ring
  hubMode?: boolean
}

/**
 * Custom comparison for memo to prevent re-renders from unstable array references.
 * Compares messages by length and last message id, changedFiles by length and paths.
 */
function arePropsEqual(prevProps: ChatInputAreaProps, nextProps: ChatInputAreaProps): boolean {
  // Compare primitives and stable references first (fast path)
  if (
    prevProps.isStreaming !== nextProps.isStreaming ||
    prevProps.isCompacting !== nextProps.isCompacting ||
    prevProps.isUploading !== nextProps.isUploading ||
    prevProps.subChatId !== nextProps.subChatId ||
    prevProps.parentChatId !== nextProps.parentChatId ||
    prevProps.provider !== nextProps.provider ||
    prevProps.repository !== nextProps.repository ||
    prevProps.projectPath !== nextProps.projectPath ||
    prevProps.projectId !== nextProps.projectId ||
    prevProps.queueLength !== nextProps.queueLength ||
    prevProps.firstQueueItemId !== nextProps.firstQueueItemId ||
    prevProps.isActive !== nextProps.isActive ||
    prevProps.hubMode !== nextProps.hubMode
  ) {
    return false
  }

  // Compare refs by identity (they should be stable)
  if (
    prevProps.editorRef !== nextProps.editorRef ||
    prevProps.fileInputRef !== nextProps.fileInputRef
  ) {
    return false
  }

  // Compare callbacks by identity (they should be memoized in parent)
  if (
    prevProps.onSend !== nextProps.onSend ||
    prevProps.onForceSend !== nextProps.onForceSend ||
    prevProps.onStop !== nextProps.onStop ||
    prevProps.onCompact !== nextProps.onCompact ||
    prevProps.onCreateNewSubChat !== nextProps.onCreateNewSubChat ||
    prevProps.onModeChange !== nextProps.onModeChange ||
    prevProps.onAddAttachments !== nextProps.onAddAttachments ||
    prevProps.onRemoveImage !== nextProps.onRemoveImage ||
    prevProps.onRemoveFile !== nextProps.onRemoveFile ||
    prevProps.onRemoveTextContext !== nextProps.onRemoveTextContext ||
    prevProps.onAddPastedText !== nextProps.onAddPastedText ||
    prevProps.onRemovePastedText !== nextProps.onRemovePastedText ||
    prevProps.onCacheFileContent !== nextProps.onCacheFileContent ||
    prevProps.onInputContentChange !== nextProps.onInputContentChange ||
    prevProps.onSubmitWithQuestionAnswer !== nextProps.onSubmitWithQuestionAnswer ||
    prevProps.onProviderChange !== nextProps.onProviderChange ||
    prevProps.onContinueWithProvider !== nextProps.onContinueWithProvider ||
    prevProps.onSendFromQueue !== nextProps.onSendFromQueue
  ) {
    return false
  }

  // Compare textContexts array - by length and ids
  if (!prevProps.textContexts || !nextProps.textContexts) {
    return prevProps.textContexts === nextProps.textContexts
  }
  if (prevProps.textContexts.length !== nextProps.textContexts.length) {
    return false
  }
  for (let i = 0; i < prevProps.textContexts.length; i++) {
    if (prevProps.textContexts[i]?.id !== nextProps.textContexts[i]?.id) {
      return false
    }
  }

  // Compare diffTextContexts array - by length and ids
  const prevDiff = prevProps.diffTextContexts || []
  const nextDiff = nextProps.diffTextContexts || []
  if (prevDiff.length !== nextDiff.length) {
    return false
  }
  for (let i = 0; i < prevDiff.length; i++) {
    if (prevDiff[i]?.id !== nextDiff[i]?.id) {
      return false
    }
  }

  // Compare images array - by length and ids
  if (!prevProps.images || !nextProps.images) {
    return prevProps.images === nextProps.images
  }
  if (prevProps.images.length !== nextProps.images.length) {
    return false
  }
  for (let i = 0; i < prevProps.images.length; i++) {
    if (prevProps.images[i]?.id !== nextProps.images[i]?.id) {
      return false
    }
  }

  // Compare files array - by length and ids
  if (!prevProps.files || !nextProps.files) {
    return prevProps.files === nextProps.files
  }
  if (prevProps.files.length !== nextProps.files.length) {
    return false
  }
  for (let i = 0; i < prevProps.files.length; i++) {
    if (prevProps.files[i]?.id !== nextProps.files[i]?.id) {
      return false
    }
  }

  // Compare pastedTexts array - by length and ids
  const prevPasted = prevProps.pastedTexts || []
  const nextPasted = nextProps.pastedTexts || []
  if (prevPasted.length !== nextPasted.length) {
    return false
  }
  for (let i = 0; i < prevPasted.length; i++) {
    if (prevPasted[i]?.id !== nextPasted[i]?.id) {
      return false
    }
  }

  // Compare messageTokenData - only re-render when token counts actually change
  // This is much more stable than comparing messages array reference
  if (
    prevProps.messageTokenData.totalInputTokens !== nextProps.messageTokenData.totalInputTokens ||
    prevProps.messageTokenData.totalOutputTokens !== nextProps.messageTokenData.totalOutputTokens ||
    prevProps.messageTokenData.contextWindow !== nextProps.messageTokenData.contextWindow ||
    prevProps.messageTokenData.estimated !== nextProps.messageTokenData.estimated ||
    prevProps.messageTokenData.messageCount !== nextProps.messageTokenData.messageCount
  ) {
    return false
  }

  // Compare changedFiles - by length and filePaths
  if (!prevProps.changedFiles || !nextProps.changedFiles) {
    return prevProps.changedFiles === nextProps.changedFiles
  }
  if (prevProps.changedFiles.length !== nextProps.changedFiles.length) {
    return false
  }
  for (let i = 0; i < prevProps.changedFiles.length; i++) {
    if (prevProps.changedFiles[i]?.filePath !== nextProps.changedFiles[i]?.filePath) {
      return false
    }
  }

  return true
}

/**
 * ChatInputArea - Isolated input component to prevent re-renders of parent
 *
 * This component manages its own state for:
 * - hasContent (whether input has text)
 * - isFocused (editor focus state)
 * - isDragOver (drag/drop state)
 * - Mention dropdown state (showMentionDropdown, mentionSearchText, etc.)
 * - Slash command dropdown state
 * - Mode dropdown state
 * - Model dropdown state
 *
 * When user types, only this component re-renders, not the entire ChatViewInner.
 */
export const ChatInputArea = memo(function ChatInputArea({
  editorRef,
  fileInputRef,
  onSend,
  onForceSend,
  onStop,
  onCompact,
  onCreateNewSubChat,
  onModeChange,
  isStreaming,
  isCompacting,
  images,
  files,
  onAddAttachments,
  onRemoveImage,
  onRemoveFile,
  isUploading,
  textContexts,
  onRemoveTextContext,
  diffTextContexts,
  onRemoveDiffTextContext,
  pastedTexts = [],
  onAddPastedText,
  onRemovePastedText,
  onCacheFileContent,
  messageTokenData,
  subChatId,
  parentChatId,
  provider = "claude-code",
  repository,
  projectPath,
  projectId,
  changedFiles,
  queueLength = 0,
  onSendFromQueue,
  firstQueueItemId,
  onInputContentChange,
  onSubmitWithQuestionAnswer,
  onProviderChange,
  onContinueWithProvider,
  isActive = true,
  hubMode = false,
}: ChatInputAreaProps) {
  const t = useT()
  // Phone shell: the composer is the Claude-style card (+, model pill, mic, send); every desktop path below is unchanged
  const phone = usePhoneShell()
  const ModelSelector = phone ? PhoneAgentModelPicker : AgentModelSelector
  // Local state - changes here don't re-render parent
  const [hasContent, setHasContent] = useState(false)
  const [isFocused, setIsFocused] = useState(false)


  // Mode dropdown state
  const [modeDropdownOpen, setModeDropdownOpen] = useState(false)
  const [modeTooltip, setModeTooltip] = useState<{
    visible: boolean
    position: { top: number; left: number }
    mode: "agent" | "plan"
  } | null>(null)
  const tooltipTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const hasShownTooltipRef = useRef(false)

  useEffect(() => {
    if (!modeDropdownOpen) {
      setModeTooltip(null)
    }
  }, [modeDropdownOpen])

  // Model dropdown state
  const [isModelDropdownOpen, setIsModelDropdownOpen] = useState(false)
  const subChatModelIdAtom = useMemo(
    () => subChatModelIdAtomFamily(subChatId),
    [subChatId],
  )
  const [selectedSubChatModelId, setSelectedSubChatModelId] = useAtom(
    subChatModelIdAtom,
  )
  const subChatCodexModelIdAtom = useMemo(
    () => subChatCodexModelIdAtomFamily(subChatId),
    [subChatId],
  )
  const [selectedSubChatCodexModelId, setSelectedSubChatCodexModelId] = useAtom(
    subChatCodexModelIdAtom,
  )
  const subChatCodexThinkingAtom = useMemo(
    () => subChatCodexThinkingAtomFamily(subChatId),
    [subChatId],
  )
  const [selectedSubChatCodexThinking, setSelectedSubChatCodexThinking] = useAtom(
    subChatCodexThinkingAtom,
  )
  const availableModels = useAvailableModels()
  const selectedModel = useMemo(
    () => selectedClaudeModel(availableModels.models, selectedSubChatModelId),
    [availableModels.models, selectedSubChatModelId],
  )

  // Materialize the resolved Claude model into per-subChat storage once mounted.
  // This prevents later global default changes from affecting existing sub-chats.
  useEffect(() => {
    if (provider !== "claude-code") return
    if (!selectedModel?.id) return
    setSelectedSubChatModelId(selectedModel.id)
  }, [provider, selectedModel?.id, setSelectedSubChatModelId])

  const providerAvailability = useProviderAvailability().data
  const selectedProviderStatus = chatProviderStatus(providerAvailability, provider)
  const selectedProviderAvailable = selectedProviderStatus?.available === true
  const hasProviderHistory = messageTokenData.messageCount > 0
  const showProviderSelector =
    hasProviderHistory ||
    selectableChatProviders(providerAvailability).length > 0
  const hiddenModels = useAtomValue(hiddenModelsAtom)

  const codexCatalog = useCodexModels(provider === "codex")
  const codexUiModels = useMemo(
    () => visibleCodexModels(codexCatalog.models, hiddenModels),
    [codexCatalog.models, hiddenModels],
  )
  const selectedCodexModel = useMemo(
    () => resolveSelectedCodexModel(selectedSubChatCodexModelId, selectedSubChatCodexThinking, codexCatalog.models, codexCatalog.defaultModelId),
    [selectedSubChatCodexModelId, selectedSubChatCodexThinking, codexCatalog.models, codexCatalog.defaultModelId],
  )
  // Effort is already part of the account's exact ACP model ID. Keep legacy
  // separate values for old selections without materializing a guessed variant.
  const selectedCodexThinking = selectedSubChatCodexThinking as CodexThinkingLevel

  const customClaudeConfig = providerAvailability?.customModel
  const hasCustomClaudeConfig = Boolean(customClaudeConfig)
  const isClaudeConnected =
    providerAvailability?.providers["claude-code"].available === true

  // A project task's chat starts from the task's own effort (the same level its own turns run at).
  useTaskChatReasoning(parentChatId, subChatId, provider)
  // A project task's chat: its engine follows the owner's routing rules (a forbidden one is greyed out) and the system agents are not offered.
  const isTaskChat = Boolean(useTaskForChat(parentChatId, { staleTime: 30_000 }).data)
  // A conversation with a system agent has its own agent: the other system agents are not offered there either.
  const isAgentChat = useChatMeta(parentChatId).data?.kind === "agent"
  const offerSystemAgents = !isTaskChat && !isAgentChat
  const agentsMode = trpc.goraAgents.getProjectMode.useQuery({ projectId: projectId ?? "" }, { enabled: offerSystemAgents && !!projectId, staleTime: 30_000 }).data?.mode
  // This chat's reasoning level / «Ультракод» for the provider (the picker sets it; the footer reads it).
  const chatReasoning = useAtomValue(useMemo(() => chatReasoningAtomFamily({ subChatId, provider }), [subChatId, provider]))
  const cursorModel = useAtomValue(cursorModelAtom)
  // The provider's limit has no control of its own: a line of the model picker's tooltip, loud only when it is close
  const limitHint = useLimitHint(provider)

  const selectedModelLabel = useMemo(() => {
    if (provider === "kimi") return "Kimi"

    if (provider === "codex") {
      return selectedCodexModel.name
    }

    if (provider === "cursor") {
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
      return t("chat.input.customModel")
    }

    if (!selectedModel) {
      return t("chat.input.pickModel")
    }

    return selectedModel.name
  }, [
    provider,
    selectedCodexModel.name,
    cursorModel,
    hasCustomClaudeConfig,
    customClaudeConfig?.baseUrl,
    customClaudeConfig?.model,
    selectedModel,
  ])
  const canSwitchProvider =
    messageTokenData.messageCount === 0 && !isStreaming

  // MCP status - from getAllMcpConfig query (provides global/local grouping)
  const setSettingsOpen = useSetAtom(agentsSettingsDialogOpenAtom)
  const setSettingsTab = useSetAtom(agentsSettingsDialogActiveTabAtom)

  const {
    data: allMcpConfig,
    isLoading: isMcpLoading,
    refetch: refetchMcp,
  } = trpc.claude.getAllMcpConfig.useQuery(undefined, {
    staleTime: 5 * 60 * 1000,
  })

  const [isMcpRefreshing, setIsMcpRefreshing] = useState(false)
  const isMcpBusy = isMcpLoading || isMcpRefreshing

  const handleRefreshMcp = useCallback(async () => {
    setIsMcpRefreshing(true)
    try {
      // The server keeps the probe for minutes: the button asks for a new one.
      await trpcClient.claude.refreshMcpConfig.mutate().catch(() => undefined)
      await refetchMcp()
    } finally {
      setIsMcpRefreshing(false)
    }
  }, [refetchMcp])

  // Extract global MCPs and project-specific MCPs
  const mcpGroups = useMemo(() => {
    if (!allMcpConfig?.groups) return { global: [], local: [] }

    const globalGroup = allMcpConfig.groups.find((g) => g.groupName === "Global")
    const localGroup = allMcpConfig.groups.find(
      (g) => g.projectPath && projectPath && g.projectPath === projectPath,
    )

    return {
      global: globalGroup?.mcpServers || [],
      local: localGroup?.mcpServers || [],
    }
  }, [allMcpConfig?.groups, projectPath])

  const totalMcps = mcpGroups.global.length + mcpGroups.local.length
  const connectedMcps =
    mcpGroups.global.filter((s) => s.status === "connected").length +
    mcpGroups.local.filter((s) => s.status === "connected").length

  const handleOpenMcpSettings = useCallback(() => {
    setSettingsTab("mcp")
    setSettingsOpen(true)
  }, [setSettingsTab, setSettingsOpen])

  // Plan mode - per-subChat, from the chats.get cache (lib/sub-chat-state)
  const [subChatMode, setSubChatMode] = useSubChatMode(subChatId, parentChatId)

  // The Hub chat has no Plan mode: the effective mode is always "agent"
  const effectiveMode = resolveComposerMode(hubMode, subChatMode)

  // Helper to update mode (the parent's handler when given, else the cache write);
  // the Hub ignores a switch to Plan (Shift+Tab, the /plan command)
  const updateMode = useCallback((newMode: AgentMode) => {
    if (!canSwitchComposerMode(hubMode, newMode)) return
    if (onModeChange) {
      onModeChange(newMode)
      return
    }
    setSubChatMode(newMode)
  }, [hubMode, onModeChange, setSubChatMode])

  // Toggle mode helper
  const toggleMode = useCallback(() => {
    updateMode(getNextMode(effectiveMode))
  }, [effectiveMode, updateMode])

  // Shared composer behaviour: @ mentions, / commands, voice, paste, drag-and-drop
  const composer = useComposer({
    editorRef,
    projectPath,
    canMention: !!projectPath || !!repository,
    projectId,
    onAddAttachments,
    onAddPastedText,
    onCacheFileContent,
    mode: effectiveMode,
    onModeChange: updateMode,
    onClearCommand: onCreateNewSubChat,
    onCompactCommand: onCompact,
    voiceDisabled: isStreaming,
    hotkeysActive: isActive,
    logTag: "VoiceInput",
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


  // Refs for draft saving
  const currentSubChatIdRef = useRef<string>(subChatId)
  const currentChatIdRef = useRef<string | null>(parentChatId)
  const currentDraftTextRef = useRef<string>("")
  currentSubChatIdRef.current = subChatId
  currentChatIdRef.current = parentChatId

  // «Сменить модель» on a failed-run card.
  useEffect(() => {
    const onOpen = (event: Event) => {
      if ((event as CustomEvent<OpenModelMenuDetail>).detail?.subChatId === subChatId) setIsModelDropdownOpen(true)
    }
    window.addEventListener(OPEN_MODEL_MENU_EVENT, onOpen)
    return () => window.removeEventListener(OPEN_MODEL_MENU_EVENT, onOpen)
  }, [subChatId])

  // Keyboard shortcut: Cmd+/ to open model selector
  useEffect(() => {
    if (!isActive) return

    const handleKeyDown = (e: KeyboardEvent) => {
      if (hasPrimaryModifier(e) && e.key === "/") {
        e.preventDefault()
        e.stopPropagation()
        const shouldBlockForCustomClaude =
          provider === "claude-code" && hasCustomClaudeConfig
        if (!shouldBlockForCustomClaude) {
          setIsModelDropdownOpen(true)
        }
      }
    }

    window.addEventListener("keydown", handleKeyDown, true)
    return () => window.removeEventListener("keydown", handleKeyDown, true)
  }, [hasCustomClaudeConfig, provider, isActive])


  // Save draft on blur (with attachments and text contexts)
  const handleEditorBlur = useCallback(async () => {
    setIsFocused(false)

    const draft = editorRef.current?.getValue() || ""
    const chatId = currentChatIdRef.current
    const subChatIdValue = currentSubChatIdRef.current

    // Update ref for unmount save
    currentDraftTextRef.current = draft

    if (!chatId) return

    const hasContent =
      draft.trim() ||
      images.length > 0 ||
      files.length > 0 ||
      textContexts.length > 0 ||
      (diffTextContexts?.length ?? 0) > 0

    if (hasContent) {
      await saveSubChatDraftWithAttachments(chatId, subChatIdValue, draft, {
        images,
        files,
        textContexts,
      })
    } else {
      clearSubChatDraft(chatId, subChatIdValue)
    }
  }, [editorRef, images, files, textContexts, diffTextContexts])

  // Content change handler
  const handleContentChange = useCallback((newHasContent: boolean) => {
    setHasContent(newHasContent)
    onInputContentChange?.(newHasContent)
    // Sync the draft text ref for unmount save
    const draft = editorRef.current?.getValue() || ""
    currentDraftTextRef.current = draft
  }, [editorRef, onInputContentChange])

  // Editor submit handler - handles Enter key with queue logic
  // If input is empty and queue has items, stop stream and send first from queue
  const handleEditorSubmit = useCallback(async () => {
    const inputValue = editorRef.current?.getValue() || ""
    const hasText = inputValue.trim().length > 0
    const hasAttachments = images.length > 0 || files.length > 0 || textContexts.length > 0 || (diffTextContexts?.length ?? 0) > 0

    if (!hasText && !hasAttachments && queueLength > 0 && onSendFromQueue && firstQueueItemId) {
      // Input empty, queue has items - stop stream and send from queue
      await onStop()
      onSendFromQueue(firstQueueItemId)
    } else {
      onSend()
    }
  }, [editorRef, images, files, textContexts, diffTextContexts, queueLength, onSendFromQueue, firstQueueItemId, onStop, onSend])

  // A pick here is this chat's own model, saved on the server (hub turns are routed by it).
  const { remember: rememberChatChoice, rememberPick: rememberChatPick } = useChatModelChoice(subChatId)

  return (
    <div
      ref={(el) => {
        if (!el) return
        if (el.dataset.observed) return
        el.dataset.observed = "true"
        const parent = el.parentElement
        const observer = new ResizeObserver((entries) => {
          const { height, width } = entries[0]?.contentRect ?? {
            height: 0,
            width: 0,
          }
          el.style.setProperty("--chat-input-height", `${height}px`)
          el.style.setProperty("--chat-input-width", `${width}px`)
          parent?.style.setProperty("--chat-input-height", `${height}px`)
          parent?.style.setProperty("--chat-input-width", `${width}px`)
        })
        observer.observe(el)
      }}
      className="pb-4 relative z-10"
    >
      <div className="w-full px-2 max-w-2xl mx-auto">
        <div
          className="relative w-full"
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
        >
          {!selectedProviderAvailable && (
            <div
              className="mb-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2"
              role="alert"
            >
              <div className="min-w-0 flex-1 basis-48">
                <p className="text-meta font-medium leading-snug">
                  {hasProviderHistory
                    ? t("chat.input.providerUnavailable", { name: selectedProviderStatus?.label ?? provider })
                    : t("chat.input.providerNotConnected")}
                </p>
                <p className="text-meta leading-snug text-muted-foreground">
                  {hasProviderHistory
                    ? t("chat.input.historyKept")
                    : t("chat.input.connectInSettings")}
                </p>
              </div>
              <Button
                size="sm"
                variant="secondary"
                className="h-7 shrink-0 whitespace-nowrap px-2.5 text-meta"
                onClick={() => {
                  setSettingsTab("providers")
                  setSettingsOpen(true)
                }}
              >
                {t("chat.input.providerSettings")}
              </Button>
            </div>
          )}
          {/* «Шаги 3/7 · текущий шаг»: the agent's progress, read next to the stream */}
          <StepsLine subChatId={subChatId} />
          <div
            className="relative w-full cursor-text"
            onClick={() => editorRef.current?.focus()}
          >
            <PromptInput
              className={cn(
                "gora-composer border bg-input-background relative z-10 p-2 rounded-lg transition-[border-color,box-shadow] duration-150",
                phone && "gora-pc",
                isDragOver && "ring-2 ring-primary/50 border-primary/50",
                isFocused && !isDragOver && "border-foreground/20",
              )}
              maxHeight={200}
              onSubmit={onSend}
              contextItems={
                images.length > 0 || files.length > 0 || textContexts.length > 0 || (diffTextContexts?.length ?? 0) > 0 || pastedTexts.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-2">
                    {(() => {
                      // Build allImages array for gallery navigation
                      const allImages = images
                        .filter((img): img is typeof img & { url: string } => !!img.url && !img.isLoading)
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
                          url={img.url || ""}
                          isLoading={img.isLoading}
                          onRemove={() => onRemoveImage(img.id)}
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
                        onRemove={() => onRemoveFile(f.id)}
                      />
                    ))}
                    {textContexts.map((tc) => (
                      <AgentTextContextItem
                        key={tc.id}
                        text={tc.text}
                        preview={tc.preview}
                        onRemove={() => onRemoveTextContext(tc.id)}
                      />
                    ))}
                    {diffTextContexts?.map((dtc) => (
                      <AgentDiffTextContextItem
                        key={dtc.id}
                        text={dtc.text}
                        preview={dtc.preview}
                        filePath={dtc.filePath}
                        lineNumber={dtc.lineNumber}
                        lineType={dtc.lineType}
                        onRemove={onRemoveDiffTextContext ? () => onRemoveDiffTextContext(dtc.id) : undefined}
                      />
                    ))}
                    {pastedTexts.map((pt) => (
                      <AgentPastedTextItem
                        key={pt.id}
                        filePath={pt.filePath}
                        filename={pt.filename}
                        size={pt.size}
                        preview={pt.preview}
                        kind={pt.kind}
                        onRemove={onRemovePastedText ? () => onRemovePastedText(pt.id) : undefined}
                      />
                    ))}
                  </div>
                ) : null
              }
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
                  onSubmit={onSubmitWithQuestionAnswer || handleEditorSubmit}
                  onForceSubmit={onForceSend}
                  onShiftTab={hubMode ? undefined : toggleMode}
                  placeholder={isStreaming ? t("chat.input.nextMessage") : t("chat.input.message")}
                  className="bg-transparent max-h-[200px] overflow-y-auto p-1"
                  onPaste={handlePaste}
                  disabled={!selectedProviderAvailable}
                  onFocus={() => setIsFocused(true)}
                  onBlur={handleEditorBlur}
                />
              </div>
              <PromptInputActions className="w-full">
                <div className="flex items-center gap-1 flex-1 min-w-0">
                  {phone && (
                    <PhonePlusButton
                      onAttach={() => fileInputRef.current?.click()}
                      attachDisabled={images.length >= 5 && files.length >= 10}
                      mode={hubMode ? undefined : { value: subChatMode === "plan" ? "plan" : "agent", onChange: updateMode }}
                    />
                  )}
                  {/* Mode toggle (Agent/Plan); hidden in the Hub chat (on the phone it is in the «+» sheet) */}
                  {!hubMode && !phone && (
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
                    <DropdownMenuTrigger asChild>
                      <PickerTrigger
                        quiet
                        label={subChatMode === "plan" ? t("chat.input.modePlan") : t("chat.input.modeAgent")}
                        title={t("chat.input.mode")}
                      />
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
                          updateMode("agent")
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
                        <span>{t("chat.input.modeAgent")}</span>
                        {subChatMode !== "plan" && (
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
                          updateMode("plan")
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
                        <span>{t("chat.input.modePlan")}</span>
                        {subChatMode === "plan" && (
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
                                ? t("chat.input.modeAgentHint")
                                : t("chat.input.modePlanHint")}
                            </span>
                          </div>
                        </div>,
                        document.body,
                      )}
                  </DropdownMenu>
                  )}

                  <div className="group/model-controls flex min-w-0 items-center gap-1">
                    {showProviderSelector ? (
                      <ModelSelector
                      open={isModelDropdownOpen}
                      onOpenChange={setIsModelDropdownOpen}
                      modelScope={subChatId}
                      allowOpenAICompatible
                      onPickModel={(pickedProvider, modelId) => rememberChatPick(pickedProvider, modelId)}
                      selectedAgentId={provider}
                      routing={{ projectId, mode: isTaskChat ? "disable" : "mark" }}
                      onSelectedAgentIdChange={(nextProvider) => {
                        if (!canSwitchProvider) return
                        if (nextProvider === provider) return
                        onProviderChange?.(nextProvider)
                        rememberChatChoice(choiceFromSelection(nextProvider, null))
                      }}
                      allowProviderSwitch={canSwitchProvider}
                      onContinueWithProvider={!canSwitchProvider ? onContinueWithProvider : undefined}
                      selectedModelLabel={selectedModelLabel}
                      footer={
                        <ModelDefaultFooter
                          subChatId={subChatId}
                          provider={provider}
                          modelId={provider === "codex" ? selectedCodexModel.id : provider === "cursor" ? cursorModel : selectedModel?.id}
                          reasoning={chatReasoning}
                          onOpenSettings={() => {
                            setIsModelDropdownOpen(false)
                            setSettingsTab("ai:defaults")
                            setSettingsOpen(true)
                          }}
                        />
                      }
                      triggerHint={limitHint ?? undefined}
                      onOpenModelsSettings={() => {
                        setSettingsTab("providers")
                        setSettingsOpen(true)
                      }}
                      claude={{
                        models: availableModels.models.filter((m) => !hiddenModels.includes(m.id)),
                        catalog: availableModels.catalog,
                        selectedModelId: selectedModel?.id,
                        onSelectModel: (modelId) => {
                          const model =
                            availableModels.models.find((item) => item.id === modelId)
                          if (!model) return
                          // Only this chat; «Сделать по умолчанию» below changes the default.
                          setSelectedSubChatModelId(model.id)
                          rememberChatChoice(choiceFromSelection("claude-code", model.id, chatReasoning))
                        },
                        hasCustomModelConfig: hasCustomClaudeConfig,
                        isConnected: isClaudeConnected,
                      }}
                      onReasoningChange={(next, pickedModelId) => {
                        const modelId = pickedModelId ?? (provider === "codex" ? selectedCodexModel.id : provider === "claude-code" ? selectedModel?.id : provider === "cursor" ? cursorModel : null)
                        // A local connection's model lives with the connection; its Вкл/Выкл stays on this device.
                        if ((provider === "claude-code" && !modelId) || isOpenAICompatibleProviderId(provider)) return
                        rememberChatChoice(choiceFromSelection(provider, modelId, next))
                      }}
                      codex={{
                        models: codexUiModels,
                        selectedModelId: selectedCodexModel.id,
                        catalog: codexCatalog,
                        showThinking: false,
                        onSelectModel: (modelId) => {
                          if (!codexUiModels.some(model => model.id === modelId)) return
                          setSelectedSubChatCodexModelId(modelId)
                          rememberChatChoice(choiceFromSelection("codex", modelId, chatReasoning))
                        },
                        selectedThinking: selectedCodexThinking,
                        onSelectThinking: (thinking) => setSelectedSubChatCodexThinking(thinking),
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
                          setSettingsTab("providers")
                          setSettingsOpen(true)
                        }}
                      >
                        {t("chat.input.connectProvider")}
                      </button>
                    )}
                    {showProviderSelector && !phone && <LimitsIndicator providerId={provider} quiet />}
                  </div>

                </div>

                <div className="flex items-center gap-1 ml-auto flex-shrink-0">
                  {/* Hidden file input - accepts any files */}
                  <input
                    type="file"
                    ref={fileInputRef}
                    hidden
                    multiple
                    onChange={(e) => {
                      // Same path as a drop: images attach, other files become chips the agent can open.
                      const inputFiles = Array.from(e.target.files || [])
                      void composer.addFiles(inputFiles)
                      e.target.value = ""
                    }}
                  />

                  {/* Voice wave indicator / transcribing state / normal toolbar */}
                  {isVoiceRecording ? (
                    <VoiceWaveIndicator isRecording={isVoiceRecording} audioLevel={voiceAudioLevel} />
                  ) : isTranscribing ? (
                    <div className="flex items-center px-2 h-5">
                      <IconSpinner className="size-4 text-muted-foreground" />
                    </div>
                  ) : (
                    <>
                      {/* Context window indicator - click to compact; hidden in the Hub chat */}
                      {!hubMode && !phone && (
                        <AgentContextIndicator
                          tokenData={messageTokenData}
                          // onCompact={onCompact}
                          isCompacting={isCompacting}
                          disabled={isStreaming}
                        />
                      )}

                      {/* Attachment button (on the phone: «Прикрепить файл» in the «+» sheet) */}
                      {!phone && (
                        <IconAction
                          label={t("chat.input.attachFile")}
                          onClick={() => fileInputRef.current?.click()}
                          disabled={images.length >= 5 && files.length >= 10}
                        >
                          <AttachIcon className="h-4 w-4" />
                        </IconAction>
                      )}
                    </>
                  )}

                  {phone && (
                    <PhoneMicButton available={isVoiceAvailable} recording={isVoiceRecording} transcribing={isTranscribing} onStart={handleVoiceMouseDown} onStop={handleVoiceMouseUp} />
                  )}
                  {/* Send/Stop/Voice button */}
                  <div className="ml-1">
                    <AgentSendButton
                      isStreaming={isStreaming}
                      isSubmitting={false}
                      disabled={
                        (!hasContent &&
                          images.length === 0 &&
                          files.length === 0 &&
                          textContexts.length === 0 &&
                          (diffTextContexts?.length ?? 0) === 0 &&
                          queueLength === 0) ||
                        isUploading ||
                        !selectedProviderAvailable
                      }
                      hasContent={hasContent || images.length > 0 || files.length > 0 || textContexts.length > 0 || (diffTextContexts?.length ?? 0) > 0}
                      onClick={() => {
                        // If input is empty and queue has items, send first queue item
                        if (!hasContent && images.length === 0 && files.length === 0 && queueLength > 0 && onSendFromQueue && firstQueueItemId) {
                          onSendFromQueue(firstQueueItemId)
                        } else {
                          onSend()
                        }
                      }}
                      onStop={onStop}
                      mode={effectiveMode}
                      // Voice input props - show mic when input is empty and voice is available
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
          </div>
        </div>
      </div>

      <ComposerPopovers
        // Gora's own loop has no manual compaction: /compact would reach the model as a plain message.
        disabledCommands={isOpenAICompatibleProviderId(provider) ? NO_COMPACT : undefined}
        composer={composer}
        projectPath={projectPath}
        subChatId={subChatId}
        repository={repository}
        changedFiles={changedFiles}
        mentionEnabled={!!projectPath || !!repository}
        systemAgents={offerSystemAgents}
        systemAgentsProject={projectId && agentsMode ? { id: projectId, mode: agentsMode } : null}
        mode={effectiveMode}
      />
    </div>
  )
}, arePropsEqual)
