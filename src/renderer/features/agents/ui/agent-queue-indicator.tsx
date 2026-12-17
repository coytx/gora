"use client"

import { splitTelegramHeader } from "../../../../shared/telegram-header"
import { memo, useState, useCallback, useEffect } from "react"
import { useT } from "../../../lib/i18n"
import { attachmentSummary, attachmentSummaryParts } from "../utils/attachment-summary"
import { ChevronDown, SkipForward, X } from "../../../icons/gora"
import { motion, AnimatePresence } from "motion/react"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "../../../components/ui/tooltip"
import { cn } from "../../../lib/utils"
import type { AgentQueueItem } from "../lib/queue-utils"
import { RenderFileMentions } from "../mentions/render-file-mentions"
import { getWindowId } from "../../../contexts/WindowContext"

// Window-scoped key so each window has its own queue expanded state
const getQueueExpandedKey = () => `${getWindowId()}:agent-queue-expanded`

// Queue item row component
const QueueItemRow = memo(function QueueItemRow({
  item,
  onRemove,
  onSendNow,
}: {
  item: AgentQueueItem
  onRemove?: (itemId: string) => void
  onSendNow?: (itemId: string) => void
}) {
  const t = useT()
  const handleRemove = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation()
      onRemove?.(item.id)
    },
    [item.id, onRemove]
  )

  const handleSendNow = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation()
      onSendNow?.(item.id)
    },
    [item.id, onSendNow]
  )

  // Attachment summary by type (same wording as the sent message bubble)
  const attachmentParts = attachmentSummaryParts({
    images: item.images?.length || 0,
    files: item.files?.length || 0,
    quotes: item.textContexts?.length || 0,
    pasted: item.pastedTexts?.length || 0,
    code: item.diffTextContexts?.length || 0,
  })

  return (
    <div className="flex items-center gap-2 px-3 py-1 text-meta hover:bg-muted/50 transition-colors cursor-default">
      {item.message ? (
        <span className="truncate flex-1 text-foreground">
          <RenderFileMentions text={splitTelegramHeader(item.message).body} />
        </span>
      ) : attachmentParts.length > 0 ? (
        <span className="truncate flex-1 text-muted-foreground">
          {attachmentSummary({
            images: item.images?.length || 0,
            files: item.files?.length || 0,
            quotes: item.textContexts?.length || 0,
            pasted: item.pastedTexts?.length || 0,
            code: item.diffTextContexts?.length || 0,
          })}
        </span>
      ) : null}
      {attachmentParts.length > 0 && (
        <span className="flex-shrink-0 text-muted-foreground text-meta">
          +{attachmentParts.join(", ")}
        </span>
      )}
      <div className="flex items-center gap-1">
        {onSendNow && (
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                onClick={handleSendNow}
                aria-label={t("chatTools.queue.sendNow")}
                title={t("chatTools.queue.sendNow")}
                className="flex-shrink-0 p-1 hover:bg-foreground/10 rounded-sm text-muted-foreground hover:text-foreground transition-colors"
              >
                <SkipForward className="w-4 h-4" />
              </button>
            </TooltipTrigger>
            <TooltipContent side="top">{t("chatTools.queue.sendNow")}</TooltipContent>
          </Tooltip>
        )}
        {onRemove && (
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                onClick={handleRemove}
                aria-label={t("chatTools.queue.remove")}
                title={t("chatTools.queue.remove")}
                className="flex-shrink-0 p-1 hover:bg-foreground/10 rounded-sm text-muted-foreground hover:text-foreground transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            </TooltipTrigger>
            <TooltipContent side="top">{t("chatTools.queue.remove")}</TooltipContent>
          </Tooltip>
        )}
      </div>
    </div>
  )
})

interface AgentQueueIndicatorProps {
  queue: AgentQueueItem[]
  onRemoveItem?: (itemId: string) => void
  onSendNow?: (itemId: string) => void
  isStreaming?: boolean
  /** Whether there's a status card below this one - affects border radius */
  hasStatusCardBelow?: boolean
}

export const AgentQueueIndicator = memo(function AgentQueueIndicator({
  queue,
  onRemoveItem,
  onSendNow,
  isStreaming = false,
  hasStatusCardBelow = false,
}: AgentQueueIndicatorProps) {
  const t = useT()
  // Load expanded state from localStorage (window-scoped)
  const [isExpanded, setIsExpanded] = useState(() => {
    if (typeof window === "undefined") return true
    const saved = localStorage.getItem(getQueueExpandedKey())
    return saved !== null ? saved === "true" : true // Default to expanded
  })

  // Save expanded state to localStorage (window-scoped)
  useEffect(() => {
    localStorage.setItem(getQueueExpandedKey(), String(isExpanded))
  }, [isExpanded])

  if (queue.length === 0) {
    return null
  }

  return (
    <div
      className={cn(
        // The frame (border, radius, background) belongs to the stack wrapper in chat-view-inner
        "overflow-hidden flex flex-col"
      )}
    >
      {/* Header - at top */}
      <div
        role="button"
        tabIndex={0}
        onClick={() => setIsExpanded(!isExpanded)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault()
            setIsExpanded(!isExpanded)
          }
        }}
        aria-expanded={isExpanded}
        aria-label={isExpanded ? t("chatTools.queue.collapse") : t("chatTools.queue.expand")}
        className="flex items-center justify-between pr-1 pl-3 h-8 cursor-pointer hover:bg-muted/50 transition-colors duration-150 rounded-sm"
      >
        <div className="flex items-center gap-2 text-meta flex-1 min-w-0">
          <ChevronDown
            className={cn(
              "w-4 h-4 text-muted-foreground transition-transform duration-200",
              !isExpanded && "-rotate-90"
            )}
          />
          <span className="text-meta text-muted-foreground">
            {t("chatTools.queue.queued", { count: queue.length })}
          </span>
        </div>

      </div>

      {/* Expanded content - queue items */}
      <AnimatePresence initial={false}>
        {isExpanded && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.15, ease: [0.2, 0, 0, 1] }}
            className="overflow-hidden"
          >
            <div className="border-t border-border max-h-[200px] overflow-y-auto">
              {queue.map((item) => (
                <QueueItemRow
                  key={item.id}
                  item={item}
                  onRemove={onRemoveItem}
                  onSendNow={onSendNow}
                />
              ))}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
})
