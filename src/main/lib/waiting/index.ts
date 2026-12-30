/**
 * «Что ждёт вас»: what needs the owner across his projects (result cards waiting for a decision, open question cards),
 * for the phone. Reads what the feed already works out per project (`listCards`); decisions go through the existing
 * procedures (`previewVersion.accept` / `reject`, `passport.resolve` / `stubNeed`). `rework` and `answer` here do what
 * the desktop does from its window: they tell the card's agent, from the server, because a phone has no chat input open.
 */
import { engineForPlainChatTurn } from "./chat-engine"
import { and, asc, desc, eq, sql } from "drizzle-orm"
import { chats, getDatabase, projects, subChats } from "../db"
import { tm } from "../i18n"
import { answerNeed } from "../passport"
import { getJson } from "../db/kv"
import { listCards, markRework } from "../preview-results"
import { getTaskByChat, listTasksByProject, projectTaskRunner } from "../project-orchestrator"
import { isProjectTaskProvider } from "../project-orchestrator/types"
import { startEngineTurn } from "../project-orchestrator/runner"
import { defaultSteerDelivery } from "../project-orchestrator/steering"
import { hiddenCards, hideCards } from "./hidden"
import { internalServiceProjectIds } from "../project-visibility"
import { WAITING_REWORK_MAX, type WaitingItem, type WaitingList } from "../../../shared/waiting"
import { notifyWaitingChanged } from "./events"
import { subChatColumns, transcriptsSync } from "../transcripts/store"

export { notifyWaitingChanged, waitingEvents } from "./events"

/** Cut on a word boundary with an ellipsis; text that fits is returned as it is. */
export function cutAtWord(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim()
  const points = Array.from(clean)
  if (points.length <= max) return clean
  const head = points.slice(0, max).join("")
  const at = head.search(/\s\S*$/)
  const base = at > max * 0.5 ? head.slice(0, at) : head
  return `${base.replace(/[\s,;:.\-–—…]+$/u, "")}…`
}

/**
 * The owner's first line of a chat, remembered: every poll asks for every card's title, and the transcript it comes from
 * is megabytes. Read again when the transcript got shorter (history was removed).
 */
const firstLines = new Map<string, { subChatId: string; bytes: number; line: string }>()
const MAX_FIRST_LINES = 2_000

function firstOwnerLine(chatId: string): string | undefined {
  const head = transcriptsSync().sizeOfFirstInChat(chatId)
  if (!head) return undefined
  const known = firstLines.get(chatId)
  if (known && known.subChatId === head.id && head.bytes >= known.bytes) {
    known.bytes = head.bytes
    return known.line
  }
  const user = transcriptsSync().findFirst(head.id, (message) => message.role === "user") as
    | { role?: string; content?: unknown; parts?: Array<{ type?: string; text?: string }> }
    | undefined
  const text = (user?.parts ?? []).filter((part) => part.type === "text" && typeof part.text === "string").map((part) => part.text!).join("\n") || (typeof user?.content === "string" ? user.content : "")
  const line = text.split("\n").map((part) => part.trim()).find((part) => part.length > 0)
  if (firstLines.size >= MAX_FIRST_LINES) firstLines.clear()
  // Only what a card shows is kept: a first message can be long.
  if (line) firstLines.set(chatId, { subChatId: head.id, bytes: head.bytes, line: cutAtWord(line, WAITING_TITLE_MAX) })
  else firstLines.delete(chatId)
  return line
}

/** What a card is called on the phone: the chat's name, or (for a name that was cut by characters) the owner's first line, cut on a word. */
export const WAITING_TITLE_MAX = 90
export function cardTitle(chatId: string, chatName: string): string {
  const name = (chatName ?? "").trim()
  if (name && !/(\.\.\.|…)$/.test(name)) return cutAtWord(name, WAITING_TITLE_MAX)
  try {
    const line = firstOwnerLine(chatId)
    if (line) return cutAtWord(line, WAITING_TITLE_MAX)
  } catch {
    /* fall back to the stored name */
  }
  return cutAtWord(name.replace(/(\.\.\.|…)$/, ""), WAITING_TITLE_MAX)
}

/** Tasks of the project that have not started and wait for the task of `chatId`. */
function stoppedBehind(projectId: string, chatId: string, cache: Map<string, ReturnType<typeof listTasksByProject>>): string[] {
  const task = getTaskByChat(chatId)
  if (!task) return []
  let all = cache.get(projectId)
  if (!all) {
    all = listTasksByProject(projectId)
    cache.set(projectId, all)
  }
  return all.filter((other) => other.status === "queued" && other.dependsOn.some((dependency) => dependency.taskId === task.id)).map((other) => other.id)
}

/**
 * The owner's waiting list: waiting result cards (not those being reworked, the agent has them) and open questions of the
 * projects `allowed` lets through, newest first.
 */
export async function listWaiting(allowed: (projectPath: string) => boolean): Promise<WaitingList> {
  const db = getDatabase()
  const all = db.select({ id: projects.id, name: projects.name, path: projects.path }).from(projects).all()
  const hidden = internalServiceProjectIds(db, all)
  const items: WaitingItem[] = []
  const taskCache = new Map<string, ReturnType<typeof listTasksByProject>>()
  const blockedTasks = new Set<string>()
  const skipped = hiddenCards()
  for (const project of all) {
    if (hidden.has(project.id) || !allowed(project.path)) continue
    const { cards, questions } = await listCards(project.id)
    for (const card of cards) {
      if (card.state !== "waiting" || skipped.has(card.id)) continue
      const behind = stoppedBehind(project.id, card.chatId, taskCache)
      behind.forEach((id) => blockedTasks.add(id))
      items.push({
        kind: "result",
        id: card.id,
        projectId: project.id,
        projectName: project.name,
        chatId: card.chatId,
        chatName: cardTitle(card.chatId, card.chatName),
        summary: card.summary.replace(/\s*:\s*$/, ""),
        createdAt: card.createdAt,
        files: card.files,
        added: card.added,
        removed: card.removed,
        sizes: card.sizes,
        shotsAt: card.shotsAt,
        shotsFailed: card.shotsFailed,
        state: "waiting",
        madeUp: card.madeUp,
        madeUpPending: card.madeUpPending,
        blocks: behind.length,
      })
    }
    for (const question of questions) {
      const behind = stoppedBehind(project.id, question.chatId, taskCache)
      behind.forEach((id) => blockedTasks.add(id))
      items.push({ kind: "question", id: question.id, projectId: project.id, projectName: project.name, chatId: question.chatId, chatName: question.chatName, what: question.what, placeholder: question.placeholder, where: question.where, createdAt: question.createdAt, blocks: behind.length })
    }
  }
  items.sort((a, b) => b.createdAt - a.createdAt)
  return { items, blocked: blockedTasks.size }
}

export type SendResult = { ok: true } | { ok: false; code: "no-agent" | "not-found" | "too-long" }

/**
 * Starts a turn in a chat that is no project task (an ordinary chat of the project), the way the desktop's chat does when the
 * owner types a line: on the sub-chat's own engine and model, in the chat's own folder.
 */
async function startPlainChatTurn(chatId: string, line: string): Promise<SendResult> {
  const db = getDatabase()
  const chat = db.select().from(chats).where(eq(chats.id, chatId)).get()
  if (!chat) return { ok: false, code: "not-found" }
  const project = db.select({ path: projects.path }).from(projects).where(eq(projects.id, chat.projectId)).get()
  const sub = db.select(subChatColumns.withoutTranscript).from(subChats).where(eq(subChats.chatId, chatId)).orderBy(desc(subChats.updatedAt)).limit(1).get()
  if (!project || !sub) return { ok: false, code: "no-agent" }
  let configured: { provider: string; modelId?: string | null } | null = null
  if (!isProjectTaskProvider(sub.provider)) {
    try {
      const { resolvePurpose } = await import("../models/config")
      configured = await resolvePurpose("tasks")
    } catch {
      configured = null
    }
  }
  const engine = engineForPlainChatTurn(sub, configured)
  const provider = engine?.provider ?? null
  const model = engine?.model ?? null
  if (!isProjectTaskProvider(provider)) return { ok: false, code: "no-agent" }
  try {
    const handle = await startEngineTurn({
      chatId,
      subChatId: sub.id,
      prompt: line,
      provider,
      model,
      mode: sub.mode === "plan" ? "plan" : "agent",
      cwd: chat.worktreePath || project.path,
      projectPath: project.path,
      sessionId: sub.sessionId,
    })
    // The turn runs on its own; a failure to even start was already thrown above
    void handle.done.catch(() => undefined)
    return { ok: true }
  } catch {
    return { ok: false, code: "no-agent" }
  }
}

/** One line to the agent of a chat, as if the owner typed it: a project task goes through the runner, any other chat starts its own turn. */
export async function sendLineToChat(chatId: string, line: string): Promise<SendResult> {
  const chat = getDatabase().select({ id: chats.id }).from(chats).where(eq(chats.id, chatId)).get()
  if (!chat) return { ok: false, code: "not-found" }
  const task = getTaskByChat(chatId)
  if (task && task.status !== "cancelled") {
    try {
      await projectTaskRunner.sendToTask(task.id, line, defaultSteerDelivery(task.id))
      return { ok: true }
    } catch {
      /* the runner cannot take it (a prerequisite, a chat it lost): the chat itself can */
    }
  }
  return startPlainChatTurn(chatId, line)
}

/** «Доработать…» from the phone: the owner's line goes to the card's agent and the card moves to «на доработке». */
export async function reworkFromPhone(cardId: string, text: string): Promise<SendResult> {
  const line = text.trim()
  if (line.length > WAITING_REWORK_MAX) return { ok: false, code: "too-long" }
  const cards = getJson<Record<string, { chatId: string }>>("preview.results") ?? {}
  const card = cards[cardId]
  if (!card || !line) return { ok: false, code: "not-found" }
  const sent = await sendLineToChat(card.chatId, line)
  if (sent.ok) markRework(cardId)
  notifyWaitingChanged()
  return sent
}

/** The answer of a question card from the phone: into the passport, then one line to the card's agent. */
export async function answerFromPhone(needId: string, value: string): Promise<SendResult | { ok: false; code: "not-found" }> {
  const answered = answerNeed(needId, value)
  if (!answered) return { ok: false, code: "not-found" }
  const need = answered.need
  const line = tm(need.placeholder ? "srvMisc.waiting.answerMessage" : "srvMisc.waiting.answerMessageNoPlaceholder", { what: need.what, value: need.answer ?? value, placeholder: need.placeholder })
  const sent = await sendLineToChat(need.chatId, line)
  notifyWaitingChanged()
  // The answer is kept in the passport even when no agent could be told: the card does not ask again
  return sent.ok ? sent : { ok: true }
}


/** «Скрыть старые»: the cards leave the list, nothing is accepted or rejected. */
export function hideResultsFromPhone(cardIds: string[]): { ok: true; hidden: number } {
  const hiddenNow = hideCards(cardIds)
  notifyWaitingChanged()
  return { ok: true, hidden: hiddenNow }
}
