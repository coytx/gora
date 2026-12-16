import { appStore } from "../../../../lib/jotai-store"
import { askUserQuestionResultsAtom, expiredUserQuestionsAtom, pendingUserQuestionsAtom } from "../../atoms"

const QUESTION_CHUNKS = new Set(["ask-user-question", "ask-user-question-timeout", "ask-user-question-result"])

/** True for the stream parts of a question to the owner (not part of the message itself). */
export function isQuestionChunk(chunk: { type?: unknown } | null | undefined): boolean {
  return typeof chunk?.type === "string" && QUESTION_CHUNKS.has(chunk.type)
}

function dropPending(subChatId: string, toolUseId: string) {
  const pending = appStore.get(pendingUserQuestionsAtom)
  const current = pending.get(subChatId)
  if (!current || current.toolUseId !== toolUseId) return null
  const next = new Map(pending)
  next.delete(subChatId)
  appStore.set(pendingUserQuestionsAtom, next)
  return current
}

/**
 * A question of the running turn, on any engine (Claude's AskUserQuestion, an
 * ACP agent's question or plan approval): `ask-user-question` opens the
 * dialog, a timeout moves it to the expired ones (still answerable as a normal
 * message), the result is kept for the tool card and closes the dialog on
 * every device viewing the run.
 */
export function trackQuestionChunk(chunk: any, target: { subChatId: string; chatId: string }): void {
  const { subChatId, chatId } = target
  if (chunk.type === "ask-user-question") {
    // A task agent's question belongs to the main agent (the broker holds it): no card in the task chat, nothing for the owner to find there.
    if (chunk.routed === true) return
    const pending = new Map(appStore.get(pendingUserQuestionsAtom))
    pending.set(subChatId, { subChatId, parentChatId: chatId, toolUseId: chunk.toolUseId, questions: chunk.questions })
    appStore.set(pendingUserQuestionsAtom, pending)
    // A new question replaces an expired one.
    const expired = appStore.get(expiredUserQuestionsAtom)
    if (expired.has(subChatId)) {
      const next = new Map(expired)
      next.delete(subChatId)
      appStore.set(expiredUserQuestionsAtom, next)
    }
    return
  }
  if (chunk.type === "ask-user-question-timeout") {
    // Timed out: keep it visible as expired.
    const timedOut = dropPending(subChatId, chunk.toolUseId)
    if (timedOut) {
      const expired = new Map(appStore.get(expiredUserQuestionsAtom))
      expired.set(subChatId, timedOut)
      appStore.set(expiredUserQuestionsAtom, expired)
    }
    return
  }
  if (chunk.type === "ask-user-question-result") {
    const results = new Map(appStore.get(askUserQuestionResultsAtom))
    results.set(chunk.toolUseId, chunk.result)
    appStore.set(askUserQuestionResultsAtom, results)
    dropPending(subChatId, chunk.toolUseId)
  }
}
