import { ChevronDown, ChevronRight } from "../../../icons/gora"
import { useT } from "../../../lib/i18n"
import { cn } from "../../../lib/utils"
import { getCanvasKind, type GroupCardProps, type NodeCardProps } from "./kinds"
import { Cylinder, LOOK_FRAME_CLASS, LOOK_STATUS_DOT, LookDot, LookText, lookCardClass, type LookShape } from "./look"
import type { CanvasStatus } from "./model"

// The test ids below keep the names the server map always had: the existing tests and the QA harness look cards up by them.

/**
 * The title of a card on one line. An address (`GET /api/wallet/withdraw`) that does not fit is cut at its start, not
 * its end: the end is what tells two addresses apart.
 */
const ADDRESS = /^(?:[A-Z]{3,7} )?\/\S*$/
export function Title({ text, className }: { text: string; className?: string }) {
  if (ADDRESS.test(text)) {
    const cut = text.indexOf("/")
    // the method stays, the address after it loses its start
    return (
      <span className={cn("gora-lod-title flex min-w-0 leading-tight", className)} title={text}>
        {cut > 0 ? <span className="flex-shrink-0 whitespace-pre">{text.slice(0, cut)}</span> : null}
        <span className="gora-tail min-w-0 truncate"><bdi>{text.slice(cut)}</bdi></span>
      </span>
    )
  }
  return <span className={cn("gora-lod-title truncate leading-tight", className)} title={text}>{text}</span>
}

/** On a card at the other end of a drawn link: what the link is and how many there are, a chip on the lower edge of the card (zoomed out, the card keeps its title and only its outline tells). */
export function LinkSaid({ text, className }: { text: string; className?: string }) {
  return <span className={cn("gora-lod-aux max-w-[80%] truncate rounded-full border border-foreground/20 bg-background px-2 py-0.5 text-[10.5px] leading-tight text-foreground", className ?? "absolute -bottom-2.5 left-1/2 -translate-x-1/2")} title={text} data-testid="structure-map-link-said">{text}</span>
}

/** A card at the other end of a drawn link stands out by its outline. */
export const LINKED = "ring-1 ring-foreground/25"
/** The picked card: the same outline, brighter. */
export const SELECTED = "border-foreground/60 ring-1 ring-foreground/60"
export const CARD = "relative flex h-full w-full min-w-0 items-center justify-center px-3 text-center transition-opacity"

/** Only a deviation is marked with a 6 px dot in the card corner (amber: differs from the plan, muted: not in code yet); a working node shows none. */
export function StatusDot({ status }: { status: CanvasStatus | undefined }) {
  if (!status || status === "ok") return null
  return <LookDot className={LOOK_STATUS_DOT[status]} />
}

/** The plain card of a node: two centred lines (the small line over the title), a status dot, a cylinder when its kind says so. */
export function PlainNodeCard({ node, w, h, selected, dim, link, onClick, onHover }: NodeCardProps) {
  const shape: LookShape = getCanvasKind(node.kind).shape ?? "box"
  const planned = node.status === "planned"
  return (
    <button
      type="button"
      onClick={onClick}
      onMouseEnter={() => onHover(true)}
      onMouseLeave={() => onHover(false)}
      data-testid="structure-map-node"
      data-key={node.id}
      data-kind={node.kind}
      data-status={node.status}
      aria-pressed={selected}
      title={node.tooltip}
      className={cn(CARD, lookCardClass({ shape, planned }), shape === "box" && "hover:bg-foreground/[0.04]", selected ? SELECTED : link && LINKED, dim && "gora-dim opacity-[0.55]")}
    >
      {shape === "cylinder" ? <Cylinder w={w} h={h} dashed={planned} /> : null}
      <StatusDot status={node.status} />
      {node.thumbnail ? <img src={node.thumbnail} alt="" className="gora-lod-aux mr-2 h-8 w-8 flex-shrink-0 rounded-sm border border-foreground/15 object-cover" draggable={false} /> : null}
      <LookText
        kind={node.subtitle ? (node.subtitleMono ? <span className="font-mono">{node.subtitle}</span> : node.subtitle) : undefined}
        name={<Title text={node.title} />}
        mono={node.mono}
        shift={shape === "cylinder" ? 14 : 0}
      />
      {link ? <LinkSaid text={link} /> : node.badge ? <span className="gora-lod-aux absolute bottom-1 right-2 rounded-full bg-foreground/[0.07] px-2 text-[10px] leading-4 text-muted-foreground" data-testid="structure-map-node-badge">{node.badge}</span> : null}
    </button>
  )
}

/** The plain group: open, a large frame with its title centred on top; folded, one card with its count. */
export function PlainGroupCard({ group, w, h, open, dim, link, onClick, onHover }: GroupCardProps) {
  const t = useT()
  if (open) {
    return (
      <div className={cn("h-full w-full rounded-2xl transition-opacity", LOOK_FRAME_CLASS, dim && "gora-dim opacity-[0.55]")}>
        <button
          type="button"
          onClick={onClick}
          title={t("structure.group.collapse")}
          data-testid="structure-map-group-open"
          className="relative flex h-7 w-full items-center justify-center rounded-t-2xl px-9 text-meta text-muted-foreground hover:text-foreground"
        >
          <ChevronDown className="absolute left-2.5 h-3.5 w-3.5 flex-shrink-0" />
          <span className="gora-lod-head min-w-0 truncate font-medium text-foreground">{group.title}</span>
          {link ? <LinkSaid text={link} className="absolute right-2" /> : group.countLabel ? <span className="gora-lod-aux absolute right-3 flex-shrink-0" data-testid="structure-map-group-count">{group.countLabel}</span> : null}
        </button>
      </div>
    )
  }
  const shape: LookShape = getCanvasKind(group.kind).shape ?? "box"
  const planned = group.status === "planned"
  const boxed = shape === "box"
  return (
    <button
      type="button"
      onClick={onClick}
      onMouseEnter={() => onHover(true)}
      onMouseLeave={() => onHover(false)}
      title={t("structure.group.expand")}
      data-testid="structure-map-group"
      data-status={group.status}
      className={cn(CARD, boxed ? cn("rounded-2xl border hover:bg-foreground/[0.04]", LOOK_FRAME_CLASS, planned && "border-dashed") : lookCardClass({ shape, planned }), link && LINKED, dim && "gora-dim opacity-[0.55]")}
    >
      {shape === "cylinder" ? <Cylinder w={w} h={h} dashed={planned} /> : null}
      <StatusDot status={group.status ?? "ok"} />
      {boxed ? <ChevronRight className="gora-lod-aux absolute left-2.5 h-3.5 w-3.5 flex-shrink-0 text-foreground/60" /> : null}
      <LookText
        kind={boxed || !group.countLabel ? undefined : <span data-testid="structure-map-group-count">{group.countLabel}</span>}
        name={<span className={cn("block truncate", group.mono && "font-mono text-[12px]")} title={group.title}>{group.title}</span>}
        mono={group.mono}
        shift={shape === "cylinder" ? 14 : 0}
      />
      {link ? <LinkSaid text={link} /> : boxed && group.countLabel ? <span className="gora-lod-aux absolute bottom-1.5 right-2.5 rounded-full bg-foreground/[0.07] px-2 text-[10px] leading-4 text-muted-foreground" data-testid="structure-map-group-count">{group.countLabel}</span> : null}
    </button>
  )
}
