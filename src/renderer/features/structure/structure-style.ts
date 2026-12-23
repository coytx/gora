import type { ComponentType } from "react"
import type { FlowStepKind, LinkRelation, OwnerStatus, StructureKind, StructureStatus } from "../../../shared/structure"
import { LOOK_STATUS_DOT } from "./canvas/look"
import { AlertCircle, Box, Database, Eye, Globe, Inbox, Network, Pencil, Radio, Send, ShieldCheck, Workflow, ArrowUpRight } from "../../icons/gora"

export const STATUS_ORDER: readonly StructureStatus[] = ["draft", "live", "in_work", "diverged", "found"]

/** Filter label key per status (the filter bar uses plural/short forms). */
export const STATUS_FILTER_KEY: Record<StructureStatus, string> = {
  draft: "structure.filters.drafts",
  live: "structure.filters.live",
  in_work: "structure.filters.inWork",
  diverged: "structure.filters.diverged",
  found: "structure.filters.found",
}

/** Dot colour of a status: draft muted, live green, in work the accent (static), diverged amber, found neutral. */
export const STATUS_DOT: Record<StructureStatus, string> = {
  draft: "bg-muted-foreground/40",
  live: "bg-emerald-500",
  in_work: "bg-primary",
  diverged: "bg-amber-500",
  found: "bg-muted-foreground",
}

/** Card surface per status. Draft is dashed and muted; the rest are solid. */
export const STATUS_CARD: Record<StructureStatus, string> = {
  draft: "border-dashed border-hairline-strong bg-muted/30",
  live: "border-solid border-hairline bg-background",
  in_work: "border-solid border-hairline border-l-2 border-l-primary bg-background",
  diverged: "border-solid border-amber-500/60 bg-background",
  found: "border-solid border-hairline bg-background",
}

export const STATUS_CHIP: Record<StructureStatus, string> = {
  draft: "border-dashed border-hairline-strong text-muted-foreground",
  live: "border-solid border-hairline text-foreground",
  in_work: "border-solid border-primary/40 text-foreground",
  diverged: "border-solid border-amber-500/50 text-amber-600 dark:text-amber-400",
  found: "border-dashed border-hairline-strong text-muted-foreground",
}

export const KIND_ICON: Record<Exclude<StructureKind, "link">, ComponentType<{ className?: string }>> = {
  endpoint: Globe,
  table: Database,
  service: Box,
  queue: Workflow,
}
export const LINK_ICON = Network

export const RELATION_KEY: Record<LinkRelation, string> = {
  reads: "structure.relation.reads",
  writes: "structure.relation.writes",
  calls: "structure.relation.calls",
  publishes: "structure.relation.publishes",
  consumes: "structure.relation.consumes",
  references: "structure.relation.references",
}

/** «5 мин назад» in the interface language. */
export function relativeTime(ms: number, now: number, locale: string): string {
  const diff = Math.round((ms - now) / 1000)
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: "auto" })
  const abs = Math.abs(diff)
  if (abs < 45) return rtf.format(0, "second")
  if (abs < 3600) return rtf.format(Math.round(diff / 60), "minute")
  if (abs < 86_400) return rtf.format(Math.round(diff / 3600), "hour")
  return rtf.format(Math.round(diff / 86_400), "day")
}

// ---- owner statuses: Работает / В планах / Требует внимания (the five internal statuses stay in the details panel) ----

export const OWNER_STATUS_ORDER: readonly OwnerStatus[] = ["ok", "planned", "attention"]

export const OWNER_STATUS_LABEL_KEY: Record<OwnerStatus, string> = {
  ok: "structure.ownerStatus.ok",
  planned: "structure.ownerStatus.planned",
  attention: "structure.ownerStatus.attention",
}

export interface OwnerStatusStyle {
  /** 6 px dot. */
  dot: string
  /** Card surface: planned is dashed and muted; the outline is the app's border, the dot says what needs attention. */
  card: string
  /** Stroke colours of a map node / diagram element (inline SVG / style use). */
  stroke: string
  dashed: boolean
}
export const OWNER_STATUS_STYLE: Record<OwnerStatus, OwnerStatusStyle> = {
  ok: { dot: LOOK_STATUS_DOT.ok, card: "border-solid border-border bg-background", stroke: "hsl(var(--border))", dashed: false },
  planned: { dot: LOOK_STATUS_DOT.planned, card: "border-dashed border-border bg-muted/30", stroke: "hsl(var(--border))", dashed: true },
  attention: { dot: LOOK_STATUS_DOT.attention, card: "border-solid border-border bg-background", stroke: "hsl(var(--border))", dashed: false },
}

type IconType = ComponentType<{ className?: string }>
/** One distinct icon per kind of step; the flow chart and the sequence diagram share it. No emoji. */
export const STEP_ICON: Record<"input" | "check" | "read" | "write" | "call" | "event" | "respond" | "error", IconType> = {
  input: Inbox,
  check: ShieldCheck,
  read: Eye,
  write: Pencil,
  call: ArrowUpRight,
  event: Radio,
  respond: Send,
  error: AlertCircle,
}
export type StepIconKey = keyof typeof STEP_ICON

/** Icon key of a flow step: `db` splits into read and write by its operation; `external` shares «вызов» with `call`. */
export function stepIconKey(kind: FlowStepKind, op?: string): StepIconKey {
  switch (kind) {
    case "input": return "input"
    case "middleware": return "check"
    case "db": return op === "select" || op === "query" ? "read" : "write"
    case "call":
    case "external":
    case "tx": return "call"
    case "publish":
    case "consume": return "event"
    case "respond": return "respond"
    case "throw": return "error"
    case "branch":
    case "note": return "call"
  }
}
