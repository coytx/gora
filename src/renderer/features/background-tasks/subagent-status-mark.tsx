"use client"

import { Check, X } from "../../icons/gora"
import { SnakeAnim } from "../../components/ui/snake"
import { cn } from "../../lib/utils"
import type { BackgroundStatus } from "./model"

/**
 * How a sub-agent's status is drawn, one map for the Hub header's list and the task board:
 * running the working pixel snake, waiting (stalled, needs an answer) an amber dot, queued a hollow dot, done a check,
 * stopped by the owner a grey cross, failed / interrupted / unknown a red cross. The 16 px snake sprite overflows the 12 px column evenly.
 */
export type SubagentMarkKind = "running" | "waiting" | "queued" | "done" | "stopped" | "failed"

export function subagentMarkKind(status: BackgroundStatus): SubagentMarkKind {
  switch (status) {
    case "running": return "running"
    case "stalled":
    case "needs_input": return "waiting"
    case "queued": return "queued"
    case "done": return "done"
    case "stopped": return "stopped"
    default: return "failed"
  }
}

/** A status that ended badly: the row shows its reason in red. */
export const isSubagentFailure = (status: BackgroundStatus): boolean => subagentMarkKind(status) === "failed"

/** One 12 px column, so the titles of running and finished rows start at the same place. */
export function SubagentStatusMark({ status, label, className }: { status: BackgroundStatus; label?: string; className?: string }) {
  const kind = subagentMarkKind(status)
  return (
    <span className={cn("flex size-3 shrink-0 items-center justify-center", className)} data-status-mark={kind} {...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })}>
      {kind === "running" ? <SnakeAnim kind="working" size={16} className="shrink-0" />
        : kind === "waiting" ? <span className="size-2 rounded-full bg-wait" />
        : kind === "queued" ? <span className="size-2 rounded-full border border-muted-foreground/60" />
        : kind === "done" ? <Check className="size-3 text-muted-foreground" />
        : kind === "stopped" ? <X className="size-3 text-muted-foreground" />
        : <X className="size-3 text-negative" />}
    </span>
  )
}
