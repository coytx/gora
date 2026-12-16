"use client"

import { memo } from "react"
import { formatNumber, translate, useT } from "../../../lib/i18n"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "../../../components/ui/tooltip"
import { cn } from "../../../lib/utils"

/** The context ring appears from this share of the window; below it the number is noise next to the model. */
export const CONTEXT_SHOWN_FROM = 50

// Pre-computed token data to avoid re-computing on every render
export interface MessageTokenData {
  totalInputTokens: number
  totalOutputTokens: number
  totalCostUsd: number
  messageCount: number
  /** The model's window; null/undefined when nobody knows it (the meter then shows no percent). */
  contextWindow?: number | null
  /** The context is a character-count estimate, not an engine reading. */
  estimated?: boolean
}

interface AgentContextIndicatorProps {
  tokenData: MessageTokenData
  className?: string
  onCompact?: () => void
  isCompacting?: boolean
  disabled?: boolean
}

export function formatTokens(tokens: number): string {
  const short = (value: number) => formatNumber(value, { maximumFractionDigits: 1 })
  if (tokens >= 1_000_000) {
    return translate("chatTools.contextIndicator.million", { value: short(tokens / 1_000_000) })
  }
  if (tokens >= 1000) {
    return translate("chatTools.contextIndicator.thousand", { value: short(tokens / 1000) })
  }
  return formatNumber(tokens)
}

// Circular progress component: a 12px ring with a 1.5 stroke
function CircularProgress({
  percent,
  size = 12,
  strokeWidth = 1.5,
  className,
}: {
  percent: number
  size?: number
  strokeWidth?: number
  className?: string
}) {
  const radius = (size - strokeWidth) / 2
  const circumference = 2 * Math.PI * radius
  const offset = circumference - (percent / 100) * circumference

  return (
    <svg
      width={size}
      height={size}
      aria-hidden="true"
      className={cn("shrink-0 transform -rotate-90", className)}
    >
      {/* Background circle */}
      <circle
        cx={size / 2}
        cy={size / 2}
        r={radius}
        fill="none"
        stroke="currentColor"
        strokeWidth={strokeWidth}
        className="text-hairline-strong"
      />
      {/* Progress circle */}
      <circle
        cx={size / 2}
        cy={size / 2}
        r={radius}
        fill="none"
        stroke="currentColor"
        strokeWidth={strokeWidth}
        strokeDasharray={circumference}
        strokeDashoffset={offset}
        strokeLinecap="round"
        className="transition-[stroke-dashoffset] duration-150 text-muted-foreground"
      />
    </svg>
  )
}

export const AgentContextIndicator = memo(function AgentContextIndicator({
  tokenData,
  className,
  onCompact,
  isCompacting,
  disabled,
}: AgentContextIndicatorProps) {
  const t = useT()
  const contextTokens = tokenData.totalInputTokens
  const contextWindow = tokenData.contextWindow ?? null
  const percentUsed = contextWindow ? Math.min(100, (contextTokens / contextWindow) * 100) : null

  // An empty or roomy context says nothing: no ring, no «6 %». It shows when the window starts to fill.
  if (contextTokens === 0) return null
  // The window is unknown: the size alone, never a percent of a guessed window.
  if (percentUsed == null) {
    return (
      <Tooltip delayDuration={300}>
        <TooltipTrigger asChild>
          <div className={cn("flex h-7 cursor-default items-center px-1 text-meta tabular-nums text-muted-foreground", className)}>
            <span>{tokenData.estimated ? "≈" : ""}{formatTokens(contextTokens)}</span>
          </div>
        </TooltipTrigger>
        <TooltipContent side="top" sideOffset={8}>
          <p className="text-meta text-muted-foreground">{t("chatTools.contextIndicator.windowUnknown", { used: formatTokens(contextTokens) })}</p>
        </TooltipContent>
      </Tooltip>
    )
  }
  if (percentUsed < CONTEXT_SHOWN_FROM) return null

  // Whole percent in the label; never «0 %» once something is in the context
  const percentLabel = Math.max(1, Math.round(percentUsed))

  const isClickable = onCompact && !disabled && !isCompacting

  return (
    <Tooltip delayDuration={300}>
      <TooltipTrigger asChild>
        <div
          onClick={isClickable ? onCompact : undefined}
          className={cn(
            "flex h-7 items-center gap-1.5 px-1 text-meta tabular-nums text-muted-foreground",
            isClickable
              ? "cursor-pointer transition-colors hover:text-foreground"
              : "cursor-default",
            disabled && "opacity-50",
            className,
          )}
        >
          <CircularProgress
            percent={percentUsed}
            className={isCompacting ? "opacity-60" : undefined}
          />
          <span>{percentLabel}&nbsp;%</span>
        </div>
      </TooltipTrigger>
      <TooltipContent side="top" sideOffset={8}>
        <p className="text-meta">
          <span className="font-mono font-medium text-foreground">
            {formatNumber(percentUsed, { maximumFractionDigits: 1 })}&nbsp;%
          </span>
          <span className="text-muted-foreground mx-1">·</span>
          <span className="text-muted-foreground">
            {t(tokenData.estimated ? "chatTools.contextIndicator.ofContextEstimated" : "chatTools.contextIndicator.ofContext", { used: formatTokens(contextTokens), total: formatTokens(contextWindow!) })}
          </span>
        </p>
      </TooltipContent>
    </Tooltip>
  )
})
