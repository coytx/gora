"use client"

import { useSetAtom } from "jotai"
import { useCallback, useState } from "react"
import { toast } from "sonner"
import type { MadeUpItem, PassportQuestionView } from "../../../shared/passport"
import type { ResultCardView } from "../../../shared/preview-results"
import { useConfirm } from "../../components/ui/confirm-dialog"
import { appStore } from "../../lib/jotai-store"
import { useT } from "../../lib/i18n"
import { trpc } from "../../lib/trpc"
import { mainSiteChangedAtom, selectedAgentChatIdAtom } from "../agents/atoms"
import { createQueueItem, generateQueueId } from "../agents/lib/queue-utils"
import { useMessageQueueStore } from "../agents/stores/message-queue-store"
import { useAgentSubChatStore } from "../agents/stores/sub-chat-store"
import { dockDispatchAtom } from "../dock/dock-atoms"
import { passportDialogProjectIdAtom } from "./passport-atoms"

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** Show the chat itself: the dock gives the row back to the chat first when it is maximized. */
export function openChatOf(chatId: string): void {
  appStore.set(dockDispatchAtom, { type: "maximize", dock: null })
  appStore.set(selectedAgentChatIdAtom, chatId)
}

/**
 * Open the chat and give it a message from the owner; false when the chat did not load in time. It goes through the chat's own queue: sent at
 * once when the agent is free, and while it works the message waits in sight above the input, each one, instead of nowhere.
 */
export async function sendMessageToChat(chatId: string, message: string): Promise<boolean> {
  if (useAgentSubChatStore.getState().chatId !== chatId) openChatOf(chatId)
  // The chat's sub-chats load a moment after it is opened
  for (let tries = 0; tries < 60; tries++) {
    const { chatId: openId, activeSubChatId } = useAgentSubChatStore.getState()
    if (openId === chatId && activeSubChatId) {
      useMessageQueueStore.getState().addToQueue(activeSubChatId, createQueueItem(generateQueueId(), message))
      return true
    }
    await sleep(100)
  }
  return false
}

/**
 * «Принять», «Отклонить» and «Доработать…» of a result card, the same from the preview and from the feed. Accepting
 * goes through the same procedure as the preview's own button, so the card, the strip and the main site all follow.
 */
export function useResultActions() {
  const t = useT()
  const utils = trpc.useUtils()
  const confirm = useConfirm()
  const bumpMain = useSetAtom(mainSiteChangedAtom)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [conflicts, setConflicts] = useState<Record<string, true>>({})
  const accept = trpc.previewVersion.accept.useMutation()
  const reject = trpc.previewVersion.reject.useMutation()
  const undoMutation = trpc.results.undo.useMutation()
  const markRework = trpc.results.markRework.useMutation()
  const resolveMutation = trpc.passport.resolve.useMutation()
  const answerMutation = trpc.passport.answerNeed.useMutation()
  const stubMutation = trpc.passport.stubNeed.useMutation()
  const setPassportProject = useSetAtom(passportDialogProjectIdAtom)

  const refresh = useCallback(() => {
    void utils.results.list.invalidate()
    void utils.results.forChat.invalidate()
    void utils.results.pending.invalidate()
    void utils.previewVersion.status.invalidate()
    void utils.passport.get.invalidate()
  }, [utils])

  const sendToChat = sendMessageToChat

  return {
    busyId,
    conflicts,
    async accept(card: ResultCardView): Promise<void> {
      setBusyId(card.id)
      try {
        const result = await accept.mutateAsync({ chatId: card.chatId })
        if (result.ok) {
          setConflicts((prev) => {
            const { [card.id]: _gone, ...rest } = prev
            return rest
          })
          toast.success(t("chat.preview.version.acceptedToast"))
          bumpMain((n) => n + 1)
        } else if (result.code === "conflict") setConflicts((prev) => ({ ...prev, [card.id]: true }))
        else if (result.code === "made-up") toast.error(t("chat.preview.results.acceptBlocked"))
        else if (result.code === "main-dirty") toast.error(t("chat.preview.version.mainDirty"))
        else if (result.code === "nothing") toast.message(t("chat.preview.version.nothingToAccept"))
        else toast.error(t("chat.preview.version.acceptFailed"))
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error))
      } finally {
        setBusyId(null)
        refresh()
      }
    },
    async reject(card: ResultCardView): Promise<void> {
      const ok = await confirm({
        title: t("chat.preview.version.rejectTitle"),
        description: t("chat.preview.version.rejectBody"),
        confirmText: t("chat.preview.version.reject"),
        destructive: false,
      })
      if (!ok) return
      setBusyId(card.id)
      try {
        await reject.mutateAsync({ chatId: card.chatId })
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error))
      } finally {
        setBusyId(null)
        refresh()
      }
    },
    /** «Отменить»: ask first, then take the card's work back out of the main site. */
    async undo(card: ResultCardView): Promise<void> {
      const ok = await confirm({
        title: t("chat.preview.results.undoTitle"),
        description: t("chat.preview.results.undoBody"),
        confirmText: t("chat.preview.results.undo"),
        destructive: false,
      })
      if (!ok) return
      setBusyId(card.id)
      try {
        const result = await undoMutation.mutateAsync({ chatId: card.chatId })
        if (result.ok) {
          toast.success(t("chat.preview.results.undone"))
          bumpMain((n) => n + 1)
        } else if (result.code === "main-dirty") toast.error(t("chat.preview.results.undoMainDirty"))
        else if (result.code === "conflict") toast.error(t("chat.preview.results.undoConflict"))
        else toast.error(t("chat.preview.results.undoFailed"))
      } catch {
        toast.error(t("chat.preview.results.undoFailed"))
      } finally {
        setBusyId(null)
        refresh()
      }
    },
    /** The line goes to the same chat's agent; the card moves to «на доработке». */
    async rework(card: ResultCardView, text: string): Promise<void> {
      const sent = await sendToChat(card.chatId, text)
      if (!sent) {
        toast.error(t("chat.preview.results.reworkFailed"))
        return
      }
      await markRework.mutateAsync({ cardId: card.id }).catch(() => undefined)
      toast.success(t("chat.preview.results.reworkSent", { name: card.chatName || t("chat.preview.results.chatFallback") }))
      refresh()
    },
    async askResolve(card: ResultCardView): Promise<void> {
      const status = await utils.previewVersion.status.fetch({ chatId: card.chatId }).catch(() => null)
      const sent = await sendToChat(card.chatId, t("chat.preview.version.resolveMessage", { branch: status?.mainBranch ?? "main" }))
      if (sent) {
        await markRework.mutateAsync({ cardId: card.id }).catch(() => undefined)
        refresh()
      }
    },
    openChat: (card: ResultCardView) => openChatOf(card.chatId),
    openPassport: (projectId: string) => setPassportProject(projectId),
    /** Подтвердить / Заменить / Оставить как есть for one made-up item. A replacement also goes to the chat's agent. */
    async resolve(card: ResultCardView, item: MadeUpItem, action: "confirm" | "replace" | "keep", replacement?: string): Promise<void> {
      try {
        const result = await resolveMutation.mutateAsync({
          chatId: card.chatId,
          item: { key: item.key, kind: item.kind, value: item.value, ...(item.label ? { label: item.label } : {}), ...(item.needId ? { needId: item.needId } : {}) },
          action,
          ...(replacement ? { replacement } : {}),
        })
        if (action === "replace" && result.ok && replacement) {
          const message = item.source === "declared"
            ? t(item.value ? "chat.preview.results.answerMessage" : "chat.preview.results.answerMessageNoPlaceholder", { what: item.label ?? item.value, value: replacement, placeholder: item.value })
            : t("chat.preview.results.replaceMessage", { old: item.value, value: replacement })
          const sent = await sendToChat(card.chatId, message)
          if (sent) await markRework.mutateAsync({ cardId: card.id }).catch(() => undefined)
          else toast.error(t("chat.preview.results.reworkFailed"))
        }
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error))
      } finally {
        refresh()
      }
    },
    /** The answer of a question card: into the passport, then one line to that chat's agent. */
    async answerQuestion(question: PassportQuestionView, value: string): Promise<void> {
      try {
        const result = await answerMutation.mutateAsync({ needId: question.id, value })
        if (!result.ok) return
        const message = t(question.placeholder ? "chat.preview.results.answerMessage" : "chat.preview.results.answerMessageNoPlaceholder", { what: question.what, value: result.answer, placeholder: question.placeholder })
        const sent = await sendToChat(question.chatId, message)
        const name = question.chatName || t("chat.preview.results.chatFallback")
        if (sent) toast.success(t("chat.preview.results.questionAnswered", { name }))
        else toast.error(t("chat.preview.results.questionAnswerFailed"))
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error))
      } finally {
        refresh()
      }
    },
    async stubQuestion(question: PassportQuestionView): Promise<void> {
      await stubMutation.mutateAsync({ needId: question.id }).catch(() => undefined)
      refresh()
    },
  }
}
