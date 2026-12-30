/**
 * A `GoraPort` with a scripted engine for the gateway tests. It has the rules of the real thing that the bot relies on:
 * a message to a busy chat waits for the turn in flight and what piles up is one merged turn (the same
 * OwnerMessageQueue the desktop uses), a run replays its events to whoever attaches, an owner question is answered once.
 */
import { OwnerMessageQueue, type OwnerQueueBody } from "../../runs/owner-queue"
import {
  PortError, type AnswerOutcome, type GoraPort, type OwnerQuestion, type PortAgent, type PortProject, type PortProjectOverview,
  type ResolvedTarget, type ResolveOptions, type RunEvent, type RunHandlers, type RunResult, type StartInput, type StartResult, type TargetRef,
} from "../port"

export interface Turn { runId: string; target: ResolvedTarget; prompt: string; clientMessageId: string }
export type Engine = (turn: Turn) => AsyncIterable<RunEvent> | Iterable<RunEvent>

interface FakeRun { id: string; subChatId: string; events: RunEvent[]; done: RunResult | null; handlers: Set<RunHandlers>; cancelled: boolean; finish: (result: RunResult) => void; finished: Promise<void> }

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** The default engine: one tool step, then the last line of the prompt echoed word by word. */
export const echoEngine: Engine = async function* (turn) {
  yield { type: "tool", name: "Read file" }
  yield { type: "text-break" }
  const last = turn.prompt.split("\n").filter(Boolean).at(-1) ?? ""
  for (const word of `Ответ: ${last}`.split(" ")) { yield { type: "text", delta: `${word} ` }; await wait(2) }
}

export class FakePort implements GoraPort {
  projects: PortProjectOverview[] = [
    { id: "p-catalog", name: "Catalog", visibility: "normal", tasks: [{ id: "t1", title: "Починить корзину", status: "running", provider: "claude-code", model: null }, { id: "t0", title: "Старое", status: "completed", provider: "claude-code", model: null }] },
    { id: "p-secret", name: "Secret Lab", visibility: "private", tasks: [] },
    { id: "p-contour", name: "Contour", visibility: "normal", tasks: [] },
  ]
  agents: PortAgent[] = [{ slug: "researcher", name: "Researcher", description: "Searches" }, { slug: "writer", name: "Writer", description: "Writes" }]
  engine: Engine = echoEngine
  transcriber: (audio: Buffer, mime: string) => Promise<string> = async () => "что нового в проекте"
  secrets: string[] = []
  readonly turns: Turn[] = []
  readonly saved: Array<{ name: string; chatId: string; size: number; path: string }> = []
  readonly assets = new Map<string, { name: string; mime: string; data: Buffer; chatId: string }>()
  readonly cancelled: string[] = []
  readonly cancelledTasks: string[] = []
  readonly answers: Array<{ id: string; optionIndex?: number; text?: string }> = []
  readonly conversations: string[] = []
  private readonly runs = new Map<string, FakeRun>()
  private readonly bySubChat = new Map<string, FakeRun>()
  private readonly listeners = new Set<(question: OwnerQuestion) => void>()
  private pendingQuestions: OwnerQuestion[] = []
  private nextRun = 1
  private nextConversation = 1
  private blocker: Promise<void> | null = null

  private readonly queue = new OwnerMessageQueue<Record<string, unknown> & OwnerQueueBody>({
    isActive: (subChatId) => this.isActive(subChatId),
    waitIdle: async (subChatId, wake) => {
      const run = this.bySubChat.get(subChatId)
      await Promise.race([run ? run.finished : wait(5), wake])
    },
  })

  /** The next run that starts does not finish until the returned function is called. */
  blockNextRun(): () => void {
    let release!: () => void
    this.blocker = new Promise<void>((resolve) => { release = resolve })
    return () => release()
  }

  async listProjects(): Promise<PortProject[]> { return this.projects.map(({ id, name, visibility }) => ({ id, name, visibility })) }
  async overview(): Promise<PortProjectOverview[]> { return this.projects }
  async listAgents(): Promise<PortAgent[]> { return this.agents }

  async resolveTarget(ref: TargetRef, options: ResolveOptions = {}): Promise<ResolvedTarget> {
    if (ref.kind === "hub") {
      return { kind: "hub", targetId: "hub", label: "Hub", chatId: "hub-chat", subChatId: options.fresh ? `hub-sub-${this.nextConversation++}` : ref.subChatId ?? "hub-sub", cwd: "/home", projectPath: "/home", provider: "auto", model: null, mode: "agent", projectId: "p-home" }
    }
    if (ref.kind === "project") {
      const project = this.projects.find((p) => p.id === ref.targetId)
      if (!project) throw new PortError("not_found", "no project")
      return { kind: "project", targetId: project.id, label: project.name, chatId: `chat-${project.id}`, subChatId: `sub-${project.id}`, cwd: `/work/${project.id}`, projectPath: `/work/${project.id}`, provider: "claude-code", model: null, mode: "agent", projectId: project.id }
    }
    const agent = this.agents.find((a) => a.slug === ref.targetId)
    if (!agent) throw new PortError("not_found", "no agent")
    if (!ref.subChatId && options.peek) throw new PortError("not_found", "no conversation")
    let subChatId = ref.subChatId
    if (!subChatId || options.fresh) { subChatId = `agent-${agent.slug}-${this.nextConversation++}`; this.conversations.push(subChatId) }
    return { kind: "agent", targetId: agent.slug, label: agent.name, chatId: `chat-${subChatId}`, subChatId, cwd: `/agents/${agent.slug}`, projectPath: `/agents/${agent.slug}`, provider: "claude-code", model: null, mode: "agent", projectId: "p-agents" }
  }

  /** What a restart of the whole server does: every run is gone. */
  forgetRuns(): void { this.runs.clear(); this.bySubChat.clear() }

  isActive(subChatId: string): boolean { const run = this.bySubChat.get(subChatId); return !!run && !run.done }
  activeRunId(subChatId: string): string | null { return this.isActive(subChatId) ? this.bySubChat.get(subChatId)!.id : null }
  async queued(subChatId: string) { return this.queue.list(subChatId).map(({ id, preview }) => ({ id, preview })) }

  async start(target: ResolvedTarget, input: StartInput): Promise<StartResult> {
    const body = { provider: target.provider, clientMessageId: input.clientMessageId, input: { subChatId: target.subChatId, prompt: input.prompt } }
    const startNow = async (merged: Record<string, unknown> & OwnerQueueBody): Promise<{ runId: string }> => ({ runId: this.launch(target, merged.input.prompt, merged.clientMessageId) })
    const result = (this.queue.shouldHold(target.subChatId) ? await this.queue.submit(body, startNow) : await startNow(body)) as { runId: string; deduplicated?: boolean }
    return { runId: result.runId, deduplicated: result.deduplicated === true }
  }

  private launch(target: ResolvedTarget, prompt: string, clientMessageId: string): string {
    const id = `run-${this.nextRun++}`
    let finish!: (result: RunResult) => void
    const finished = new Promise<void>((resolve) => { finish = (result) => { if (run.done) return; run.done = result; for (const h of run.handlers) h.onDone(result); resolve() } })
    const run: FakeRun = { id, subChatId: target.subChatId, events: [], done: null, handlers: new Set(), cancelled: false, finish, finished }
    this.runs.set(id, run)
    this.bySubChat.set(target.subChatId, run)
    const turn: Turn = { runId: id, target, prompt, clientMessageId }
    this.turns.push(turn)
    const gate = this.blocker
    this.blocker = null
    void (async () => {
      try {
        for await (const event of this.engine(turn)) {
          if (run.cancelled) break
          run.events.push(event)
          for (const h of run.handlers) h.onEvent(event)
        }
        if (gate) await Promise.race([gate, finished])
        finish(run.cancelled ? { status: "cancelled", error: null } : { status: "completed", error: null })
      } catch (error) {
        finish({ status: "failed", error: error instanceof Error ? error.message : String(error) })
      }
    })()
    return id
  }

  attach(runId: string, handlers: RunHandlers): () => void {
    const run = this.runs.get(runId)
    if (!run) { queueMicrotask(() => handlers.onDone({ status: "failed", error: "no run" })); return () => undefined }
    for (const event of run.events) handlers.onEvent(event)
    if (run.done) { queueMicrotask(() => handlers.onDone(run.done!)); return () => undefined }
    run.handlers.add(handlers)
    return () => { run.handlers.delete(handlers) }
  }

  cancel(runId: string): boolean {
    const run = this.runs.get(runId)
    if (!run || run.done) return false
    run.cancelled = true
    this.cancelled.push(runId)
    run.finish({ status: "cancelled", error: null })
    return true
  }

  /** Helpers a Hub sub-chat still has at work. */
  helpers = 0
  stopped: string[] = []
  stopHelpers(subChatId: string): number {
    const count = this.helpers
    if (count) this.stopped.push(subChatId)
    this.helpers = 0
    return count
  }

  async cancelTask(taskId: string): Promise<boolean> {
    const task = this.projects.flatMap((project) => project.tasks).find((candidate) => candidate.id === taskId)
    if (!task || ["done", "failed", "cancelled", "completed"].includes(task.status)) return false
    task.status = "cancelled"
    this.cancelledTasks.push(taskId)
    return true
  }

  // ── owner questions ───────────────────────────────────────────────────────

  /** An agent asks the owner: listeners hear it, and it waits until answered. */
  ask(question: OwnerQuestion): void {
    this.pendingQuestions.push(question)
    for (const listener of [...this.listeners]) listener(question)
  }
  async pendingOwnerQuestions(): Promise<OwnerQuestion[]> { return [...this.pendingQuestions] }
  onOwnerQuestion(listener: (question: OwnerQuestion) => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  async answerQuestion(questionId: string, answer: { optionIndex?: number; text?: string; by?: { userId: string; name: string; role: string } }): Promise<AnswerOutcome> {
    const question = this.pendingQuestions.find((q) => q.id === questionId)
    if (!question) return { ok: false, error: "already answered", alreadyAnswered: true }
    this.answers.push({ id: questionId, ...answer })
    this.pendingQuestions = this.pendingQuestions.filter((q) => q.id !== questionId)
    return { ok: true }
  }

  // ── files, voice, secrets ─────────────────────────────────────────────────

  async transcribe(audio: Buffer, mimeType: string): Promise<string> { return this.transcriber(audio, mimeType) }
  async saveIncomingFile(target: ResolvedTarget, name: string, data: Buffer): Promise<string> {
    const path = `/scratch/${target.chatId}/${name}`
    this.saved.push({ name, chatId: target.chatId, size: data.length, path })
    return path
  }
  async readAsset(assetId: string, chatId: string) {
    const asset = this.assets.get(assetId)
    return asset && asset.chatId === chatId ? { name: asset.name, mime: asset.mime, data: asset.data } : null
  }
  redact(text: string): string { return this.secrets.reduce((out, secret) => out.split(secret).join("[secret:VAULT]"), text) }
  projectOfChat(chatId: string): string | null { return chatId.startsWith("chat-p-") ? chatId.slice(5) : null }
  chatOfSubChat(subChatId: string): string | null { return `chat-${subChatId}` }
}
