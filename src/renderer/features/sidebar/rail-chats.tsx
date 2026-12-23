import { useEffect, useRef, type RefObject } from "react"
import { Plus } from "../../icons/gora"
import { Popover, PopoverAnchor, PopoverContent } from "../../components/ui/popover"
import type { Translate } from "../../../shared/i18n"
import { readableChatName } from "../../../shared/mention-title"
import type { SidebarChatItem } from "./sidebar-model"

/** The project of the folded rail whose chats are shown beside its icon. */
export interface RailPeek {
  projectId: string
  /** The row it stands beside. */
  row: HTMLElement
  /** Opened from the keyboard: the focus moves into the card. */
  focus: boolean
}

export interface RailChatsProps {
  peek: RailPeek
  name: string
  chats: readonly SidebarChatItem[]
  selectedChatId: string | null
  /** The project's main chat is the open one. */
  mainActive: boolean
  t: Translate
  onOpenProject: () => void
  onOpenChat: (chatId: string) => void
  onNewChat: () => void
  onClose: () => void
  /** The pointer is over the card (it stays) or left it. */
  onHover: (inside: boolean) => void
}

/**
 * The chats of a project beside its icon on the folded rail: the name (its main chat) with «+», then every other chat.
 * It opens on hover and takes no focus then, so typing in the chat goes on; from the keyboard (→ on the icon) it takes it.
 */
export function RailChats({ peek, name, chats, selectedChatId, mainActive, t, onOpenProject, onOpenChat, onNewChat, onClose, onHover }: RailChatsProps) {
  const anchor = useRef<HTMLElement | null>(peek.row)
  anchor.current = peek.row
  const card = useRef<HTMLDivElement>(null)
  // The open chat is in view when the list is long
  useEffect(() => { card.current?.querySelector<HTMLElement>("[aria-current]")?.scrollIntoView?.({ block: "nearest" }) }, [peek.projectId])
  const pick = (action: () => void) => () => { onClose(); action() }
  const newChat = t("macDock.projects.newChatIn", { name })
  return (
    <Popover open onOpenChange={(open) => { if (!open) onClose() }}>
      <PopoverAnchor virtualRef={anchor as RefObject<HTMLElement>} />
      <PopoverContent
        key={peek.projectId}
        ref={card}
        side="right" align="start" sideOffset={14} collisionPadding={12} phoneSheet={false}
        className="gora-rail-chats"
        aria-label={t("shell.mainSidebar.projectChats", { name })}
        onOpenAutoFocus={(event) => { if (!peek.focus) event.preventDefault() }}
        onCloseAutoFocus={(event) => { event.preventDefault(); if (peek.focus) peek.row.querySelector<HTMLElement>(".gora-sb-row")?.focus() }}
        // A press on the icon itself is the icon's own business
        onInteractOutside={(event) => { if (peek.row.contains(event.target as Node)) event.preventDefault() }}
        onPointerEnter={() => onHover(true)}
        onPointerLeave={(event) => { if (event.pointerType !== "touch") onHover(false) }}
        onKeyDown={(event) => {
          if (event.key === "ArrowLeft") { event.preventDefault(); onClose(); return }
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return
          const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(".gora-rail-item"))
          const at = items.indexOf(document.activeElement as HTMLElement)
          event.preventDefault()
          items[(at + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus()
        }}
      >
        <div className="gora-rail-top">
          <button type="button" className="gora-rail-item gora-rail-name" aria-current={mainActive ? "page" : undefined} onClick={pick(onOpenProject)}><span title={name}>{name}</span></button>
          <button type="button" className="gora-rail-new" aria-label={newChat} title={newChat} onClick={pick(onNewChat)}><Plus size={14} aria-hidden="true" /></button>
        </div>
        {chats.length > 0 && (
          <div className="gora-rail-list">
            {chats.map((chat) => {
              const label = readableChatName(chat.name) || t("shell.subChats.untitled")
              return (
                <button key={chat.id} type="button" className="gora-rail-item" aria-current={chat.id === selectedChatId ? "page" : undefined} onClick={pick(() => onOpenChat(chat.id))}>
                  <span title={label}>{label}</span>
                  {chat.waiting && <i className="gora-sb-dot" role="img" aria-label={t("shell.mainSidebar.waiting")} title={t("shell.mainSidebar.waiting")} />}
                </button>
              )
            })}
          </div>
        )}
      </PopoverContent>
    </Popover>
  )
}
