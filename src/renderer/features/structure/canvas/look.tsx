import type { CSSProperties, ReactNode } from "react"
import { cn } from "../../../lib/utils"

/**
 * The look of a drawn structure, shared by the map and by the design layers (screens, flows, brand): a thin-lined
 * diagram on a calm canvas. A card is a plain rectangle with two centred lines (the kind, then the name); a table is
 * a cylinder; a container is a large rounded frame with its title centred on top. The outline is the app's own border
 * colour; the status is one small dot, never the outline or a colour fill. Edge strokes, arrow heads and label chips live in structure-graph-view and follow the same tokens.
 */

export type LookShape = "box" | "cylinder"

/** The outline of a card drawn as SVG: the same border every panel of the app has. */
export const LOOK_STROKE = "hsl(var(--border))"

export const LOOK_FRAME_CLASS = "border border-border bg-foreground/[0.018]"

/** The cylinder of a database table: an SVG sized by the card, the text sits in its body. */
export function Cylinder({ w, h, dashed }: { w: number; h: number; dashed?: boolean }) {
  const ry = Math.min(8, h / 5)
  const rx = Math.max(w / 2 - 1, 1)
  const body = `M1 ${ry} V${h - ry} A${rx} ${ry} 0 0 0 ${w - 1} ${h - ry} V${ry}`
  const lid = `M1 ${ry} A${rx} ${ry} 0 0 1 ${w - 1} ${ry} A${rx} ${ry} 0 0 1 1 ${ry} Z`
  return (
    <svg className="pointer-events-none absolute inset-0" width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden="true" data-testid="structure-look-cylinder">
      <path d={`${body} Z`} fill="hsl(var(--background))" />
      <path d={lid} fill="hsl(var(--background))" />
      <path d={body} fill="none" stroke={LOOK_STROKE} strokeWidth={1.25} strokeDasharray={dashed ? "4 3" : undefined} vectorEffect="non-scaling-stroke" />
      <path d={lid} fill="none" stroke={LOOK_STROKE} strokeWidth={1.25} strokeDasharray={dashed ? "4 3" : undefined} vectorEffect="non-scaling-stroke" />
    </svg>
  )
}

/** Two centred lines: the kind (small, muted) over the name. `mono` sets the name as code (an address, a file). */
export function LookText({ kind, name, sub, mono, nameClass, shift }: { kind?: ReactNode; name: ReactNode; sub?: ReactNode; mono?: boolean; nameClass?: string; shift?: number }) {
  return (
    <span className="relative flex min-w-0 flex-1 flex-col items-center justify-center text-center" style={shift ? ({ paddingTop: shift } as CSSProperties) : undefined}>
      {kind ? <span className="gora-lod-sub max-w-full truncate text-[10.5px] leading-tight text-muted-foreground">{kind}</span> : null}
      <span className={cn("gora-lod-title max-w-full truncate leading-tight text-foreground", mono && "font-mono [--lod-base:12px]", nameClass)}>{name}</span>
      {sub ? <span className="gora-lod-sub max-w-full truncate font-mono text-[10.5px] leading-tight text-muted-foreground">{sub}</span> : null}
    </span>
  )
}

/** Class of the card body (the box outline, or nothing when a cylinder draws it). */
export function lookCardClass({ shape, planned }: { shape: LookShape; planned?: boolean }): string {
  if (shape === "cylinder") return "bg-transparent"
  return cn("rounded-md border bg-background", "border-border", planned ? "border-dashed" : "border-solid")
}

/** The 6 px dot of a status: only a deviation is marked, a working card shows none. */
export const LOOK_STATUS_DOT = { ok: "bg-emerald-500", planned: "bg-muted-foreground/40", attention: "bg-amber-500" } as const

/** A deviation mark: one 6 px dot in the card corner. */
export function LookDot({ className }: { className: string }) {
  return <span className={cn("absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full", className)} aria-hidden="true" />
}
