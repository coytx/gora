"use client"

import type { ComponentType, KeyboardEvent } from "react"
import { cn } from "../../lib/utils"

/** Where a section stands: nothing to say, waiting for the owner, or done. Drawn as a small dot at the icon. */
export type RailMark = "review" | "done" | null

export interface RailItem<V extends string = string> {
  value: V
  label: string
  icon: ComponentType<{ className?: string; strokeWidth?: number }>
  testId: string
  /** The stage status as a dot; `note` says it in words (the tooltip and the accessible name). */
  mark?: RailMark
  note?: string
  /** What the section holds (screens, links): part of the tooltip, and `data-count`. */
  count?: number | null
  /** Extra data attributes of the button (the layer it belongs to). */
  layer?: string
}

const MARK: Record<Exclude<RailMark, null>, string> = { review: "bg-amber-500", done: "bg-emerald-500" }

/**
 * The rail of the Схема tab: every section of the tab as an icon with its word under it, always on screen. It stands at the left
 * edge (the dock, the maximised tab); on a phone-wide tab it lies across the top as one row of the same icons and words. An item is
 * one target, 48 px high with radius 8: the icon, 4 px, its word. The picked one rests on one neutral surface behind both; the items
 * stand 4 px apart with no lines between them. A dot at the icon says where the section's stage stands.
 */
export function SchemaRail<V extends string>({ items, value, onChange, across, slim, ariaLabel }: { items: readonly RailItem<V>[]; value: V; onChange: (next: V) => void; /** One row across the top (a phone). */ across: boolean; /** 56 px instead of 64 (a narrow dock). */ slim?: boolean; ariaLabel: string }) {
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    const fwd = across ? "ArrowRight" : "ArrowDown"
    const back = across ? "ArrowLeft" : "ArrowUp"
    if (event.key !== fwd && event.key !== back) return
    const index = items.findIndex((item) => item.value === value)
    const next = items[(index + (event.key === fwd ? 1 : items.length - 1)) % items.length]
    if (!next) return
    event.preventDefault()
    onChange(next.value)
    event.currentTarget.querySelector<HTMLElement>(`[data-value="${next.value}"]`)?.focus()
  }
  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      aria-orientation={across ? "horizontal" : "vertical"}
      onKeyDown={move}
      className={cn("flex flex-shrink-0 gap-1 border-border", across ? "h-[57px] w-full items-stretch border-b p-1" : cn("h-full flex-col items-stretch overflow-y-auto border-r py-2", slim ? "w-14 px-1" : "w-16 px-1.5"))}
      data-testid="structure-rail"
      data-across={across ? "1" : undefined}
    >
      {items.map((item) => {
        const active = item.value === value
        const Icon = item.icon
        return (
          <button
              key={item.value}
              type="button"
              role="tab"
              aria-selected={active}
              tabIndex={active ? 0 : -1}
              aria-label={item.note ? `${item.label}: ${item.note}` : item.label}
              title={item.note ? `${item.label} · ${item.note}` : item.label}
              data-value={item.value}
              data-layer={item.layer}
              data-mark={item.mark ?? undefined}
              data-count={item.count ?? undefined}
              data-testid={item.testId}
              onClick={() => onChange(item.value)}
              className={cn("flex h-12 min-w-0 flex-shrink-0 flex-col items-center justify-center gap-1 rounded-md outline-none transition-colors focus-visible:ring-1 focus-visible:ring-foreground/40", across ? "flex-1" : "w-full", active ? "bg-foreground/[0.1] text-foreground" : "text-foreground/65 hover:bg-foreground/[0.06] hover:text-foreground")}
            >
              <span className="relative flex h-[18px] w-[18px] flex-shrink-0 items-center justify-center">
                <Icon className="h-[18px] w-[18px]" strokeWidth={1.75} />
                {item.mark ? <span className={cn("absolute -right-1.5 -top-1 h-1.5 w-1.5 rounded-full", MARK[item.mark])} aria-hidden="true" data-testid="structure-rail-mark" /> : null}
              </span>
              <span className={cn("max-w-full truncate px-0.5 text-[0.6875rem] leading-[0.8125rem]", active && "font-medium")} data-testid={active ? "structure-layer-label" : undefined}>{item.label}</span>
            </button>
        )
      })}
    </div>
  )
}
