"use client"

import * as React from "react"
import { cn } from "../../lib/utils"
import { Kbd } from "./kbd"
import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip"

export interface IconActionProps extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "children"> {
  /** The name: the tooltip and the accessible name (the button shows no text). */
  label: string
  /** Shown in the tooltip, e.g. "⌘I". */
  shortcut?: string
  /** Red on hover: deletes or discards something. */
  danger?: boolean
  /** A toggle that is on. */
  pressed?: boolean
  /** A small count over the icon ("3"); 0, "" or undefined shows nothing. */
  badge?: number | string
  /** Replaces the badge position classes (a glyph that needs the count further out). */
  badgeClassName?: string
  /** sm = 24 px, md = 28 px (default). */
  size?: "sm" | "md"
  side?: "top" | "bottom" | "left" | "right"
  /** Skip the built-in look (a feature that styles the button itself through className). */
  bare?: boolean
  children: React.ReactNode
}

/**
 * An icon-only button with a tooltip and an aria-label: toolbars, headers and
 * tab strips carry icons, not text. Keep text on a screen's primary action,
 * dialog buttons and menu items.
 */
export const IconAction = React.forwardRef<HTMLButtonElement, IconActionProps>(function IconAction(
  { label, shortcut, danger, pressed, badge, badgeClassName, size = "md", side = "bottom", bare, className, children, type = "button", ...rest },
  ref,
) {
  const showBadge = badge !== undefined && badge !== null && badge !== 0 && badge !== ""
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          ref={ref}
          type={type}
          aria-label={showBadge ? `${label}: ${badge}` : label}
          aria-pressed={pressed}
          data-danger={danger ? "" : undefined}
          className={cn(
            !bare && [
              "relative inline-flex flex-shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors",
              "hover:bg-foreground/[0.06] hover:text-foreground disabled:pointer-events-none disabled:opacity-40",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              size === "sm" ? "size-6 [&_svg]:size-3.5" : "size-7 [&_svg]:size-4",
              pressed && "bg-foreground/[0.06] text-foreground",
              danger && "hover:text-negative",
            ],
            bare && danger && "is-danger",
            bare && pressed && "is-on",
            className,
          )}
          {...rest}
        >
          {children}
          {showBadge && (
            <span aria-hidden className={cn("pointer-events-none absolute min-w-3.5 rounded-full bg-foreground/[0.08] px-1 text-center text-[10px] font-medium leading-[14px] tabular-nums text-foreground", badgeClassName ?? "-right-1 -top-0.5")}>
              {badge}
            </span>
          )}
        </button>
      </TooltipTrigger>
      <TooltipContent side={side}>
        {label}
        {shortcut && <Kbd>{shortcut}</Kbd>}
      </TooltipContent>
    </Tooltip>
  )
})
