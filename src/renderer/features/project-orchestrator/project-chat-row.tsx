import { memo } from "react"
import { SnakeAnim } from "../../components/ui/snake"
import { useAtomValue } from "jotai"
import { toast } from "sonner"
import { cn } from "../../lib/utils"
import { isDesktopAtom } from "../../lib/atoms"
import { useResolvedHotkeyDisplay } from "../../lib/hotkeys"
import { EntityActionsButton, EntityContextMenu, type EntityAction } from "../dashboard/entity-actions"
import { Kbd } from "../../components/ui/kbd"
import { Checkbox } from "../../components/ui/checkbox"
import { TypewriterText } from "../../components/ui/typewriter-text"
import { ArchiveIcon, LoadingDot } from "../../components/ui/icons"
import { exportChat, copyChat } from "../agents/lib/export-chat"
import { Pin } from "../../icons/gora"
import { isActiveTaskStatus, TaskStatusDot, taskEngineLabel, taskReasonText, taskStatusLabel } from "./task-status"
import type { TaskAttention } from "../../../shared/task-attention"
import { useT } from "../../lib/i18n"
import type { SelectionModifiers } from "./chat-selection"
import type { SelectionKey } from "./use-chat-selection"

/** A chat as the sidebar needs it (subset of `chats.list`). */
export interface SidebarChat {
  id: string
  name: string | null
  branch: string | null
  updatedAt: Date | null
  /** When the chat was created: the list is ordered by it, so rows hold still while an agent works. */
  createdAt?: Date | null
  projectId: string | null
}

export interface ProjectChatRowTask {
  id: string
  title: string
  /** Title without the topic prefix shared with sibling tasks. */
  shortTitle?: string
  status: string
  provider: string
  model?: string | null
  effort?: string | null
  execution?: { resolvedModel?: string | null } | null
  attention?: TaskAttention | null
  dismissed?: boolean
  waitingFor?: "main" | "owner" | null
  waiting?: { durable?: boolean; reason?: string; until?: number } | null
}

export interface ProjectChatRowProps {
  chat: SidebarChat
  /** Present when this chat is a task chat of the main chat. */
  task?: ProjectChatRowTask
  globalIndex: number
  isSelected: boolean
  isFocused: boolean
  isLoading: boolean
  hasUnseenChanges: boolean
  hasPendingPlan: boolean
  hasPendingQuestion: boolean
  /** Where the chat's newest result stands (from «Результаты»): waiting for the owner, accepted or rejected. */
  resultState?: "waiting" | "accepted" | "rejected"
  stats?: { additions: number; deletions: number }
  isJustCreated: boolean
  onOpen: (chatId: string) => void
  onArchive: (chatId: string) => void
  onRename: (chat: { id: string; name: string }) => void
  onCopyBranch: (branch: string) => void
  onDelete: (chatId: string) => void
  onCancelTask?: (taskId: string) => void
  /** «Повторить» with the suggested model (the picker lives in the task header). */
  onRetryTask?: (taskId: string) => void
  onDismissTask?: (taskId: string) => void
  onResolveTask?: (taskId: string) => void
  isPinned?: boolean
  onTogglePin?: (chatId: string, pinned: boolean) => void
  onMouseEnter: (chatId: string, chatName: string | null, element: HTMLElement, globalIndex: number) => void
  onMouseLeave: () => void
  /** The row took (true) or lost (false) keyboard focus: same intent as the pointer resting on it (cache warm-up). */
  onPrefetchIntent?: (chatId: string, active: boolean) => void
  nameRefCallback: (chatId: string, el: HTMLSpanElement | null) => void
  formatTime: (dateStr: string) => string
  /** Multi-select: the row can be selected (task chats and the main chat cannot). */
  selectable?: boolean
  /** The row is in the multi-selection. */
  isChecked?: boolean
  /** Some row is selected: every checkbox stays visible. */
  selectionMode?: boolean
  /** Every click on the row; true when it changed the selection instead of opening the chat (a plain click ends it). */
  onSelectClick?: (chatId: string, modifiers: SelectionModifiers) => boolean
  /** A key on the row (Space toggles, Shift+↑/↓ extends the range); true when it was used for the selection. */
  onSelectKey?: (chatId: string, key: SelectionKey) => boolean
  /** The checkbox in the row's gutter. */
  onToggleChecked?: (chatId: string) => void
  /** While the row is part of a multi-selection its menu acts on the whole selection. */
  bulkActions?: EntityAction[]
}

/** A chat younger than this shows its age in the row. */
export const RECENT_CHAT_MS = 24 * 60 * 60 * 1000

/** One child chat of a project: a task chat or a chat the user started. */
export const ProjectChatRow = memo(function ProjectChatRow({
  chat, task, globalIndex, isSelected, isFocused, isLoading, hasUnseenChanges, hasPendingPlan, hasPendingQuestion, resultState,
  stats, isJustCreated, onOpen, onArchive, onRename, onCopyBranch, onDelete, onCancelTask, onRetryTask, onDismissTask, onResolveTask,
  isPinned = false, onTogglePin, onMouseEnter, onMouseLeave, onPrefetchIntent, nameRefCallback, formatTime,
  selectable = false, isChecked = false, selectionMode = false, onSelectClick, onSelectKey, onToggleChecked, bulkActions,
}: ProjectChatRowProps) {
  const t = useT()
  const isDesktop = useAtomValue(isDesktopAtom)
  const archiveHotkey = useResolvedHotkeyDisplay("archive-workspace")
  const displayName = task?.title ?? chat.name ?? ""
  const rowName = task?.shortTitle ?? displayName
  const time = formatTime((chat.updatedAt ?? new Date()).toISOString())
  const hasStats = Boolean(stats && (stats.additions > 0 || stats.deletions > 0))

  // What this chat is now: a dot, no words. Waiting for the owner is the one warm dot (as on «Главный чат»).
  const stateWord = task ? null
    : isLoading ? "working"
    : hasPendingQuestion || hasPendingPlan || resultState === "waiting" ? "waiting"
    : resultState ?? null

  // One status at the right, in the column of the time: a dot or the time, never both
  const status = task
    ? <TaskStatusDot snake="running" status={task.status} waitingFor={task.waitingFor} waiting={task.waiting} />
    : hasPendingQuestion
      ? <span role="img" className="inline-flex h-4 w-4 items-center justify-center" aria-label={t("macDock.chatRow.waitingReply")}><SnakeAnim kind="question" size={16} /></span>
      : isLoading
        ? <LoadingDot snake isLoading={true} className="h-3 w-3 text-muted-foreground" />
        : hasPendingPlan
          ? <span role="img" className="h-2 w-2 rounded-full bg-warning" aria-label={t("macDock.chatRow.planWaiting")} />
          : stateWord === "waiting"
            ? <span role="img" className="h-2 w-2 rounded-full bg-warning" aria-label={t("macDock.chatRow.state.waiting")} />
            : hasUnseenChanges
              ? <LoadingDot isLoading={false} className="h-3 w-3 text-muted-foreground" />
              : null

  // The age only where it helps: a chat touched in the last day. Older ones say it in the tooltip.
  const isRecent = Date.now() - (chat.updatedAt ?? new Date()).getTime() < RECENT_CHAT_MS
  const reason = task ? taskReasonText(task) : null
  const tooltip = task
    ? `${t("macDock.chatRow.taskTooltip", { title: task.title, status: taskStatusLabel(task), provider: taskEngineLabel(task) })}${reason ? `\n${reason}` : ""}`
    : displayName
      ? [displayName, stateWord ? t(`macDock.chatRow.state.${stateWord}`) : null, time].filter(Boolean).join(" · ")
      : undefined
  const failed = task?.status === "failed" && !task.dismissed
  const waiting = task?.status === "needs_input" || task?.status === "stalled"

  const actions: EntityAction[] = [
    { id: "open", label: t("common.open"), onSelect: () => onOpen(chat.id) },
    { id: "rename", label: t("macDock.chatRow.renameChat"), onSelect: () => onRename({ id: chat.id, name: displayName }) },
    { id: "pin", label: isPinned ? t("macDock.chatRow.unpin") : t("macDock.chatRow.pin"), hidden: !onTogglePin, onSelect: () => onTogglePin?.(chat.id, !isPinned) },
    { id: "branch", label: t("macDock.chatRow.copyBranch"), hidden: !chat.branch, onSelect: () => onCopyBranch(chat.branch!) },
    {
      id: "export", label: t("macDock.chatRow.export"), children: [
        { id: "md", label: t("macDock.chatRow.downloadMarkdown"), onSelect: () => exportChat({ chatId: chat.id, format: "markdown" }) },
        { id: "json", label: t("macDock.chatRow.downloadJson"), onSelect: () => exportChat({ chatId: chat.id, format: "json" }) },
        { id: "text", label: t("macDock.chatRow.downloadText"), onSelect: () => exportChat({ chatId: chat.id, format: "text" }) },
        { id: "copy-md", label: t("macDock.chatRow.copyMarkdown"), separatorBefore: true, onSelect: () => copyChat({ chatId: chat.id, format: "markdown" }) },
        { id: "copy-json", label: t("macDock.chatRow.copyJson"), onSelect: () => copyChat({ chatId: chat.id, format: "json" }) },
        { id: "copy-text", label: t("macDock.chatRow.copyText"), onSelect: () => copyChat({ chatId: chat.id, format: "text" }) },
      ],
    },
    {
      id: "window", label: t("macDock.chatRow.openInNewWindow"), hidden: !isDesktop,
      onSelect: () => {
        void window.desktopApi?.newWindow({ chatId: chat.id }).then((result) => {
          if (result?.blocked) {
            toast.info(t("macDock.chatRow.alreadyOpen"), { description: t("macDock.chatRow.switching"), duration: 3000 })
          }
        })
      },
    },
    {
      id: "archive", separatorBefore: true, onSelect: () => onArchive(chat.id),
      label: <span className="flex flex-1 items-center justify-between gap-3">{t("macDock.chatRow.archiveChat")}{archiveHotkey && <Kbd>{archiveHotkey}</Kbd>}</span>,
    },
    { id: "retry", label: t("common.retry"), hidden: !(task && failed && onRetryTask), onSelect: () => task && onRetryTask?.(task.id) },
    { id: "dismiss", label: t("macDock.chatRow.dismiss"), hidden: !(task && failed && onDismissTask), onSelect: () => task && onDismissTask?.(task.id) },
    { id: "resolve", label: t("macDock.chatRow.markResolved"), hidden: !(task && waiting && onResolveTask), onSelect: () => task && onResolveTask?.(task.id) },
    { id: "cancel", label: t("macDock.chatRow.cancelTask"), hidden: !(task && onCancelTask && isActiveTaskStatus(task.status)), onSelect: () => task && onCancelTask?.(task.id) },
    { id: "delete", label: t("macDock.chatRow.deleteChat"), destructive: true, separatorBefore: true, onSelect: () => onDelete(chat.id) },
  ]

  const menuActions = isChecked && bulkActions ? bulkActions : actions

  return (
    <EntityContextMenu actions={menuActions}>
        <div
          data-chat-item
          data-chat-index={globalIndex}
          data-chat-id={chat.id}
          role="button"
          tabIndex={0}
          title={tooltip}
          aria-current={isSelected ? "page" : undefined}
          // Shift-click selects a range of rows, not the text under the pointer
          onMouseDown={(e) => { if (selectable && e.shiftKey) e.preventDefault() }}
          onClick={(e) => {
            if (onSelectClick?.(chat.id, { toggle: e.metaKey || e.ctrlKey, range: e.shiftKey })) return
            onOpen(chat.id)
          }}
          onKeyDown={(e) => {
            // Keys on the row itself (not on its menu button) drive the selection
            if (selectable && e.target === e.currentTarget && onSelectKey?.(chat.id, { key: e.key, shift: e.shiftKey, toggle: e.metaKey || e.ctrlKey, alt: e.altKey })) {
              e.preventDefault()
              return
            }
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault()
              onOpen(chat.id)
            }
          }}
          onMouseEnter={(e) => onMouseEnter(chat.id, displayName, e.currentTarget, globalIndex)}
          onMouseLeave={onMouseLeave}
          onFocus={(e) => { if (e.target === e.currentTarget) onPrefetchIntent?.(chat.id, true) }}
          onBlur={(e) => { if (e.target === e.currentTarget) onPrefetchIntent?.(chat.id, false) }}
          className={cn(
            "group relative flex min-h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-left text-caption transition-[background-color,color,transform] duration-150 active:scale-[0.99]",
            isSelected
              ? "bg-foreground/[.08] text-foreground shadow-[inset_0_0_0_1px_hsl(var(--foreground)/.08)]"
              : isChecked ? "bg-foreground/[.06] text-foreground"
              : isFocused ? "bg-foreground/5 text-foreground" : "text-muted-foreground hover:bg-foreground/5 hover:text-foreground",
          )}
        >
          {/* The checkbox sits on the project's tree line, left of the row: shown on hover, always while selecting */}
          {selectable && onToggleChecked && (
            <span
              className={cn(
                "absolute left-[-21px] top-1/2 flex -translate-y-1/2 items-center justify-center rounded-sm bg-background transition-opacity duration-150",
                selectionMode || isChecked ? "opacity-100" : "pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-visible:opacity-100",
              )}
              onClick={(e) => e.stopPropagation()}
              onMouseDown={(e) => e.stopPropagation()}
            >
              <Checkbox
                checked={isChecked}
                onCheckedChange={() => onToggleChecked(chat.id)}
                aria-label={t("macDock.projects.selection.select", { name: displayName || t("macDock.chatRow.newChat") })}
                // The row takes the keyboard (Space toggles it): one tab stop per row
                tabIndex={-1}
                className="size-3.5 cursor-pointer"
              />
            </span>
          )}
          <span ref={(el) => nameRefCallback(chat.id, el)} className="block min-w-0 flex-1 truncate">
            {task ? rowName : <TypewriterText text={chat.name || ""} placeholder={t("macDock.chatRow.newChat")} id={chat.id} isJustCreated={isJustCreated} showPlaceholder={true} />}
            {task && failed && reason && (
              <span className="block truncate text-meta text-negative">{reason}</span>
            )}
          </span>
          {isPinned && <Pin className="h-4 w-4 shrink-0 text-muted-foreground" aria-label={t("macDock.chatRow.pinned")} />}
          {/* Meta column: the stats, then one slot for the status dot or the time. Task rows: the dot says enough. */}
          <span className="ml-auto flex shrink-0 items-center gap-2 text-meta tabular-nums text-muted-foreground group-hover:hidden">
            {!task && hasStats && stats && <>
              <span className="text-positive">+{stats.additions}</span>
              <span className="text-negative">−{stats.deletions}</span>
            </>}
            <span className="flex w-10 items-center justify-end">{status ?? (task || !isRecent ? null : time)}</span>
          </span>
          {!task && (
            <button
              type="button"
              tabIndex={-1}
              aria-label={t("macDock.chatRow.archiveChat")}
              onClick={(e) => { e.stopPropagation(); onArchive(chat.id) }}
              className="hidden shrink-0 items-center justify-center text-muted-foreground hover:text-foreground group-hover:flex"
            >
              <ArchiveIcon className="h-4 w-4" />
            </button>
          )}
          <EntityActionsButton actions={actions} label={t("macDock.chatRow.chatActions", { name: displayName || t("macDock.chatRow.newChat") })}
            className="hidden size-5 group-hover:inline-flex data-[state=open]:inline-flex" />
        </div>
    </EntityContextMenu>
  )
})
