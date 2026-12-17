"use client"

import { memo } from "react"
import { toast } from "sonner"
import { IconAction } from "../../../components/ui/icon-action"
import { Telegram } from "../../../icons/gora"
import { useT } from "../../../lib/i18n"
import { trpc } from "../../../lib/trpc"

/**
 * «Ответы в Telegram» in the chat header: while it is on, this chat's answers are also sent to the owner's Telegram (the
 * chat linked to it, else the private chat with the bot). Off by default; hidden while the Telegram bot is not switched on.
 */
export const TelegramMirrorToggle = memo(function TelegramMirrorToggle({ chatId, size }: { chatId: string | null | undefined; size?: "sm" | "md" }) {
  const t = useT()
  const utils = trpc.useUtils()
  const state = trpc.telegram.mirror.useQuery({ chatId: chatId ?? "" }, { enabled: !!chatId, staleTime: 15_000 })
  const set = trpc.telegram.setMirror.useMutation({
    onSuccess: () => void utils.telegram.mirror.invalidate({ chatId: chatId ?? "" }),
    onError: () => toast.error(t("chat.header.tgMirrorFailed")),
  })
  if (!chatId || !state.data?.available) return null
  const on = state.data.enabled
  return (
    <div data-no-drag="" className="flex shrink-0 items-center" data-telegram-mirror="">
      <IconAction label={on ? t("chat.header.tgMirrorOn") : t("chat.header.tgMirror")} pressed={on} disabled={set.isPending} onClick={() => set.mutate({ chatId, enabled: !on })} size={size}>
        <Telegram className={on ? "text-primary" : undefined} />
      </IconAction>
    </div>
  )
})
