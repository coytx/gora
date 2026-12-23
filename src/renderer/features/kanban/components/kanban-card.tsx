import { memo } from "react"
import { useT } from "../../../lib/i18n"
import { AnimatePresence, motion } from "motion/react"
import { useTimeAgo } from "../lib/time-ago-clock"
import { cn } from "../../../lib/utils"
import type { SubChatStatus } from "../lib/derive-status"
import { LoadingDot, QuestionIcon, ArchiveIcon } from "../../../components/ui/icons"
import { Pin, Subagents } from "../../../icons/gora"
import type { BackgroundStatus } from "../../background-tasks/model"
import { SubagentStatusMark } from "../../background-tasks/subagent-status-mark"
import { Checkbox } from "../../../components/ui/checkbox"
import { ProjectIcon } from "../../../components/ui/project-icon"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "../../../components/ui/context-menu"

export interface KanbanCardData {
  id: string
  name: string | null
  chatId: string
  chatName: string | null
  projectName: string | null
  /** The project the chat belongs to: its icon, or the generated glyph, leads the project line. */
  project?: { id: string; iconAssetId?: string | null; iconPath?: string | null; updatedAt?: string | Date | null; gitOwner?: string | null; gitProvider?: string | null } | null
  branch: string | null
  mode: "plan" | "agent"
  status: SubChatStatus
  /** The chat's task did not finish: failed, cancelled or stalled. */
  outcome?: "failed" | "cancelled" | "stalled"
  hasUnseenChanges: boolean
  hasPendingPlan: boolean
  hasPendingQuestion: boolean
  createdAt: Date
  updatedAt: Date | null
  isDraft?: boolean
  stats?: { fileCount: number; additions: number; deletions: number }
  isPinned?: boolean
  isSelected?: boolean
  /** A sub-agent of the main agent (not a chat): its card shows the engine and opens that helper beside the main chat. */
  subagent?: { itemId: string; engine: string; title: string; status: BackgroundStatus; /** Set on the by-status summary card: how many sub-agents it stands for. */ count?: number }
  /** The swimlane it belongs to when it is not its project's (`group-by-project.ts`). */
  lane?: string
}

interface KanbanCardProps {
  card: KanbanCardData
  isMultiSelectMode: boolean
  onCardClick: (card: KanbanCardData, e: React.MouseEvent) => void
  onCheckboxClick: (e: React.MouseEvent, chatId: string) => void
  onTogglePin: (chatId: string) => void
  onRename: (chat: { id: string; name: string | null }) => void
  onArchive: (chatId: string) => void
  onCopyBranch: (branch: string) => void
  onExportChat: (params: { chatId: string; format: "markdown" | "json" | "text" }) => void
  onCopyChat: (params: { chatId: string; format: "markdown" | "json" | "text" }) => void
}

export const KanbanCard = memo(function KanbanCard({
  card,
  isMultiSelectMode,
  onCardClick,
  onCheckboxClick,
  onTogglePin,
  onRename,
  onArchive,
  onCopyBranch,
  onExportChat,
  onCopyChat,
}: KanbanCardProps) {
  const t = useT()
  const timeAgo = useTimeAgo(card.updatedAt || card.createdAt)
  const onClick = (e: React.MouseEvent) => onCardClick(card, e)

  // Build display text: projectName + branch (if exists)
  const displayText = card.branch
    ? card.projectName
      ? `${card.projectName} • ${card.branch}`
      : card.branch
    : card.projectName || t("shell.board.card.localProject")

  // Status flags
  const isLoading = card.status === "in-progress"
  const hasUnseenChanges = card.hasUnseenChanges
  const hasPendingPlan = card.hasPendingPlan
  const hasPendingQuestion = card.hasPendingQuestion

  // Show status indicator if there's something to show (pin has lowest priority)
  const showStatusIndicator = hasPendingQuestion || isLoading || hasPendingPlan || hasUnseenChanges || card.isPinned

  // Card content (shared between draft and regular cards)
  const cardContent = (
    <div className="flex items-start gap-3">
      {/* Checkbox for multi-select mode */}
      {isMultiSelectMode && !card.isDraft && (
        <div className="pt-0.5 flex-shrink-0">
          <Checkbox
            checked={card.isSelected}
            onClick={(e) => onCheckboxClick(e, card.chatId)}
            className="h-4 w-4"
          />
        </div>
      )}

      {/* Content */}
      <div className="flex-1 min-w-0 flex flex-col gap-1">
        {/* First row: name + status indicator (справа!) */}
        <div className="flex items-center gap-1">
          <span className="truncate block text-body flex-1">
            {card.name || t("shell.board.card.newChat")}
          </span>

          {/* Status indicator container - справа от названия */}
          {!isMultiSelectMode && (
            <div className="flex-shrink-0 w-4 h-4 flex items-center justify-center relative">
              {/* Indicator - absolute, скрывается при hover */}
              {showStatusIndicator && (
                <div className="absolute inset-0 flex items-center justify-center transition-opacity duration-150 group-hover:opacity-0">
                  <AnimatePresence mode="wait">
                    {hasPendingQuestion ? (
                      <motion.div
                        key="question"
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        exit={{ opacity: 0 }}
                        transition={{ duration: 0.15, ease: [0.2, 0, 0, 1] }}
                      >
                        <QuestionIcon className="size-3 text-wait" />
                      </motion.div>
                    ) : isLoading ? (
                      <motion.div
                        key="loading"
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        exit={{ opacity: 0 }}
                        transition={{ duration: 0.15, ease: [0.2, 0, 0, 1] }}
                      >
                        <LoadingDot snake isLoading={true} className="size-3 text-muted-foreground" />
                      </motion.div>
                    ) : hasPendingPlan ? (
                      <motion.div
                        key="plan"
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        exit={{ opacity: 0 }}
                        transition={{ duration: 0.15, ease: [0.2, 0, 0, 1] }}
                        className="size-2 rounded-full bg-wait"
                      />
                    ) : hasUnseenChanges ? (
                      <motion.div
                        key="unseen"
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        exit={{ opacity: 0 }}
                        transition={{ duration: 0.15, ease: [0.2, 0, 0, 1] }}
                      >
                        <LoadingDot isLoading={false} className="size-3 text-muted-foreground" />
                      </motion.div>
                    ) : card.isPinned ? (
                      <motion.div
                        key="pinned"
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        exit={{ opacity: 0 }}
                        transition={{ duration: 0.15, ease: [0.2, 0, 0, 1] }}
                      >
                        <Pin className="size-3 text-muted-foreground/60" />
                      </motion.div>
                    ) : null}
                  </AnimatePresence>
                </div>
              )}

              {/* Archive button - absolute, appears on hover */}
              {!card.isDraft && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation()
                    onArchive(card.chatId)
                  }}
                  tabIndex={-1}
                  className="absolute inset-0 flex items-center justify-center text-muted-foreground hover:text-foreground active:text-foreground transition-[opacity,color] duration-150 ease-out opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto"
                  aria-label={t("shell.board.card.archive")}
                >
                  <ArchiveIcon className="h-4 w-4" />
                </button>
              )}
            </div>
          )}
        </div>

        {/* Second row: project/branch + stats + time */}
        <div className="flex items-center gap-2 text-meta text-muted-foreground/60 min-w-0">
          {card.outcome && (
            <span className={cn("flex-shrink-0", card.outcome === "failed" ? "text-red-600 dark:text-red-400" : card.outcome === "stalled" ? "text-wait" : "text-muted-foreground")}>
              {t(`shell.board.card.outcome.${card.outcome}`)}
            </span>
          )}
          {card.project && <ProjectIcon project={card.project} className="h-3.5 w-3.5" />}
          <span className="truncate flex-1 min-w-0">{displayText}</span>
          <div className="flex items-center gap-2 flex-shrink-0">
            {card.stats && (card.stats.additions > 0 || card.stats.deletions > 0) && (
              <>
                <span className="text-green-600 dark:text-green-400">
                  +{card.stats.additions}
                </span>
                <span className="text-red-600 dark:text-red-400">
                  -{card.stats.deletions}
                </span>
              </>
            )}
            <span>{timeAgo}</span>
          </div>
        </div>
      </div>
    </div>
  )

  // A sub-agent is not a chat: no pin, rename, export or archive, only «open». A quiet one-line card (outline, no fill),
  // so it does not pass for a project chat. The engine is in the tooltip: the card is narrow and the title matters more.
  if (card.subagent) {
    const sub = card.subagent
    return (
      <button
        type="button"
        onClick={onClick}
        data-subagent-card={sub.itemId}
        title={[sub.title, sub.engine].filter(Boolean).join(" · ")}
        className="group relative flex w-full cursor-pointer items-center gap-2 rounded-[14px] border border-hairline px-3 py-1.5 text-left transition-colors duration-75 hover:bg-fill-1"
      >
        <Subagents className="size-3.5 flex-shrink-0 text-muted-foreground" aria-hidden />
        <span className="block min-w-0 flex-1 truncate text-body">{card.name}</span>
        <SubagentStatusMark status={sub.status} label={sub.status === "failed" || sub.status === "interrupted" ? t("shell.board.subagent.failed") : undefined} />
      </button>
    )
  }

  // Don't show context menu for drafts
  if (card.isDraft) {
    return (
      <button
        type="button"
        onClick={onClick}
        className={cn(
          "w-full text-left py-2 px-3 cursor-pointer group relative rounded-[14px]",
          "bg-fill-1 hover:bg-fill-2 transition-colors duration-75",
        )}
      >
        {cardContent}
      </button>
    )
  }

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <button
          type="button"
          onClick={onClick}
          className={cn(
            "w-full text-left py-2 px-3 cursor-pointer group relative rounded-[14px]",
            "bg-fill-1 hover:bg-fill-2 transition-colors duration-75",
            card.isSelected && "bg-fill-3"
          )}
        >
          {cardContent}
        </button>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-48">
        <ContextMenuItem onClick={() => onTogglePin(card.chatId)}>
          {card.isPinned ? t("shell.board.card.unpin") : t("shell.board.card.pin")}
        </ContextMenuItem>
        <ContextMenuItem onClick={() => onRename({ id: card.chatId, name: card.name })}>
          {t("shell.board.card.rename")}
        </ContextMenuItem>
        {card.branch && (
          <ContextMenuItem onClick={() => onCopyBranch(card.branch!)}>
            {t("shell.board.card.copyBranch")}
          </ContextMenuItem>
        )}
        <ContextMenuSub>
          <ContextMenuSubTrigger>{t("shell.board.card.export")}</ContextMenuSubTrigger>
          <ContextMenuSubContent sideOffset={6} alignOffset={-4}>
            <ContextMenuItem onClick={() => onExportChat({ chatId: card.chatId, format: "markdown" })}>
              {t("shell.board.card.downloadMarkdown")}
            </ContextMenuItem>
            <ContextMenuItem onClick={() => onExportChat({ chatId: card.chatId, format: "json" })}>
              {t("shell.board.card.downloadJson")}
            </ContextMenuItem>
            <ContextMenuItem onClick={() => onExportChat({ chatId: card.chatId, format: "text" })}>
              {t("shell.board.card.downloadText")}
            </ContextMenuItem>
            <ContextMenuSeparator />
            <ContextMenuItem onClick={() => onCopyChat({ chatId: card.chatId, format: "markdown" })}>
              {t("shell.board.card.copyMarkdown")}
            </ContextMenuItem>
            <ContextMenuItem onClick={() => onCopyChat({ chatId: card.chatId, format: "json" })}>
              {t("shell.board.card.copyJson")}
            </ContextMenuItem>
            <ContextMenuItem onClick={() => onCopyChat({ chatId: card.chatId, format: "text" })}>
              {t("shell.board.card.copyText")}
            </ContextMenuItem>
          </ContextMenuSubContent>
        </ContextMenuSub>
        {typeof window !== "undefined" && window.desktopApi && (
          <ContextMenuItem onClick={() => window.desktopApi?.newWindow({ chatId: card.chatId })}>
            {t("shell.board.card.newWindow")}
          </ContextMenuItem>
        )}
        <ContextMenuSeparator />
        <ContextMenuItem onClick={() => onArchive(card.chatId)}>
          {t("shell.board.card.archive")}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
})
