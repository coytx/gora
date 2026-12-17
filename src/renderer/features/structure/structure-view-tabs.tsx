"use client"

import type { KeyboardEvent } from "react"
import type { Zap } from "../../icons/gora"
import { cn } from "../../lib/utils"
import { Tip } from "./structure-tip"
import type { StructureViewMode } from "./structure-filter-model"

export interface StructureViewTab<V extends string = StructureViewMode> {
  value: V
  icon: typeof Zap
  /** The number under the view (null: nothing to count yet). */
  count: number | null
  /** The short word of the view; shown beside the number only on the active tab. */
  label: string
  /** The tooltip and accessible name: the view and what its number counts. */
  tip: string
  testId: string
}

/**
 * The view switch of the «Структура» tab: one icon with a number per view (services or parts, tables, processes,
 * actions), so the counts that describe the backend are also the way to look at it. The active view shows its word
 * then the number («Карта 4») and rests on a quiet neutral surface; the others are an icon and a number, the words are the tooltip. A narrow header
 * drops the active word too.
 */
export function StructureViewTabs<V extends string = StructureViewMode>({ tabs, value, onChange, showLabel, words, ariaLabel }: { tabs: readonly StructureViewTab<V>[]; value: V; onChange: (next: V) => void; showLabel: boolean; /** Every view by its word and no icons (where the strip has the room): "counts" also shows every number, "plain" only the active one. */ words?: "counts" | "plain"; ariaLabel: string }) {
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return
    const index = tabs.findIndex((tab) => tab.value === value)
    const next = tabs[(index + (event.key === "ArrowRight" ? 1 : tabs.length - 1) + tabs.length) % tabs.length]
    if (!next) return
    event.preventDefault()
    onChange(next.value)
    event.currentTarget.querySelector<HTMLElement>(`[data-value="${next.value}"]`)?.focus()
  }
  return (
    <div role="tablist" aria-label={ariaLabel} className="flex h-7 min-w-0 flex-shrink-0 items-center gap-0.5" onKeyDown={move} data-testid="structure-view-tabs">
      {tabs.map((tab) => {
        const active = tab.value === value
        const Icon = tab.icon
        return (
          <Tip key={tab.value} label={tab.tip}>
          <button
            type="button"
            role="tab"
            aria-selected={active}
            tabIndex={active ? 0 : -1}
            aria-label={tab.tip}
            data-value={tab.value}
            data-testid={tab.testId}
            data-count={tab.count ?? undefined}
            onClick={() => onChange(tab.value)}
            className={cn(
              "flex h-7 flex-shrink-0 items-center gap-1 rounded-md text-meta tabular-nums transition-colors", words ? "px-2" : "px-1.5",
              active ? "bg-foreground/[0.08] text-foreground" : "text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground",
            )}
          >
            {words ? null : <Icon className={cn("h-3.5 w-3.5 flex-shrink-0", active ? "text-foreground" : "text-muted-foreground")} />}
            {words || (active && showLabel) ? <span className={cn("whitespace-nowrap", active && "font-medium")} data-testid={active ? "structure-view-label" : undefined}>{tab.label}</span> : null}
            {tab.count !== null && (words !== "plain" || active) ? <span className={words || (active && showLabel) ? "text-muted-foreground" : undefined}>{tab.count}</span> : null}
          </button>
          </Tip>
        )
      })}
    </div>
  )
}
