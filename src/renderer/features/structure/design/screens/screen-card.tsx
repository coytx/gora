import { memo } from "react"
import { Lock } from "../../../../icons/gora"
import { useT } from "../../../../lib/i18n"
import { cn } from "../../../../lib/utils"
import { SCREEN_STATES } from "../../../../../shared/design"
import type { StateDotStatus } from "../../../../../shared/design-findings"
import { CARD, LINKED, SELECTED, LinkSaid, StatusDot } from "../../canvas/cards"
import { registerCanvasKind, type NodeCardProps } from "../../canvas/kinds"
import { lookCardClass } from "../../canvas/look"
import { SketchSvg } from "./sketch-svg"
import type { ScreenNodeData } from "./screens-model"

/** Sizes of the two kinds on the layout: a card with its sketch, and the one-line row of a large map. */
export const SCREEN_CARD = { w: 224, h: 184 } as const
export const SCREEN_ROW = { w: 300, h: 34 } as const

/** Five dots in the order of SCREEN_STATES: filled = described, dash = not needed, amber ring = missing. */
export function StateDots({ states }: { states: ScreenNodeData["states"] }) {
  const t = useT()
  const byId = new Map(states.map((s) => [s.id, s.status]))
  return (
    <span className="flex flex-shrink-0 items-center gap-1" data-testid="screen-state-dots">
      {SCREEN_STATES.map((id) => {
        const status: StateDotStatus = byId.get(id) ?? "missing"
        const title = t("structure.design.dotTitle", { state: id, status: t(`structure.design.dot.${status}`) })
        return status === "described" ? (
          <span key={id} className="h-1.5 w-1.5 rounded-full bg-foreground/60" title={title} data-state={id} data-status={status} />
        ) : status === "notNeeded" ? (
          <span key={id} className="flex h-1.5 w-1.5 items-center justify-center" title={title} data-state={id} data-status={status}><span className="h-px w-1.5 bg-muted-foreground/60" /></span>
        ) : (
          <span key={id} className="h-1.5 w-1.5 rounded-full border border-amber-500" title={title} data-state={id} data-status={status} />
        )
      })}
    </span>
  )
}

/** The chip of a screen's code drift: the most serious status of the scan and how many items there are. */
export function DriftChip({ drift, className }: { drift: NonNullable<ScreenNodeData["drift"]>; className?: string }) {
  const t = useT()
  const text = t(`structure.designScreens.drift.${drift.status}`)
  return (
    <span className={cn("inline-flex min-w-0 max-w-full flex-shrink items-center gap-1 overflow-hidden rounded-full bg-amber-500/15 px-1.5 text-[10px] leading-4 text-amber-700 dark:text-amber-400", className)} title={t("structure.designScreens.drift.title", { status: text, count: drift.total })} data-testid="screen-drift" data-status={drift.status}>
      <span className="truncate">{text}</span>
      {drift.total > 1 ? <span className="tabular-nums">{drift.total}</span> : null}
    </span>
  )
}

const BoundCount = ({ data }: { data: ScreenNodeData }) => {
  const t = useT()
  return <span className={cn("flex-shrink-0 tabular-nums", data.bound < data.total ? "text-amber-700 dark:text-amber-400" : "text-muted-foreground")} data-testid="screen-bound">{t("structure.design.bound", { bound: data.bound, total: data.total })}</span>
}

/** A screen of the map: its sketch (or the real snapshot once one is attached), name, route, five state dots and how many actions are bound. */
export const ScreenCard = memo(function ScreenCard({ node, selected, dim, link, onClick, onHover }: NodeCardProps) {
  const data = node.data as ScreenNodeData
  return (
    <button
      type="button"
      onClick={onClick}
      onMouseEnter={() => onHover(true)}
      onMouseLeave={() => onHover(false)}
      data-testid="structure-map-node"
      data-key={node.id}
      data-kind="screen"
      data-status={node.status}
      aria-pressed={selected}
      title={node.tooltip}
      className={cn(CARD, "flex-col items-stretch justify-start gap-1.5 p-2 text-left", lookCardClass({ shape: "box" }), "hover:bg-foreground/[0.04]", selected ? SELECTED : link && LINKED, dim && "gora-dim opacity-[0.55]")}
    >
      <StatusDot status={node.status} />
      <SketchSvg regions={data.regions} image={node.thumbnail} className="h-[112px] w-full flex-shrink-0 rounded-sm bg-foreground/[0.025] p-1" />
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="gora-lod-title flex min-w-0 items-center gap-1 text-[12.5px] font-medium leading-tight text-foreground">
          <span className="min-w-0 truncate" title={node.title}>{node.title}</span>
          {data.claimedBy ? <Lock className="h-3 w-3 flex-shrink-0 text-muted-foreground" /> : null}
        </span>
        <span className="gora-lod-sub truncate font-mono text-[10.5px] leading-tight text-muted-foreground" title={data.route}>{data.route}</span>
        <span className="gora-lod-aux mt-0.5 flex min-w-0 items-center gap-2 overflow-hidden text-[10.5px]">
          <StateDots states={data.states} />
          <BoundCount data={data} />
          {data.drift ? <DriftChip drift={data.drift} className="ml-auto" /> : null}
        </span>
      </div>
      {link ? <LinkSaid text={link} /> : null}
    </button>
  )
})

/** The row of a large map: status dot, name, route, state dots and the bound count on one line. */
export const ScreenRow = memo(function ScreenRow({ node, selected, dim, link, onClick, onHover }: NodeCardProps) {
  const data = node.data as ScreenNodeData
  return (
    <button
      type="button"
      onClick={onClick}
      onMouseEnter={() => onHover(true)}
      onMouseLeave={() => onHover(false)}
      data-testid="structure-map-node"
      data-key={node.id}
      data-kind="screen-row"
      data-status={node.status}
      aria-pressed={selected}
      className={cn(CARD, "justify-start gap-2 px-2 text-left", lookCardClass({ shape: "box" }), "hover:bg-foreground/[0.04]", selected ? SELECTED : link && LINKED, dim && "gora-dim opacity-[0.55]")}
    >
      <LookRowName name={node.title} route={data.route} />
      <span className="gora-lod-aux flex flex-shrink-0 items-center gap-2 text-[10.5px]">
        {data.drift ? <DriftChip drift={data.drift} /> : null}
        <StateDots states={data.states} />
        <BoundCount data={data} />
      </span>
      {link ? <LinkSaid text={link} className="absolute -bottom-2.5 right-2" /> : null}
    </button>
  )
})

function LookRowName({ name, route }: { name: string; route: string }) {
  return (
    <span className="flex min-w-0 flex-1 items-baseline gap-2">
      <span className="gora-lod-title min-w-[4ch] max-w-[60%] flex-shrink-0 truncate text-[12px] font-medium leading-tight text-foreground" title={name}>{name}</span>
      <span className="gora-lod-sub min-w-0 flex-shrink truncate font-mono text-[10px] text-muted-foreground" title={route}>{route}</span>
    </span>
  )
}

registerCanvasKind("screen", { node: ScreenCard, size: SCREEN_CARD })
registerCanvasKind("screen-row", { node: ScreenRow, size: SCREEN_ROW })
