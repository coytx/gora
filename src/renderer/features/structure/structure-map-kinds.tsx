import { ChevronDown } from "../../icons/gora"
import { useT } from "../../lib/i18n"
import { cn } from "../../lib/utils"
import { CARD, LINKED, LinkSaid } from "./canvas/cards"
import { registerCanvasKind, type GroupCardProps } from "./canvas/kinds"
import { LOOK_FRAME_CLASS, LookText } from "./canvas/look"

interface UnitData { unitKey: string; count: number; recognised: boolean }

/**
 * One of the project's own services. Open: a large frame with the service name centred on top, the groups and leaves
 * inside. Folded: one card. A service known from the plan only has a dashed outline.
 */
function UnitCard({ group, open, dim, link, onClick, onHover }: GroupCardProps) {
  const t = useT()
  const data = group.data as UnitData
  const planned = group.status === "planned"
  if (open) {
    return (
      <div className={cn("h-full w-full rounded-3xl transition-opacity", planned ? "border border-dashed border-foreground/25" : LOOK_FRAME_CLASS, dim && "gora-dim opacity-[0.55]")} data-testid="structure-map-unit-open" data-unit={data.unitKey}>
        <button
          type="button"
          onClick={onClick}
          title={t("structure.group.collapse")}
          className="relative flex h-7 w-full items-center justify-center rounded-t-3xl px-9 text-meta text-muted-foreground hover:text-foreground"
        >
          <ChevronDown className="absolute left-3 h-3.5 w-3.5 flex-shrink-0" />
          <span className="gora-lod-head min-w-0 truncate font-medium text-foreground">{group.title}</span>
          {link ? <LinkSaid text={link} className="absolute right-2" /> : <span className="gora-lod-aux absolute right-3.5 flex-shrink-0">{data.count}</span>}
        </button>
      </div>
    )
  }
  const empty = data.count === 0
  return (
    <button
      type="button"
      onClick={onClick}
      onMouseEnter={() => onHover(true)}
      onMouseLeave={() => onHover(false)}
      title={empty ? undefined : t("structure.group.expand")}
      data-testid="structure-map-unit"
      data-unit={data.unitKey}
      className={cn(CARD, "rounded-xl border bg-background hover:bg-foreground/[0.04]", "border-border", planned ? "border-dashed" : "border-solid", link && LINKED, dim && "gora-dim opacity-[0.55]")}
    >
      <LookText
        kind={!empty ? t("structure.group.items", { count: data.count }) : data.recognised ? t("structure.units.empty") : t("structure.units.unknownShort")}
        name={group.title}
        nameClass="font-medium"
      />
      {link ? <LinkSaid text={link} /> : null}
    </button>
  )
}

registerCanvasKind("unit", { group: UnitCard })
