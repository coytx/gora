"use client"

import { useT, translate } from "../../../lib/i18n"
import { useAtom, useSetAtom } from "jotai"
import { ClaudeModelCatalogStatus } from "./claude-model-catalog-status"
import { CodexModelCatalogStatus } from "./codex-model-catalog-status"
import { OptionRow, PickerDot, PickerHeading, PickerTrigger } from "./model-picker-parts"
import { familyVariant, groupModelFamilies, isLocalEndpoint, reasoningLabel } from "./model-picker-options"
import {
  ArrowLeft,
  ChevronRight,
  Loader2,
  Ultracode,
  BrainLevelGlyph,
  X,
} from "../../../icons/gora"
import {
  codexReasoning,
  fitReasoningSelection,
  hasReasoningChoice,
  reasoningLevelLabel,
  ultraKeepsLevel,
  type ReasoningCapability,
  type ReasoningLevel,
  type ReasoningSelection,
} from "../../../../shared/model-config"
import { chatReasoningAtomFamily } from "../lib/chat-reasoning"
import { useReasoningCapability } from "../hooks/use-reasoning-capability"
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"
import { motion } from "motion/react"
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "../../../components/ui/command"
import { CheckIcon } from "../../../components/ui/icons"
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverTrigger,
} from "../../../components/ui/popover"
import {
  cursorModelAtom,
  openRouterAddedModelsAtom,
  type OpenRouterAddedModel,
} from "../../../lib/atoms"
import { trpc } from "../../../lib/trpc"
import {
  OPENROUTER_BASE_URL,
  fetchOpenRouterModels,
  formatContextLength,
  type OpenRouterModel,
} from "../../../lib/openrouter"
import { cn } from "../../../lib/utils"
import type { CodexThinkingLevel } from "../lib/models"
import { useProviderAvailability } from "../hooks/use-provider-availability"
import { useAcpAgentModels, useAcpChatAgents } from "../hooks/use-acp-chat-agents"
import { usesOwnAcpModels } from "../lib/acp-agent-route"
import { useRoutingMarks } from "../hooks/use-routing-marks"
import type { RoutingMark } from "../lib/routing-marks"
import { AcpAgentModelList, acpProviderRow } from "./acp-agent-model-list"
import { AcpAgentMark } from "../../../components/ui/provider-brand-mark"
import type { AcpChatAgent } from "../../../../shared/acp-chat-agents"
import { useOpenAICompatibleModel } from "../hooks/use-openai-compatible-model"
import { useAgentBadges } from "../hooks/use-agent-badges"
import { agentBadgeHint } from "../lib/agent-badge"
import { openAICompatibleModelIdsAtom, openAICompatibleModelKey } from "../lib/openai-compatible-model"
import { isOpenAICompatibleProviderId } from "../../../../shared/openai-compatible"
import { chatProviderStatus, selectableChatProviders, type ChatProviderId } from "../lib/chat-provider"
import { SkeletonRows } from "../../../components/ui/skeleton-list"

// ── Cursor model grouping ──────────────────────────────────────────────
// Cursor's ACP exposes exactly ONE fixed config per base model — its attrs
// (thinking / context / effort) are informational, NOT independently
// selectable (the agent rejects custom combos with "Invalid model value").
// So we simply group the flat list by provider family for a tidy picker and
// surface each model's config as a muted badge.
const CURSOR_FAMILY_ORDER = [
  "Auto",
  "Claude",
  "GPT",
  "Codex",
  "Gemini",
  "Grok",
  "Composer",
  "GLM",
  "Kimi",
  "Other",
]
type CursorModel = { id: string; name: string; badge: string; family: string }
type CursorGroup = { family: string; items: CursorModel[] }

/** Prettify a base model segment ("claude-sonnet-5" → "Claude Sonnet 5"). */
function prettyCursorSegment(name: string): string {
  return name
    .split("-")
    .map((p) => {
      const low = p.toLowerCase()
      if (low === "gpt") return "GPT"
      if (low === "glm") return "GLM"
      if (/^\d/.test(p)) return p
      return p.charAt(0).toUpperCase() + p.slice(1)
    })
    .join(" ")
}

/** Short label for the selector trigger, from a stored Cursor model id. */
export function cursorModelShortLabel(id: string | undefined): string {
  const v = (id || "").trim()
  if (!v || v === "auto" || v === "default" || v === "default[]") return "Cursor Auto"
  return prettyCursorSegment(v.replace(/\[.*$/, ""))
}

function groupCursorModels(models: CursorModel[]): CursorGroup[] {
  const byFamily = new Map<string, CursorGroup>()
  const groups: CursorGroup[] = []
  for (const m of models) {
    const family = m.family || "Other"
    let g = byFamily.get(family)
    if (!g) {
      g = { family, items: [] }
      byFamily.set(family, g)
      groups.push(g)
    }
    g.items.push(m)
  }
  groups.sort(
    (a, b) =>
      (CURSOR_FAMILY_ORDER.indexOf(a.family) + 1 || 99) -
      (CURSOR_FAMILY_ORDER.indexOf(b.family) + 1 || 99),
  )
  return groups
}


export type AgentProviderId = ChatProviderId

// Engines that run OpenRouter models (the model is shared; only the runtime differs)
export const OPENROUTER_ENGINES: AgentProviderId[] = [
  "claude-code",
  "opencode",
  "qwen",
]

export const OPENROUTER_ENGINE_META: Record<
  "opencode" | "qwen",
  { name: string; description: string }
> = {
  opencode: {
    name: "OpenCode",
    description: "Open-source Claude Code alternative (ACP).",
  },
  qwen: {
    name: "Qwen Code",
    description: "Qwen's OpenAI-compatible coding agent (ACP).",
  },
}

const PROVIDER_LABELS: Partial<Record<AgentProviderId, string>> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  cursor: "Cursor",
  opencode: "OpenCode",
  qwen: "Qwen Code",
  kimi: "Kimi",
}

function providerLabel(id: AgentProviderId | null): string {
  if (!id) return translate("chat.modelSelector.otherProvider")
  return PROVIDER_LABELS[id] ?? id
}

type ClaudeModelOption = {
  id: string
  name: string
  version?: string
  description?: string
  reasoning?: ReasoningCapability
}

type CodexModelOption = {
  id: string
  name: string
  thinkings: CodexThinkingLevel[]
}

interface AgentModelSelectorProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  selectedAgentId: AgentProviderId
  onSelectedAgentIdChange: (provider: AgentProviderId) => void
  selectedModelLabel: string
  modelScope?: string
  restoredModel?: string
  allowOpenAICompatible?: boolean
  allowProviderSwitch?: boolean
  triggerClassName?: string
  contentClassName?: string
  onOpenModelsSettings?: () => void
  /** A second line of the control's tooltip (the composer: the provider's limit, which has no control of its own). */
  triggerHint?: string
  onContinueWithProvider?: (provider: AgentProviderId) => void
  /** Shown under the list (the composer: «только этот чат / сделать по умолчанию»). */
  footer?: ReactNode
  /** Locks all three controls, e.g. while a turn runs. */
  disabled?: boolean
  /**
   * The owner's routing rules for AI-chosen engines: a forbidden engine or model shows the reason and the ceiling shows under
   * the list. `mark` only says so (the owner's own chat pick stays possible); `disable` also greys it out (a task's engine).
   */
  routing?: { projectId?: string | null; mode: "mark" | "disable" }
  /**
   * A level or «Ультракод» was picked (the composer also remembers it as this chat's choice on the server).
   * `modelId`: the exact id it goes with when the pick also switched it (Codex `[ultra]`, or its deepest level for a plain id).
   */
  onReasoningChange?: (selection: ReasoningSelection, modelId?: string) => void
  /** A model of a connected engine (Kimi's ACP engines, a local connection, a direct provider, Cursor) was picked; the composer saves it as this chat's choice. */
  onPickModel?: (provider: string, modelId: string) => void
  claude: {
    models: ClaudeModelOption[]
    catalog?: { isLoading: boolean; isFetching: boolean; error: string | null; retry: () => Promise<unknown> }
    selectedModelId?: string
    onSelectModel: (modelId: string) => void
    hasCustomModelConfig: boolean
    isConnected: boolean
  }
  codex: {
    models: CodexModelOption[]
    catalog?: { isLoading: boolean; isFetching: boolean; isReady?: boolean; error: string | null; retry: () => Promise<unknown> }
    selectedModelId: string
    onSelectModel: (modelId: string) => void
    selectedThinking: CodexThinkingLevel
    onSelectThinking: (thinking: CodexThinkingLevel) => void
    isConnected: boolean
    /** Some ACP catalogs expose effort as part of each exact model ID. */
    showThinking?: boolean
  }
}

type FlatModelItem =
  | { type: "claude"; model: ClaudeModelOption }
  /** A Codex row is one model family: `label` names it, `familyIds` are its reasoning variants. */
  | { type: "codex"; model: CodexModelOption; label?: string; familyIds?: string[] }
  | { type: "openrouter"; model: OpenRouterAddedModel }
  | { type: "custom" }

type ReasoningChoice = { key: string; level: string | null; label: string; hint?: string | null; selected: boolean; select: () => void }
/** «Ультракод» row: `native` is the provider's own multi-agent mode, `fanout` Gora's managed one. */
type UltraChoice = { mode: "native" | "fanout"; on: boolean; hint: string; toggle: () => void }

export function AgentModelSelector({
  open,
  onOpenChange,
  selectedAgentId,
  onSelectedAgentIdChange,
  onPickModel,
  selectedModelLabel,
  modelScope = "",
  restoredModel,
  allowOpenAICompatible = true,
  allowProviderSwitch = true,
  triggerClassName,
  contentClassName,
  onOpenModelsSettings,
  triggerHint,
  onContinueWithProvider,
  footer,
  disabled: controlsDisabled = false,
  routing,
  onReasoningChange,
  claude,
  codex,
}: AgentModelSelectorProps) {
  const t = useT()
  const [search, setSearch] = useState("")
  // Provider and reasoning are their own controls; `open` stays the model list (⌘/ opens it).
  const [providerOpen, setProviderOpen] = useState(false)
  const [reasoningOpen, setReasoningOpen] = useState(false)
  // «Local» picked while another provider is active: the model list shows the local models.
  const [localPick, setLocalPick] = useState(false)
  const setOpenAICompatibleModels = useSetAtom(openAICompatibleModelIdsAtom)
  const providerListRef = useRef<HTMLDivElement>(null)
  const modelListRef = useRef<HTMLDivElement>(null)
  const reasoningListRef = useRef<HTMLDivElement>(null)
  // OpenRouter state: public config + user-added models + catalog browse mode
  const [addedOpenRouterModels, setAddedOpenRouterModels] = useAtom(
    openRouterAddedModelsAtom,
  )
  const [cursorModel, setCursorModel] = useAtom(cursorModelAtom)
  const availabilityQuery = useProviderAvailability()
  const availability = availabilityQuery.data
  const selectableProviderIds = useMemo(
    () => selectableChatProviders(availability),
    [availability],
  )
  const directModel = useOpenAICompatibleModel(selectedAgentId, modelScope, restoredModel)
  const directProvider = isOpenAICompatibleProviderId(selectedAgentId)
  const customConfig = availability?.customModel ?? { model: "", baseUrl: "" }
  const updateCustomModel = trpc.providers.setCustomModel.useMutation()
  const trpcUtils = trpc.useUtils()

  // Fetch the Cursor account's real model list via a throwaway ACP session —
  // that is the only source of the exact modelIds the agent accepts. Only when
  // the Cursor engine is active; degrades to "Auto" if the key/CLI is missing.
  const cursorModelsQuery = trpc.acpEngine.cursorModels.useQuery(undefined, {
      enabled:
        selectedAgentId === "cursor" &&
        availability?.providers.cursor.available === true,
      staleTime: 5 * 60 * 1000,
      retry: false,
    })
  const cursorModels: CursorModel[] = cursorModelsQuery.data?.models ?? [
    { id: "default[]", name: "Auto", badge: "", family: "Auto" },
  ]
  // Migrate a stale "auto"/"default" selection to the ACP "Auto" id.
  const effectiveCursorModel =
    !cursorModel || cursorModel === "auto" || cursorModel === "default"
      ? "default[]"
      : cursorModel
  const cursorModelGroups = useMemo(() => groupCursorModels(cursorModels), [cursorModels])
  const cursorSearchQuery = search.trim().toLowerCase()
  const filteredCursorGroups = useMemo(() => {
    if (!cursorSearchQuery) return cursorModelGroups
    return cursorModelGroups
      .map((g) => ({
        ...g,
        items: g.items.filter(
          (it) =>
            it.name.toLowerCase().includes(cursorSearchQuery) ||
            it.badge.toLowerCase().includes(cursorSearchQuery) ||
            it.family.toLowerCase().includes(cursorSearchQuery),
        ),
      }))
      .filter((g) => g.items.length > 0)
  }, [cursorModelGroups, cursorSearchQuery])
  const isOpenRouterConfig =
    customConfig.baseUrl === OPENROUTER_BASE_URL &&
    availability?.providers.opencode.available === true
  const selectedProviderStatus = chatProviderStatus(availability, selectedAgentId)
  const selectedProviderAvailable = selectedProviderStatus?.available === true

  // ACP agents (OpenCode, Qwen Code, Antigravity, Grok, the owner's own): listed with their sign-in / install state, and
  // each one that runs on its own models gets the model list the agent gave.
  const acpAgentsQuery = useAcpChatAgents()
  const acpAgents = acpAgentsQuery.data
  const selectedAcpAgent = acpAgents?.find((agent) => agent.providerId === selectedAgentId)
  const ownAcp = usesOwnAcpModels(selectedAgentId, availability)
  const acpModels = useAcpAgentModels(ownAcp ? selectedAcpAgent : undefined, open)
  const marks = useRoutingMarks({ enabled: Boolean(routing) && (providerOpen || open), projectId: routing?.projectId })
  const markedOff = (mark: RoutingMark | null) => Boolean(mark) && routing?.mode === "disable"
  const markTitle = (mark: RoutingMark | null) => (mark ? `${t(`chat.modelSelector.policy.${mark.kind}`)}: ${mark.reason}` : undefined)
  const acpChosenModel = acpModels.models.find((model) => model.id === (acpModels.chosen || acpModels.defaultModelId))

  const [browseOpenRouter, setBrowseOpenRouter] = useState(false)
  const [catalog, setCatalog] = useState<OpenRouterModel[]>([])
  const [catalogLoading, setCatalogLoading] = useState(false)
  const [catalogError, setCatalogError] = useState<string | null>(null)

  const providerTabs = useMemo(() => {
    const tabs: { id: AgentProviderId; label: string; acp?: AcpChatAgent }[] = [
      { id: "claude-code", label: "Claude" },
      { id: "codex", label: "Codex" },
      { id: "cursor", label: "Cursor" },
      { id: "kimi", label: "Kimi" },
    ]
    if (acpAgents) {
      // Every ACP agent is listed, whether or not OpenRouter is set up: the row says what it still needs.
      for (const agent of acpAgents) tabs.push({ id: agent.providerId as AgentProviderId, label: agent.label, acp: agent })
    } else if (isOpenRouterConfig) {
      tabs.push(
        { id: "opencode", label: "OpenCode" },
        { id: "qwen", label: "Qwen" },
      )
    }
    if (allowOpenAICompatible) {
      for (const provider of availability?.openaiCompatible ?? []) {
        // Self-hosted connections are listed together as «Local», below.
        if (isLocalEndpoint(provider.baseUrl)) continue
        if (provider.enabled || provider.id === selectedAgentId) tabs.push({ id: provider.id, label: provider.name })
      }
    }
    return tabs.filter((tab) => tab.acp || selectableProviderIds.includes(tab.id) || tab.id === selectedAgentId)
  }, [acpAgents, isOpenRouterConfig, selectableProviderIds, availability?.openaiCompatible, allowOpenAICompatible, selectedAgentId])

  // Self-hosted connections (this server's containers, the LAN) are one provider here, «Local»;
  // its model list holds every local model, and picking one switches to its connection.
  const localConnections = useMemo(
    () => (allowOpenAICompatible ? availability?.openaiCompatible ?? [] : [])
      .filter((provider) => (provider.enabled || provider.id === selectedAgentId) && isLocalEndpoint(provider.baseUrl)),
    [allowOpenAICompatible, availability?.openaiCompatible, selectedAgentId],
  )
  const currentIsLocal = localConnections.some((provider) => provider.id === selectedAgentId)
  const showLocalModels = localConnections.length > 0 && (currentIsLocal || localPick)
  // The «агент» badge next to each API model: only what was measured (the probe, the live suite).
  const badgeConnections = useMemo(() => [...new Set([...localConnections.map((connection) => connection.id), ...(isOpenAICompatibleProviderId(selectedAgentId) ? [selectedAgentId] : [])])], [localConnections, selectedAgentId])
  const agentBadges = useAgentBadges(badgeConnections, allowOpenAICompatible && badgeConnections.length > 0)
  const localModelRows = useMemo(() => {
    const rows = localConnections.flatMap((connection) => {
      const catalogIds = connection.id === selectedAgentId ? (directModel.catalog.data?.models ?? []).map((model) => model.id) : []
      const ids = [...new Set([...connection.models, ...catalogIds])]
      return ids.length ? ids.map((modelId) => ({ connection, modelId })) : [{ connection, modelId: null as string | null }]
    })
    const served = new Map<string, number>()
    for (const row of rows) if (row.modelId) served.set(row.modelId, (served.get(row.modelId) ?? 0) + 1)
    return rows.map(({ connection, modelId }) => ({
      key: `${connection.id}:${modelId ?? ""}`,
      connection,
      modelId,
      label: modelId ?? connection.name,
      // The connection's name only tells apart one model id served by two connections.
      detail: modelId && (served.get(modelId) ?? 0) > 1 ? connection.name : null,
    }))
  }, [localConnections, selectedAgentId, directModel.catalog.data?.models])

  // Lazy-load the OpenRouter catalog when browse mode opens
  useEffect(() => {
    if (!browseOpenRouter || catalog.length > 0) return
    let cancelled = false
    setCatalogLoading(true)
    setCatalogError(null)
    fetchOpenRouterModels()
      .then((models) => {
        if (!cancelled) setCatalog(models)
      })
      .catch((error) => {
        console.error("[OpenRouter] Failed to load catalog:", error)
        if (!cancelled) setCatalogError("Failed to load models")
      })
      .finally(() => {
        if (!cancelled) setCatalogLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [browseOpenRouter, catalog.length])

  const canSelectProvider = (provider: AgentProviderId) =>
    allowProviderSwitch || selectedAgentId === provider

  const isOpenRouterEngine = (provider: AgentProviderId) =>
    OPENROUTER_ENGINES.includes(provider)

  // OpenRouter models are shared across engines; the item keeps the current
  // engine when it is OpenRouter-capable, otherwise falls back to Claude Code.
  const currentOpenRouterEngine: AgentProviderId = isOpenRouterEngine(
    selectedAgentId,
  )
    ? selectedAgentId
    : "claude-code"

  const handleEngineClick = (engine: AgentProviderId) => {
    if (engine === selectedAgentId) return
    if (!canSelectProvider(engine)) {
      if (!onContinueWithProvider) return
      handleOpenChange(false)
      // No confirmation: the chat simply continues with the other engine, which gets the conversation (engines/handoff.ts).
      onContinueWithProvider(engine)
      return
    }
    onSelectedAgentIdChange(engine)
  }

  // Codex ids carry the reasoning level: the model list shows each model once,
  // the levels go to the reasoning control.
  const codexFamilies = useMemo(
    () => (codex.showThinking === false ? groupModelFamilies(codex.models) : null),
    [codex.models, codex.showThinking],
  )
  const selectedCodexFamily =
    codexFamilies?.find((family) => family.variants.some((variant) => variant.model.id === codex.selectedModelId)) ?? null
  const selectedCodexLevel =
    selectedCodexFamily?.variants.find((variant) => variant.model.id === codex.selectedModelId)?.level ?? null

  // Reasoning: the chat's level and «Ультракод» for this provider (Codex keeps its level in the model id).
  const reasoningAtom = useMemo(() => chatReasoningAtomFamily({ subChatId: modelScope, provider: selectedAgentId }), [modelScope, selectedAgentId])
  const [reasoningSelection, setReasoningSelection] = useAtom(reasoningAtom)
  const selectedClaudeOption = claude.models.find((model) => model.id === claude.selectedModelId)
    ?? (claude.selectedModelId ? { id: claude.selectedModelId } : null)
  const reasoningCapability = useReasoningCapability({
    provider: selectedAgentId,
    claudeModel: selectedClaudeOption,
    claudeCustom: claude.hasCustomModelConfig,
    localModelId: directModel.modelId,
  })
  const pickReasoning = (next: ReasoningSelection, modelId?: string) => {
    setReasoningSelection(next)
    onReasoningChange?.(next, modelId)
  }

  // Models for the active provider only — never mix Claude + Codex in one list.
  const providerModels = useMemo<FlatModelItem[]>(() => {
    const items: FlatModelItem[] = []
    if (!selectedProviderAvailable) return items

    if (selectedAgentId === "codex") {
      if (!codexFamilies) {
        for (const m of codex.models) items.push({ type: "codex", model: m })
        return items
      }
      for (const family of codexFamilies) {
        const current = family.variants.find((variant) => variant.model.id === codex.selectedModelId)?.model
        items.push({
          type: "codex",
          model: current ?? familyVariant(family, selectedCodexLevel),
          label: family.name,
          familyIds: family.variants.map((variant) => variant.model.id),
        })
      }
      return items
    }

    if (selectedAgentId === "cursor" || selectedAgentId === "kimi" || isOpenAICompatibleProviderId(selectedAgentId) || ownAcp) return items

    // Claude / OpenCode / Qwen share the Claude/OpenRouter catalog
    if (claude.hasCustomModelConfig) {
      if (isOpenRouterConfig) {
        const seen = new Set<string>()
        for (const m of addedOpenRouterModels) {
          items.push({ type: "openrouter", model: m })
          seen.add(m.id)
        }
        if (customConfig.model && !seen.has(customConfig.model)) {
          items.push({
            type: "openrouter",
            model: { id: customConfig.model, name: customConfig.model },
          })
        }
      } else {
        items.push({ type: "custom" })
      }
    } else {
      for (const m of claude.models) {
        items.push({ type: "claude", model: m })
      }
    }

    return items
  }, [
    selectedAgentId,
    claude,
    codex,
    codexFamilies,
    selectedCodexLevel,
    isOpenRouterConfig,
    addedOpenRouterModels,
    customConfig.model,
    selectedProviderAvailable,
    ownAcp,
  ])

  // Filter by search
  const filteredModels = useMemo(() => {
    if (!search.trim()) return providerModels
    const q = search.toLowerCase().trim()
    return providerModels.filter((item) => {
      switch (item.type) {
        case "claude":
          return (
            item.model.name.toLowerCase().includes(q) ||
            item.model.id.toLowerCase().includes(q) ||
            (item.model.version ?? "").toLowerCase().includes(q)
          )
        case "codex":
          return (item.label ?? item.model.name).toLowerCase().includes(q)
        case "openrouter":
          return (
            item.model.id.toLowerCase().includes(q) ||
            item.model.name.toLowerCase().includes(q)
          )
        case "custom":
          return "custom model".includes(q)
      }
    })
  }, [providerModels, search])

  // Catalog filtered by search (browse mode)
  const filteredCatalog = useMemo(() => {
    if (!search.trim()) return catalog
    const q = search.toLowerCase().trim()
    return catalog.filter(
      (m) => m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q),
    )
  }, [catalog, search])

  const addedModelIds = useMemo(
    () => new Set(addedOpenRouterModels.map((m) => m.id)),
    [addedOpenRouterModels],
  )

  const selectOpenRouterModel = useCallback(
    (modelId: string) => {
      if (customConfig.model === modelId || !customConfig.baseUrl) return
      void updateCustomModel
        .mutateAsync({
          model: modelId,
          baseUrl: customConfig.baseUrl,
        })
        .then(() => trpcUtils.providers.status.invalidate())
    },
    [customConfig, trpcUtils, updateCustomModel],
  )

  // Catalog click: add to the list (if missing) and make it the active model
  const addAndSelectCatalogModel = useCallback(
    (m: OpenRouterModel) => {
      setAddedOpenRouterModels((prev) => {
        if (prev.some((added) => added.id === m.id)) return prev
        return [...prev, { id: m.id, name: m.name }]
      })
      selectOpenRouterModel(m.id)
    },
    [setAddedOpenRouterModels, selectOpenRouterModel],
  )

  const removeAddedModel = useCallback(
    (modelId: string) => {
      setAddedOpenRouterModels((prev) => prev.filter((m) => m.id !== modelId))
    },
    [setAddedOpenRouterModels],
  )

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      onOpenChange(nextOpen)
      if (!nextOpen) {
        setSearch("")
        setBrowseOpenRouter(false)
        setLocalPick(false)
      }
    },
    [onOpenChange],
  )

  const isItemSelected = (item: FlatModelItem): boolean => {
    switch (item.type) {
      case "claude":
        return selectedAgentId === "claude-code" && claude.selectedModelId === item.model.id
      case "codex":
        return selectedAgentId === "codex" && (item.familyIds ?? [item.model.id]).includes(codex.selectedModelId)
      case "openrouter":
        return isOpenRouterEngine(selectedAgentId) && customConfig.model === item.model.id
      case "custom":
        return selectedAgentId === "claude-code"
    }
  }

  const getItemProvider = (item: FlatModelItem): AgentProviderId => {
    if (item.type === "codex") return "codex"
    if (item.type === "openrouter") return currentOpenRouterEngine
    return "claude-code"
  }

  const itemMark = (item: FlatModelItem): RoutingMark | null =>
    item.type === "custom" ? null : marks.model(getItemProvider(item), item.model.id)

  const isItemDisabled = (item: FlatModelItem): boolean => {
    const provider = getItemProvider(item)
    if (markedOff(itemMark(item)) && !isItemSelected(item)) return true
    if (canSelectProvider(provider)) return false
    // When onContinueWithProvider is available, cross-provider items are clickable (not disabled)
    if (onContinueWithProvider) return false
    return true
  }

  const isItemCrossProvider = (item: FlatModelItem): boolean => {
    return !canSelectProvider(getItemProvider(item)) && !!onContinueWithProvider
  }

  const handleItemClick = (item: FlatModelItem) => {
    const provider = getItemProvider(item)

    // Cross-provider click: the chat continues with that provider, no confirmation.
    if (!canSelectProvider(provider) && onContinueWithProvider) {
      handleOpenChange(false)
      onContinueWithProvider(provider)
      return
    }

    switch (item.type) {
      case "claude":
        if (!canSelectProvider("claude-code")) return
        onSelectedAgentIdChange("claude-code")
        claude.onSelectModel(item.model.id)
        break
      case "codex":
        if (!canSelectProvider("codex")) return
        onSelectedAgentIdChange("codex")
        codex.onSelectModel(item.model.id)
        break
      case "openrouter":
        if (!canSelectProvider(currentOpenRouterEngine)) return
        onSelectedAgentIdChange(currentOpenRouterEngine)
        selectOpenRouterModel(item.model.id)
        break
      case "custom":
        if (!canSelectProvider("claude-code")) return
        onSelectedAgentIdChange("claude-code")
        break
    }
    handleOpenChange(false)
  }

  const getItemLabel = (item: FlatModelItem): string => {
    switch (item.type) {
      case "claude":
        return [item.model.name, item.model.version].filter(Boolean).join(" ")
      case "codex":
        return item.label ?? item.model.name
      case "openrouter":
        return item.model.name
      case "custom":
        return t("chat.modelSelector.customModel")
    }
  }

  const getItemKey = (item: FlatModelItem): string => {
    switch (item.type) {
      case "claude":
        return `claude-${item.model.id}`
      case "codex":
        return `codex-${item.familyIds?.[0] ?? item.model.id}`
      case "openrouter":
        return `openrouter-${item.model.id}`
      case "custom":
        return "custom"
    }
  }

  const selectCursorModel = useCallback(
    (modelId: string) => {
      setCursorModel(modelId)
      onPickModel?.("cursor", modelId)
      handleOpenChange(false)
    },
    [setCursorModel, handleOpenChange, onPickModel],
  )

  // The model is remembered for its connection and this chat first, so switching lands on it.
  const pickLocalModel = (connectionId: (typeof localConnections)[number]["id"], modelId: string | null) => {
    if (modelId) {
      setOpenAICompatibleModels((previous) => ({ ...previous, [openAICompatibleModelKey(connectionId, modelScope)]: modelId }))
    }
    handleOpenChange(false)
    if (connectionId !== selectedAgentId) handleEngineClick(connectionId)
    // After the switch: the switch saves the connection without a model, this saves the exact one.
    if (modelId) onPickModel?.(connectionId, modelId)
  }

  const providerTriggerLabel = currentIsLocal
    ? t("chat.modelSelector.ownModels")
    : providerTabs.find((tab) => tab.id === selectedAgentId)?.label ??
      selectedProviderStatus?.label ??
      providerLabel(selectedAgentId)
  // While the Codex list is still loading the caller's own label («Загрузка моделей…») stays.
  const codexListReady = codex.catalog ? !codex.catalog.isLoading && !codex.catalog.isFetching : codex.models.length > 1
  const modelTriggerLabel = directProvider
    ? directModel.modelId || directModel.provider?.name || t("chat.modelSelector.pickModel")
    : ownAcp
      ? acpChosenModel?.name ?? (acpModels.chosen || t("chat.modelSelector.acp.ownDefault"))
      : selectedAgentId === "codex" && selectedCodexFamily && codexListReady
      ? selectedCodexFamily.name
      : selectedModelLabel
  const modelOptionCount = showLocalModels
    ? localModelRows.length
    : directProvider
      ? directModel.catalog.data?.models.length ?? 0
      : ownAcp
        ? acpModels.models.length + 1
      : selectedAgentId === "kimi"
        ? 1
        : selectedAgentId === "cursor"
          ? cursorModels.length
          : providerModels.length
  // A typed query keeps its field even if the list shrinks while the popover is open.
  const showModelSearch = modelOptionCount > 6 || search.trim() !== ""

  // Reasoning, its own control: only the levels the selected model really has (Claude's CLI effort,
  // Kimi's ACP `thinking`, a local template's Вкл/Выкл, a Codex model's `[level]` ids) and «Ультракод».
  const reasoning = ((): { label: string; level: string | null; title: string; ultraOn: boolean; options: ReasoningChoice[]; ultra: UltraChoice | null } | null => {
    if (!selectedProviderAvailable) return null
    if (selectedAgentId === "codex") {
      if (codex.showThinking !== false) {
        const model = codex.models.find((m) => m.id === codex.selectedModelId) ?? codex.models[0]
        if (!model?.thinkings.length) return null
        return {
          label: reasoningLabel(codex.selectedThinking),
          level: codex.selectedThinking ?? null,
          title: t("chat.modelSelector.reasoningTitle", { level: reasoningLabel(codex.selectedThinking) }),
          ultraOn: false,
          ultra: null,
          options: model.thinkings.map((level) => ({
            key: level,
            level,
            label: reasoningLabel(level),
            selected: level === codex.selectedThinking,
            select: () => codex.onSelectThinking(level),
          })),
        }
      }
      if (!selectedCodexFamily) return null
      const capability = codexReasoning(selectedCodexFamily.variants.map((variant) => variant.model.id))
      const levelled = selectedCodexFamily.variants.filter((variant) => variant.level !== "ultra")
      // A single plain id has nothing to pick.
      if (!capability || (!hasReasoningChoice(capability) && selectedCodexLevel === null)) return null
      const nativeId = selectedCodexFamily.variants.find((variant) => variant.level === "ultra")?.model.id
      const ultraOn = selectedCodexLevel === "ultra" || (!nativeId && reasoningSelection.ultra)
      const current = selectedCodexLevel === "ultra" ? reasoningSelection.level : selectedCodexLevel
      // `[ultra]` is its own level; a fanned-out «Ультракод» keeps the model's `[level]`.
      const keepsLevel = !nativeId
      const ultra: UltraChoice | null = capability.ultra ? {
        mode: capability.ultra,
        on: ultraOn,
        hint: capability.ultra === "native" ? t("shared.model.ultra.codexNative") : t("shared.model.ultra.fanout"),
        toggle: () => {
          if (!nativeId) {
            // Fanned out at the model's level; the plain id (the provider's default) goes to the deepest one.
            const deepest = levelled[levelled.length - 1]?.model.id
            const target = !ultraOn && !current && deepest ? deepest : undefined
            if (target && target !== codex.selectedModelId) codex.onSelectModel(target)
            pickReasoning({ level: null, ultra: !ultraOn }, target)
          } else if (!ultraOn) {
            if (nativeId !== codex.selectedModelId) codex.onSelectModel(nativeId)
            pickReasoning({ level: current && current !== "ultra" ? current as ReasoningSelection["level"] : null, ultra: true }, nativeId)
          } else {
            const back = familyVariant({ ...selectedCodexFamily, variants: levelled }, reasoningSelection.level ?? "medium")
            if (back.id !== codex.selectedModelId) codex.onSelectModel(back.id)
            pickReasoning({ level: reasoningSelection.level, ultra: false }, back.id)
          }
        },
      } : null
      const label = ultraOn ? keepsLevel && current ? `${t("shared.model.ultra.label")} · ${reasoningLabel(current)}` : t("shared.model.ultra.label") : reasoningLabel(current)
      return {
        label,
        level: current ?? null,
        title: t("chat.modelSelector.reasoningTitle", { level: label }),
        ultraOn,
        ultra,
        options: levelled.map((variant) => ({
          key: variant.model.id,
          level: variant.level,
          label: reasoningLabel(variant.level),
          hint: variant.level && variant.level === capability.defaultLevel ? t("chat.modelSelector.reasoningDefault") : null,
          selected: (keepsLevel || !ultraOn) && variant.model.id === codex.selectedModelId,
          select: () => {
            codex.onSelectModel(variant.model.id)
            if (reasoningSelection.ultra && !keepsLevel) pickReasoning({ level: null, ultra: false }, variant.model.id)
          },
        })),
      }
    }
    // An ACP agent that lists levels per model (Grok): the picked model's own levels first.
    const capability = (ownAcp ? acpChosenModel?.reasoning : null) ?? reasoningCapability
    if (!capability || !hasReasoningChoice(capability)) return null
    const fit = fitReasoningSelection(reasoningSelection, capability)
    // Under «Ультракод» a chosen level still applies (Claude's ultracode, Gora's fan-out); no level = its own.
    const keepsLevel = ultraKeepsLevel(selectedAgentId, capability)
    const shown = fit.ultra ? fit.level : fit.level ?? capability.defaultLevel
    // The model's own default is stored as «no level» (the provider keeps deciding it) — except under
    // «Ультракод», where no level means the mode's own one: there a level is stored as picked.
    const store = (level: ReasoningLevel | null, ultraOn: boolean): ReasoningSelection =>
      ({ level: !ultraOn && level === capability.defaultLevel ? null : level, ultra: ultraOn })
    const options: ReasoningChoice[] = capability.levels.map((level) => ({
      key: level,
      level,
      label: reasoningLevelLabel(level),
      hint: level === capability.defaultLevel ? t("chat.modelSelector.reasoningDefault") : null,
      selected: (keepsLevel || !fit.ultra) && shown === level,
      select: () => pickReasoning(store(level, keepsLevel && fit.ultra)),
    }))
    if (!capability.defaultLevel) {
      // Under «Ультракод» it is the mode's own level.
      options.unshift({ key: "default", level: null, label: reasoningLevelLabel(null), selected: (keepsLevel || !fit.ultra) && fit.level === null, select: () => pickReasoning({ level: null, ultra: keepsLevel && fit.ultra }) })
    }
    const ultra: UltraChoice | null = capability.ultra ? {
      mode: capability.ultra,
      on: fit.ultra,
      hint: capability.ultra === "native"
        ? selectedAgentId === "claude-code" ? t("shared.model.ultra.claudeNative") : t("shared.model.ultra.native")
        : t("shared.model.ultra.fanout"),
      toggle: () => pickReasoning(store(keepsLevel ? fit.level : null, !fit.ultra)),
    } : null
    const label = fit.ultra
      ? keepsLevel && fit.level ? `${t("shared.model.ultra.label")} · ${reasoningLevelLabel(fit.level)}` : t("shared.model.ultra.label")
      : reasoningLevelLabel(shown)
    return { label, level: shown ?? null, title: t("chat.modelSelector.reasoningTitle", { level: label }), ultraOn: fit.ultra, ultra, options }
  })()
  // The control disappears with the provider (Kimi, Local…); its popover must not reopen by itself later.
  const hasReasoning = reasoning !== null
  useEffect(() => {
    if (!hasReasoning) setReasoningOpen(false)
  }, [hasReasoning])
  // One list at a time: opening one control closes the other two.
  const openProvider = (next: boolean) => {
    setProviderOpen(next)
    if (next) {
      setReasoningOpen(false)
      if (open) handleOpenChange(false)
    }
  }
  const openReasoning = (next: boolean) => {
    setReasoningOpen(next)
    if (next) {
      setProviderOpen(false)
      if (open) handleOpenChange(false)
    }
  }
  useEffect(() => {
    if (!open) return
    setProviderOpen(false)
    setReasoningOpen(false)
  }, [open])

  // A provider with a single model (Kimi) has nothing to pick in the model list:
  // one control «Kimi» opens the provider list, the model list only anchors to it.
  const mergedControl = selectedAgentId === "kimi" && !currentIsLocal

  return (
    <div className={cn("relative flex min-w-0 items-center", triggerClassName)}>
      <Popover open={providerOpen && !controlsDisabled} onOpenChange={openProvider}>
        <PopoverTrigger asChild>
          <PickerTrigger
            label={providerTriggerLabel}
            leading={selectedAcpAgent ? <AcpAgentMark agent={selectedAcpAgent} className="size-4 shrink-0" /> : undefined}
            title={[mergedControl ? t("chat.modelSelector.providerAndModel") : t("chat.modelSelector.provider"), triggerHint].filter(Boolean).join("\n")}
            className="max-w-[200px]"
            disabled={controlsDisabled}
          />
        </PopoverTrigger>
        <PopoverContent
          className={cn("w-[240px] p-0", contentClassName)}
          align="start"
          onOpenAutoFocus={(event) => {
            event.preventDefault()
            providerListRef.current?.focus()
          }}
        >
          <Command ref={providerListRef} tabIndex={-1} className="outline-none">
            <PickerHeading>{t("chat.modelSelector.provider")}</PickerHeading>
            <CommandList className="max-h-[320px]">
              <CommandGroup>
                {providerTabs.map((tab) => {
                  const status = chatProviderStatus(availability, tab.id)
                  const locked = !canSelectProvider(tab.id)
                  // An ACP agent that is not installed or signed in stays listed, with what it needs; it cannot be picked yet.
                  const acpRow = tab.acp ? acpProviderRow(tab.acp, selectedAgentId, t) : null
                  const mark = marks.engine(tab.id)
                  return (
                    <CommandItem
                      key={tab.id}
                      value={`provider-${tab.id}`}
                      title={markTitle(mark) ?? acpRow?.title}
                      disabled={(locked && !onContinueWithProvider) || Boolean(acpRow?.blocked) || (markedOff(mark) && tab.id !== selectedAgentId)}
                      onSelect={() => {
                        setProviderOpen(false)
                        setSearch("")
                        handleEngineClick(tab.id)
                      }}
                      className="gap-2"
                    >
                      <OptionRow
                        label={tab.label}
                        leading={tab.acp ? <AcpAgentMark agent={tab.acp} className="size-4 shrink-0" /> : undefined}
                        detail={mark ? t(`chat.modelSelector.policy.${mark.kind}`) : acpRow ? acpRow.detail : status && !status.available ? status.detail || t("chat.modelSelector.notConnected") : null}
                        selected={tab.id === selectedAgentId}
                      />
                    </CommandItem>
                  )
                })}
                {localConnections.length > 0 && (
                  <CommandItem
                    value="provider-local"
                    disabled={!currentIsLocal && !allowProviderSwitch && !onContinueWithProvider}
                    onSelect={() => {
                      // «Local» is a group: open its model list, the pick there does the switch.
                      setProviderOpen(false)
                      setSearch("")
                      setLocalPick(true)
                      onOpenChange(true)
                    }}
                    className="gap-2"
                  >
                    <OptionRow
                      label={t("chat.modelSelector.ownModels")}
                      selected={currentIsLocal}
                    />
                  </CommandItem>
                )}
              </CommandGroup>
            </CommandList>
            {!allowProviderSwitch && !onContinueWithProvider && (
              <p className="px-3 pb-2 text-meta text-muted-foreground">{t("chat.modelSelector.providerLockedHint")}</p>
            )}
            {marks.ceilingNote && <p className="px-3 pb-2 text-meta text-muted-foreground">{marks.ceilingNote}</p>}
          </Command>
          {onOpenModelsSettings && (
            <div className="border-t border-border/50 py-1">
              <button
                type="button"
                onClick={() => {
                  setProviderOpen(false)
                  onOpenModelsSettings()
                }}
                className="mx-1 flex min-h-8 w-[calc(100%-8px)] items-center rounded-md px-3 py-1 text-left text-body text-muted-foreground outline-none transition-colors hover:bg-accent/80 hover:text-foreground"
              >
                {t("chat.modelSelector.configureProviders")}
              </button>
            </div>
          )}
        </PopoverContent>
      </Popover>

      {!mergedControl && <PickerDot />}

      <Popover open={open} onOpenChange={handleOpenChange}>
        {mergedControl ? (
          <PopoverAnchor asChild>
            <span aria-hidden="true" className="pointer-events-none absolute inset-0" />
          </PopoverAnchor>
        ) : (
          <PopoverTrigger asChild>
            <PickerTrigger label={modelTriggerLabel} title={[t("chat.modelSelector.model"), triggerHint].filter(Boolean).join("\n")} className="max-w-[220px]" disabled={controlsDisabled} />
          </PopoverTrigger>
        )}
        <PopoverContent
          className={cn("w-[300px] p-0 overflow-hidden", contentClassName)}
          align="start"
          onFocusOutside={(e) => e.preventDefault()}
          onOpenAutoFocus={(event) => {
            if (showModelSearch) return
            event.preventDefault()
            modelListRef.current?.focus()
          }}
        >
          <Command ref={modelListRef} tabIndex={-1} shouldFilter={false} className="flex flex-col outline-none">
            {browseOpenRouter ? (
              <>
                <div className="flex items-center gap-2 px-3 py-2 border-b border-border/60">
                  <button
                    type="button"
                    aria-label={t("common.back")}
                    onClick={() => {
                      setBrowseOpenRouter(false)
                      setSearch("")
                    }}
                    className="flex items-center justify-center h-6 w-6 rounded-md hover:bg-muted text-muted-foreground hover:text-foreground transition-colors"
                  >
                    <ArrowLeft className="size-4" />
                  </button>
                  <span className="text-meta font-medium text-foreground">
                    {t("chat.modelSelector.addOpenRouterModels")}
                  </span>
                </div>
                <CommandInput
                  placeholder={t("chat.modelSelector.searchCatalog")}
                  value={search}
                  onValueChange={setSearch}
                  hideIcon
                />
                <CommandList className="max-h-[320px] overflow-y-auto">
                  {catalogLoading ? (
                    <SkeletonRows rows={6} variant="line" label={t("chat.modelSelector.loading")} className="p-1" />
                  ) : catalogError ? (
                    <div className="py-8 text-center text-body text-muted-foreground">
                      {catalogError}
                    </div>
                  ) : filteredCatalog.length > 0 ? (
                    <CommandGroup>
                      {filteredCatalog.map((m) => {
                        const isAdded = addedModelIds.has(m.id)
                        return (
                          <CommandItem
                            key={`catalog-${m.id}`}
                            value={`catalog-${m.id}`}
                            onSelect={() => {
                              addAndSelectCatalogModel(m)
                              setBrowseOpenRouter(false)
                              setSearch("")
                              handleOpenChange(false)
                            }}
                            className="gap-2"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="text-body truncate">{m.name}</div>
                              <div className="text-meta text-muted-foreground truncate font-mono">
                                {m.id}
                              </div>
                            </div>
                            {m.contextLength && (
                              <span className="text-meta text-muted-foreground whitespace-nowrap shrink-0">
                                {formatContextLength(m.contextLength)}
                              </span>
                            )}
                            {isAdded ? (
                              <CheckIcon className="h-4 w-4 shrink-0" />
                            ) : (
                              <span className="text-meta text-muted-foreground shrink-0">
                                {t("chat.modelSelector.add")}
                              </span>
                            )}
                          </CommandItem>
                        )
                      })}
                    </CommandGroup>
                  ) : (
                    <CommandEmpty>{t("chat.modelSelector.modelsNotFound")}</CommandEmpty>
                  )}
                </CommandList>
              </>
            ) : (
              <>
                <PickerHeading>{t("chat.modelSelector.model")}</PickerHeading>

                {!selectedProviderAvailable && (!localPick || currentIsLocal) && (
                  <div
                    className="mx-2 mb-1 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2"
                    role="alert"
                  >
                    <div className="text-meta font-medium text-foreground">
                      {t("chat.modelSelector.unavailable", { name: selectedProviderStatus?.label ?? providerLabel(selectedAgentId) })}
                    </div>
                    <div className="mt-1 text-meta text-muted-foreground">
                      {selectedProviderStatus?.detail ||
                        t("chat.modelSelector.connectInSettings")}
                    </div>
                    {onOpenModelsSettings && (
                      <button
                        type="button"
                        className="mt-2 text-meta font-medium text-foreground underline"
                        onClick={() => {
                          onOpenModelsSettings()
                          handleOpenChange(false)
                        }}
                      >
                        {t("chat.modelSelector.openSettings")}
                      </button>
                    )}
                  </div>
                )}

                {showModelSearch && (
                  <CommandInput
                    placeholder={t("chat.modelSelector.searchModel")}
                    value={search}
                    onValueChange={setSearch}
                    hideIcon
                  />
                )}

                {showLocalModels ? (
                  <CommandList className="max-h-[280px] overflow-y-auto">
                    <CommandGroup>
                      {localModelRows
                        .filter((row) => `${row.label} ${row.detail ?? ""}`.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()))
                        .map((row) => {
                          const locked = !canSelectProvider(row.connection.id)
                          return (
                            <CommandItem
                              key={row.key}
                              value={`local-${row.key}`}
                              disabled={!row.connection.enabled || (locked && !onContinueWithProvider)}
                              onSelect={() => pickLocalModel(row.connection.id, row.modelId)}
                              className="gap-2"
                            >
                              <OptionRow
                                label={row.label}
                                detail={row.detail}
                                hint={row.modelId ? agentBadgeHint(agentBadges.get(row.connection.id)?.[row.modelId], t) : null}
                                selected={row.connection.id === selectedAgentId && (!row.modelId || row.modelId === directModel.modelId)}
                              />
                            </CommandItem>
                          )
                        })}
                    </CommandGroup>
                  </CommandList>
                ) : directProvider ? (
                  <div className="flex min-h-0 flex-col">
                    {directModel.catalog.isFetching && <div role="status" className="flex items-center gap-2 px-3 py-3 text-meta text-muted-foreground"><Loader2 className="size-4 animate-spin" />{t("chat.modelSelector.loadingModels")}</div>}
                    {directModel.catalog.isError && <div role="alert" className="space-y-2 px-3 py-3 text-meta text-muted-foreground"><p>{directModel.catalog.error.message}</p><button className="underline" onClick={() => void directModel.catalog.refetch()}>{t("common.retry")}</button></div>}
                    {directModel.catalog.data?.warning && <p role="status" className="px-3 py-2 text-meta text-muted-foreground">{directModel.catalog.data.warning}</p>}
                    <CommandList className="max-h-[280px] overflow-y-auto">
                      <CommandGroup>
                        {(directModel.catalog.data?.models ?? []).filter(model => `${model.name} ${model.id}`.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase())).map(model => <CommandItem key={model.id} value={model.id} disabled={!selectedProviderAvailable} onSelect={() => { directModel.selectModel(model.id); onPickModel?.(selectedAgentId, model.id); handleOpenChange(false) }} className="gap-2">
                          <OptionRow label={model.name} detail={model.id !== model.name ? model.id : null} hint={agentBadgeHint(agentBadges.get(selectedAgentId)?.[model.id], t)} selected={model.id === directModel.modelId} />
                        </CommandItem>)}
                      </CommandGroup>
                      {!directModel.catalog.isFetching && !directModel.catalog.isError && !(directModel.catalog.data?.models ?? []).length && <p className="px-3 py-4 text-meta text-muted-foreground">{t("chat.modelSelector.addModelIds")}</p>}
                    </CommandList>
                  </div>
                ) : ownAcp && selectedAcpAgent ? (
                  <AcpAgentModelList
                    models={acpModels.models}
                    chosen={acpModels.chosen}
                    defaultModelId={acpModels.defaultModelId}
                    loading={acpModels.loading}
                    search={search}
                    onSelect={(modelId) => { acpModels.select(modelId); onPickModel?.(selectedAgentId, modelId); handleOpenChange(false) }}
                  />
                ) : selectedAgentId === "kimi" ? (
                  <CommandList>
                    <CommandGroup>
                      <CommandItem value="kimi" disabled={!selectedProviderAvailable} onSelect={() => handleOpenChange(false)} className="gap-2">
                        <OptionRow label="Kimi" detail={t("chat.modelSelector.kimiModel")} selected={selectedProviderAvailable} />
                      </CommandItem>
                    </CommandGroup>
                  </CommandList>
                ) : selectedAgentId === "cursor" && selectedProviderAvailable ? (
                  <div className="flex flex-col max-h-[360px]">
                    <div className="flex-1 overflow-y-auto min-h-0 py-1">
                      {cursorModelsQuery.isFetching && (
                        <SkeletonRows rows={5} variant="line" label={t("chat.modelSelector.loadingModels")} className="p-1" />
                      )}

                      {!cursorModelsQuery.isFetching &&
                        filteredCursorGroups.map((g) => (
                          <div key={g.family} className="mb-1">
                            <div className="px-3 pt-2 pb-1 text-meta text-muted-foreground">
                              {g.family}
                            </div>
                            {g.items.map((it) => {
                              const active = effectiveCursorModel === it.id
                              return (
                                <button
                                  key={it.id}
                                  type="button"
                                  onClick={() => selectCursorModel(it.id)}
                                  className={cn(
                                    "flex items-center gap-2 min-h-8 py-1 px-3 mx-1 w-[calc(100%-8px)] rounded-md text-body outline-none transition-colors",
                                    "hover:bg-accent/80 hover:text-foreground",
                                    active && "bg-accent text-foreground",
                                  )}
                                >
                                  <span className="truncate font-medium">
                                    {it.name}
                                  </span>
                                  {it.badge ? (
                                    <span className="truncate text-meta text-muted-foreground">
                                      {it.badge}
                                    </span>
                                  ) : null}
                                  <span className="flex-1" />
                                  {active && (
                                    <CheckIcon className="size-4 shrink-0" />
                                  )}
                                </button>
                              )
                            })}
                          </div>
                        ))}

                      {!cursorModelsQuery.isFetching &&
                        filteredCursorGroups.length === 0 &&
                        cursorSearchQuery && (
                          <div className="px-3 py-4 text-center text-meta text-muted-foreground">
                            {t("chat.modelSelector.noModelsForQuery", { query: search.trim() })}
                          </div>
                        )}
                    </div>
                  </div>
                ) : (
                  <>
                    {selectedAgentId === "claude-code" && !claude.hasCustomModelConfig && claude.catalog && (
                      <ClaudeModelCatalogStatus catalog={claude.catalog} />
                    )}
                    {selectedAgentId === "codex" && codex.catalog && <CodexModelCatalogStatus catalog={codex.catalog} />}
                    {selectedAgentId === "codex" && codex.catalog?.isReady && codex.selectedModelId && !codex.models.some(model => model.id === codex.selectedModelId) && <p role="status" className="px-3 py-2 text-meta text-muted-foreground">{t("chat.modelSelector.savedModel", { id: codex.selectedModelId })}</p>}
                    <CommandList className="max-h-[280px] overflow-y-auto">
                      {filteredModels.length > 0 ? (
                        <CommandGroup>
                          {filteredModels.map((item) => {
                            const selected = isItemSelected(item)
                            const disabled = isItemDisabled(item)
                            const crossProvider = isItemCrossProvider(item)
                            const removable =
                              item.type === "openrouter" &&
                              !selected &&
                              addedModelIds.has(item.model.id)
                            return (
                              <CommandItem
                                key={getItemKey(item)}
                                value={getItemKey(item)}
                                title={markTitle(itemMark(item))}
                                onSelect={() => handleItemClick(item)}
                                disabled={disabled}
                                className={cn(
                                  "gap-2 group/model-item",
                                  crossProvider && "opacity-60",
                                )}
                              >
                                <OptionRow label={getItemLabel(item)} detail={itemMark(item) ? t(`chat.modelSelector.policy.${itemMark(item)!.kind}`) : null} selected={selected} />
                                {removable && (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      removeAddedModel(item.model.id)
                                    }}
                                    className="hidden group-hover/model-item:flex items-center justify-center h-4 w-4 shrink-0 rounded-sm text-muted-foreground hover:text-red-500 transition-colors"
                                    title={t("chat.modelSelector.removeFromList")}
                                  >
                                    <X className="size-4" />
                                  </button>
                                )}
                              </CommandItem>
                            )
                          })}
                        </CommandGroup>
                      ) : (selectedAgentId === "codex" && (codex.catalog?.isLoading || codex.catalog?.isFetching || codex.catalog?.error)) || (selectedAgentId === "claude-code" && !claude.hasCustomModelConfig && (claude.catalog?.isLoading || claude.catalog?.isFetching || claude.catalog?.error)) ? null : (
                        <CommandEmpty>{t("chat.modelSelector.modelsNotFound")}</CommandEmpty>
                      )}
                    </CommandList>

                    {isOpenRouterConfig && isOpenRouterEngine(selectedAgentId) && (
                      <div className="border-t border-border/50 py-1">
                        <button
                          type="button"
                          onClick={() => {
                            setBrowseOpenRouter(true)
                            setSearch("")
                            requestAnimationFrame(() => {
                              document
                                .querySelector<HTMLInputElement>(
                                  "[data-popover] input",
                                )
                                ?.focus()
                            })
                          }}
                          className="flex items-center gap-2 min-h-8 py-1 px-3 mx-1 w-[calc(100%-8px)] rounded-md text-body outline-none hover:bg-accent/80 transition-colors"
                        >
                          <span className="flex-1 text-left">
                            {t("chat.modelSelector.openRouterCatalog")}
                          </span>
                          <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
                        </button>
                      </div>
                    )}
                  </>
                )}
              </>
            )}
          </Command>
          {marks.ceilingNote && <p className="border-t border-border/50 px-3 py-2 text-meta text-muted-foreground">{marks.ceilingNote}</p>}
          {(!localPick || currentIsLocal) && footer}
        </PopoverContent>
      </Popover>

      {reasoning && (
        <Popover open={reasoningOpen && !controlsDisabled} onOpenChange={openReasoning}>
          <PopoverTrigger asChild>
            <PickerTrigger
              label={reasoning.label}
              quiet
              iconOnly
              leading={reasoning.ultraOn ? <Ultracode className="size-4 shrink-0" /> : <BrainLevelGlyph level={reasoning.level} className="size-4 shrink-0" />}
              title={reasoning.title}
              aria-label={reasoning.title}
              data-reasoning-trigger=""
              disabled={controlsDisabled}
              className="ml-0.5"
            />
          </PopoverTrigger>
          <PopoverContent
            className={cn("w-[220px] p-0", contentClassName)}
            align="start"
            onOpenAutoFocus={(event) => {
              event.preventDefault()
              reasoningListRef.current?.focus()
            }}
          >
            <Command ref={reasoningListRef} tabIndex={-1} className="outline-none">
              <PickerHeading>{t("chat.modelSelector.reasoning")}</PickerHeading>
              <CommandList>
                <CommandGroup>
                  {reasoning.options.map((option) => (
                    <CommandItem
                      key={option.key}
                      value={`reasoning-${option.key}`}
                      onSelect={() => {
                        // Re-picking the current level must not pin a per-chat override.
                        if (!option.selected) option.select()
                        setReasoningOpen(false)
                      }}
                      className="gap-2"
                    >
                      <BrainLevelGlyph level={option.level} className="size-4 shrink-0 text-muted-foreground" />
                      <OptionRow label={option.label} hint={option.hint} selected={option.selected} />
                    </CommandItem>
                  ))}
                </CommandGroup>
                {reasoning.ultra && (
                  <CommandGroup className="border-t border-border/50">
                    <CommandItem
                      value="reasoning-ultra"
                      data-reasoning-ultra={reasoning.ultra.mode}
                      title={reasoning.ultra.hint}
                      onSelect={() => {
                        reasoning.ultra?.toggle()
                        setReasoningOpen(false)
                      }}
                      className="gap-2"
                    >
                      <Ultracode className="size-4 shrink-0 text-muted-foreground" />
                      <OptionRow label={t("shared.model.ultra.label")} hint={t(`shared.model.ultra.short.${reasoning.ultra.mode}`)} selected={reasoning.ultra.on} />
                    </CommandItem>
                  </CommandGroup>
                )}
              </CommandList>
            </Command>
          </PopoverContent>
        </Popover>
      )}
    </div>
  )
}
