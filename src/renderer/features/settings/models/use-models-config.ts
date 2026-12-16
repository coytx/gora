import { useAtomValue, useSetAtom } from "jotai"
import { migrateHubPins, reconcileHubProvider } from "../../agents/lib/hub-provider"
import { useCallback, useEffect, useRef } from "react"
import { toast } from "sonner"
import {
  cursorModelAtom,
  defaultWorkspaceCodexModelIdAtom,
  defaultWorkspaceCursorModelIdAtom,
  defaultWorkspaceModelIdAtom,
  defaultWorkspaceProviderAtom,
  type DefaultWorkspaceProviderId,
} from "../../../lib/atoms"
import { trpc } from "../../../lib/trpc"
import { appStore } from "../../../lib/jotai-store"
import {
  lastSelectedAgentIdAtom,
  lastSelectedCodexModelIdAtom,
  lastSelectedModelIdAtom,
  subChatModelIdAtomFamily,
  subChatCodexModelIdAtomFamily,
  subChatProviderOverridesAtom,
} from "../../agents/atoms"
import { openAICompatibleModelIdsAtom, openAICompatibleModelKey } from "../../agents/lib/openai-compatible-model"
import {
  isReasoningLevel,
  parseModelVariant,
  resolveModelChoice,
  variantEffort,
  type ModelCatalog,
  type ModelChoice,
  type ModelEffort,
  type ModelPurpose,
  type ModelsConfig,
  type ReasoningLevel,
  type ReasoningSelection,
} from "../../../../shared/model-config"
import { chatReasoningAtomFamily, DEFAULT_REASONING, setDefaultReasoning } from "../../agents/lib/chat-reasoning"
import { isOpenAICompatibleProviderId } from "../../../../shared/openai-compatible"
import { isChatProviderId } from "../../../../shared/provider-policy"
import { hasUserPick, keepStoredLevel, latestChatChoice, noteServerChoice, writeChatChoice } from "../../agents/lib/chat-choice-writer"

const WORKSPACE_PROVIDERS: readonly string[] = ["claude-code", "codex", "cursor", "opencode", "qwen", "kimi"]

/** The shared model settings (server), the catalog and a saver. */
export function useModelsConfig(options: { catalog?: boolean } = {}) {
  const utils = trpc.useUtils()
  // The server is the only source of truth: re-read when the window is shown again after 5 minutes (another device may
  // have changed it); no timer. Saving here sets the data directly.
  const config = trpc.models.config.useQuery(undefined, { staleTime: 5 * 60_000, refetchOnWindowFocus: true })
  const catalog = trpc.models.catalog.useQuery(undefined, { enabled: options.catalog !== false, staleTime: 5 * 60_000, retry: false })
  const mutation = trpc.models.setConfig.useMutation({
    onSuccess: (data) => utils.models.config.setData(undefined, data),
    onError: (error) => {
      toast.error(error.message)
      void utils.models.config.invalidate()
    },
  })
  const save = useCallback(
    (patch: { default?: ModelChoice | null; purposes?: Partial<Record<ModelPurpose, ModelChoice | null>> }) =>
      mutation.mutateAsync({ ...patch, baseRevision: config.data?.config.revision ?? 0 }),
    [mutation, config.data?.config.revision],
  )
  return { config: config.data?.config ?? null, effective: config.data?.effective ?? null, catalog: catalog.data ?? null, catalogQuery: catalog, isLoading: config.isLoading, save, saving: mutation.isPending }
}

/** The abstract effort a concrete level stands for (older clients read only `effort`). */
export function effortOfLevel(level: ReasoningLevel | null | undefined): ModelEffort {
  if (level === "off" || level === "none" || level === "minimal" || level === "low") return "fast"
  if (level === "on" || level === "high" || level === "xhigh" || level === "max") return "deep"
  return "normal"
}

/**
 * The composer's current selection as a choice («сделать по умолчанию»): the
 * base model, the level (Codex: the one in its exact id) and «Ультракод».
 */
export function choiceFromSelection(provider: string, modelId: string | null | undefined, reasoning: ReasoningSelection | null = null): ModelChoice {
  const variant = modelId ? parseModelVariant(modelId) : null
  const model = variant?.base ?? null
  const fromId = variant?.effort && variant.effort !== "ultra" && isReasoningLevel(variant.effort) ? variant.effort : null
  const level = fromId ?? (variant?.effort === "ultra" ? reasoning?.level ?? null : reasoning?.level ?? null)
  const ultra = variant?.effort === "ultra" || reasoning?.ultra === true
  const effort = fromId || variant?.effort === "ultra" ? variantEffort(modelId!) : effortOfLevel(level)
  return {
    provider, model: model && model !== "default" ? model : null, effort,
    ...(level ? { level } : {}),
    ...(ultra ? { ultra: true } : {}),
  }
}

/** Two choices name the same model, level and «Ультракод». */
export function sameChoice(a: ModelChoice | null | undefined, b: ModelChoice | null | undefined): boolean {
  if (!a || !b) return false
  return a.provider === b.provider && a.model === b.model && (a.level ?? null) === (b.level ?? null) && Boolean(a.ultra) === Boolean(b.ultra)
    && (a.level || b.level ? true : a.effort === b.effort)
}

/** A resolved choice's level and «Ультракод» for this device's chats (null level: the provider's default). */
function selectionOf(resolved: { reasoning?: ReasoningSelection }): ReasoningSelection {
  return resolved.reasoning ?? DEFAULT_REASONING
}

/**
 * Keeps this Mac's «new chat» defaults equal to the shared default
 * (Settings → Модели), so new chats, the orchestrator and subagent defaults
 * follow it. Mounted once at the app root. An unset default changes nothing.
 */
export function useModelsConfigSync() {
  const { config, catalog } = useModelsConfig()
  const setProvider = useSetAtom(defaultWorkspaceProviderAtom)
  const setLastAgent = useSetAtom(lastSelectedAgentIdAtom)
  const setClaude = useSetAtom(defaultWorkspaceModelIdAtom)
  const setLastClaude = useSetAtom(lastSelectedModelIdAtom)
  const setCodex = useSetAtom(defaultWorkspaceCodexModelIdAtom)
  const setLastCodex = useSetAtom(lastSelectedCodexModelIdAtom)
  const setCursorDefault = useSetAtom(defaultWorkspaceCursorModelIdAtom)
  const setCursor = useSetAtom(cursorModelAtom)
  const choice = config?.default ?? null
  const key = choice ? `${JSON.stringify(choice)}|${catalog ? "c" : ""}` : ""
  useEffect(() => {
    if (!choice) return
    // Variant ids (effort) need the catalog; Claude ids don't.
    if (!catalog && choice.provider !== "claude-code") return
    const resolved = resolveModelChoice(choice, catalog)
    const { provider, modelId } = resolved
    // New chats start on the default's level and «Ультракод» (Codex: also its exact id below).
    setDefaultReasoning(provider, provider === "codex" ? { level: null, ultra: Boolean(choice.ultra) } : selectionOf(resolved))
    if (WORKSPACE_PROVIDERS.includes(provider)) {
      setProvider(provider as DefaultWorkspaceProviderId)
      setLastAgent(provider)
    }
    if (provider === "claude-code") {
      if (modelId) { setClaude(modelId); setLastClaude(modelId) }
    } else if (provider === "codex" && modelId) {
      setCodex(modelId); setLastCodex(modelId)
    } else if (provider === "cursor") {
      const id = modelId ?? "default[]"
      setCursorDefault(id); setCursor(id)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
}

/**
 * A model picked in the composer is this chat's own choice («только этот
 * чат»), saved on the server so every device and every turn sees it (hub
 * turns are routed by it; other chats keep it for display).
 */
export function useChatModelChoice(subChatId: string | null | undefined) {
  const override = trpc.models.chatOverride.useQuery({ subChatId: subChatId ?? "" }, { enabled: Boolean(subChatId), staleTime: 0, refetchOnWindowFocus: true })
  const save = useChatChoiceWriter()
  const remember = useCallback((choice: ModelChoice | null) => {
    if (subChatId) void save(subChatId, choice)
  }, [save, subChatId])
  // A model picked from the list: another model of the same provider keeps the level the chat already has.
  const rememberPick = useCallback((provider: string, modelId: string | null) => {
    if (!subChatId) return
    const stored = latestChatChoice(subChatId) ?? override.data?.choice ?? null
    void save(subChatId, keepStoredLevel(stored, choiceFromSelection(provider, modelId)))
  }, [override.data?.choice, save, subChatId])
  return { override: override.data?.choice ?? null, loaded: override.data !== undefined, remember, rememberPick }
}

/**
 * Writes a chat's own choice to the server, in order (agents/lib/chat-choice-writer.ts): every writer of the window — the composer,
 * the provider switch of the chat — shares one queue per chat, so a late `{provider, model: null}` can never overwrite the model.
 */
export function useChatChoiceWriter() {
  const utils = trpc.useUtils()
  const mutation = trpc.models.setChatOverride.useMutation({ onError: (error) => toast.error(error.message) })
  const mutateRef = useRef(mutation.mutateAsync)
  mutateRef.current = mutation.mutateAsync
  return useCallback((subChatId: string, choice: ModelChoice | null) => writeChatChoice(subChatId, choice, async (next) => {
    const data = await mutateRef.current({ subChatId, choice: next })
    utils.models.chatOverride.setData({ subChatId: data.subChatId }, data)
  }), [utils])
}

/**
 * The assistant chat shows what the server will run (models/turn-routing.ts):
 * this chat's own choice, else Settings → Модели → «Ассистент» / the default.
 * Mirrored into the composer whenever it changes — no local default.
 */
export function useHubModelPurpose(subChatId: string | null | undefined) {
  const { effective, catalog } = useModelsConfig()
  const { override, loaded } = useChatModelChoice(subChatId)
  const setOverrides = useSetAtom(subChatProviderOverridesAtom)
  const overrides = useAtomValue(subChatProviderOverridesAtom)
  const setClaude = useSetAtom(subChatModelIdAtomFamily(subChatId ?? ""))
  const setCodex = useSetAtom(subChatCodexModelIdAtomFamily(subChatId ?? ""))
  const setLocalModels = useSetAtom(openAICompatibleModelIdsAtom)
  const choice = override ?? (effective?.hub.usable === false ? null : effective?.hub.choice ?? null)
  const key = choice ? JSON.stringify(choice) : ""
  useEffect(() => {
    // The mirror shows what the server runs: a choice made on another device ends this window's «explicit pick».
    if (subChatId && loaded) noteServerChoice(subChatId, override)
    if (!subChatId) return
    // Nothing to show: an old local pin the catalog no longer lists (a November local model) must not ride along as the pick.
    if (!choice) {
      if (catalog && loaded) {
        const dropped = migrateHubPins(overrides, subChatId, reconcileHubProvider({ local: overrides[subChatId], shown: null, catalog }))
        if (dropped !== overrides) setOverrides(dropped)
      }
      return
    }
    if (!catalog && choice.provider !== "claude-code") return
    const resolved = resolveModelChoice(choice, catalog)
    const { provider, modelId } = resolved
    if (!isChatProviderId(provider)) return
    const migrated = migrateHubPins(overrides, subChatId, reconcileHubProvider({ local: overrides[subChatId], shown: provider, catalog }))
    if (migrated !== overrides) setOverrides(migrated)
    // The chip shows the level the server runs this chat at.
    appStore.set(chatReasoningAtomFamily({ subChatId, provider }), provider === "codex" ? { level: null, ultra: Boolean(choice.ultra) } : selectionOf(resolved))
    if (modelId && provider === "claude-code") setClaude(modelId)
    if (modelId && provider === "codex") setCodex(modelId)
    // A local connection: the chip shows the exact model the server routes to.
    if (modelId && isOpenAICompatibleProviderId(provider)) {
      const modelKey = openAICompatibleModelKey(provider, subChatId)
      setLocalModels((previous) => (previous[modelKey] === modelId ? previous : { ...previous, [modelKey]: modelId }))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subChatId, key, Boolean(catalog), loaded])
}

export type { ModelCatalog, ModelsConfig }
