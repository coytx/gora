"use client"

import { memo, useState, useEffect, useRef } from "react"
import { translate, useT } from "../../../lib/i18n"
import { ChevronRight } from "../../../icons/gora"
import { cn } from "../../../lib/utils"
import { ChatMarkdownRenderer } from "../../../components/chat-markdown-renderer"
import { SnakeAnim } from "../../../components/ui/snake"
import { TextShimmer } from "../../../components/ui/text-shimmer"
import { AgentToolInterrupted } from "./agent-tool-interrupted"
import { areToolPropsEqual } from "./agent-tool-utils"
import { thinkingStatus } from "./agent-thinking-status"

interface ThinkingToolPart {
  type: string
  state: string
  input?: {
    text?: string
  }
  output?: {
    completed?: boolean
  }
  startedAt?: number
}

interface AgentThinkingToolProps {
  part: ThinkingToolPart
  chatStatus?: string
}

function formatElapsedTime(ms: number): string {
  if (ms < 1000) return ""
  const seconds = Math.floor(ms / 1000)
  if (seconds < 60) return translate("chatTools.thinkingTool.seconds", { value: seconds })
  const minutes = Math.floor(seconds / 60)
  const remainingSeconds = seconds % 60
  if (remainingSeconds === 0) return translate("chatTools.thinkingTool.minutes", { value: minutes })
  return translate("chatTools.thinkingTool.minutesSeconds", { min: minutes, sec: String(remainingSeconds).padStart(2, "0") })
}

export const AgentThinkingTool = memo(function AgentThinkingTool({
  part,
  chatStatus,
}: AgentThinkingToolProps) {
  const t = useT()
  const isPending =
    part.state !== "output-available" && part.state !== "output-error"
  const isActivelyStreaming = chatStatus === "streaming" || chatStatus === "submitted"
  const isStreaming = isPending && isActivelyStreaming
  const isInterrupted = isPending && !isActivelyStreaming && chatStatus !== undefined

  // Folded from the start: the raw stream is long English fragments. The header carries one short live line instead
  const [isExpanded, setIsExpanded] = useState(false)
  const scrollRef = useRef<HTMLDivElement>(null)
  const wasStreamingRef = useRef(isStreaming)

  // Auto-collapse when streaming ends (transition from true -> false)
  useEffect(() => {
    if (wasStreamingRef.current && !isStreaming) {
      setIsExpanded(false)
    }
    wasStreamingRef.current = isStreaming
  }, [isStreaming])

  // Elapsed time — ticks every second while streaming
  const startedAtRef = useRef(part.startedAt || Date.now())
  const [elapsedMs, setElapsedMs] = useState(0)

  useEffect(() => {
    if (!isStreaming) return
    const tick = () => setElapsedMs(Date.now() - startedAtRef.current)
    tick()
    const interval = setInterval(tick, 1000)
    return () => clearInterval(interval)
  }, [isStreaming])

  // Track whether content overflows the scroll container
  const [isOverflowing, setIsOverflowing] = useState(false)

  // Auto-scroll when expanded during streaming + check overflow
  useEffect(() => {
    if (isStreaming && isExpanded && scrollRef.current) {
      const el = scrollRef.current
      setIsOverflowing(el.scrollHeight > el.clientHeight)
      el.scrollTop = el.scrollHeight
    }
  }, [part.input?.text, isStreaming, isExpanded])

  const thinkingText = part.input?.text || ""

  // Folded, the header is all there is: no first words of the raw (English) stream. Streaming: the status line
  const status = isStreaming ? thinkingStatus(thinkingText) : null

  const elapsedDisplay = isStreaming ? formatElapsedTime(elapsedMs) : ""

  if (isInterrupted && !thinkingText) {
    return <AgentToolInterrupted toolName={t("chatTools.thinkingTool.thought")} />
  }
  // Finished thinking with no readable text (redacted/empty) is just noise.
  if (!isStreaming && !thinkingText.trim()) return null

  return (
    <div>
      {/* Header - always visible, clickable to toggle */}
      <div
        onClick={() => setIsExpanded(!isExpanded)}
        className="group flex items-start gap-2 py-0 min-h-5 px-2 cursor-pointer"
      >
        <div className="flex-1 min-w-0 flex items-center gap-1">
          <div className="text-meta flex items-center gap-2 min-w-0">
            {isStreaming && <span className="flex w-3 shrink-0 items-center justify-center"><SnakeAnim kind="working" size={16} /></span>}
            <span className="font-medium whitespace-nowrap flex-shrink-0">
              {isStreaming ? (
                <TextShimmer
                  as="span"
                  duration={1.2}
                  className="inline-flex items-center text-meta leading-none h-4 m-0"
                >
                  {status ? `${t("chatTools.thinkingTool.thinking")} · ${t(`chatTools.thinkingTool.status.${status}`)}` : t("chatTools.thinkingTool.thinking")}
                </TextShimmer>
              ) : (
                <span className="text-ink-secondary">{t("chatTools.thinkingTool.thought")}</span>
              )}
            </span>
            {/* Elapsed time */}
            {elapsedDisplay && (
              <span className="text-muted-foreground tabular-nums flex-shrink-0">
                {elapsedDisplay}
              </span>
            )}
            {/* Chevron */}
            <ChevronRight
              className={cn(
                "w-4 h-4 text-muted-foreground transition-transform duration-200 ease-out flex-shrink-0",
                isExpanded && "rotate-90",
                !isExpanded && "opacity-0 group-hover:opacity-100",
              )}
            />
          </div>
        </div>
      </div>

      {/* Content - expanded while streaming, collapsible after */}
      {isExpanded && thinkingText && (
        <div className="relative mt-1">
          {/* Top gradient fade when streaming */}
          <div
            className={cn(
              "absolute inset-x-0 top-0 h-8 bg-gradient-to-b from-background to-transparent z-10 pointer-events-none transition-opacity duration-200",
              isStreaming && isOverflowing ? "opacity-100" : "opacity-0",
            )}
          />
          <div
            ref={scrollRef}
            className={cn(
              "px-2",
              isStreaming && "overflow-y-auto scrollbar-hide max-h-36",
            )}
          >
            <ChatMarkdownRenderer content={thinkingText} size="sm" isStreaming={isStreaming} />
          </div>
        </div>
      )}
    </div>
  )
}, areToolPropsEqual)
