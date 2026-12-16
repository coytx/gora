"use client"

import { useAtomValue } from "jotai"
import { memo, useEffect, useRef, useState } from "react"
import { Check, ChevronRight, CircleStop, X } from "../../../icons/gora"
import { SnakeAnim } from "../../../components/ui/snake"
import { TextShimmer } from "../../../components/ui/text-shimmer"
import { Tooltip, TooltipContent, TooltipTrigger } from "../../../components/ui/tooltip"
import { useLocale, useT } from "../../../lib/i18n"
import { cn } from "../../../lib/utils"
import { selectedProjectAtom } from "../atoms"
import { ToolDetails } from "./agent-tool-details"
import { buildRowModel } from "./agent-tool-model"
import { getToolStatus, type McpToolInfo } from "./agent-tool-registry"
import { areToolPropsEqual, formatToolDuration, getToolTiming } from "./agent-tool-utils"

export type ToolRowStatus = "pending" | "done" | "error" | "interrupted"

export function StatusIcon({ status }: { status: ToolRowStatus }) {
  if (status === "pending") return <SnakeAnim kind="working" size={16} />
  if (status === "error") return <X className="size-3 shrink-0 text-negative" />
  if (status === "interrupted") return <CircleStop className="size-3 shrink-0 text-muted-foreground" />
  return <Check className="size-3 shrink-0 text-muted-foreground" />
}

export interface ToolRowShellProps {
  icon?: React.ComponentType<{ className?: string }>
  status: ToolRowStatus
  verb: string
  /** One line. */
  target?: React.ReactNode
  tooltip?: string
  stat?: { added: number; removed: number } | null
  note?: string
  duration?: string
  /** «Ошибка» / «Прервано» next to the status. */
  statusLabel?: string
  mono?: boolean
  open: boolean
  onToggle: () => void
  /** A control at the end of the row (not part of the toggle). */
  trailing?: React.ReactNode
  nested?: boolean
  expandLabel: string
  partType?: string
  /** false: a plain line (nothing opens under it): no chevron, no button role. Default true. */
  expandable?: boolean
}

/**
 * The one look of a step of the action log: status icon, tool icon, verb, target, +added −removed, duration,
 * chevron. Every row of every tool, and the group and subagent rows, are drawn by it.
 */
export function ToolRowShell(props: ToolRowShellProps) {
  const { icon: Icon, status, verb, target, tooltip, stat, note, duration, statusLabel, mono, open, onToggle, trailing, nested, expandLabel, partType, expandable = true } = props
  const targetNode = target ? (
    <span className={cn("min-w-0 truncate font-normal text-muted-foreground", mono && "font-mono")}>{target}</span>
  ) : null
  return (
    <div
      role={expandable ? "button" : undefined}
      tabIndex={expandable ? 0 : undefined}
      aria-expanded={expandable ? open : undefined}
      aria-label={expandable ? expandLabel : undefined}
      data-tool-row
      data-part-type={partType}
      data-status={status}
      onClick={expandable ? onToggle : undefined}
      onKeyDown={(event) => {
        if (!expandable) return
        if (event.target !== event.currentTarget) return
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault()
          onToggle()
        }
      }}
      className={cn(
        "group flex h-6 min-w-0 items-center gap-2 rounded-md px-2 text-meta text-ink-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
        expandable && "cursor-pointer",
        nested && "pl-3",
      )}
    >
      <span className="flex w-4 shrink-0 items-center justify-center">
        <StatusIcon status={status} />
      </span>
      {Icon && <Icon className="size-3.5 shrink-0 text-muted-foreground" />}
      <span className="shrink-0 whitespace-nowrap font-medium">
        {status === "pending" ? (
          <TextShimmer as="span" duration={1.2} className="inline-flex h-4 items-center text-meta leading-none">
            {verb}
          </TextShimmer>
        ) : (
          verb
        )}
      </span>
      {targetNode &&
        (tooltip ? (
          <Tooltip>
            <TooltipTrigger asChild>{targetNode}</TooltipTrigger>
            <TooltipContent side="top" className="flex max-w-none items-center justify-center px-2 py-1">
              <span className="whitespace-nowrap font-mono text-meta text-muted-foreground">{tooltip}</span>
            </TooltipContent>
          </Tooltip>
        ) : (
          targetNode
        ))}
      {stat && (stat.added > 0 || stat.removed > 0) && (
        <span className="flex shrink-0 gap-1 tabular-nums">
          {stat.added > 0 && <span className="text-positive">+{stat.added}</span>}
          {stat.removed > 0 && <span className="text-negative">−{stat.removed}</span>}
        </span>
      )}
      {note && <span className="shrink-0 whitespace-nowrap font-normal text-muted-foreground">{note}</span>}
      <span className="flex-1" />
      {statusLabel && <span className={cn("shrink-0", status === "error" ? "text-negative" : "text-muted-foreground")}>{statusLabel}</span>}
      {duration && <span className="shrink-0 tabular-nums text-muted-foreground">{duration}</span>}
      {trailing}
      {expandable && <ChevronRight
        className={cn(
          "size-4 shrink-0 text-muted-foreground opacity-40 transition-[opacity,transform] group-hover:opacity-100",
          open && "rotate-90 opacity-100",
        )}
      />}
    </div>
  )
}

export function toolRowStatus(status: { isPending: boolean; isError: boolean; isInterrupted: boolean }): ToolRowStatus {
  if (status.isPending) return "pending"
  if (status.isInterrupted) return "interrupted"
  return status.isError ? "error" : "done"
}

interface ToolRowProps {
  part: any
  chatStatus?: string
  /** The part is an MCP call: its labels come from the server and tool names. */
  mcpInfo?: McpToolInfo
  nested?: boolean
}

function areRowPropsEqual(prev: ToolRowProps, next: ToolRowProps): boolean {
  if (prev.nested !== next.nested) return false
  if (prev.mcpInfo !== next.mcpInfo) {
    const a = prev.mcpInfo
    const b = next.mcpInfo
    if (!a || !b || a.serverName !== b.serverName || a.toolName !== b.toolName || a.displayName !== b.displayName || a.category !== b.category) return false
  }
  return areToolPropsEqual(prev, next)
}

/** A step of the action log: the row, and under it, in place, the details of any tool. */
export const ToolRow = memo(function ToolRow({ part, chatStatus, mcpInfo, nested }: ToolRowProps) {
  const t = useT()
  const locale = useLocale()
  const projectPath = useAtomValue(selectedProjectAtom)?.path
  const status = getToolStatus(part, chatStatus)
  const model = buildRowModel(part, { mcpInfo, isPending: status.isPending, projectPath })
  const rowStatus = toolRowStatus(status)
  const [open, setOpen] = useState(false)

  // A failed command stays visible: its output opens once when it fails.
  const autoOpened = useRef(false)
  const failedCommand = part.type === "tool-Bash" && status.isError
  useEffect(() => {
    if (failedCommand && !autoOpened.current) {
      autoOpened.current = true
      setOpen(true)
    }
  }, [failedCommand])

  const settled = !status.isPending && !status.isInterrupted
  const duration = settled ? formatToolDuration(getToolTiming(part).durationMs, t, locale) : ""
  return (
    <div data-tool-type={part.type}>
      <ToolRowShell
        icon={model.icon}
        status={rowStatus}
        verb={model.verb}
        target={model.target}
        tooltip={model.tooltip}
        stat={model.stat}
        note={model.note}
        duration={duration}
        statusLabel={rowStatus === "error" ? t("chatTools.row.error") : rowStatus === "interrupted" ? t("chatTools.row.interrupted") : undefined}
        mono={part.type === "tool-Bash"}
        open={open}
        onToggle={() => setOpen((value) => !value)}
        nested={nested}
        expandLabel={open ? t("chatTools.row.collapse") : t("chatTools.row.expand")}
        partType={part.type}
      />
      {open && <ToolDetails part={part} mcp={model.isMcp} isPending={status.isPending} isInterrupted={status.isInterrupted} title={`${model.verb} ${model.target}`.trim()} />}
    </div>
  )
}, areRowPropsEqual)
