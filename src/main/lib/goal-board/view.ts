/**
 * «Цель»: the board as the screen shows it. Each item's state is worked out now from its task and the result card of
 * the task's chat: not started or queued → ждёт запуска, running → в работе, needs input / failed / a result waiting
 * for the owner → ждёт вас, accepted or nothing to accept → готово.
 */
import { and, eq, inArray } from "drizzle-orm"
import type { GoalBoardView, GoalItemState, GoalItemView } from "../../../shared/goal-board"
import { chats, getDatabase } from "../db"
import { chatHasOpenVersion, listCards } from "../preview-results"
import { durableWaitings, isOwnJobWait } from "../project-orchestrator/attention-marks"
import { findActiveProjectChat, getTaskByIdempotencyKey } from "../project-orchestrator/repository"
import { loadBoard } from "./store"

export const goalTaskKey = (itemKey: string) => `goal-${itemKey}`

export async function boardView(projectId: string): Promise<GoalBoardView> {
  const board = loadBoard(projectId)
  const orchestrator = findActiveProjectChat(projectId)
  const started = board.items.filter((item) => item.taskKey)
  const cards = started.length ? (await listCards(projectId)).cards : []
  const tasks = new Map(started.map((item) => [item.key, orchestrator ? getTaskByIdempotencyKey(orchestrator.id, item.taskKey!) : null]))
  const chatIds = [...tasks.values()].map((task) => task?.taskChatId).filter((id): id is string => Boolean(id))
  const names = new Map<string, string>()
  if (chatIds.length) {
    for (const row of getDatabase().select({ id: chats.id, name: chats.name }).from(chats).where(and(inArray(chats.id, chatIds))).all()) names.set(row.id, row.name ?? "")
  }
  const titleOf = new Map(board.items.map((item) => [item.key, item.title]))
  const items: GoalItemView[] = []
  for (const item of board.items) {
    const task = tasks.get(item.key) ?? null
    const card = task ? cards.find((entry) => entry.chatId === task.taskChatId) ?? null : null
    let state: GoalItemState = "waiting"
    let problem = false
    if (task) {
      if (task.status === "queued") state = "waiting"
      else if (task.status === "running" || task.status === "stalled") state = "working"
      else if (task.status === "needs_input") state = isOwnJobWait(durableWaitings([task.id]).get(task.id)) ? "working" : "you"
      else if (task.status === "failed" || task.status === "cancelled") { state = "you"; problem = true }
      else if (card) state = card.state === "accepted" ? "done" : card.state === "working" ? "working" : "you"
      else state = (await chatHasOpenVersion(task.taskChatId)) ? "you" : "done"
    } else if (item.taskKey) state = "waiting"
    items.push({
      id: item.key,
      title: item.title,
      why: item.why,
      state,
      chatId: task?.taskChatId ?? null,
      chatName: task ? names.get(task.taskChatId) ?? "" : "",
      cardId: card?.id ?? null,
      waitsFor: item.dependsOn.map((key) => titleOf.get(key) ?? "").filter(Boolean),
      problem,
    })
  }
  const done = items.filter((item) => item.state === "done").length
  const clear = board.phase === "clear" && items.every((item) => item.state === "done")
  const hasGoal = board.goal.trim() !== "" || items.length > 0
  return {
    goal: board.goal,
    phase: !hasGoal && board.phase !== "inspecting" ? "none" : board.phase === "inspecting" && items.length === 0 ? "inspecting" : clear ? "clear" : items.some((item) => item.chatId || board.items.find((entry) => entry.key === item.id)?.taskKey) ? "launched" : "ready",
    chatId: orchestrator?.id ?? board.chatId,
    questions: board.questions.map((q) => ({ id: q.key, label: q.label, hint: q.hint, field: q.field, answer: q.answer ?? "" })),
    answered: board.questions.every((q) => Boolean(q.answer)),
    items,
    total: items.length,
    done,
    needYou: items.filter((item) => item.state === "you").length,
    working: items.filter((item) => item.state === "working").length,
    startable: board.items.filter((item) => !item.taskKey).length,
  }
}
