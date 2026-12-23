"use client"

import { useEffect, useRef, useState, type ReactNode } from "react"
import { Check, ChevronDown } from "../../icons/gora"
import { cn } from "../../lib/utils"

/** The one look of a control in a header row: 28 px high, radius 6, a neutral background on hover and when on. Never a coloured glyph. */
export const headerBtn = "flex h-7 flex-shrink-0 items-center justify-center gap-1 rounded-md text-body text-foreground/85 hover:bg-foreground/[0.08] hover:text-foreground disabled:text-foreground/35 disabled:hover:bg-transparent"
export const headerBtnOn = "bg-foreground/[0.1] text-foreground"
/** A glyph of a header row: 18 px, a 1.5 px line. */
export const headerIcon = { className: "h-[18px] w-[18px] flex-shrink-0", strokeWidth: 2 } as const

/**
 * A menu of words: a button that says what is picked (or «⋯»), and under it rows with text labels. Drawn in place (no portal), closes
 * on a pick, on Escape and on a press outside; a press inside a popover that one of its rows opened does not close it.
 */
export function TextMenu({ label, title, testId, align = "start", side = "bottom", chevron = true, className, width, children }: { label: ReactNode; title?: string; testId?: string; align?: "start" | "end"; /** `top`: the rows open above the button (it stands at the bottom of its strip). */ side?: "top" | "bottom"; chevron?: boolean; className?: string; width?: number; children: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLSpanElement | null>(null)
  useEffect(() => {
    if (!open) return
    const down = (e: PointerEvent) => {
      const el = e.target instanceof Element ? e.target : null
      if (el && (root.current?.contains(el) || el.closest("[data-radix-popper-content-wrapper]"))) return
      setOpen(false)
    }
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); setOpen(false) } }
    document.addEventListener("pointerdown", down, true)
    document.addEventListener("keydown", key, true)
    return () => { document.removeEventListener("pointerdown", down, true); document.removeEventListener("keydown", key, true) }
  }, [open])
  return (
    <span ref={root} className="relative flex flex-shrink-0">
      <button type="button" className={cn(headerBtn, chevron ? "pl-2 pr-1.5" : "w-7", open && headerBtnOn, className)} onClick={() => setOpen(!open)} aria-haspopup="menu" aria-expanded={open} title={title} aria-label={typeof label === "string" ? undefined : title} data-testid={testId}>
        {label}
        {chevron ? <ChevronDown className="h-3.5 w-3.5 flex-shrink-0 text-foreground/60" strokeWidth={2} /> : null}
      </button>
      {open ? (
        <div role="menu" className={cn("absolute z-40 flex max-h-[min(70vh,520px)] flex-col overflow-y-auto rounded-lg bg-popover p-1 text-popover-foreground shadow-lg ring-1 ring-border", side === "top" ? "bottom-full mb-1" : "top-full mt-1", align === "end" ? "right-0" : "left-0")} style={{ width: width ?? 232, maxWidth: "calc(100vw - 16px)" }} data-testid={testId ? `${testId}-menu` : undefined}>
          {children(() => setOpen(false))}
        </div>
      ) : null}
    </span>
  )
}

/** A row of the menu: its words, an optional quiet note at the right, a check when it is on. */
export function MenuRow({ label, note, checked, current, disabled, onSelect, testId }: { label: ReactNode; note?: ReactNode; checked?: boolean; /** The picked one of a list of choices. */ current?: boolean; disabled?: boolean; onSelect: () => void; testId?: string }) {
  return (
    <button type="button" role={checked === undefined ? "menuitem" : "menuitemcheckbox"} aria-checked={checked} aria-current={current ? "true" : undefined} disabled={disabled} onClick={onSelect} className={cn("flex h-8 w-full flex-shrink-0 items-center gap-2 rounded-md px-2 text-left text-body text-foreground hover:bg-foreground/[0.08] disabled:opacity-40 disabled:hover:bg-transparent", current && "bg-foreground/[0.08] font-medium")} data-testid={testId}>
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {note ? <span className="flex-shrink-0 text-meta font-normal tabular-nums text-muted-foreground">{note}</span> : null}
      {checked ? <Check className="h-3.5 w-3.5 flex-shrink-0 text-foreground" strokeWidth={2} /> : null}
    </button>
  )
}
export const MenuCaption = ({ children }: { children: ReactNode }) => <p className="flex-shrink-0 px-2 pb-0.5 pt-1.5 text-meta text-muted-foreground">{children}</p>
export const MenuLine = () => <span className="mx-1 my-1 block h-px flex-shrink-0 bg-border" aria-hidden />
