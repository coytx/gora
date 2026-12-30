/**
 * One engine pipeline for every chat turn.
 *
 * `startEngineRun(adapter, input)` owns what used to be copied into each
 * engine router: the shared input schema, admission (database open, lease not
 * fenced, dedupe by `clientMessageId` before any provider lookup, chat scope,
 * document-chat validation, lock-screen rule), the request hash, the persisted
 * user message, RunRegistry acceptance, the hub context, transcript access,
 * assistant-message persistence (with the workspace-turn event, the rollback
 * checkpoint and the hub post-turn for every engine) and the owner-signal
 * cancel. An engine is a thin `EngineAdapter`: it prepares what must be known
 * before acceptance (availability, secrets, model) and streams the turn.
 *
 * Subagent children (`startChildRun`) share the identity/admission half and
 * record their lineage (`parentRunId`); they persist no transcript.
 */
import { captureInText, capturedPart as secretCapturedPart } from "../secrets/safety-net"
import { TRPCError } from "@trpc/server"
import { eq } from "drizzle-orm"
import { createHash, randomUUID } from "node:crypto"
import { isAbsolute, join } from "node:path"
import { z } from "zod"
import { deviceContextSchema } from "../../../shared/device-context"
import { documentContextSchema } from "../../../shared/document-context"
import { REASONING_LEVELS } from "../../../shared/model-config"
import { legacySubagentSnapshotSchema } from "../../../shared/subagent-selection"
import { getRuntime } from "../../runtime"
import type { UIMessageChunk } from "../claude/types"
import { isDemoMode, runDemoEngineTurn } from "../demo"
import { chats, contentSpaces, getDatabase, getSqlite, isDatabaseOpen, projects, subChats } from "../db"
import { createRollbackStash } from "../git/stash"
import { documentTurnPrompt, isDocumentChat } from "../life/document-chat"
import { planHubSessionRotation, type HubSessionRotation } from "../life/hub-session-rotation"
import { handoffSpillFor, olderHistoryPointer } from "../engines/handoff"
import { extractAssistantText, prepareHubContext, prepareHubContextAsync, runHubPostTurn } from "../life/hub-turn"
import { isLockedTurn, LOCKED_UNSUPPORTED_MESSAGE } from "../life/locked-turn"
import { isHubChat } from "../life/mcp-server"
import { fileAttachmentSchema, materializeAttachments, type FileAttachment } from "../chat-files/attachments"
import { getChatFiles } from "../chat-files"
import { chatFileLinksEnabled } from "../chat-files/links-flag"
import { rewriteMessagePaths, type PathLinkDeps } from "../chat-files/path-links"
import { getAssetStore } from "../assets/service"
import { createLogger, type Logger } from "../log"
import { getProviderCredentialService } from "../provider-credentials"
import { isLessonSubChat } from "../voice/english-lesson"
import { publishPersistedWorkspaceTurn, resolveWorkspaceEngineContext } from "../workspace-intelligence/engine-runtime"
import { transcripts, transcriptsSync } from "../transcripts/store"
import { pendingServiceJobContext } from "../service-jobs"
import { pendingStudioContext } from "../agent-toolsets/context"
import { appendServiceJobContext } from "../../../shared/service-jobs"
import { insertInterruptedAnswer, markInterrupted, loadAnswerFromRunEvents } from "./interrupted-turn"
import { andThen } from "./event-log"
import type { WorkspaceTurnEngine } from "../workspace-intelligence/turn-events"
import {
  getRunRegistry,
  hashRunRequest,
  SubChatBusyError,
  type RunEngineContext,
  type RunOutcome,
  type RunTarget,
  type RunUserMessage,
  type StartRunResult,
} from "./registry"
import { tm } from "../i18n"
import { inContext } from "../../../shared/chat-context"
import { clearHistoryNote, readHistoryNote } from "../chat-history/note"
import { getCustomAcpAgent } from "../custom-acp-agents"
import { storedImageDigest } from "../chat-images"
import { agentOriginSchema } from "../../../shared/agent-origin"
import { recordSubChatTurnEngine, recordTaskTurnEngine, resolveChatRunTarget } from "./targets"
import { prepareMentionedPrompt } from "../mentions"
import { stampDeviceActionParts } from "../device/device-action-wire"

const log = createLogger("engine")

// ── Shared input ────────────────────────────────────────────────────────────

export const imageAttachmentSchema = z.object({
  base64Data: z.string(),
  mediaType: z.string(),
  filename: z.string().optional(),
})
export type ImageAttachment = z.infer<typeof imageAttachmentSchema>

/** What every engine's turn shares; adapters extend it with their own fields. */
export const reasoningSelectionSchema = z.object({
  level: z.enum(REASONING_LEVELS).nullable(),
  ultra: z.boolean().default(false),
})

export const engineTurnInputSchema = z.object({
  subChatId: z.string(),
  chatId: z.string(),
  /** The transport's per-turn id: preferred `runs.id`, and the dedupe key when the caller names none. */
  runId: z.string().optional(),
  prompt: z.string(),
  documentContext: documentContextSchema.optional(),
  /** Phone location/time for this turn (hub only; never stored in memory). */
  deviceContext: deviceContextSchema.optional(),
  /** Fallback metadata for managed subagents: validated and kept with the accepted input, never part of the request identity. */
  legacySubagentSelection: legacySubagentSnapshotSchema.optional(),
  cwd: z.string().optional(),
  projectPath: z.string().optional(),
  mode: z.enum(["plan", "agent"]).default("agent"),
  sessionId: z.string().optional(),
  forceNewSession: z.boolean().optional(),
  model: z.string().optional(),
  images: z.array(imageAttachmentSchema).optional(),
  /** Documents attached in the composer (assets); copied into the worktree before the turn. */
  files: z.array(fileAttachmentSchema).max(10).optional(),
  /**
   * The chat's reasoning level and «Ультракод» (composer / Settings → Модели).
   * Absent or level null = the provider's own default. Each engine maps it to
   * its real option: Claude `effort`, Kimi's ACP `thinking`, a local template's
   * enable_thinking; Codex already has it in the exact model id.
   */
  reasoning: reasoningSelectionSchema.optional(),
  /**
   * Set when Gora or another agent, not the owner, wrote the prompt (a task's report to the main chat,
   * a correction sent to a task, a scheduled wake-up). Stored on the user message's metadata so the chat
   * can show it as one compact row; the model sees the prompt unchanged and it is never part of the request identity.
   */
  origin: agentOriginSchema.optional(),
})
export type EngineTurnInput = z.infer<typeof engineTurnInputSchema>

// ── Adapter contract ────────────────────────────────────────────────────────

export interface EngineScope {
  chat: typeof chats.$inferSelect
  /** Only the identity columns: the full row carries the whole message history (tens of MB on long chats). */
  sub: Pick<typeof subChats.$inferSelect, "id" | "chatId">
  hub: boolean
  document: boolean
  /** A direct chat with a system agent (`chats.kind = "agent"`): a plain chat with the agent's persona, none of the project-only guides, none of the Home chat's life tools. */
  agent: boolean
  cwd: string
  target: RunTarget
}

export interface PrepareContext {
  scope: EngineScope
  documentPrompt: string | null
}

export interface HubTurnContext {
  systemPrompt: string
  mode?: { id: string; name: string; systemPrompt?: string | null } | null
  /** Home only: the last exchanges for a session that was started over, when the engine puts them in the message. */
  carryOver?: string | null
  /** The parts the system prompt was built from (Claude and ACP engines send what changed with the turn). */
  digest?: { habitsDue?: Array<{ name: string }>; diaryStreak?: number; followUpsDue?: Array<{ name: string }> } | null
  evoBlock?: string | null
  graphHints?: string | null
}

/** How long a turn keeps the parsed transcript for its engine's start-up reads. */
const TRANSCRIPT_MEMO_MS = 30_000

export interface TranscriptView {
  /** Every persisted message, ending with this turn's user message. */
  messages: any[]
  /** The messages this turn builds on (without this turn's user message). */
  history: any[]
  revision: number
  sessionId: string | null
  /** Told to a fresh session when the owner removed messages from the chat (chat-history/note.ts); null otherwise. */
  historyNote: string | null
}

export interface AssistantMessage {
  id: string
  role: "assistant"
  parts: any[]
  metadata?: Record<string, unknown>
}

export interface SaveAssistantOptions {
  /** `sub_chats.session_id`: a string sets it, null clears it, undefined leaves it. */
  sessionId?: string | null
  /** The provider finished the answer (not failed, not aborted): publishes the workspace turn and runs the hub post-turn. */
  successful: boolean
  aborted?: boolean
  /** Rollback checkpoint id (Claude `sdkMessageUuid` with history enabled). */
  checkpoint?: string | null
}

export interface SaveAssistantResult {
  persisted: boolean
  /** The database closed before the message could be saved. */
  interrupted: boolean
}

export interface EngineTurn<I extends EngineTurnInput = EngineTurnInput, P = unknown> {
  input: I
  prepared: P
  run: RunEngineContext
  scope: EngineScope
  provider: string
  /** Validated document-chat system prompt; null outside document chats. */
  documentPrompt: string | null
  /** Hub system prompt for hub chats (never for document chats); null elsewhere. */
  hub: HubTurnContext | null
  /** This run took the sub-chat over from a still-running turn of the same engine family. */
  supersedesActiveRun: boolean
  log: Logger
  transcript(): TranscriptView
  /** Advisory workspace context (orchestrator guide, memory); empty when unavailable. Cached per turn. */
  workspaceContext(): Promise<string>
  /** Throws once the profile, the credentials or the chat scope changed since acceptance. */
  requireScope(): void
  /** `requireScope` plus abort and authority checks (for per-chunk / per-tool guards). */
  requireActive(): void
  saveAssistantMessage(message: AssistantMessage, options: SaveAssistantOptions): Promise<SaveAssistantResult>
}

export interface ChildRunInput {
  runId: string
  provider: string
  model?: string
  /** The Task's own reasoning level or `ultra`, checked against the model at admission (absent = its default). */
  effort?: string
  prompt: string
  cwd: string
  agentName?: string
  images?: ImageAttachment[]
  mode: "plan" | "agent"
  clientMessageId?: string
  requestHash?: string
  selection?: unknown
  legacySubagentSelection?: unknown
  requestedSelection?: Record<string, unknown>
  /** The Task call's idempotency key: how the chat row of a Task finds its run. */
  taskKey?: string
  /** Set when the run is a service job (src/main/lib/service-jobs): machine-written work of a chat, started without a parent turn. */
  serviceJob?: { kind: string; title: string }
}

export interface ChildLineage {
  subChatId: string
  chatId: string
  parentRunId?: string
}

/** What an adapter receives for a subagent child: prompt in, raw chunks out. */
export interface ChildTurn {
  input: ChildRunInput & { managedParent?: { runId: string; subChatId: string; chatId: string; serviceJob?: true } }
  signal: AbortSignal
  emit(chunk: UIMessageChunk): void
  /** The concrete model the engine says it runs (`runs.resolved_model`). */
  reportModel?(model: string): void
  log: Logger
}

export interface EngineAdapter<I extends EngineTurnInput = EngineTurnInput, P = unknown> {
  /** Stable adapter id for logs and tests. */
  id: string
  inputSchema: z.ZodType<I, z.ZodTypeDef, unknown>
  /** `runs.provider` of a turn. */
  providerOf(input: I): string
  /** Every provider id this adapter runs (supersede, cancel and shutdown filters). */
  ownsProvider(provider: string): boolean
  /** Coding engines run where the client says; chat-only engines in the chat's own folder. */
  cwdSource: "client" | "chat"
  /** Only engines that can be restricted to the lock-screen tools accept locked hub turns. */
  supportsLockedTurns: boolean
  /**
   * Home: whether this turn may start the agent's session over once it has grown too large
   * (life/hub-session-rotation), and where the fresh session reads the last exchanges. Absent or
   * null: the turn resumes as ever.
   */
  hubRotation?(input: I): "system-prompt" | "message" | null
  /** Engine label of the published workspace turn; null when the engine never publishes one. */
  workspaceEngine: WorkspaceTurnEngine | null | ((input: I) => WorkspaceTurnEngine | null)
  /** Before acceptance: availability, secrets, model resolution. A throw persists nothing. */
  prepare(input: I, context: PrepareContext): Promise<P>
  /** The model recorded on the user message (defaults to the requested one). */
  acceptedModel?(input: I, prepared: P): string | undefined
  run(turn: EngineTurn<I, P>): Promise<RunOutcome>
  runChild?(turn: ChildTurn): Promise<void>
  describeError?(error: unknown): string
}

export type EngineRunFn = (turn: EngineTurn<any, any>) => Promise<RunOutcome>

const testRunners = new Map<string, EngineRunFn>()

/** Tests replace the engine of one provider with a fake; `null` restores the adapter's own. */
export function setEngineRunForTests(provider: string, run: EngineRunFn | null): void {
  if (run) testRunners.set(provider, run)
  else testRunners.delete(provider)
}

// ── Admission ───────────────────────────────────────────────────────────────

// Closing admission is synchronous and connection-bound: pending credential or
// provider lookups must not resume a turn after shutdown or reopen a profile.
const stoppingDatabases = new WeakSet<ReturnType<typeof getSqlite>>()

function admissionUnavailable() {
  return new TRPCError({ code: "PRECONDITION_FAILED", message: tm("srvMisc.runs.runtimeStopping") })
}

function requireAdmissionOpen(database: ReturnType<typeof getSqlite>) {
  if (stoppingDatabases.has(database) || !isDatabaseOpen()) throw admissionUnavailable()
}

/** Refuse every later `startEngineRun` on the current profile (runtime shutdown). */
export function sealEngineAdmission(): void {
  if (isDatabaseOpen()) stoppingDatabases.add(getSqlite())
}

export interface StartEngineRunOptions {
  /** Stable id of the user message (renderer UIMessage.id); the dedupe key with the sub-chat. */
  clientMessageId?: string
  /** Already validated document prompt (callers that validated before subscribing). */
  documentSystemPrompt?: string | null
  /** Run target override (the project orchestrator records `project-task`); defaults to the chat kind. */
  target?: RunTarget
  /** Owner abort: a headless caller that goes away cancels the run it started. */
  signal?: AbortSignal
  /** A system-started run: never supersedes an active run of the sub-chat (throws `SubChatBusyError`). */
  onlyIfIdle?: boolean
  /** The server moved this turn off what the client asked for (limit fallback, the chat's choice, Settings): stored on the user message so the chat shows it live and after a reload. */
  routeNote?: Record<string, unknown> | null
}

function resolveScope(input: EngineTurnInput, adapter: EngineAdapter<any, any>): EngineScope {
  const db = getDatabase()
  const sub = db.select({ id: subChats.id, chatId: subChats.chatId }).from(subChats).where(eq(subChats.id, input.subChatId)).get()
  const chat = db.select().from(chats).where(eq(chats.id, input.chatId)).get()
  if (!sub || sub.chatId !== input.chatId || !chat || chat.deletedAt || chat.archivedAt) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: tm("srvMisc.runs.chatUnavailable") })
  }
  const document = isDocumentChat(input.chatId)
  const hub = isHubChat(input.chatId)
  let cwd: string | undefined
  if (adapter.cwdSource === "client") cwd = input.cwd
  else {
    const project = db.select().from(projects).where(eq(projects.id, chat.projectId)).get()
    cwd = chat.worktreePath || (hub || document ? join(getRuntime().host.paths.userData, "documents-agent") : project?.path)
  }
  if (!cwd || !isAbsolute(cwd)) throw new TRPCError({ code: "PRECONDITION_FAILED", message: tm("srvMisc.runs.cwdUnavailable") })
  return { chat, sub, hub, document, agent: chat.kind === "agent", cwd, target: resolveChatRunTarget(input.chatId) }
}

function imageDigest(base64Data: string): string {
  return createHash("sha256").update(base64Data).digest("hex")
}

/** Text parts plus inlined file contents: the stored form of a prompt the renderer expanded. */
export function storedUserMessageText(message: unknown): string {
  const parts = (message as { parts?: unknown[] } | null)?.parts
  if (!Array.isArray(parts)) return ""
  const texts: string[] = []
  const files: string[] = []
  for (const part of parts as Array<Record<string, unknown>>) {
    if (part?.type === "text" && typeof part.text === "string") texts.push(part.text)
    else if (part?.type === "file-content") {
      const filePath = typeof part.filePath === "string" ? part.filePath : undefined
      const fileName = filePath?.split("/").pop() || filePath || "file"
      const content = typeof part.content === "string" ? part.content : ""
      files.push(`\n--- ${fileName} ---\n${content}`)
    }
  }
  return texts.join("\n") + files.join("")
}

function storedImageDigests(message: unknown): string[] {
  const parts = (message as { parts?: unknown[] } | null)?.parts
  if (!Array.isArray(parts)) return []
  const digests: string[] = []
  for (const part of parts as Array<Record<string, any>>) {
    if (part?.type === "data-image") {
      // An inline payload, or a picture already moved to the asset store (chat-images.ts).
      const digest = storedImageDigest(part.data)
      if (digest !== null) digests.push(digest)
    }
    else if (part?.type === "file" && typeof part.url === "string" && part.url.startsWith("data:")) {
      digests.push(imageDigest(part.url.slice(part.url.indexOf(",") + 1)))
    }
  }
  return digests.sort()
}

/**
 * The transcript's trailing user message is this turn when it carries the same
 * text (with inlined file contents), the same attachments and — once the stored
 * message names its engine — the same provider and model. A new attempt must
 * not reuse a bubble that would keep another engine's metadata or an older image.
 */
export function isResendOfStoredMessage(
  last: RunUserMessage,
  next: { text: string; imageDigests: string[]; provider: string; model: string | null },
): boolean {
  if (storedUserMessageText(last) !== next.text) return false
  const stored = storedImageDigests(last)
  const expected = [...next.imageDigests].sort()
  if (stored.length !== expected.length || stored.some((digest, index) => digest !== expected[index])) return false
  const metadata = last.metadata as { provider?: unknown; model?: unknown } | undefined
  if (metadata && typeof metadata.provider === "string") {
    const model = typeof metadata.model === "string" ? metadata.model : null
    return metadata.provider === next.provider && model === (next.model ?? null)
  }
  return true
}

/** The user message persisted for a turn: text first, then image data parts. */
export function buildUserMessage(
  id: string,
  input: Pick<EngineTurnInput, "prompt" | "images" | "files"> & { origin?: EngineTurnInput["origin"]; extraParts?: unknown[] },
  metadata: { provider: string; model?: string | null; route?: Record<string, unknown> | null },
): RunUserMessage {
  const parts: unknown[] = [{ type: "text", text: input.prompt }]
  for (const image of input.images ?? []) {
    parts.push({ type: "data-image", data: { base64Data: image.base64Data, mediaType: image.mediaType, filename: image.filename } })
  }
  for (const file of input.files ?? []) {
    parts.push({ type: "data-file", data: { assetId: file.assetId, filename: file.filename, mediaType: file.mediaType, size: file.size } })
  }
  // Owner-facing system parts (e.g. data-secret-captured); engines never receive them.
  for (const part of input.extraParts ?? []) parts.push(part)
  return {
    id,
    role: "user",
    parts,
    metadata: {
      provider: metadata.provider,
      ...(metadata.model !== undefined && metadata.model !== null ? { model: metadata.model } : {}),
      ...(input.origin ? { origin: input.origin } : {}),
      ...(metadata.route ? { route: metadata.route } : {}),
    },
  }
}

/** The chat's file delivery wired to the running process, for the final-text path rewrite. */
function pathLinkDeps(): PathLinkDeps {
  const files = getChatFiles()
  return {
    importFile: (chatId, path) => files.importFile(chatId, path),
    scratchDir: (chatId) => files.ensureScratchDir(chatId),
    locate: (chatId, path) => {
      const located = files.locate(chatId, path)
      return located.ok ? { ok: true, real: located.real } : { ok: false }
    },
  }
}

/** Absolute server paths in the assistant's final text become asset links (never fails the turn, bounded in time). */
async function withDeliverablePaths<M extends { parts?: unknown }>(chatId: string, message: M, turnLog: Logger): Promise<M> {
  // Off until the file cards ship in the clients (see chat-files/links-flag.ts).
  if (!chatFileLinksEnabled()) return message
  try {
    const timeout = new Promise<M>((resolve) => setTimeout(() => resolve(message), 20_000).unref?.())
    return await Promise.race([rewriteMessagePaths(chatId, message, pathLinkDeps()), timeout])
  } catch (error) {
    turnLog.warn("path rewrite failed:", error)
    return message
  }
}

async function prepareHubContextSafely(input: { chatId: string; userMessage: string; deviceContext?: EngineTurnInput["deviceContext"] }): Promise<HubTurnContext | null> {
  try {
    return await prepareHubContextAsync(input)
  } catch (error) {
    log.warn("hub memory context unavailable:", error)
    try {
      return prepareHubContext({ userMessage: input.userMessage, deviceContext: input.deviceContext })
    } catch (fallbackError) {
      log.warn("hub context unavailable:", fallbackError)
      return null
    }
  }
}

/** `pointerFor`: the sub-chat whose fresh session is also told where the earlier messages can be read. */
function rotateHubSessionSafely(history: () => any[], provider: string, pointerFor: string | null, turnLog: Logger): HubSessionRotation | null {
  try {
    const messages = history()
    const rotation = planHubSessionRotation({
      history: messages,
      provider,
      ...(pointerFor ? { older: (before) => olderHistoryPointer(messages, before as any[], handoffSpillFor(pointerFor)) } : {}),
    })
    if (rotation) {
      const size = rotation.tokens !== undefined ? `${Math.round(rotation.tokens / 1000)}k tokens` : `${Math.round(rotation.chars / 1000)}k characters`
      turnLog.info(`hub agent session ${rotation.sessionId.slice(-8)} holds ~${size}: starting a fresh one`)
    }
    return rotation
  } catch (error) {
    // Never fail a turn over an optimisation: the old session is resumed.
    turnLog.warn("hub session rotation unavailable:", error)
    return null
  }
}

// ── Start ───────────────────────────────────────────────────────────────────

/**
 * Accept a turn as a durable run. A retry with the same `clientMessageId` and
 * payload returns the existing run without executing again; a changed payload
 * under the same id is a CONFLICT. Nothing is persisted when preparation fails.
 */
export async function startEngineRun<I extends EngineTurnInput, P>(
  adapter: EngineAdapter<I, P>,
  rawInput: unknown,
  options: StartEngineRunOptions = {},
): Promise<StartRunResult> {
  options.signal?.throwIfAborted()
  const parsedInput = adapter.inputSchema.parse(rawInput)
  const provider = adapter.providerOf(parsedInput)
  if (!isDatabaseOpen()) throw admissionUnavailable()
  // Safety net: a raw key in the owner's text is stored in the vault and replaced by {{secret:NAME}}
  // before anything is hashed, persisted or sent to a model (secrets/safety-net.ts). Idempotent, so a
  // lost-ACK retry of the same raw text hashes identically.
  const secretNet = captureInText(parsedInput.prompt, { chatId: parsedInput.chatId })
  const input: I = secretNet.text === parsedInput.prompt ? parsedInput : { ...parsedInput, prompt: secretNet.text }
  const database = getSqlite()
  requireAdmissionOpen(database)
  const registry = getRunRegistry()
  if (registry.isFenced()) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: tm("srvMisc.runs.profileFenced") })
  }
  if (options.onlyIfIdle && registry.isActive(input.subChatId)) throw new SubChatBusyError(input.subChatId)

  const clientMessageId = options.clientMessageId ?? input.runId ?? randomUUID()
  const { images, ...inputWithoutImages } = input as EngineTurnInput
  // Image bytes never go into runs.input_json or the request hash — only their digests.
  const imageRefs = images?.map((image) => ({ mediaType: image.mediaType, filename: image.filename, sha256: imageDigest(image.base64Data) }))
  // Fallback metadata (legacySubagentSelection) stays in the accepted input,
  // outside the request identity: a lost-ACK retry must reattach to this run.
  const requestHash = hashRunRequest({
    chatId: input.chatId,
    subChatId: input.subChatId,
    provider,
    prompt: input.prompt,
    mode: input.mode,
    model: input.model ?? null,
    cwd: input.cwd ?? null,
    documentContext: input.documentContext ?? null,
    images: imageRefs?.map((ref) => ref.sha256) ?? [],
    ...(input.files?.length ? { files: input.files.map((file) => file.assetId) } : {}),
  })
  // Reattach an accepted invocation before consulting mutable credentials,
  // defaults or discovery. The registry performs the hash check too.
  const existing = registry.findByClientMessageId(input.subChatId, clientMessageId)
  if (existing) {
    if (existing.requestHash !== requestHash) {
      throw new TRPCError({ code: "CONFLICT", message: `Message ${clientMessageId} was already submitted with a different payload` })
    }
    return { runId: existing.id, status: existing.status, lastSeq: existing.lastSeq, deduplicated: true }
  }

  const profileRoot = getRuntime().host.paths.profileRoot
  const credentials = getProviderCredentialService()
  const revision = credentials.revision
  const scope = resolveScope(input, adapter)
  // The document context is validated against the chat's space before anything is persisted.
  const documentPrompt = options.documentSystemPrompt !== undefined
    ? options.documentSystemPrompt
    : documentTurnPrompt(input.chatId, input.subChatId, input.documentContext)
  if (isLockedTurn(input.deviceContext) && !(adapter.supportsLockedTurns && scope.hub && !scope.document)) {
    throw new Error(LOCKED_UNSUPPORTED_MESSAGE)
  }
  const requireScope = () => {
    if (!isDatabaseOpen()) throw admissionUnavailable()
    if (getSqlite() !== database || getRuntime().host.paths.profileRoot !== profileRoot ||
      getProviderCredentialService() !== credentials || credentials.revision !== revision) {
      throw new Error(tm("srvMisc.runs.profileChanged"))
    }
    const current = resolveScope(input, adapter)
    if (current.cwd !== scope.cwd || current.chat.kind !== scope.chat.kind) throw new Error(tm("srvMisc.runs.contextChanged"))
    if (scope.document) {
      const spaceId = input.documentContext?.spaceId
      if (!spaceId || current.chat.documentSpaceId !== scope.chat.documentSpaceId || current.chat.documentSpaceId !== spaceId) {
        throw new Error(tm("srvMisc.runs.documentChatChanged"))
      }
      const space = getDatabase().select({ deletedAt: contentSpaces.deletedAt }).from(contentSpaces).where(eq(contentSpaces.id, spaceId)).get()
      if (!space || space.deletedAt) throw new Error(tm("srvMisc.runs.documentSpaceGone"))
    }
  }

  // Demo mode: no availability, secret or model checks (they spawn provider
  // CLIs and read the machine's logins); the canned engine needs none.
  const demo = isDemoMode()
  const prepared = demo ? ({} as P) : await adapter.prepare(input, { scope, documentPrompt })
  options.signal?.throwIfAborted()
  requireAdmissionOpen(database)
  requireScope()

  const acceptedModel = demo ? input.model : adapter.acceptedModel ? adapter.acceptedModel(input, prepared) : input.model
  // Attached documents: copied next to the code, named in the prompt (every engine reads files).
  const attachments = input.files?.length
    ? await materializeAttachments({ cwd: scope.cwd || getChatFiles().ensureScratchDir(input.chatId), files: input.files, store: getAssetStore() })
    : null
  options.signal?.throwIfAborted()
  const turnInput: I = attachments?.lines.length
    ? { ...input, prompt: `${input.prompt}${input.prompt ? "\n\n" : ""}${attachments.lines.join("\n")}` }
    : input
  const capturedPart = secretCapturedPart(secretNet.captured)
  const userMessage = buildUserMessage(
    clientMessageId,
    capturedPart ? { ...turnInput, extraParts: [capturedPart] } : turnInput,
    { provider, model: acceptedModel, route: options.routeNote ?? null },
  )
  // Service jobs that ended since the main agent last ran: told to the model with this turn (never stored as the owner's words).
  const serviceContext = scope.hub || scope.document ? null : pendingServiceJobContext(input.chatId)
  // Студия results, requests and refusals of this chat's agent (the main chat too): told with this turn, never stored as the owner's words.
  const studioContext = pendingStudioContext(input.chatId)
  const jobContext = serviceContext && studioContext
    ? {
        text: `${serviceContext.text}\n\n${studioContext.text}`,
        commit: () => { serviceContext.commit(); studioContext.commit() },
        release: () => { serviceContext.release(); studioContext.release() },
      }
    : serviceContext ?? studioContext
  const active = registry.activeForSubChat(input.subChatId)
  const supersedesActiveRun = !!active && adapter.ownsProvider(active.provider)
  const target = options.target ?? scope.target
  const answer: TurnAnswerState = { userMessageId: null, saved: false, closed: false }
  const started = registry.start({
    clientMessageId,
    runId: input.runId,
    subChatId: input.subChatId,
    chatId: input.chatId,
    target,
    provider,
    ...(options.onlyIfIdle ? { onlyIfIdle: true } : {}),
    input: { ...inputWithoutImages, prompt: turnInput.prompt, cwd: scope.cwd, ...(imageRefs && { images: imageRefs }) },
    requestHash,
    userMessage,
    isResendOf: (last) => isResendOfStoredMessage(last, {
      text: turnInput.prompt, imageDigests: imageRefs?.map((ref) => ref.sha256) ?? [], provider, model: acceptedModel ?? null,
    }),
    engine: (run) => executeTurn(adapter, {
      input: turnInput, prepared, run, scope, provider, documentPrompt, supersedesActiveRun, supersededRunId: active?.id ?? null, answer, database, requireScope, demo,
      serviceJobContext: jobContext?.text ?? null,
      serviceJobClaim: jobContext,
    }),
    engineLabel: engineLabelOf(provider),
    // The engine produced no event at all in time: the error stays in the transcript, answering the
    // owner's message from this engine, so a reload shows it and the chat keeps this engine selected.
    onFirstOutputTimeout: (message) => {
      if (answer.saved || answer.closed) return
      answer.closed = true
      if (!isDatabaseOpen() || getSqlite() !== database) return
      insertInterruptedAnswer(database, {
        subChatId: input.subChatId,
        userMessageId: answer.userMessageId,
        message: {
          id: randomUUID(),
          role: "assistant",
          parts: [{ type: "text", text: message }],
          metadata: { provider, ...(acceptedModel ? { model: acceptedModel } : {}), resultSubtype: "error", runError: "no-first-output" },
        },
      })
    },
    // The turn failed (an engine error, a provider limit) and nothing of an answer was saved: the error is the answer.
    onFailed: (errorText) => {
      if (answer.saved || answer.closed) return
      answer.closed = true
      if (!isDatabaseOpen() || getSqlite() !== database) return
      insertInterruptedAnswer(database, {
        subChatId: input.subChatId,
        userMessageId: answer.userMessageId,
        message: {
          id: randomUUID(),
          role: "assistant",
          parts: [{ type: "text", text: errorText }],
          // No `provider`: the error is Gora's note about the turn, not an answer of that engine (handoff, session resume and
          // "who answered last" read the provider and must not count it); `failedProvider` keeps who failed.
          metadata: { failedProvider: provider, ...(acceptedModel ? { model: acceptedModel } : {}), resultSubtype: "error", runError: "failed" },
        },
      })
    },
    // The engine never returned after an abort: keep what it streamed.
    salvage: () => {
      if (answer.saved || answer.closed) return
      answer.closed = true
      if (!isDatabaseOpen() || getSqlite() !== database) return
      const runId = registry.findByClientMessageId(input.subChatId, clientMessageId)?.id
      if (!runId) return
      return andThen(loadAnswerFromRunEvents(database, runId), (rebuilt) => {
        if (!rebuilt || !isDatabaseOpen() || getSqlite() !== database) return
        insertInterruptedAnswer(database, { subChatId: input.subChatId, userMessageId: answer.userMessageId, message: markInterrupted(rebuilt) })
      })
    },
  })
  // A resend that reattached to an accepted run never carries the lines
  if (started.deduplicated) jobContext?.release()
  if (!started.deduplicated) {
    const turnEngine = { chatId: input.chatId, subChatId: input.subChatId, provider, model: input.model }
    if (target === "project-task") recordTaskTurnEngine(turnEngine)
    else recordSubChatTurnEngine(turnEngine)
  }
  if (options.signal) {
    const signal = options.signal
    const onAbort = () => registry.cancel(started.runId, "Owner unsubscribed")
    signal.addEventListener("abort", onAbort, { once: true })
    if (signal.aborted) onAbort()
    void registry.whenFinished(started.runId).then(() => signal.removeEventListener("abort", onAbort))
  }
  return started
}

/** The owner's name of an engine for messages: a custom agent's label; null for the rest (the registry names them). */
function engineLabelOf(provider: string): string | undefined {
  try { return getCustomAcpAgent(provider)?.label } catch { return undefined }
}

// ── Execution ───────────────────────────────────────────────────────────────

/** What became of a turn's answer in the transcript (shared by the engine's save and the registry's salvage). */
interface TurnAnswerState {
  /** The user message this turn answers. */
  userMessageId: string | null
  saved: boolean
  /** The registry closed the run without the engine: a late save is refused. */
  closed: boolean
}

interface TurnContext<I extends EngineTurnInput, P> {
  input: I
  prepared: P
  run: RunEngineContext
  scope: EngineScope
  provider: string
  documentPrompt: string | null
  supersedesActiveRun: boolean
  /** The run this one interrupted (any engine); null when the sub-chat was idle. */
  supersededRunId: string | null
  answer: TurnAnswerState
  database: ReturnType<typeof getSqlite>
  requireScope(): void
  /** Accepted in demo mode: the canned engine runs, never the adapter. */
  demo: boolean
  /** What the model is told besides the owner's words (ended service jobs); not part of the stored message. */
  serviceJobContext: string | null
  /** Claim on those lines: told for good when the turn completes, handed back when it fails or is cancelled. */
  serviceJobClaim: { commit(): void; release(): void } | null
}

async function executeTurn<I extends EngineTurnInput, P>(adapter: EngineAdapter<I, P>, context: TurnContext<I, P>): Promise<RunOutcome> {
  let outcome: RunOutcome | null = null
  try {
    outcome = await runTurn(adapter, context)
    return outcome
  } finally {
    // The model got the lines for sure only from a turn that completed; any other end leaves them for the next turn
    if (outcome?.status === "completed") context.serviceJobClaim?.commit()
    else context.serviceJobClaim?.release()
  }
}

async function runTurn<I extends EngineTurnInput, P>(adapter: EngineAdapter<I, P>, context: TurnContext<I, P>): Promise<RunOutcome> {
  const { run, scope, provider } = context
  // The transcript keeps the owner's text with its mention tokens; the model gets them read (mentions.ts), whatever the engine.
  const modelPrompt = prepareMentionedPrompt(context.input.prompt, { adapterId: adapter.id, chatId: context.input.chatId, chatKind: scope.chat.kind, subChatId: context.input.subChatId })
  const input = modelPrompt === context.input.prompt ? context.input : { ...context.input, prompt: modelPrompt }
  const turnLog = createLogger(`${adapter.id}:${run.runId.slice(-8)}`)
  context.answer.userMessageId = run.userMessage?.id ?? null
  // A new message interrupts the running turn. That turn settles first — it
  // saves its partial answer and frees its provider session — so this one
  // builds on it. Bounded: the registry closes a run that ignores its abort.
  if (context.supersededRunId) {
    await getRunRegistry().whenFinished(context.supersededRunId).catch(() => undefined)
    if (run.signal.aborted) return { status: "cancelled" }
  }
  const hub = scope.hub && !scope.document
    ? await prepareHubContextSafely({ chatId: input.chatId, userMessage: input.prompt, deviceContext: input.deviceContext })
    : null
  let workspaceContext: Promise<string> | null = null
  // The transcript is parsed once per turn (a row can be tens of megabytes); a save of this turn drops it.
  // It is dropped after TRANSCRIPT_MEMO_MS: a turn can run for hours and must not keep a parsed transcript meanwhile.
  let transcriptMemo: TranscriptView | null = null
  let transcriptMemoTimer: ReturnType<typeof setTimeout> | null = null
  const dropTranscriptMemo = () => {
    transcriptMemo = null
    if (transcriptMemoTimer) clearTimeout(transcriptMemoTimer)
    transcriptMemoTimer = null
  }
  const turn: EngineTurn<I, P> = {
    input,
    prepared: context.prepared,
    run,
    scope,
    provider,
    documentPrompt: context.documentPrompt,
    hub,
    supersedesActiveRun: context.supersedesActiveRun,
    log: turnLog,
    transcript: () => {
      if (transcriptMemo) return transcriptMemo
      const row = transcriptsSync().row(input.subChatId)
      if (!row) throw new Error("Sub-chat not found")
      let messages: any[] = []
      try {
        const parsed = JSON.parse(row.messages || "[]")
        messages = Array.isArray(parsed) ? parsed : []
      } catch { messages = [] }
      const userMessageId = run.userMessage?.id
      transcriptMemo = {
        messages,
        // What the owner took out of the context (chat-history) is in the transcript but never in what an agent sees.
        history: inContext(userMessageId ? messages.filter((message) => message?.id !== userMessageId) : messages),
        revision: row.messageRevision ?? 0,
        sessionId: row.sessionId ?? null,
        historyNote: readHistoryNote(input.subChatId),
      }
      transcriptMemoTimer = setTimeout(dropTranscriptMemo, TRANSCRIPT_MEMO_MS)
      transcriptMemoTimer.unref?.()
      return transcriptMemo
    },
    workspaceContext: () => {
      workspaceContext ??= resolveWorkspaceEngineContext({
        workspaceId: input.chatId, isHub: scope.hub || scope.document, query: input.prompt, sessionId: input.subChatId,
      }).catch((error) => {
        // Context builders call out to memory; a recall failure must never fail the turn.
        turnLog.warn("workspace context unavailable:", error)
        return ""
      })
      return workspaceContext
    },
    requireScope: context.requireScope,
    requireActive: () => {
      context.requireScope()
      run.signal.throwIfAborted()
      if (!run.isAuthoritative()) throw new Error(tm("srvMisc.runs.superseded"))
    },
    saveAssistantMessage: async (message, options) => {
      // The registry already closed this run and saved what it had streamed.
      if (context.answer.closed) return { persisted: false, interrupted: false }
      // The phone binds a device_action to this run (device-action-wire.ts).
      message = stampDeviceActionParts(message, run.runId)
      // The connection was torn down (quit / reload): skip instead of throwing.
      if (!isDatabaseOpen() || getSqlite() !== context.database) {
        turnLog.warn("database closed before the response could be saved")
        return { persisted: false, interrupted: true }
      }
      const sqlite = getSqlite()
      dropTranscriptMemo()
      // Another run took the sub-chat over: its user message is already in the
      // transcript. The interrupted answer is not lost; it goes before that message.
      if (!run.isAuthoritative()) {
        const inserted = insertInterruptedAnswer(sqlite, {
          subChatId: input.subChatId, userMessageId: context.answer.userMessageId, message: markInterrupted(await withDeliverablePaths(input.chatId, message, turnLog)),
        })
        if (inserted && options.sessionId !== undefined) {
          getDatabase().update(subChats).set({ sessionId: options.sessionId }).where(eq(subChats.id, input.subChatId)).run()
        }
        context.answer.saved ||= inserted
        return { persisted: inserted, interrupted: false }
      }
      message = await withDeliverablePaths(input.chatId, message, turnLog)
      if (options.aborted) message = markInterrupted(message)
      const { appended } = await transcripts(sqlite).append({
        subChatId: input.subChatId,
        messages: [message],
        returnMessages: false,
        releaseStreamId: run.runId,
        ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
      })
      getDatabase().update(chats).set({ updatedAt: new Date() }).where(eq(chats.id, input.chatId)).run()
      if (appended === 0) return { persisted: false, interrupted: false }
      context.answer.saved = true
      clearHistoryNote(input.subChatId)
      const workspaceEngine = typeof adapter.workspaceEngine === "function" ? adapter.workspaceEngine(input) : adapter.workspaceEngine
      if (workspaceEngine) {
        publishPersistedWorkspaceTurn({
          workspaceId: input.chatId,
          subChatId: input.subChatId,
          engine: workspaceEngine,
          userText: context.input.prompt,
          assistantMessage: message,
          persisted: true,
          authoritative: run.isAuthoritative(),
          successful: options.successful,
          aborted: options.aborted ?? run.signal.aborted,
          isHub: scope.hub || scope.document,
        })
      }
      if (options.checkpoint && scope.cwd) await createRollbackStash(scope.cwd, options.checkpoint)
      // Hub post-turn: evolve experiences + capture durable facts / people.
      // Not from an English lesson: drills are not life facts.
      if (scope.hub && !scope.document && options.successful && !isLessonSubChat(sqlite, input.subChatId)) {
        try {
          runHubPostTurn({
            turnId: message.id,
            userMessage: input.prompt,
            assistantText: extractAssistantText(message.parts),
            chatId: input.chatId,
            modeId: hub?.mode?.id ?? null,
          })
        } catch (error) {
          turnLog.warn("hub post-turn failed:", error)
        }
      }
      return { persisted: true, interrupted: false }
    },
  }
  if (context.serviceJobContext) turn.input = { ...turn.input, prompt: appendServiceJobContext(turn.input.prompt, context.serviceJobContext) }
  // The Home chat's agent session is started over once it has grown too large
  // to answer quickly (life/hub-session-rotation): the adapter gets
  // `forceNewSession`, and the fresh session the last exchanges.
  const rotates = hub && !input.forceNewSession ? adapter.hubRotation?.(turn.input) : null
  if (hub && rotates) {
    const rotation = rotateHubSessionSafely(() => turn.transcript().history, provider, rotates === "message" ? input.subChatId : null, turnLog)
    if (rotation) {
      // `turn.input`, not `input`: it may carry the lines added above.
      turn.input = { ...turn.input, forceNewSession: true }
      if (rotates === "message") hub.carryOver = rotation.carryOver
      else if (rotation.carryOver) hub.systemPrompt = `${hub.systemPrompt}\n\n${rotation.carryOver}`
    }
  }
  // Demo mode: every engine is the canned one (checked again at execution, so
  // a turn accepted in demo mode can never reach the provider).
  const runner = context.demo || isDemoMode() ? runDemoEngineTurn : testRunners.get(provider) ?? adapter.run.bind(adapter)
  try {
    return await runner(turn)
  } catch (error) {
    const cancelled = run.signal.aborted
    const errorText = adapter.describeError ? adapter.describeError(error) : error instanceof Error ? error.message : String(error)
    if (!cancelled) {
      turnLog.error("turn failed:", error)
      run.sink.emit({ type: "error", errorText })
    }
    return { status: cancelled ? "cancelled" : "failed", errorText }
  }
}

// ── Child runs (subagents) ──────────────────────────────────────────────────

/**
 * Accept a subagent attempt as a durable child run of `lineage.parentRunId`.
 * Synchronous: provider availability is checked by the attempt itself, so
 * acceptance never waits on a provider. The child sits beside its parent in
 * the parent's sub-chat and never claims it (target `subagent`).
 */
export function startChildRun(
  input: ChildRunInput,
  lineage: ChildLineage,
  engine: (run: RunEngineContext) => Promise<RunOutcome>,
): StartRunResult {
  const imageRefs = input.images?.map((image) => ({ mediaType: image.mediaType, filename: image.filename, sha256: imageDigest(image.base64Data) }))
  return getRunRegistry().start({
    clientMessageId: input.clientMessageId ?? input.runId,
    runId: input.runId,
    subChatId: lineage.subChatId,
    chatId: lineage.chatId,
    target: "subagent",
    provider: input.provider,
    parentRunId: lineage.parentRunId ?? null,
    input: {
      provider: input.provider,
      model: input.model,
      ...(input.effort ? { effort: input.effort } : {}),
      prompt: input.prompt,
      cwd: input.cwd,
      agentName: input.agentName,
      mode: input.mode,
      ...(input.selection ? { selection: input.selection, requestedSelection: input.requestedSelection } : {}),
      ...(input.taskKey ? { taskKey: input.taskKey } : {}),
      ...(input.legacySubagentSelection ? { legacySubagentSelection: input.legacySubagentSelection } : {}),
      ...(input.serviceJob ? { serviceJob: input.serviceJob } : {}),
      ...(imageRefs ? { images: imageRefs } : {}),
    },
    requestHash: input.requestHash ?? hashRunRequest({
      subChatId: lineage.subChatId,
      provider: input.provider,
      prompt: input.prompt,
      cwd: input.cwd,
      mode: input.mode,
      model: input.model ?? null,
      agentName: input.agentName ?? null,
      images: imageRefs?.map((ref) => ref.sha256) ?? [],
    }),
    userMessage: null,
    engine,
  })
}

// ── Control ─────────────────────────────────────────────────────────────────

/**
 * Cancel every active run whose provider matches (shutdown / reload). With
 * `seal`, later admissions on this profile are refused too (runtime shutdown
 * only — never on a renderer reload).
 */
export function abortEngineRuns(
  matches: (provider: string) => boolean,
  options: { reason?: string; seal?: boolean } = {},
): Promise<void> {
  if (options.seal) sealEngineAdmission()
  const registry = getRunRegistry()
  const reason = options.reason ?? "Runtime shutting down"
  const runs = registry.listActive().filter((run) => matches(run.provider))
  for (const run of runs) registry.cancel(run.id, reason)
  if (runs.length > 0) log.info(`aborting ${runs.length} run(s): ${reason}`)
  return Promise.all(runs.map((run) => registry.whenFinished(run.id))).then(() => undefined)
}

/** True while a run of a matching provider is active for this sub-chat. */
export function isEngineSubChatStreaming(subChatId: string, matches: (provider: string) => boolean): boolean {
  const active = getRunRegistry().activeForSubChat(subChatId)
  return !!active && matches(active.provider)
}

export function hasActiveEngineRuns(matches: (provider: string) => boolean): boolean {
  return getRunRegistry().listActive().some((run) => matches(run.provider))
}
