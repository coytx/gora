"use client"

import { memo } from "react"
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from "../../../components/ui/hover-card"
import { cn } from "../../../lib/utils"
import { formatNumber, translate, useT } from "../../../lib/i18n"

export interface AgentMessageMetadata {
  model?: string
  sessionId?: string
  totalCostUsd?: number
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
  finalTextId?: string
  durationMs?: number
  resultSubtype?: string
  /** Live only: what the engine is doing while nothing is shown yet (tools / request / thinking). */
  phase?: string
  /** Live only, with phase `queued`: the requests in front of this one on a local model's single slot. */
  queuedAhead?: number
  /** The turn was stopped before its answer was complete (runs/interrupted-turn.ts). */
  interrupted?: boolean
  /** The agent ran out of steps with work left (agent-kit/loop.ts): the row says so and offers «Продолжить». */
  stepLimit?: { steps: number; max: number }
  /** The server restarted in the middle of this turn (agent-kit/resume.ts): what was done is kept; the row offers «Продолжить». */
  resumable?: { reason: string; unfinished?: string[] }
  /** How many times the turn's context was condensed into a summary (agent-kit/compaction.ts). */
  compactions?: number
}

/** The event the «Продолжить» button of a step-limit row raises; the chat of that sub-chat sends the continue message. */
export const CONTINUE_TURN_EVENT = "gora:continue-turn"

interface AgentMessageUsageProps {
  metadata?: AgentMessageMetadata
  isStreaming?: boolean
}

function formatTokens(tokens: number): string {
  if (tokens >= 1000) {
    return translate("chatTools.usage.thousands", { value: formatNumber(tokens / 1000, { maximumFractionDigits: 1 }) })
  }
  return formatNumber(tokens)
}

function formatDuration(ms: number): string {
  if (ms < 1000) {
    return translate("chatTools.usage.ms", { value: formatNumber(ms) })
  }
  const seconds = ms / 1000
  if (seconds < 60) {
    return translate("chatTools.usage.seconds", { value: formatNumber(seconds, { maximumFractionDigits: 1 }) })
  }
  const minutes = Math.floor(seconds / 60)
  const remainingSeconds = Math.round(seconds % 60)
  return translate("chatTools.usage.minutes", { min: minutes, sec: String(remainingSeconds).padStart(2, "0") })
}

export const AgentMessageUsage = memo(function AgentMessageUsage({
  metadata,
  isStreaming = false,
}: AgentMessageUsageProps) {
  const t = useT()
  if (!metadata || isStreaming) return null

  const {
    model,
    inputTokens = 0,
    outputTokens = 0,
    totalTokens = 0,
    durationMs,
    resultSubtype,
  } = metadata

  const hasUsage = inputTokens > 0 || outputTokens > 0

  if (!hasUsage) return null

  const normalizedModel = typeof model === "string" ? model.toLowerCase() : ""
  const isCodexModel =
    normalizedModel.includes("codex") || normalizedModel.startsWith("gpt-")
  const displayTokens = isCodexModel
    ? inputTokens + outputTokens
    : totalTokens || inputTokens + outputTokens

  return (
    <HoverCard openDelay={400} closeDelay={100}>
      <HoverCardTrigger asChild>
        <button
          aria-label={t("chatTools.usage.tokensLabel", { count: formatNumber(displayTokens) })}
          className={cn(
            "h-5 px-1 flex items-center text-meta rounded-md tabular-nums",
            "text-muted-foreground hover:text-foreground hover:bg-muted/50",
            "transition-colors duration-150 ease-out",
          )}
        >
          <span className="font-mono">{t("chatTools.usage.tokShort", { value: formatTokens(displayTokens) })}</span>
        </button>
      </HoverCardTrigger>
      <HoverCardContent
        sideOffset={4}
        align="end"
        className="w-auto pt-2 px-2 pb-0 shadow-sm rounded-lg border-hairline overflow-hidden"
      >
        <div className="space-y-2 pb-2">
          {/* Status & Duration group */}
          {(resultSubtype || (durationMs !== undefined && durationMs > 0)) && (
            <div className="space-y-1">
              {resultSubtype && (
                <div className="flex justify-between text-meta gap-4">
                  <span className="text-muted-foreground">{t("chatTools.usage.status")}</span>
                  <span className="font-mono text-foreground">
                    {resultSubtype === "success" ? t("chatTools.usage.done") : t("chatTools.usage.error")}
                  </span>
                </div>
              )}

              {durationMs !== undefined && durationMs > 0 && (
                <div className="flex justify-between text-meta gap-4">
                  <span className="text-muted-foreground">{t("chatTools.usage.duration")}</span>
                  <span className="font-mono text-foreground">
                    {formatDuration(durationMs)}
                  </span>
                </div>
              )}
            </div>
          )}

          {/* Tokens group */}
          {displayTokens > 0 && (
            <div className="flex justify-between text-meta gap-4 pt-1 mt-1 border-t border-hairline">
              <span className="text-muted-foreground">{t("chatTools.usage.tokens")}</span>
              <span className="font-mono font-medium text-foreground">
                {formatNumber(displayTokens)}
              </span>
            </div>
          )}
        </div>
      </HoverCardContent>
    </HoverCard>
  )
})
