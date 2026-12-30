import { useAtomValue } from "jotai"
import { useEffect, useRef } from "react"
import { trpc } from "../../../lib/trpc"
import { pendingUserQuestionsAtom } from "../atoms"
import { useDesktopNotifications } from "./use-desktop-notifications"

/** Questions that were not announced yet; `seen` remembers them, so one question makes one notification. */
export function takeNewQuestions<T extends { toolUseId: string }>(pending: Iterable<T>, seen: Set<string>): T[] {
  const fresh: T[] = []
  for (const question of pending) {
    if (seen.has(question.toolUseId)) continue
    seen.add(question.toolUseId)
    fresh.push(question)
  }
  return fresh
}

/** «Уведомления»: an agent of a chat open in this window asks something and waits. Focus and the switches are checked by `useDesktopNotifications`. */
export function useQuestionNotifier() {
  const pending = useAtomValue(pendingUserQuestionsAtom)
  const { notifyAgentNeedsInput } = useDesktopNotifications()
  const utils = trpc.useUtils()
  const seen = useRef(new Set<string>())
  useEffect(() => {
    for (const question of takeNewQuestions(pending.values(), seen.current)) {
      notifyAgentNeedsInput(utils.chats.get.getData({ id: question.parentChatId })?.name ?? "")
    }
  }, [pending, notifyAgentNeedsInput, utils])
}
