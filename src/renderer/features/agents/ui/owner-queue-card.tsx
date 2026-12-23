"use client"

import { memo } from "react"
import { toast } from "sonner"
import { useT } from "../../../lib/i18n"
import { trpc } from "../../../lib/trpc"
import { cn } from "../../../lib/utils"
import { ArrowUp } from "../../../icons/gora"

/**
 * The owner's messages that wait behind the turn of a project's main agent. They do not cancel it: they start the next
 * turn when it ends (several of them as one). «Прервать и отправить сейчас» replaces the turn at once; the project's
 * tasks and subagents keep running either way. Empty (and invisible) for every other chat.
 */
export function useOwnerQueue(subChatId: string, enabled: boolean) {
  const query = trpc.runs.ownerQueue.useQuery({ subChatId }, { enabled, refetchInterval: enabled ? (state) => (state.state.data?.length ? 1500 : 4000) : false })
  return query.data ?? []
}

export const OwnerQueueCard = memo(function OwnerQueueCard({
  subChatId,
  entries,
  hasCardBelow,
}: {
  subChatId: string
  entries: ReadonlyArray<{ id: string; preview: string }>
  hasCardBelow: boolean
}) {
  const t = useT()
  const sendNow = trpc.runs.sendQueuedNow.useMutation({
    onError: () => toast.error(t("chat.view.ownerQueue.sendFailed")),
  })
  if (entries.length === 0) return null
  return (
    <div
      data-testid="owner-queue-card"
      className="overflow-hidden flex flex-col"
    >
      <div className="flex items-center justify-between gap-2 pr-1 pl-3 min-h-8">
        <span className="text-meta text-muted-foreground min-w-0">
          {t("chat.view.ownerQueue.title", { count: entries.length })}
        </span>
        <button
          type="button"
          disabled={sendNow.isPending}
          onClick={() => sendNow.mutate({ subChatId })}
          className="flex shrink-0 items-center gap-1 rounded-sm px-2 py-1 text-meta text-muted-foreground hover:bg-foreground/10 hover:text-foreground transition-colors disabled:opacity-50"
        >
          <ArrowUp className="size-3.5" />
          {t("chat.view.ownerQueue.sendNow")}
        </button>
      </div>
      <div className="border-t border-border max-h-[160px] overflow-y-auto">
        {entries.map((entry) => (
          <div key={entry.id} className="px-3 py-1 text-meta text-foreground truncate">
            {entry.preview || t("chat.view.ownerQueue.attachment")}
          </div>
        ))}
      </div>
      <p className="px-3 pb-1.5 text-meta text-muted-foreground">{t("chat.view.ownerQueue.hint")}</p>
    </div>
  )
})
