/**
 * The real `GoraPort`: the bot talks to Gora in-process, through the same procedures the desktop calls (a headless
 * caller, like the reminders' scheduled turns), not through HTTP or the CLI. A Telegram turn is a turn of the owner's
 * chat: a project main chat holds a message while a turn runs and merges what piles up (the one OwnerMessageQueue of
 * `runs.start`, shared with the desktop); the hub and agent chats get the same rule from a queue of this module.
 */
import { randomUUID } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs"
import { join } from "node:path"
import { eq } from "drizzle-orm"
import { chats, getDatabase, projects, subChats } from "../db"
import { getRunRegistry, type RunViewerEvent } from "../runs/registry"
import { OwnerMessageQueue, type OwnerQueueBody } from "../runs/owner-queue"
import { hubChatOfSubChat } from "../project-orchestrator/hub-link"
import { ownerStopsRun, ownerWaitsForHub, stopHubHelpers } from "../subagents/hub-helpers"
import { isStorableSubChatProvider } from "../runs/sub-chat-engine"
import { projectIdForChat } from "../servers/scope"
import { getRedactorForProject } from "../secrets/redactor"
import { questionBroker } from "../project-orchestrator/question-broker"
import { getQuestion, type TaskQuestion } from "../project-orchestrator/question-store"
import { listPendingQuestions } from "../project-orchestrator/question-store"
import { ensureProjectChat, findActiveProjectChat, getOrchestratorSubChat, getTask } from "../project-orchestrator/repository"
import { agentCwd, createAgentConversation } from "../gora-agents/chats"
import { listAgents, resolveAgent } from "../gora-agents/store"
import {
  PortError, type AnswerOutcome, type GoraPort, type OwnerQuestion, type PortProjectOverview, type ResolvedTarget, type RunEvent,
  type RunHandlers, type StartInput, type StartResult, type TargetRef,
} from "./port"
import { subChatColumns } from "../transcripts/store"

const SOURCE = "telegram"

let servicesPromise: ReturnType<typeof loadServices> | null = null
const services = () => (servicesPromise ??= loadServices())

async function loadServices() {
  const [{ chatsRouter }, { runsRouter }, { projectOrchestratorRouter }, { createHeadlessContext }] = await Promise.all([
    import("../trpc/routers/chats"), import("../trpc/routers/runs"), import("../trpc/routers/project-orchestrator"), import("../trpc"),
  ])
  const ctx = createHeadlessContext(SOURCE)
  return { chats: chatsRouter.createCaller(ctx), runs: runsRouter.createCaller(ctx), orchestrator: projectOrchestratorRouter.createCaller(ctx) }
}

/** The body of `runs.start` for a turn, the way the gora CLI builds it (`sendToChat`). */
export type StartBody = Record<string, unknown> & OwnerQueueBody

export function buildStartBody(target: ResolvedTarget, input: StartInput): StartBody {
  const base = { chatId: target.chatId, subChatId: target.subChatId, prompt: input.prompt, cwd: target.cwd, projectPath: target.projectPath, mode: target.mode }
  const { clientMessageId } = input
  if (target.provider === "auto") return { provider: "auto", clientMessageId, input: { ...base, purpose: "hub" } } as StartBody
  // Codex, the ACP engines and OpenAI-compatible endpoints take the per-turn id; Claude mints its own.
  const turn = target.provider === "claude-code" ? base : { ...base, runId: randomUUID() }
  return { provider: target.provider, clientMessageId, input: { ...turn, ...(target.model ? { model: target.model } : {}) } } as StartBody
}

/** Run chunks as the bot shows them: text, a break between text blocks, tool steps, errors. */
export function chunkToEvents(chunk: { type?: string; [key: string]: unknown }, seen: Set<string>): RunEvent[] {
  switch (chunk.type) {
    case "text-start": return [{ type: "text-break" }]
    case "text-delta": return typeof chunk.delta === "string" && chunk.delta ? [{ type: "text", delta: chunk.delta }] : []
    case "tool-input-start":
    case "tool-input-available": {
      const id = String(chunk.toolCallId ?? "")
      if (id && seen.has(id)) return []
      if (id) seen.add(id)
      return [{ type: "tool", name: typeof chunk.toolName === "string" ? chunk.toolName : "tool" }]
    }
    case "error": return [{ type: "error", text: String(chunk.errorText ?? "error") }]
    default: return []
  }
}

function toOwnerQuestion(question: TaskQuestion): OwnerQuestion {
  const first = question.questions[0]
  const asked = question.ownerQuestion?.question ?? first?.question ?? ""
  const options = question.ownerQuestion?.options?.length ? question.ownerQuestion.options : (first?.options ?? []).map((option) => option.label)
  return {
    id: question.id, projectId: question.projectId, taskTitle: (question.taskId ? getTask(question.taskId)?.title : null) ?? "", question: asked, options,
    risk: question.risk, count: question.questions.length, whyBlocking: question.ownerQuestion?.whyBlocking ?? null,
  }
}

const safeName = (name: string) => name.replace(/[^\p{L}\p{N}.\-_ ()]+/gu, "_").replace(/^\.+/, "").slice(0, 120) || "file"

const oneLine = (text: string): string => text.replace(/\s+/g, " ").slice(0, 80)

export function createGoraBridge(): GoraPort {
  // The hub and agent chats: a message to a busy chat waits for the turn in flight (project chats do it inside runs.start).
  const queue = new OwnerMessageQueue<Record<string, unknown> & OwnerQueueBody>({
    isActive: (subChatId) => getRunRegistry().isActive(subChatId),
    waitIdle: async (subChatId, wake) => {
      const registry = getRunRegistry()
      const active = registry.activeForSubChat(subChatId)
      const ended = active ? registry.whenFinished(active.id).then(() => undefined, () => undefined) : new Promise<void>((resolve) => setTimeout(resolve, 250))
      await Promise.race([ended, wake])
    },
  })

  const port: GoraPort = {
    async listProjects() {
      return (await port.overview()).map(({ id, name, visibility }) => ({ id, name, visibility }))
    },

    async overview(): Promise<PortProjectOverview[]> {
      const { orchestrator } = await services()
      const rows = await orchestrator.overview()
      return rows.map((project) => ({
        id: project.id, name: project.name, visibility: String(project.visibility ?? "normal"),
        tasks: project.tasks.map((task) => ({ id: task.id, title: task.title, status: task.status, provider: task.provider ?? null, model: task.model ?? null })),
      }))
    },

    async listAgents() {
      return listAgents().map((agent) => ({ slug: agent.slug, name: agent.name, description: agent.description }))
    },

    async resolveTarget(ref: TargetRef, options = {}): Promise<ResolvedTarget> {
      const db = getDatabase()
      if (ref.kind === "hub") {
        const { chats: chatsApi } = await services()
        const hub = await chatsApi.ensureMain()
        let subChatId = ref.subChatId && hub.subChats.some((sub) => sub.id === ref.subChatId) ? ref.subChatId : hub.canonicalSubChatId
        if (options.fresh) subChatId = (await chatsApi.createSubChat({ chatId: hub.id, ...(options.name ? { name: options.name } : {}), mode: "agent" })).id
        if (!subChatId) throw new PortError("failed", "Hub chat has no sub-chat")
        return { kind: "hub", targetId: "hub", label: "Hub", chatId: hub.id, subChatId, cwd: hub.worktreePath ?? "", projectPath: hub.worktreePath ?? "", provider: "auto", model: null, mode: "agent", projectId: hub.projectId }
      }
      if (ref.kind === "project") {
        const project = db.select().from(projects).where(eq(projects.id, ref.targetId)).get()
        if (!project) throw new PortError("not_found", `Project ${ref.targetId} not found`)
        let main: { chat: NonNullable<ReturnType<typeof findActiveProjectChat>>; subChat: NonNullable<ReturnType<typeof getOrchestratorSubChat>> }
        try {
          if (options.peek) {
            const chat = findActiveProjectChat(project.id)
            const subChat = chat ? getOrchestratorSubChat(chat.id) : null
            if (!chat || !subChat) throw new PortError("not_found", "No main chat yet")
            main = { chat, subChat }
          } else main = ensureProjectChat(project.id)
        } catch (error) { throw error instanceof PortError ? error : new PortError("failed", error instanceof Error ? error.message : String(error)) }
        const sub = getOrchestratorSubChat(main.chat.id) ?? main.subChat
        return {
          kind: "project", targetId: project.id, label: project.name, chatId: main.chat.id, subChatId: sub.id, cwd: main.chat.worktreePath ?? project.path, projectPath: project.path,
          provider: sub.provider && isStorableSubChatProvider(sub.provider) ? sub.provider : "claude-code", model: sub.provider ? sub.model ?? null : null,
          mode: sub.mode === "plan" ? "plan" : "agent", projectId: project.id,
        }
      }
      let agent
      try { agent = resolveAgent(ref.targetId) } catch { throw new PortError("not_found", `Agent ${ref.targetId} not found`) }
      let conversation: { chatId: string; subChatId: string; cwd: string } | null = null
      if (ref.subChatId && !options.fresh) {
        const sub = db.select(subChatColumns.withoutTranscript).from(subChats).where(eq(subChats.id, ref.subChatId)).get()
        const chat = sub ? db.select().from(chats).where(eq(chats.id, sub.chatId)).get() : null
        if (sub && chat && chat.agentId === agent.id && !chat.archivedAt) conversation = { chatId: chat.id, subChatId: sub.id, cwd: chat.worktreePath ?? agentCwd(agent.id) }
      }
      if (!conversation && options.peek) throw new PortError("not_found", "No conversation yet")
      conversation ??= createAgentConversation(agent.id, { name: options.name ?? null })
      const sub = db.select(subChatColumns.withoutTranscript).from(subChats).where(eq(subChats.id, conversation.subChatId)).get()
      const chat = db.select().from(chats).where(eq(chats.id, conversation.chatId)).get()
      return {
        kind: "agent", targetId: agent.slug, label: agent.name, chatId: conversation.chatId, subChatId: conversation.subChatId, cwd: conversation.cwd, projectPath: conversation.cwd,
        provider: sub?.provider && isStorableSubChatProvider(sub.provider) ? sub.provider : agent.engine && isStorableSubChatProvider(agent.engine) ? agent.engine : "claude-code",
        model: sub?.provider ? sub.model ?? null : agent.model, mode: sub?.mode === "plan" ? "plan" : "agent", projectId: chat?.projectId ?? null,
      }
    },

    isActive: (subChatId) => getRunRegistry().isActive(subChatId),
    activeRunId: (subChatId) => getRunRegistry().activeForSubChat(subChatId)?.id ?? null,

    async queued(subChatId) {
      const local = queue.list(subChatId)
      if (local.length) return local.map(({ id, preview }) => ({ id, preview }))
      const { runs } = await services()
      return (await runs.ownerQueue({ subChatId })).map(({ id, preview }) => ({ id, preview }))
    },

    async start(target, input): Promise<StartResult> {
      const { runs } = await services()
      const body = buildStartBody(target, input)
      // Not `as never`: the body is validated by runs.start's own schema.
      const send = (b: Record<string, unknown> & OwnerQueueBody) => runs.start(b as Parameters<typeof runs.start>[0])
      const hold = target.kind !== "project" && queue.shouldHold(target.subChatId)
      // A turn of the main chat that waits for a helper lets go of it for the owner's message.
      if (hold) ownerWaitsForHub(target.subChatId)
      const started = (hold ? await queue.submit(body, send) : await send(body)) as { runId?: string | null; deduplicated?: boolean }
      return { runId: started.runId ?? null, deduplicated: started.deduplicated === true }
    },

    attach(runId, handlers: RunHandlers) {
      const registry = getRunRegistry()
      const seen = new Set<string>()
      let lastError: string | null = null
      let done = false
      const finish = (error?: string) => {
        if (done) return
        done = true
        const record = registry.get(runId)
        handlers.onDone({ status: record?.status ?? (error ? "failed" : "completed"), error: record?.errorText ?? error ?? lastError })
      }
      try {
        const attachment = registry.attach(runId, 0, {
          next: (event: RunViewerEvent) => {
            if (event.type !== "event") return
            for (const mapped of chunkToEvents(event.event as never, seen)) {
              if (mapped.type === "error") lastError = mapped.text
              handlers.onEvent(mapped)
            }
          },
          complete: () => finish(),
          error: (error) => finish(String(error)),
        })
        return () => attachment.detach()
      } catch (error) {
        queueMicrotask(() => finish(error instanceof Error ? error.message : String(error)))
        return () => undefined
      }
    },

    // A Hub turn takes its helpers with it, at once: Telegram has no «прервать и отправить».
    cancel: (runId) => ownerStopsRun(runId, () => getRunRegistry().cancel(runId, "Cancelled from Telegram"), 0),
    stopHelpers: (subChatId) => (hubChatOfSubChat(subChatId) ? stopHubHelpers(subChatId) : 0),

    async cancelTask(taskId) {
      const task = getTask(taskId)
      if (!task || ["done", "failed", "cancelled"].includes(task.status)) return false
      try {
        const { orchestrator } = await services()
        await orchestrator.cancelTask({ taskId })
        return true
      } catch { return false }
    },

    async pendingOwnerQuestions() {
      return listPendingQuestions({}).filter((question) => question.routedTo === "owner").map(toOwnerQuestion)
    },

    onOwnerQuestion(listener) {
      return questionBroker.onOwnerQuestion((question) => listener(toOwnerQuestion(question)))
    },

    async answerQuestion(questionId, answer): Promise<AnswerOutcome> {
      const question = getQuestion(questionId)
      if (!question) return { ok: false, error: "Question not found", alreadyAnswered: false }
      const owner = toOwnerQuestion(question)
      const text = answer.text ?? (answer.optionIndex !== undefined ? owner.options[answer.optionIndex] : undefined)
      if (!text) return { ok: false, error: "Empty answer", alreadyAnswered: false }
      const result = await questionBroker.answer({ questionId, by: "owner", text, rationale: answer.by ? `answered in Telegram by ${oneLine(answer.by.name)} (${answer.by.role}, id ${answer.by.userId})` : "answered in Telegram" })
      if (result.ok) return { ok: true }
      return { ok: false, error: result.error, alreadyAnswered: result.question !== undefined && !["open", "escalated", "orphaned"].includes(result.question.state) }
    },

    async transcribe(audio, mimeType) {
      const { getVoiceService } = await import("../voice/service")
      const result = await getVoiceService().transcribe({ audio, mimeType, language: "auto" })
      return result.text.trim()
    },

    async saveIncomingFile(target, name, data) {
      const { getChatFiles } = await import("../chat-files")
      const dir = join(getChatFiles().ensureScratchDir(target.chatId), "telegram")
      mkdirSync(dir, { recursive: true })
      let path = join(dir, safeName(name))
      for (let n = 1; existsSync(path); n++) path = join(dir, `${n}-${safeName(name)}`)
      writeFileSync(path, data, { mode: 0o600 })
      return path
    },

    async readAsset(assetId, chatId) {
      const { getAssetStore } = await import("../assets/service")
      const record = getAssetStore().get(assetId)
      if (!record || record.deletedAt || record.ownerType !== "chat" || record.ownerId !== chatId) return null
      const file = getAssetStore().resolveFile(assetId)
      return file ? { name: record.name, mime: record.mime, data: readFileSync(file.path) } : null
    },

    redact: (text, projectId) => getRedactorForProject(projectId).redact(text),
    projectOfChat: (chatId) => projectIdForChat(chatId),
    chatOfSubChat: (subChatId) => getDatabase().select({ chatId: subChats.chatId }).from(subChats).where(eq(subChats.id, subChatId)).get()?.chatId ?? null,
  }
  return port
}
