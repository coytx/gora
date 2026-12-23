/**
 * SegmentedControl — 2–4 mutually exclusive options with an animated pill.
 *
 *   <SegmentedControl
 *     options={[{ value: "a", label: "A", icon?: <Icon/>, disabled? }]}
 *     value={value}
 *     onChange={(v) => …}
 *     size="sm" | "md"
 *     fullWidth?
 *     aria-label="…"
 *   />
 */
import * as React from "react"
import { motion, useReducedMotion } from "motion/react"
import { cn } from "../../lib/utils"

export interface SegmentedOption<T extends string> {
  value: T
  label: React.ReactNode
  icon?: React.ReactNode
  disabled?: boolean
  title?: string
}

export interface SegmentedControlProps<T extends string> {
  options: SegmentedOption<T>[]
  value: T
  onChange: (value: T) => void
  size?: "sm" | "md"
  fullWidth?: boolean
  disabled?: boolean
  className?: string
  "aria-label"?: string
}

export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  size = "md",
  fullWidth,
  disabled,
  className,
  "aria-label": ariaLabel,
}: SegmentedControlProps<T>) {
  const layoutId = React.useId()
  const reduced = useReducedMotion()
  const rootRef = React.useRef<HTMLDivElement>(null)

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight" && e.key !== "Home" && e.key !== "End") return
    e.preventDefault()
    const enabled = options.filter((o) => !o.disabled)
    if (enabled.length === 0) return
    const idx = enabled.findIndex((o) => o.value === value)
    let next = idx
    if (e.key === "ArrowLeft") next = (idx - 1 + enabled.length) % enabled.length
    if (e.key === "ArrowRight") next = (idx + 1) % enabled.length
    if (e.key === "Home") next = 0
    if (e.key === "End") next = enabled.length - 1
    const target = enabled[next]!
    onChange(target.value)
    requestAnimationFrame(() => {
      rootRef.current?.querySelector<HTMLButtonElement>(`[data-value="${target.value}"]`)?.focus()
    })
  }

  return (
    <div
      ref={rootRef}
      role="radiogroup"
      aria-label={ariaLabel}
      onKeyDown={onKeyDown}
      className={cn(
        "inline-flex items-stretch rounded-md bg-muted p-1 text-muted-foreground",
        fullWidth && "flex w-full",
        disabled && "opacity-50 pointer-events-none",
        className,
      )}
    >
      {options.map((opt) => {
        const active = opt.value === value
        return (
          <button
            key={opt.value}
            type="button"
            role="radio"
            aria-checked={active}
            data-value={opt.value}
            data-state={active ? "on" : "off"}
            title={opt.title}
            disabled={opt.disabled}
            tabIndex={active ? 0 : -1}
            onClick={() => !opt.disabled && onChange(opt.value)}
            className={cn(
              "relative flex items-center justify-center gap-2 whitespace-nowrap rounded-sm font-medium transition-colors",
              size === "sm" ? "h-5 px-2 text-meta" : "h-6 px-3 text-body",
              fullWidth && "min-w-0 flex-auto px-2",
              active ? "text-foreground" : "hover:text-foreground",
              opt.disabled && "opacity-40 cursor-not-allowed",
            )}
          >
            {active && (
              <motion.span
                layoutId={layoutId}
                transition={reduced ? { duration: 0 } : { duration: 0.15, ease: [0.2, 0, 0, 1] }}
                className="absolute inset-0 rounded-sm bg-background shadow-soft ring-1 ring-black/5 dark:ring-white/10"
              />
            )}
            {opt.icon && <span className="relative z-[1] flex shrink-0 items-center [&>svg]:h-4 [&>svg]:w-4">{opt.icon}</span>}
            <span className="relative z-[1] min-w-0 truncate">{opt.label}</span>
          </button>
        )
      })}
    </div>
  )
}
