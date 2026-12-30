import { tool as aiTool } from "ai"
import { acpTools, type ACPProvider } from "@mcpc-tech/acp-ai-provider"
import { z } from "zod"
import { GORA_SUBAGENTS_MCP_SERVER } from "../../../shared/gora-mcp-servers"
import { MAX_CHILDREN_GLOBAL, MAX_CHILDREN_PER_PARENT } from "./limits"
import { withParentWake } from "./parent-wake"
import { isChildRun } from "../project-orchestrator/drain"
import { hubChatOfSubChat } from "../project-orchestrator/hub-link"
import { getRunRegistry } from "../runs/registry"
import { dropQueuedHubHelpers } from "./hub-helpers"
import { isOpenAICompatibleProviderId } from "../../../shared/openai-compatible"
import type { SubagentActivityEvent, SubagentRunSnapshot } from "../../../shared/subagent-activity"
import type { RunRecord, RunRegistry } from "../runs/registry"
import { CAPABILITY_IMAGES_KEY, executeRuntimeCapabilityTool, runtimeCapabilityToolDefinitions, type CapabilityToolImage, type RuntimeCapabilityToolName } from "../runtime-capability-tools/service"
import { executePrivateTaskTool, privateTaskToolDefinition } from "../private-execution/tools"
import { COMPACT_PREVIEW_TOOL_NAMES, PREVIEW_TOOL_NAMES, previewToolDefinitions, type PreviewToolName } from "../preview-tools/definitions"
import { executePreviewTool } from "../../../server/preview-bridge"
import { COMPACT_MOBILE_TOOL_NAMES, MOBILE_TOOL_NAMES, mobileToolDefinitions, type MobileToolName } from "../mobile-preview/definitions"
import { executeMobileTool, mobileToolsOfferedForChat } from "../mobile-preview"
import { serviceJobAcpTools, serviceJobMcpTools } from "../service-jobs/tools"
import { executeVerifyTool, VERIFY_TOOL_NAME, verifyToolDefinition } from "../verify/tools"
import { executeHeavySlotTool, executeServerStatusTool, HEAVY_SLOT_TOOL_NAME, heavySlotToolDefinition, SERVER_STATUS_TOOL_NAME, serverStatusToolDefinition } from "../server-resources/tools"
import { AGENT_PROCESSES_TOOL_NAME, agentProcessesToolDefinition, executeAgentProcessesTool } from "../agent-processes/tools"
import { executeJanitorTool, JANITOR_TOOL_NAME, janitorToolDefinition } from "../janitor/tools"
import { isCleanerChat } from "../janitor/system-agent"
import {
  createTaskMcpTool,
  executeTaskMcpTool,
  HUB_TASK_TOOL_DESCRIPTION,
  hubTaskToolInputShape,
  TASK_TOOL_DESCRIPTION,
  TASK_TOOL_NAME,
  taskToolInputShape,
  type TaskToolInput,
} from "../agent-mcp/builtin-servers"

export const MANAGED_SUBAGENT_MCP_SERVER_NAME = GORA_SUBAGENTS_MCP_SERVER
export const MANAGED_SUBAGENT_DISALLOWED_TOOLS = ["Task", "Agent"] as const
/**
 * Claude Code tools whose work lives only until the next turn of a chat: a Workflow is not a project task (no row in
 * project_tasks, no run, not in the task list) and the next message stops it. Disabled only in project chats (orchestrator and
 * task turns), where long work is project_tasks; other chats keep it.
 */
export const TURN_BOUND_DISALLOWED_TOOLS = ["Workflow"] as const
/** What a Claude turn disallows: native delegation (replaced by the managed Task) and, in a project chat or task, the turn-bound tools. */
export function claudeTurnDisallowedTools(projectRole: "orchestrator" | "task" | null | undefined): string[] {
  return projectRole ? [...MANAGED_SUBAGENT_DISALLOWED_TOOLS, ...TURN_BOUND_DISALLOWED_TOOLS] : [...MANAGED_SUBAGENT_DISALLOWED_TOOLS]
}
export const SUBAGENT_CATALOG_TOOL_NAME = "subagent_catalog"
export const SUBAGENT_STATUS_TOOL_NAME = "subagent_status"
export const SUBAGENT_STOP_TOOL_NAME = "subagent_stop"
export const SUBAGENT_SEND_TOOL_NAME = "subagent_send"
export const SUBAGENT_RECOMMEND_TOOL_NAME = "subagent_recommend"

// i18n-ignore: instructions for the model
const WAIT_DEFAULT = "On Claude and OpenAI-compatible endpoints, Task waits for the child's final text (its last message, not its whole transcript); on Codex, Kimi and other ACP agents it returns {runId, status:\"running\"} at once while the child keeps running (set wait to choose). A background child brings its result back by itself: when it ends after your turn is over, a chat gets a new turn with it. A project task and a subagent do not: there, wait for your children before you finish."

// i18n-ignore: instructions for the model
const HUB_WAIT_DEFAULT = "In this main chat Task returns {runId, status:\"running\"} at once on every engine, so the owner is never kept waiting: confirm in a sentence or two and end your turn. The child keeps running and its result comes back to this chat by itself, as a new turn. Set wait: true only for a quick child whose answer this very reply needs."

// i18n-ignore: instructions for the model
export const MANAGED_SUBAGENT_GUIDE = `# Managed coding subagents
Delegate coding work only through Task (Claude: mcp__gora-subagents__Task).
Read subagent_catalog (Claude: mcp__gora-subagents__subagent_catalog) for providers (Claude Code, Codex, Kimi, custom ACP agents, the owner's local models as acp:local-…, and API agents as openai:<connectionId>), what each is good at (hint), live availability (state/status: available, limited until a time, not configured) and exact model IDs. Never pick a provider whose state is not "available"; a Task that names a limited provider is refused, and one that names none is moved to the next usable provider (the result says so). An API agent model with toolCalls "fails" cannot do tool work.
subagent_type "explore" is read-only over files already on disk: it cannot git clone, download or run commands. Work that must fetch a remote repository (a GitHub URL) goes to "bash" or another type that can run commands; an explore Task whose prompt names such a repository is refused at once. When an engine refuses the owner's account (subscription, login), Gora leaves it out of automatic selection for a while and retries that Task once on the next usable engine (the result says so); a background Task that ends, failed or not, reports back to the Hub chat by itself.
subagent_catalog also gives every model's profile (strengths, weakAt, speed, cost, tier), its policy state (allowed, preferred#n(kind), or forbidden with the reason: forbidden ones are listed so you know why, never pick them) and the owner's routing rules in words. subagent_recommend {taskKind} returns the best allowed engines for a kind of work with reasons, without a model call. Pass taskKind (explore, implement, refactor, review, test, debug, research, docs, design, bulk) on Task so an unnamed provider is chosen for the work, not by a fixed order. A named provider/model that the owner's policy forbids is refused, never replaced.
Choose provider and model per child on purpose: a strong model for hard reasoning, Codex for heavy implementation or review, a fast or local model for mechanical or bulk work. Omit provider/model to use the active runtime profile's Settings default for subagents. Set provider and/or model for one child only; this never changes Settings.
Every Task requires idempotencyKey (1–200 non-blank characters): keep the same key and payload when retrying that invocation; choose a different key for a separately intended task.
A subagent keeps running when the turn that started it ends. subagent_status lists the running subagents of this whole chat, subagent_send {runId, text} sends a running one a correction, subagent_stop {runId} or {all: true} stops them. A subagent's question goes to the project's main agent.
${WAIT_DEFAULT} Follow this execution's children with subagent_status (optional runId: status, reason, elapsed time, latest output) and stop one with subagent_stop.
Parallel by default: when the work has two or more independent parts, start them all in ONE message (several Task calls together; on Claude that is what makes them run at the same time, one call per message runs them one after another). Give each child a self-contained prompt, the exact files it may write and a done criterion. At most ${MAX_CHILDREN_PER_PARENT} children of one execution run at once, and ${MAX_CHILDREN_GLOBAL} on the whole server (an engine near its usage limit gets fewer); further ones wait for a free place. A local model (acp:local-…) serves one request at a time: Gora lets one child per local server run and the others wait their turn, so spread children over different servers or use a cloud engine. Children edit only the files you give them and never commit, stash, install packages or edit lockfiles: the parent does that. Do serial work only for steps that depend on each other. Background shell jobs are for long commands, not a substitute for parallel children.
Task is a durable isolated child of this execution. It does not create a workspace. Delegate only through this Task, never through an engine's own native subagent tool; never bypass a failed or unavailable managed tool with another delegation path.
Provider/model IDs are opaque: pass them exactly as subagent_catalog lists them (a Codex id already carries its effort suffix). Do not invent model names or transfer another provider's model.
Task effort (optional) sets the child's reasoning: only a value subagent_catalog lists for that model (efforts), or "ultra" where the model has ultra (native: Claude ultracode, a Codex [ultra] id; fan-out: its level plus a split over Task children), or "ultra:<level>" for ultra at that level (Claude and fan-out models). The level goes in effort, not as a [suffix] of a Claude or Kimi model id. Use deep levels and ultra for hard or large parallel work only; omit effort for routine work.
The owner's Mac (Claude: mcp__gora-subagents__mac_*): call mac_status first — it shows connected Macs, their mode, the Mac home directory and the grants you can use now. In standing mode («Постоянный доступ») a live grant is listed: use its grantId directly. Otherwise call mac_request_access with only the scopes the job needs; the owner approves on the Mac. Run work with mac_command {grantId, command:{op,args}}; when any Mac tool returns {pending:true,id}, poll mac_result(id) instead of repeating the call. Work in the order look → change → verify: ui.inspect or ui.screenshot before ui.click; terminal argv runs without a shell, so use ["/bin/zsh","-lc","…"] for pipes and PATH; cwd stays inside the Mac home; back up a file before editing it. sudo and autostart changes (launchctl, cron, login items) are refused: tell the owner what to run instead. Pairing alone grants no control. Never bypass a denied, paused or ended grant with another path; report it.
Private-vault tools are task-bound server capabilities.
To process private files, use private_file_task (Claude: mcp__gora-subagents__private_file_task) with an exact available provider/model and the final output the owner requested. It waits for the owner to select exact file versions in the vault, uses a separate verified ephemeral provider context, and returns task state only. The owner opens the final output in the vault UI. Ordinary chat runs cannot read private receipts. Never copy private disclosure bytes into logs, memory, transcripts, or unrelated outputs.`

/** The guide for the turns of the main chat, where Task does not wait. */
export const HUB_SUBAGENT_GUIDE = MANAGED_SUBAGENT_GUIDE.replace(WAIT_DEFAULT, HUB_WAIT_DEFAULT)

// i18n-ignore: instructions for the model
/**
 * «Ультракод» where the provider has no multi-agent mode of its own (or the
 * account can't use it): the turn runs at the deepest level and is told to fan
 * the work out over the managed Task tool, which can use any provider/model.
 */
export const ULTRA_FANOUT_GUIDE = `# Ultracode mode (owner-enabled for this turn)
Treat the task as large and parallel. First split it into independent parts with clear inputs and done criteria.
Delegate those parts in parallel through Task (Claude: mcp__gora-subagents__Task), several children at once, all calls in ONE message; read subagent_catalog first and pick a provider/model per part (a strong model for hard parts, a fast one for routine ones).
Keep sequential or tiny steps yourself. Track the children with subagent_status, then merge their results, verify them yourself (run the checks, read the diffs) and report what was done, by whom, and what is still open.`

/** Appends the fan-out guide to a Claude system prompt (preset or plain string). */
type ClaudeSystemPromptShape = string | { type: "preset"; preset: "claude_code"; append?: string }
export function withUltraFanout(systemPrompt: ClaudeSystemPromptShape): ClaudeSystemPromptShape {
  if (typeof systemPrompt === "string") return `${systemPrompt}\n\n${ULTRA_FANOUT_GUIDE}`
  return { ...systemPrompt, append: systemPrompt.append ? `${systemPrompt.append}\n\n${ULTRA_FANOUT_GUIDE}` : ULTRA_FANOUT_GUIDE }
}

export interface ManagedSubagentToolContext {
  parent: { runId: string; subChatId: string; chatId: string; /** The helper of a service job: it also gets the project tools its feature registered. */ serviceJob?: true }
  provider: string
  model?: string
  cwd: string
  mode?: "plan" | "agent"
  signal?: AbortSignal
  /** Hub and document chats have no project and no preview: they get no preview_* tools. */
  noPreview?: boolean
  /** A spoken turn: the answer is said in this reply, so Task waits as it always did. */
  spoken?: boolean
  /** A typed Home turn on Claude: the MCP servers it does not load itself and its Claude Code helpers have. */
  helperServers?: readonly string[]
}

/** A turn of the main chat itself, not of a helper it started. */
function isMainChatTurn(context: ManagedSubagentToolContext): boolean {
  if (!hubChatOfSubChat(context.parent.subChatId)) return false
  const run = getRunRegistry().get(context.parent.runId)
  return !(run && isChildRun(run))
}

/**
 * A typed (or Telegram, or automation) turn of the main chat: Task there starts the child and returns at once, so the
 * chat is free again. A child that starts children of its own waits for them as before.
 */
function isHubTurn(context: ManagedSubagentToolContext): boolean {
  return !context.spoken && isMainChatTurn(context)
}

const catalogShape = {
  provider: z.string().optional().describe("Optional provider ID to inspect; omit to list all registered providers."),
}
const catalogSchema = z.object(catalogShape)
const CATALOG_DESCRIPTION = "List the active runtime's managed coding subagent providers and exact available models, including unsupported/unavailable reasons, each model's capability profile, the owner's routing policy state (forbidden entries stay listed with the reason) and the owner's rules in plain words. This is discovery, not a model prompt."

const recommendShape = {
  taskKind: z.string().min(1).max(40).describe("Kind of work: explore, implement, refactor, review, test, debug, research, docs, design, bulk, or your own word."),
  description: z.string().max(500).optional().describe("One line about the work (for your own record; not sent to a model)."),
  requires: z.array(z.enum(["tools", "vision", "long-context", "readonly"])).max(4).optional().describe("What the engine must be able to do."),
}
const recommendSchema = z.object(recommendShape)
const RECOMMEND_DESCRIPTION = "The best allowed and usable engines for a kind of work: top 3 with the reasons, by the owner's routing rules and the models' profiles. Deterministic, no model call. Use it before Task or project_tasks create, then pass the provider/model it names (or just taskKind)."

function content(text: string) {
  return { content: [{ type: "text" as const, text }] }
}

async function catalogResult(raw: unknown, context: ManagedSubagentToolContext) {
  const signal = context.signal
  try {
    const input = catalogSchema.parse(raw)
    const { getSubagentCatalog } = await import("./catalog")
    const plain = await getSubagentCatalog({ ...input, signal })
    // The owner's own agent types (files and plugins): Task's subagent_type takes these names on every engine.
    const fileTypes = await import("./agent-types").then(({ configuredAgentTypes }) => configuredAgentTypes(context.cwd)).catch(() => [])
    // The owner's system agents come first (with engine, specialization and skills); a file type of the same name is shadowed by them.
    const systemTypes = await import("../gora-agents/delegation").then(({ systemAgentTypes }) => systemAgentTypes(context.parent.chatId)).catch(() => [])
    const taken = new Set(systemTypes.map((type) => type.name))
    const agentTypes = [...systemTypes, ...fileTypes.filter((type) => !taken.has(type.name))]
    // Profiles, policy state per model and the owner's rules; a policy that cannot be read leaves the plain catalog.
    let catalog = plain
    let routing: Record<string, unknown> | undefined
    try {
      const view = await routingView(plain, context.parent.chatId)
      catalog = view.catalog
      routing = view.routing
    } catch { /* plain catalog */ }
    return content(JSON.stringify({ ...catalog, ...(agentTypes.length ? { agentTypes } : {}), ...(routing ? { routing } : {}) }))
  } catch (error) {
    return { ...content(error instanceof Error ? error.message : String(error)), isError: true }
  }
}

/** The catalog with profiles and policy state, and the rules in words plus the best engines per kind. */
async function routingView(catalog: import("../../../shared/subagent-selection").SubagentCatalog, chatId: string) {
  const [{ getEffectiveRoutingPolicy, projectIdOfChat, readProfileOverrides }, { annotateCatalog, selectSubagent }, { describeRoutingPolicy }, { BUILTIN_TASK_KINDS }] = await Promise.all([
    import("./routing-store"), import("./routing-policy"), import("../../../shared/subagent-routing"), import("../../../shared/model-profiles"),
  ])
  const policy = getEffectiveRoutingPolicy(projectIdOfChat(chatId))
  const overrides = readProfileOverrides()
  const kinds = [...new Set([...BUILTIN_TASK_KINDS, ...policy.priorities.map((entry) => entry.taskKind).filter((kind) => kind !== "*")])]
  const annotated = annotateCatalog(catalog, policy, overrides, kinds)
  const recommendFor = Object.fromEntries(kinds.map((kind) => [kind, selectSubagent({ taskKind: kind, catalog, policy, overrides, includeApiAgents: true }).ordered.slice(0, 3).map((candidate) => candidate.label)]))
  return { catalog: annotated, routing: { rules: describeRoutingPolicy(policy), policyRevision: policy.revisionKey, recommendFor } }
}

async function recommendResult(raw: unknown, context: ManagedSubagentToolContext) {
  try {
    const input = recommendSchema.parse(raw)
    const { getSubagentCatalog } = await import("./catalog")
    const catalog = await getSubagentCatalog({ signal: context.signal })
    const [{ getEffectiveRoutingPolicy, projectIdOfChat, readProfileOverrides }, { selectSubagent }] = await Promise.all([import("./routing-store"), import("./routing-policy")])
    const policy = getEffectiveRoutingPolicy(projectIdOfChat(context.parent.chatId))
    const result = selectSubagent({ taskKind: input.taskKind, requires: input.requires, catalog, policy, overrides: readProfileOverrides(), includeApiAgents: true })
    return content(JSON.stringify({
      taskKind: result.taskKind,
      ...(result.refusal ? { refusal: result.refusal } : {}),
      recommendations: result.ordered.slice(0, 3).map((candidate, index) => ({
        rank: index + 1, provider: candidate.provider, ...(candidate.model ? { model: candidate.model } : {}), ...(candidate.effort ? { effort: candidate.effort } : {}),
        why: candidate.reasons, tier: candidate.profile.tier, cost: candidate.profile.cost, speed: candidate.profile.speed,
      })),
      notRecommended: result.excluded.slice(0, 8).map((item) => ({ provider: item.provider, ...(item.model ? { model: item.model } : {}), because: item.reason })),
      rationale: result.rationale,
      howToUse: "Pass the provider (and model) on Task or project_tasks create, or only taskKind to let Gora choose inside the owner's rules.",
    }))
  } catch (error) {
    return { ...content(error instanceof Error ? error.message : String(error)), isError: true }
  }
}

const statusShape = {
  runId: z.string().min(1).max(200).optional().describe("A runId returned by Task; omit to list the running children of this whole chat and those that ended in the last 30 minutes, whichever turn started them."),
}
const statusSchema = z.object(statusShape)
const STATUS_DESCRIPTION = "Status of the managed subagents of this chat (started by this turn or any earlier one, as long as they run or ended in the last 30 minutes): status, reason, elapsed time, current tool, latest output, a question they wait on and nested children."
const stopShape = {
  runId: z.string().min(1).max(200).optional().describe("A runId returned by Task or listed by subagent_status."),
  all: z.boolean().optional().describe("true: stop every running subagent of this chat (instead of a runId)."),
}
const sendShape = {
  runId: z.string().min(1).max(200).describe("A running subagent (subagent_status)."),
  text: z.string().min(1).max(8_000).describe("What the subagent must know or change: a correction, an answer, new information."),
}
const sendSchema = z.object(sendShape)
const SEND_DESCRIPTION = "Send a message to a running subagent of this chat. A Claude subagent reads it at its next tool call, an API-agent subagent in the result of its next tool call; other engines cannot be messaged while they run (stop it and start a new Task with the corrected brief)."
const stopSchema = z.object(stopShape)
const STOP_DESCRIPTION = "Stop a running managed subagent of this chat (runId), or all of them (all: true). Subagents of other chats cannot be stopped."
/** Tail of a child's latest text segment returned by subagent_status. */
const STATUS_TEXT_LIMIT = 4_000

type TextEvent = Extract<SubagentActivityEvent, { type: "text-delta" }>
type ActivitySnapshots = { get(runId: string): SubagentRunSnapshot | undefined }

/** Durable run status, refined by the in-memory activity snapshot while the child is active. */
function childStatus(run: RunRecord, snapshot: SubagentRunSnapshot | undefined) {
  switch (run.status) {
    case "accepted":
    case "running": return snapshot?.status === "stalled" ? "stalled" : "running"
    case "completed": return "succeeded"
    case "cancelled": return "stopped"
    default: return run.status
  }
}

function describeChild(run: RunRecord, registry: RunRegistry, activity: ActivitySnapshots) {
  const snapshot = activity.get(run.id)
  const active = run.status === "accepted" || run.status === "running"
  const stored = registry.getInput(run.id)
  const requested = stored?.requestedSelection as { description?: unknown } | undefined
  const selection = stored?.selection as { fallbackNote?: unknown } | undefined
  const model = typeof stored?.model === "string" ? stored.model : run.resolvedModel ?? null
  const effort = typeof stored?.effort === "string" ? stored.effort : null
  const reason = run.errorText ?? run.uncertainty ?? snapshot?.statusReason
  const text = snapshot?.events.findLast((event): event is TextEvent => event.type === "text-delta")?.text
  const children = registry.listChildren(run.id)
  return {
    runId: run.id,
    ...(typeof requested?.description === "string" ? { description: requested.description } : {}),
    // The engine that actually runs it (what routing chose, which can differ from what was asked) and why it moved.
    engine: { provider: run.provider, ...(model ? { model } : {}), ...(run.resolvedModel && run.resolvedModel !== model ? { runs: run.resolvedModel } : {}), ...(effort ? { effort } : {}) },
    ...(typeof selection?.fallbackNote === "string" && selection.fallbackNote ? { moved: selection.fallbackNote } : {}),
    status: childStatus(run, snapshot),
    ...(reason ? { statusReason: reason } : {}),
    elapsedSeconds: Math.max(0, Math.round(((run.finishedAt ?? Date.now()) - (run.startedAt ?? run.acceptedAt)) / 1000)),
    ...(active && snapshot?.currentTool ? { currentTool: snapshot.currentTool } : {}),
    ...(text ? { lastText: text.slice(-STATUS_TEXT_LIMIT) } : {}),
    ...(children.length ? { children: children.map((child) => ({ runId: child.id, status: childStatus(child, activity.get(child.id)) })) } : {}),
  }
}

/** Finished children stay listed this long. */
const FINISHED_VISIBLE_MS = 30 * 60_000
const isActiveRun = (run: RunRecord) => run.status === "accepted" || run.status === "running"

/**
 * The subagents of the caller's whole chat: the ones this turn started and the ones an earlier turn started (a
 * subagent outlives the turn that spawned it, and the next turn must still see and stop it).
 */
async function chatChildren(context: ManagedSubagentToolContext) {
  const [{ getRunRegistry }, { subagentActivityRegistry }] = await Promise.all([import("../runs/registry"), import("./activity-registry")])
  const registry = getRunRegistry()
  const found = new Map<string, RunRecord>()
  for (const run of registry.listChildren(context.parent.runId)) found.set(run.id, run)
  const listed = (registry as { listSubagentRuns?: (chatIds: readonly string[], limit?: number) => RunRecord[] }).listSubagentRuns?.([context.parent.chatId], 200) ?? []
  for (const run of listed) if (run.chatId === context.parent.chatId) found.set(run.id, run)
  const children = [...found.values()].sort((a, b) => a.createdAt - b.createdAt)
  return { registry, activity: subagentActivityRegistry as ActivitySnapshots, children }
}

/** Open questions of these runs (a child waits on the main agent's answer), by run id. */
async function pendingQuestionsByRun(runIds: readonly string[]): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>()
  try {
    const { listPendingQuestions } = await import("../project-orchestrator/question-store")
    for (const question of listPendingQuestions({})) {
      if (!question.runId || !runIds.includes(question.runId)) continue
      result.set(question.runId, [...(result.get(question.runId) ?? []), question.questions.map((item) => item.question).join(" / ").slice(0, 300)])
    }
  } catch {
    // No profile (tests, startup): nothing waits.
  }
  return result
}

async function statusResult(raw: unknown, context: ManagedSubagentToolContext) {
  try {
    const { runId } = statusSchema.parse(raw)
    const { registry, activity, children } = await chatChildren(context)
    const now = Date.now()
    const selected = runId === undefined
      ? children.filter((run) => isActiveRun(run) || (run.finishedAt ?? 0) >= now - FINISHED_VISIBLE_MS).slice(-40)
      : children.filter((run) => run.id === runId)
    if (runId !== undefined && !selected.length) throw new Error(`Subagent ${runId} is not a subagent of this chat`)
    const questions = await pendingQuestionsByRun(selected.map((run) => run.id))
    const over = selected.filter((run) => !isActiveRun(run)).map((run) => run.id)
    // What a helper reads about the others of its chat, the chat has not read.
    const caller = registry.get(context.parent.runId)
    if (over.length && !(caller && isChildRun(caller))) withParentWake((wake) => wake.seen(context.parent.subChatId, over))
    return content(JSON.stringify({
      subagents: selected.map((run) => ({
        ...describeChild(run, registry, activity),
        ...(questions.has(run.id) ? { waitingOnQuestion: questions.get(run.id) } : {}),
      })),
    }))
  } catch (error) {
    return { ...content(error instanceof Error ? error.message : String(error)), isError: true }
  }
}

async function stopResult(raw: unknown, context: ManagedSubagentToolContext) {
  try {
    const { runId, all } = stopSchema.parse(raw)
    const { registry, activity, children } = await chatChildren(context)
    if (all) {
      const stopped = children.filter((child) => isActiveRun(child) && registry.cancel(child.id, "Stopped by its parent agent")).map((child) => child.id)
      withParentWake((wake) => wake.seen(context.parent.subChatId, stopped))
      // The main chat's children that still wait for a place go too.
      if (isMainChatTurn(context)) dropQueuedHubHelpers(context.parent.subChatId)
      return content(JSON.stringify({ stopped, count: stopped.length }))
    }
    if (!runId) throw new Error("subagent_stop needs a runId, or all: true")
    const run = children.find((child) => child.id === runId)
    if (!run) throw new Error(`Subagent ${runId} is not a subagent of this chat`)
    withParentWake((wake) => wake.seen(context.parent.subChatId, [runId]))
    // cancel() is false for a child that has already finished: report how it ended.
    return content(JSON.stringify(registry.cancel(runId, "Stopped by its parent agent")
      ? { runId, stopped: true }
      : { runId, stopped: false, status: childStatus(registry.get(runId) ?? run, activity.get(runId)) }))
  } catch (error) {
    return { ...content(error instanceof Error ? error.message : String(error)), isError: true }
  }
}

async function sendResult(raw: unknown, context: ManagedSubagentToolContext) {
  try {
    const { runId, text } = sendSchema.parse(raw)
    const { children } = await chatChildren(context)
    const run = children.find((child) => child.id === runId)
    if (!run) throw new Error(`Subagent ${runId} is not a subagent of this chat`)
    if (!isActiveRun(run)) throw new Error(`Subagent ${runId} has ended (${run.status}); start a new Task with the corrected brief`)
    if (run.provider !== "claude-code" && !isOpenAICompatibleProviderId(run.provider)) {
      throw new Error(`A ${run.provider} subagent cannot be messaged while it runs; stop it (subagent_stop) and start a new Task with the corrected brief`)
    }
    const { postToChild } = await import("./child-mailbox")
    postToChild(runId, text)
    return content(JSON.stringify({ runId, queued: true, deliveredAt: run.provider === "claude-code" ? "its next tool call" : "the result of its next tool call" }))
  } catch (error) {
    return { ...content(error instanceof Error ? error.message : String(error)), isError: true }
  }
}

async function spawn(input: TaskToolInput, context: ManagedSubagentToolContext) {
  // A persistent ACP host reuses its execute closure across turns. Capture the
  // parent now, before imports/admission await, so later rebinding cannot move
  // an invocation into another parent execution.
  const snapshot = { ...context, parent: { ...context.parent } }
  const { runManagedSubagentToText } = await import("../project-orchestrator/subagent-bridge")
  // The main chat does not wait on any engine (isHubTurn). Elsewhere only the ACP ToolProxy rejects a tool call after 30 s, so only ACP parents
  // get the runId at once and poll. Claude and OpenAI-compatible tools have no
  // time cap, and polling would spend a compatible turn's step budget.
  const wait = input.wait ?? (!isHubTurn(snapshot) && (snapshot.provider === "claude-code" || isOpenAICompatibleProviderId(snapshot.provider)))
  // Current ACP ToolProxy uses toolCallId=params.name; Claude's callback extra
  // is untyped. Neither proves invocation identity. The validated explicit
  // idempotencyKey is the only identity accepted by these adapters.
  return runManagedSubagentToText({ ...input, wait }, snapshot)
}

/** Mac screenshots travel as image blocks (Claude MCP and ACP accept MCP image
 * content). OpenAI-compatible endpoints would receive the base64 as JSON text,
 * so those models get a note instead of the pixels. */
export function capabilityToolContent(result: unknown, provider: string) {
  const record = result && typeof result === "object" && !Array.isArray(result) ? result as Record<string, unknown> : undefined
  const raw = record?.[CAPABILITY_IMAGES_KEY]
  const images = Array.isArray(raw) ? raw.filter((image): image is CapabilityToolImage => !!image && typeof image === "object" && (image as CapabilityToolImage).type === "image" && typeof (image as CapabilityToolImage).data === "string" && ["image/jpeg", "image/png"].includes((image as CapabilityToolImage).mimeType)) : []
  if (!record || !images.length) return content(JSON.stringify(result))
  const { [CAPABILITY_IMAGES_KEY]: _images, ...rest } = record
  if (isOpenAICompatibleProviderId(provider)) return content(JSON.stringify({ ...rest, imageOmitted: "This model cannot receive images through tools; use ui.inspect to read the window." }))
  return { content: [{ type: "text" as const, text: JSON.stringify(rest) }, ...images.map(image => ({ type: "image" as const, data: image.data, mimeType: image.mimeType }))] }
}

async function capabilityResult(name: RuntimeCapabilityToolName, raw: unknown, context: ManagedSubagentToolContext) {
  const snapshot = { ...context, parent: { ...context.parent } }
  try {
    const input = runtimeCapabilityToolDefinitions[name].schema.parse(raw)
    return capabilityToolContent(await executeRuntimeCapabilityTool(name, input, snapshot), snapshot.provider)
  } catch (error) {
    return { ...content(error instanceof Error ? error.message : String(error)), isError: true }
  }
}

/** The preview tools one engine path gets: all nine, or the short set for OpenAI-compatible models (smaller context, often no vision). */
export function previewToolNamesFor(provider: string, noPreview?: boolean): readonly PreviewToolName[] {
  if (noPreview) return []
  return isOpenAICompatibleProviderId(provider) ? COMPACT_PREVIEW_TOOL_NAMES : PREVIEW_TOOL_NAMES
}

/** The phone-emulator tools: only where a phone can run, and only for a chat whose project looks like a mobile app (or has a phone running). */
export function mobileToolNamesFor(provider: string, noPreview?: boolean, chatId?: string): readonly MobileToolName[] {
  if (noPreview || !mobileToolsOfferedForChat(chatId)) return []
  return isOpenAICompatibleProviderId(provider) ? COMPACT_MOBILE_TOOL_NAMES : MOBILE_TOOL_NAMES
}

async function mobileResult(name: MobileToolName, raw: unknown, context: ManagedSubagentToolContext) {
  const snapshot = { ...context, parent: { ...context.parent } }
  try {
    const result = await executeMobileTool(name, raw, { parent: snapshot.parent, provider: snapshot.provider, signal: snapshot.signal })
    return result.ok ? content(JSON.stringify(result)) : { ...content(JSON.stringify(result)), isError: true }
  } catch (error) {
    return { ...content(error instanceof Error ? error.message : String(error)), isError: true }
  }
}

async function previewResult(name: PreviewToolName, raw: unknown, context: ManagedSubagentToolContext) {
  const snapshot = { ...context, parent: { ...context.parent } }
  try {
    const result = await executePreviewTool(name, raw, { parent: snapshot.parent, provider: snapshot.provider, signal: snapshot.signal })
    return result.ok ? content(JSON.stringify(result)) : { ...content(JSON.stringify(result)), isError: true }
  } catch (error) {
    return { ...content(error instanceof Error ? error.message : String(error)), isError: true }
  }
}

async function agentProcessesResult(raw: unknown, context: ManagedSubagentToolContext) {
  const snapshot = { ...context, parent: { ...context.parent } }
  try {
    const result = await executeAgentProcessesTool(raw, snapshot)
    return result.ok === false ? { ...content(JSON.stringify(result)), isError: true } : content(JSON.stringify(result))
  } catch (error) {
    return { ...content(error instanceof Error ? error.message : String(error)), isError: true }
  }
}

async function janitorResult(raw: unknown) {
  try {
    return content(JSON.stringify(await executeJanitorTool(raw)))
  } catch (error) {
    return { ...content(error instanceof Error ? error.message : String(error)), isError: true }
  }
}

async function verifyResult(raw: unknown, context: ManagedSubagentToolContext) {
  const snapshot = { ...context, parent: { ...context.parent } }
  try {
    const result = await executeVerifyTool(raw, snapshot)
    return result.ok === false ? { ...content(JSON.stringify(result)), isError: true } : content(JSON.stringify(result))
  } catch (error) {
    return { ...content(error instanceof Error ? error.message : String(error)), isError: true }
  }
}

async function serverResourcesResult(name: "status" | "slot", raw: unknown, context: ManagedSubagentToolContext) {
  const snapshot = { ...context, parent: { ...context.parent } }
  try {
    const result = name === "status" ? await executeServerStatusTool(snapshot) : await executeHeavySlotTool(raw, snapshot)
    return result.ok === false ? { ...content(JSON.stringify(result)), isError: true } : content(JSON.stringify(result))
  } catch (error) {
    return { ...content(error instanceof Error ? error.message : String(error)), isError: true }
  }
}

async function privateTaskResult(raw: unknown, context: ManagedSubagentToolContext) {
  const snapshot = { ...context, parent: { ...context.parent } }
  try { return content(JSON.stringify(await executePrivateTaskTool(raw, snapshot))) }
  catch { return { ...content("Private file task unavailable or rejected; no private content returned"), isError: true } }
}

/**
 * The tool's description with its required arguments named. An ACP agent checks a call against the schema before
 * it reaches Gora and, for arguments it cannot parse, answers "Invalid args ... must have required property": the
 * model sees only the definition it was given, so the definition says that an empty call is rejected.
 */
export function describeWithRequiredArguments(description: string, schema: unknown): string {
  const shape = (schema as { shape?: Record<string, { isOptional?: () => boolean }> } | null)?.shape
  if (!shape || typeof shape !== "object") return description
  const required = Object.entries(shape).filter(([, field]) => typeof field?.isOptional === "function" && !field.isOptional()).map(([key]) => key)
  // i18n-ignore: instructions for the model
  return required.length ? `${description} Required arguments: ${required.join(", ")}; a call without them is rejected.` : description
}

/** The `verify` description for compact (OpenAI-compatible) engines: the full one is several KB of prompt on every turn. */
export const VERIFY_COMPACT_DESCRIPTION = "Run the project's checks through a cache: a check unchanged since its last PASS is not re-run, you get the old result and log. Use it instead of running tests or builds yourself. checks: ids from .gora/checks.yaml; affected: true: all checks, re-run only if the diff touches them; command: an ad-hoc shell command; action: run, status, suggest, invalidate; force: true re-runs."

export function verifyDescriptionFor(provider: string): string {
  return describeWithRequiredArguments(isOpenAICompatibleProviderId(provider) ? VERIFY_COMPACT_DESCRIPTION : verifyToolDefinition.description, verifyToolDefinition.schema)
}

/** Plain AI SDK tools; the caller includes them in its existing acpTools map. */
export function createManagedAcpTools(context: ManagedSubagentToolContext) {
  const capabilities = Object.fromEntries(Object.entries(runtimeCapabilityToolDefinitions).map(([name, definition]) => [name, aiTool({
    description: describeWithRequiredArguments(definition.description, definition.schema),
    inputSchema: definition.schema,
    execute: input => capabilityResult(name as RuntimeCapabilityToolName, input, context),
  })]))
  const preview = Object.fromEntries(previewToolNamesFor(context.provider, context.noPreview).map((name) => [name, aiTool({
    description: describeWithRequiredArguments(previewToolDefinitions[name].description, previewToolDefinitions[name].schema),
    inputSchema: previewToolDefinitions[name].schema,
    execute: input => previewResult(name, input, context),
  })]))
  const mobile = Object.fromEntries(mobileToolNamesFor(context.provider, context.noPreview, context.parent.chatId).map((name) => [name, aiTool({
    description: describeWithRequiredArguments(mobileToolDefinitions[name].description, mobileToolDefinitions[name].schema),
    inputSchema: mobileToolDefinitions[name].schema,
    execute: input => mobileResult(name, input, context),
  })]))
  return {
    ...capabilities,
    ...preview,
    ...mobile,
    ...serviceJobAcpTools(context.parent),
    ...(context.noPreview ? {} : { [AGENT_PROCESSES_TOOL_NAME]: aiTool({
      description: describeWithRequiredArguments(agentProcessesToolDefinition.description, agentProcessesToolDefinition.schema),
      inputSchema: agentProcessesToolDefinition.schema,
      execute: input => agentProcessesResult(input, context),
    }) }),
    ...(isCleanerChat(context.parent.chatId) ? { [JANITOR_TOOL_NAME]: aiTool({
      description: describeWithRequiredArguments(janitorToolDefinition.description, janitorToolDefinition.schema),
      inputSchema: janitorToolDefinition.schema,
      execute: input => janitorResult(input),
    }) } : {}),
    [SERVER_STATUS_TOOL_NAME]: aiTool({
      description: describeWithRequiredArguments(serverStatusToolDefinition.description, serverStatusToolDefinition.schema),
      inputSchema: serverStatusToolDefinition.schema,
      execute: input => serverResourcesResult("status", input, context),
    }),
    [HEAVY_SLOT_TOOL_NAME]: aiTool({
      description: describeWithRequiredArguments(heavySlotToolDefinition.description, heavySlotToolDefinition.schema),
      inputSchema: heavySlotToolDefinition.schema,
      execute: input => serverResourcesResult("slot", input, context),
    }),
    [VERIFY_TOOL_NAME]: aiTool({
      description: verifyDescriptionFor(context.provider),
      inputSchema: verifyToolDefinition.schema,
      execute: input => verifyResult(input, context),
    }),
    private_file_task: aiTool({
      description: describeWithRequiredArguments(privateTaskToolDefinition.description, privateTaskToolDefinition.schema),
      inputSchema: privateTaskToolDefinition.schema,
      execute: input => privateTaskResult(input, context),
    }),
    [TASK_TOOL_NAME]: createTaskMcpTool((input) => spawn(input, context), isHubTurn(context)),
    [SUBAGENT_CATALOG_TOOL_NAME]: aiTool({
      description: CATALOG_DESCRIPTION,
      inputSchema: catalogSchema,
      execute: (input) => catalogResult(input, context),
    }),
    [SUBAGENT_RECOMMEND_TOOL_NAME]: aiTool({
      description: describeWithRequiredArguments(RECOMMEND_DESCRIPTION, recommendSchema),
      inputSchema: recommendSchema,
      execute: (input) => recommendResult(input, context),
    }),
    [SUBAGENT_STATUS_TOOL_NAME]: aiTool({
      description: STATUS_DESCRIPTION,
      inputSchema: statusSchema,
      execute: (input) => statusResult(input, context),
    }),
    [SUBAGENT_STOP_TOOL_NAME]: aiTool({
      description: describeWithRequiredArguments(STOP_DESCRIPTION, stopSchema),
      inputSchema: stopSchema,
      execute: (input) => stopResult(input, context),
    }),
    [SUBAGENT_SEND_TOOL_NAME]: aiTool({
      description: describeWithRequiredArguments(SEND_DESCRIPTION, sendSchema),
      inputSchema: sendSchema,
      execute: (input) => sendResult(input, context),
    }),
  }
}

const providerContexts = new WeakMap<ACPProvider, ManagedSubagentToolContext>()
const providerInitializationOwners = new WeakMap<ACPProvider, symbol>()

/**
 * Bind the ACP proxy before streamText's deferred work. In installed 0.3.3,
 * acpTools registers execute by global name; initSession extracts those
 * functions synchronously before its first await, and ToolProxy then retains
 * them per provider. Keep that chain adjacent. The stable per-provider context
 * also updates the first proxy closure when a subsequent turn resumes it.
 */
export async function prepareManagedAcpTools(
  provider: ACPProvider,
  context: ManagedSubagentToolContext,
  extraTools: Record<string, any> = {},
  wireModelId?: string,
) {
  if (context.signal?.aborted) throw new Error("Subagent parent cancelled")
  let bound = providerContexts.get(provider)
  if (!bound) {
    bound = { ...context, parent: { ...context.parent } }
    providerContexts.set(provider, bound)
  } else {
    Object.assign(bound, context, {
      parent: { ...context.parent }, model: context.model,
      mode: context.mode, signal: context.signal,
    })
  }
  // Some ACP engines have an explicit wire encoding. Keep it separate from
  // context.model, which is the opaque provider selection used for children.
  provider.languageModel(wireModelId)
  const initializationOwner = Symbol("managed-acp-initialization")
  providerInitializationOwners.set(provider, initializationOwner)
  const tools = acpTools({ ...extraTools, ...createManagedAcpTools(bound) })
  const initialization = provider.initSession(tools)
  if (context.signal) {
    const signal = context.signal
    const cleanup = () => {
      if (providerInitializationOwners.get(provider) !== initializationOwner) return
      try { provider.cleanup() } catch { /* Preserve cancellation. */ }
    }
    let onAbort!: () => void
    try {
      await new Promise<void>((resolve, reject) => {
        onAbort = () => { cleanup(); reject(new Error("Subagent parent cancelled")) }
        signal.addEventListener("abort", onAbort, { once: true })
        initialization.then(() => {
          // Initialization may have crossed an asynchronous process boundary
          // when cancellation arrived; clean any late-created resources too.
          if (signal.aborted) cleanup()
          resolve()
        }, reject)
        if (signal.aborted) onAbort()
      })
    } finally {
      signal.removeEventListener("abort", onAbort)
    }
  } else {
    await initialization
  }
  if (context.signal?.aborted) throw new Error("Subagent parent cancelled")
  return tools
}

/**
 * Claude Code runs the tool calls of one message side by side only when the
 * tools count as concurrency-safe, which for an MCP tool means `readOnlyHint`;
 * any other MCP tool takes its turn, so N Task calls of one message would run
 * as N children one after another. Task, the catalog and the status/stop
 * tools carry the hint for that scheduling only: Task still goes through the
 * permission callback like any tool, and the number of live children is
 * bounded per parent (MAX_CHILDREN_PER_PARENT) and on the server
 * (MAX_CHILDREN_GLOBAL). Checked against the SDK's own code: an MCP tool's
 * `readOnlyHint` feeds only isReadOnly()/isConcurrencySafe(), while its
 * checkPermissions() stays "passthrough" (the permission callback decides) and
 * Gora's plan-mode rules (engines/claude/approvals.ts) go by tool name.
 */
export const CONCURRENT_TOOL_EXTRAS = { annotations: { readOnlyHint: true } } as const

/** Task as this turn describes it: with the MCP servers only a Claude Code helper has, when there are such. */
function taskDescriptionFor(description: string, helperServers: readonly string[] | undefined): string {
  if (!helperServers?.length) return description
  // i18n-ignore: instructions for the model
  return `${description}\n\nThe owner's MCP servers ${helperServers.join(", ")} are not among your own tools: a Claude Code helper (provider claude-code) has them. Give it the work that needs one, however small.`
}

/** Namespaced SDK MCP tool with the same validated handler as ACP/Codex. */
export async function createManagedClaudeMcpServer(context: ManagedSubagentToolContext) {
  const { createSdkMcpServer, tool } = await import("@anthropic-ai/claude-agent-sdk")
  const hub = isHubTurn(context)
  return createSdkMcpServer({
    name: MANAGED_SUBAGENT_MCP_SERVER_NAME,
    version: "1.0.0",
    tools: [
      tool("private_file_task", describeWithRequiredArguments(privateTaskToolDefinition.description, privateTaskToolDefinition.schema), privateTaskToolDefinition.schema.shape,
        input => privateTaskResult(input, context)),
      ...Object.entries(runtimeCapabilityToolDefinitions).map(([name, definition]) =>
        tool(name, describeWithRequiredArguments(definition.description, definition.schema), definition.schema.shape,
          input => capabilityResult(name as RuntimeCapabilityToolName, input, context))),
      ...previewToolNamesFor(context.provider, context.noPreview).map((name) =>
        tool(name, describeWithRequiredArguments(previewToolDefinitions[name].description, previewToolDefinitions[name].schema), previewToolDefinitions[name].schema.shape,
          input => previewResult(name, input, context))),
      ...mobileToolNamesFor(context.provider, context.noPreview, context.parent.chatId).map((name) =>
        tool(name, describeWithRequiredArguments(mobileToolDefinitions[name].description, mobileToolDefinitions[name].schema), mobileToolDefinitions[name].schema.shape,
          input => mobileResult(name, input, context))),
      ...(serviceJobMcpTools(tool, context.parent) as any[]),
      ...(context.noPreview ? [] : [tool(AGENT_PROCESSES_TOOL_NAME, describeWithRequiredArguments(agentProcessesToolDefinition.description, agentProcessesToolDefinition.schema), agentProcessesToolDefinition.schema.shape,
        input => agentProcessesResult(input, context))]),
      ...(isCleanerChat(context.parent.chatId) ? [tool(JANITOR_TOOL_NAME, describeWithRequiredArguments(janitorToolDefinition.description, janitorToolDefinition.schema), janitorToolDefinition.schema.shape,
        input => janitorResult(input))] : []),
      tool(SERVER_STATUS_TOOL_NAME, describeWithRequiredArguments(serverStatusToolDefinition.description, serverStatusToolDefinition.schema), serverStatusToolDefinition.schema.shape,
        input => serverResourcesResult("status", input, context)),
      tool(HEAVY_SLOT_TOOL_NAME, describeWithRequiredArguments(heavySlotToolDefinition.description, heavySlotToolDefinition.schema), heavySlotToolDefinition.schema.shape,
        input => serverResourcesResult("slot", input, context)),
      tool(VERIFY_TOOL_NAME, verifyDescriptionFor(context.provider), verifyToolDefinition.schema.shape,
        input => verifyResult(input, context)),
      tool(TASK_TOOL_NAME, taskDescriptionFor(hub ? HUB_TASK_TOOL_DESCRIPTION : TASK_TOOL_DESCRIPTION, context.helperServers), hub ? hubTaskToolInputShape : taskToolInputShape,
        (input) => executeTaskMcpTool(input, (task) => spawn(task, context)), CONCURRENT_TOOL_EXTRAS),
      tool(SUBAGENT_CATALOG_TOOL_NAME, CATALOG_DESCRIPTION, catalogShape,
        (input) => catalogResult(input, context), CONCURRENT_TOOL_EXTRAS),
      tool(SUBAGENT_RECOMMEND_TOOL_NAME, describeWithRequiredArguments(RECOMMEND_DESCRIPTION, recommendSchema), recommendShape,
        (input) => recommendResult(input, context), CONCURRENT_TOOL_EXTRAS),
      tool(SUBAGENT_STATUS_TOOL_NAME, STATUS_DESCRIPTION, statusShape,
        (input) => statusResult(input, context), CONCURRENT_TOOL_EXTRAS),
      tool(SUBAGENT_STOP_TOOL_NAME, describeWithRequiredArguments(STOP_DESCRIPTION, stopSchema), stopShape,
        (input) => stopResult(input, context), CONCURRENT_TOOL_EXTRAS),
      tool(SUBAGENT_SEND_TOOL_NAME, describeWithRequiredArguments(SEND_DESCRIPTION, sendSchema), sendShape,
        (input) => sendResult(input, context), CONCURRENT_TOOL_EXTRAS),
    ],
  })
}
