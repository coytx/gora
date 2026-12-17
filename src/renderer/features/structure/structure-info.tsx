"use client"

import { useState } from "react"
import { Info } from "../../icons/gora"
import { Popover, PopoverContent, PopoverTrigger } from "../../components/ui/popover"
import { useT } from "../../lib/i18n"
import { LegendEntries } from "./structure-legend"
import { Tip } from "./structure-tip"
import { PartsRows, type PartsActions } from "./structure-groups"

/**
 * The one «i» of the tab: what the marks of the drawing mean, the notes made while reading the code and what the scanner
 * does not see, all behind a single quiet icon. The panel slides out from the right edge, purely horizontally. A small
 * amber dot (no number) shows on the icon while the scanner has gaps; the counts are in the tooltip. A narrow header
 * moves the parts menu in here. Nothing to show: no icon.
 */
export function StructureInfo({ legend, frames, warnings, gaps, onOpenGaps, parts, layers, anchored }: { /** No button of its own: opened from outside (a menu row), the panel hangs from where this is rendered. */ anchored?: { open: boolean; onOpenChange: (open: boolean) => void }; parts?: PartsActions & { count: number | null }; layers?: boolean; legend: "map" | "data" | null; frames: boolean; warnings: readonly string[]; gaps: number; onOpenGaps: () => void }) {
  const t = useT()
  const [ownOpen, setOwnOpen] = useState(false)
  const open = anchored ? anchored.open : ownOpen
  const setOpen = anchored ? anchored.onOpenChange : setOwnOpen
  if (!legend && warnings.length === 0 && gaps === 0 && !parts && !layers) return null
  const tip = [t("structure.info.label"), warnings.length > 0 ? t("structure.info.tipNotes", { count: warnings.length }) : null, gaps > 0 ? t("structure.info.tipGaps", { count: gaps }) : null].filter((p): p is string => p !== null).join(" · ")
  const heading = "px-0.5 text-meta font-medium text-muted-foreground"
  return (
    <Popover open={open} onOpenChange={setOpen}>
      {anchored ? <PopoverTrigger asChild><span className="pointer-events-none absolute right-0 top-full h-0 w-0" aria-hidden="true" /></PopoverTrigger> : (
      <Tip label={tip}>
        <PopoverTrigger asChild>
          <button type="button" className="relative flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground data-[state=open]:bg-foreground/[0.06] data-[state=open]:text-foreground" aria-label={tip} data-testid="structure-info" data-gaps={gaps}>
            <Info className="h-3.5 w-3.5" />
            {gaps > 0 ? <span className="absolute right-1 top-1 h-[5px] w-[5px] rounded-full bg-amber-500" data-testid="structure-info-dot" /> : null}
          </button>
        </PopoverTrigger>
      </Tip>
      )}
      <PopoverContent align="end" side="bottom" className="flex w-80 max-w-[calc(100vw-24px)] flex-col gap-3 p-3 duration-200 data-[side=bottom]:slide-in-from-right-8 data-[side=bottom]:![--tw-enter-translate-y:0px] data-[state=open]:zoom-in-100 data-[state=closed]:zoom-out-100 data-[state=closed]:slide-out-to-right-8" data-testid="structure-info-panel">
        {parts ? (
          <section className="flex flex-col gap-0.5" data-testid="structure-info-parts">
            <PartsRows {...parts} onDone={() => setOpen(false)} />
          </section>
        ) : null}
        {layers ? (
          <section className="flex flex-col gap-1.5" data-testid="structure-info-layers">
            <h3 className={heading}>{t("structure.layers.info.title")}</h3>
            <ul className="flex flex-col gap-1">
              {(["server", "interface", "links"] as const).map((layer) => <li key={layer} className="break-words text-meta text-foreground">{t(`structure.layers.info.${layer}`)}</li>)}
            </ul>
          </section>
        ) : null}
        {legend ? (
          <section className="flex flex-col gap-1.5" data-testid="structure-legend" data-view={legend}>
            <h3 className={heading}>{t("structure.info.legend")}</h3>
            <LegendEntries view={legend} frames={frames} />
          </section>
        ) : null}
        {warnings.length > 0 ? (
          <section className="flex flex-col gap-1.5">
            <h3 className={heading}>{t("structure.state.warnings", { count: warnings.length })}</h3>
            <ul className="flex max-h-40 flex-col gap-1.5 overflow-y-auto" data-testid="structure-warnings-list">
              {warnings.map((w, i) => <li key={i} className="break-words text-meta text-foreground">{w}</li>)}
            </ul>
          </section>
        ) : null}
        {gaps > 0 ? (
          <button type="button" className="flex h-7 w-full items-center rounded-md bg-foreground/[0.05] px-2 text-left text-meta text-foreground hover:bg-foreground/[0.09]" onClick={() => { setOpen(false); onOpenGaps() }} data-testid="structure-gaps-signal">{t("structure.state.gaps", { count: gaps })}</button>
        ) : null}
      </PopoverContent>
    </Popover>
  )
}
