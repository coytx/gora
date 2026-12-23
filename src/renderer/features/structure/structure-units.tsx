import { useState } from "react"
import type { UnitCopy, UnitView } from "../../../shared/structure"
import { Popover, PopoverContent, PopoverTrigger } from "../../components/ui/popover"
import { Check, ChevronDown, ChevronRight, Server } from "../../icons/gora"
import { useT } from "../../lib/i18n"
import { cn } from "../../lib/utils"
import { Tip } from "./structure-tip"
import { pickerRows } from "./structure-units-model"

/**
 * The services switch: one compact control in the header, only for a project of two or more own services. Closed it
 * names what is shown («Все сервисы (5)» or the picked service); open it lists the services with what each holds.
 * A pick narrows every view to that service; «Все сервисы» clears it. The map itself draws the services as frames.
 */
export function ServiceSwitch({
  units,
  copies,
  selected,
  onSelect,
  onDescribe,
  describeBusy,
  compact,
}: {
  units: readonly UnitView[]
  /** Folders that only copy one of the services: listed in a collapsed group, never selectable. */
  copies?: readonly UnitCopy[]
  /** Keys of the services picked; empty means all. */
  selected: readonly string[]
  onSelect: (keys: string[]) => void
  /** Asks an agent to describe a service whose code is not read automatically. */
  onDescribe?: () => void
  describeBusy?: boolean
  /** A narrow header shows the icon and the number only. */
  compact?: boolean
}) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const [showCopies, setShowCopies] = useState(false)
  if (units.length < 2) return null
  const picked = units.filter((u) => selected.includes(u.key))
  const rows = pickerRows(units)
  const labelOf = new Map(rows.map((r) => [r.unit.key, r.label]))
  const label = picked.length === 0 ? t("structure.services.allCount", { count: units.length }) : picked.map((u) => labelOf.get(u.key) ?? u.name).join(", ")
  const row = "flex w-full min-w-0 items-start gap-2 rounded-md px-2 py-1.5 text-left hover:bg-foreground/[0.05]"
  const pick = (keys: string[]) => {
    onSelect(keys)
    setOpen(false)
  }
  const unread = units.some((u) => !u.recognised)
  /** A service read from code whose routes still sit behind a run-time catch-all handler. */
  const isDynamic = (u: UnitView) => !!u.dynamicRoutes && u.recognised && u.source !== "plan"
  const dynamic = units.some(isDynamic)
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tip label={`${t("structure.services.label")}: ${label}`}>
      <PopoverTrigger asChild>
        <button type="button" className="flex h-7 min-w-0 max-w-[220px] flex-shrink items-center gap-1.5 rounded-md px-2 text-meta text-foreground hover:bg-foreground/[0.06] data-[state=open]:bg-foreground/[0.06]" aria-label={`${t("structure.services.label")}: ${label}`} data-testid="structure-services-switch" data-picked={picked.map((u) => u.key).join(",")}>
          <Server className="h-3.5 w-3.5 flex-shrink-0 text-muted-foreground" />
          <span className="min-w-0 truncate">{compact ? (picked.length === 0 ? units.length : picked.length) : label}</span>
          <ChevronDown className="h-3 w-3 flex-shrink-0 text-muted-foreground" />
        </button>
      </PopoverTrigger>
      </Tip>
      <PopoverContent align="end" className="max-h-[60vh] w-64 overflow-y-auto p-1" data-testid="structure-services-list">
        <button type="button" className={row} aria-pressed={picked.length === 0} onClick={() => pick([])} data-testid="structure-services-all">
          <span className="mt-0.5 flex h-3.5 w-3.5 flex-shrink-0 items-center justify-center text-muted-foreground">{picked.length === 0 ? <Check className="h-3.5 w-3.5" /> : null}</span>
          <span className="min-w-0 flex-1 text-body text-foreground">{t("structure.services.all")}</span>
        </button>
        {rows.map(({ unit, label: unitLabel }) => {
          const on = selected.includes(unit.key)
          const counts = [
            unit.counts.endpoints > 0 ? t("structure.summary.actions", { count: unit.counts.endpoints }) : null,
            unit.counts.tables > 0 ? t("structure.summary.tables", { count: unit.counts.tables }) : null,
          ].filter((c): c is string => c !== null)
          const note = unit.source === "plan" ? t("structure.services.planned") : !unit.recognised ? t("structure.services.unread") : counts.join(" · ")
          return (
            <button key={unit.key} type="button" className={row} aria-pressed={on} onClick={() => pick(on && picked.length === 1 ? [] : [unit.key])} data-testid="structure-service" data-unit={unit.key}>
              <span className="mt-0.5 flex h-3.5 w-3.5 flex-shrink-0 items-center justify-center text-muted-foreground">{on ? <Check className="h-3.5 w-3.5" /> : null}</span>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className={cn("min-w-0 truncate text-body", on || picked.length === 0 ? "text-foreground" : "text-muted-foreground")}>{unitLabel}</span>
                {note ? <span className="min-w-0 truncate text-meta text-muted-foreground" data-testid="structure-service-note">{note}</span> : null}
                {isDynamic(unit) ? <span className="min-w-0 text-meta text-muted-foreground" data-testid="structure-service-dynamic">{t("structure.services.dynamic")}</span> : null}
              </span>
            </button>
          )
        })}
        {copies && copies.length > 0 ? (
          <div className="mt-1 border-t border-foreground/[0.08] pt-1" data-testid="structure-copies">
            <button type="button" className={cn(row, "items-center")} aria-expanded={showCopies} title={t("structure.services.copiesHint")} onClick={() => setShowCopies((v) => !v)} data-testid="structure-copies-toggle">
              <ChevronRight className={cn("h-3.5 w-3.5 flex-shrink-0 text-muted-foreground transition-transform", showCopies && "rotate-90")} />
              <span className="min-w-0 flex-1 truncate text-meta text-muted-foreground">{t("structure.services.copies", { count: copies.length })}</span>
            </button>
            {showCopies
              ? copies.map((c) => (
                  <div key={c.dir} className="flex min-w-0 flex-col px-2 py-1 pl-7" data-testid="structure-copy" title={c.dir}>
                    <span className="min-w-0 truncate text-meta text-muted-foreground">{c.name} → {units.find((u) => u.key === c.of)?.name ?? c.of}</span>
                    <span className="min-w-0 truncate text-meta text-muted-foreground/70">{c.dir}</span>
                  </div>
                ))
              : null}
          </div>
        ) : null}
        {(unread || dynamic) && onDescribe ? (
          <button type="button" className="mt-1 flex h-7 w-full items-center rounded-md bg-foreground/[0.06] px-2 text-left text-meta text-foreground hover:bg-foreground/[0.09] disabled:pointer-events-none disabled:opacity-50" disabled={describeBusy} onClick={() => { setOpen(false); onDescribe() }} data-testid="structure-service-describe">
            {t("structure.services.describe")}
          </button>
        ) : null}
      </PopoverContent>
    </Popover>
  )
}
