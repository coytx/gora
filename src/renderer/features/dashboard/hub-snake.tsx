"use client"

import { useMemo } from "react"
import { atom, useAtomValue } from "jotai"
import { SnakeAnim } from "../../components/ui/snake"
import { loadingSubChatsAtom } from "../agents/stores/sub-chat-status"

/**
 * The snake in the Hub header, 16 px tall, no background: it idles (holding its base frame) while the chat waits and runs the working
 * loop while an answer is generated. It subscribes to one boolean (is any sub-chat of this chat streaming), so the message list is
 * not involved and nothing re-renders on a token; the animation itself is CSS.
 */
export function HubSnake({ chatId }: { chatId: string }) {
  const busyAtom = useMemo(() => atom((get) => [...get(loadingSubChatsAtom).values()].includes(chatId)), [chatId])
  const busy = useAtomValue(busyAtom)
  return <SnakeAnim kind={busy ? "working" : "idle"} size={16} className="relative -top-px mr-1.5" />
}
