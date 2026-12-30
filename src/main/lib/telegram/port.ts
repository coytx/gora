/**
 * What the Telegram bot needs from Gora. The bot (bot.ts) only ever talks to this interface; `bridge.ts` is the real
 * implementation that calls the in-process services (the same procedures the desktop uses), and the tests bring a
 * fake one with a scripted engine. Nothing here knows about Telegram.
 */
import type { TgBindingKind } from "./store"

export class PortError extends Error {
  constructor(readonly code: "not_found" | "forbidden" | "busy" | "failed", message: string) { super(message) }
}

export interface PortProject { id: string; name: string; /** "private" projects are the owner's alone. */ visibility: string }
export interface PortAgent { slug: string; name: string; description: string }
export interface PortTask { id: string; title: string; status: string; provider: string | null; model: string | null }
export interface PortProjectOverview extends PortProject { tasks: PortTask[] }

export interface TargetRef { kind: TgBindingKind; targetId: string; subChatId?: string | null }

export interface ResolvedTarget {
  kind: TgBindingKind
  targetId: string
  /** Shown in replies: the project name, the agent name, or the hub's. */
  label: string
  chatId: string
  subChatId: string
  cwd: string
  projectPath: string
  /** An engine id, or "auto" (the hub: the owner's model settings decide). */
  provider: string
  model: string | null
  mode: "agent" | "plan"
  projectId: string | null
}

export interface ResolveOptions {
  /** Start a new conversation instead of the existing one (agents, the hub). */
  fresh?: boolean
  /** A name for a conversation made now (e.g. «Telegram · Team»). */
  name?: string
  /** Only look: make no conversation and no project chat that does not exist yet (status, queue, stop). */
  peek?: boolean
}

/** What a run shows while it streams. */
export type RunEvent =
  | { type: "text"; delta: string }
  | { type: "text-break" }
  | { type: "tool"; name: string }
  | { type: "error"; text: string }

export interface RunResult { status: string; /** The error the run ended with, when it failed. */ error: string | null }

export interface RunHandlers {
  onEvent(event: RunEvent): void
  onDone(result: RunResult): void
}

export interface StartInput { prompt: string; clientMessageId: string }
export interface StartResult { runId: string | null; /** Another message of the same queue batch already started it. */ deduplicated: boolean }

export interface QueueEntry { id: string; preview: string }

/** An escalated question the owner is asked. */
export interface OwnerQuestion {
  id: string
  projectId: string
  taskTitle: string
  /** The one concrete question (the main agent's, or the agent's own). */
  question: string
  options: string[]
  risk: "normal" | "high"
  /** Number of questions the agent asked (the bot answers the first). */
  count: number
  whyBlocking: string | null
}

export type AnswerOutcome = { ok: true } | { ok: false; error: string; alreadyAnswered: boolean }

export interface GoraPort {
  listProjects(): Promise<PortProject[]>
  overview(): Promise<PortProjectOverview[]>
  listAgents(): Promise<PortAgent[]>
  resolveTarget(ref: TargetRef, options?: ResolveOptions): Promise<ResolvedTarget>

  /** The sub-chat has a turn in flight. */
  isActive(subChatId: string): boolean
  activeRunId(subChatId: string): string | null
  queued(subChatId: string): Promise<QueueEntry[]>
  start(target: ResolvedTarget, input: StartInput): Promise<StartResult>
  /** Follow a run from its beginning; returns the detach function. */
  attach(runId: string, handlers: RunHandlers): () => void
  cancel(runId: string): boolean
  /** Stop the helpers of a Hub sub-chat, those of earlier turns too. Returns how many ran; 0 for any other chat. */
  stopHelpers?(subChatId: string): number
  /** Cancel a project task (the orchestrator's own cancel). False when it was not running any more. */
  cancelTask(taskId: string): Promise<boolean>

  /** Owner questions (escalated, or routed to the owner at once): the ones waiting now, and new ones as they come. */
  pendingOwnerQuestions(): Promise<OwnerQuestion[]>
  onOwnerQuestion(listener: (question: OwnerQuestion) => void): () => void
  /** `by` is the person in Telegram who answered (the broker records it in the rationale). */
  answerQuestion(questionId: string, answer: { optionIndex?: number; text?: string; by?: { userId: string; name: string; role: string } }): Promise<AnswerOutcome>

  transcribe(audio: Buffer, mimeType: string): Promise<string>
  /** Save an incoming file where the agent of this target can read it; returns the path. */
  saveIncomingFile(target: ResolvedTarget, name: string, data: Buffer): Promise<string>
  /** The bytes of a file an agent of this chat sent (gora-asset id), or null: only the chat's own assets are readable. */
  readAsset(assetId: string, chatId: string): Promise<{ name: string; mime: string; data: Buffer } | null>
  /** Secrets (vault values, the bot token) replaced by [secret:NAME]. */
  redact(text: string, projectId: string | null): string
  /** The project of a chat (agent tool: which bindings belong to this chat). */
  projectOfChat(chatId: string): string | null
  /** The chat a sub-chat belongs to. */
  chatOfSubChat(subChatId: string): string | null
}
