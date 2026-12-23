"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import { toast } from "sonner"
import { Popover, PopoverContent, PopoverTrigger } from "../../../../components/ui/popover"
import { ChevronsDownUp, ChevronsUpDown, Journey, Loader2, Sparkle, X } from "../../../../icons/gora"
import { useT } from "../../../../lib/i18n"
import { trpc } from "../../../../lib/trpc"
import { cn } from "../../../../lib/utils"
import { sendMessageToChat } from "../../../results/use-result-actions"
import { CanvasView, type EdgeSaid } from "../../canvas"
import { STRUCTURE_POLL, useStructurePollOptions } from "../../structure-poll"
import { useDesignSnapshot } from "../../use-design-snapshot"
import { useMeasuredWidth } from "../../use-measured-width"
import type { DesignModeViewProps } from "../registry"
import { useDesignScan } from "../use-design-scan"
import { arrowText, buildScreensMap, displayedModel, initialOpen, journeyFocus, sectionsToShow } from "./screens-model"
import "./screen-card"
import { UxApproval } from "./ux-approval"

const cornerButton = "flex h-7 w-7 items-center justify-center rounded-md bg-muted text-muted-foreground hover:text-foreground"

function JourneyPicker({ journeys, value, onChange, narrow }: { journeys: ReadonlyArray<{ key: string; name: string; steps: string[] }>; value: string | null; onChange: (key: string | null) => void; narrow: boolean }) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const picked = journeys.find((j) => j.key === value)
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      {picked ? (
        <span className={cn("flex items-center", narrow ? "max-w-[110px]" : "max-w-[220px]")}>
          <span className="flex min-w-0 max-w-full items-center gap-1 rounded-full bg-[#0034FF]/10 py-0.5 pl-2.5 pr-1 text-meta text-[#0034FF] dark:text-[#6f8cff]" data-testid="screens-journey-chip">
            <span className="min-w-0 truncate">{picked.name}</span>
            <button type="button" className="flex h-4 w-4 items-center justify-center rounded-full hover:bg-foreground/[0.08]" onClick={() => onChange(null)} aria-label={t("structure.designScreens.journey.clear")} title={t("structure.designScreens.journey.clear")}>
              <X className="h-3 w-3" />
            </button>
          </span>
        </span>
      ) : null}
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button type="button" className={cn(cornerButton, picked && "text-foreground")} aria-pressed={!!picked} title={t("structure.designScreens.journey.pick")} aria-label={t("structure.designScreens.journey.pick")} data-testid="screens-journey-button">
            <Journey className="h-3.5 w-3.5 flex-shrink-0" />
          </button>
        </PopoverTrigger>
        <PopoverContent align="end" className="max-h-72 w-64 overflow-y-auto p-1" data-testid="screens-journey-list">
          {journeys.length === 0 ? <p className="px-2 py-1.5 text-meta text-muted-foreground">{t("structure.designScreens.journey.none")}</p> : null}
          {journeys.map((j) => (
            <button
              key={j.key}
              type="button"
              onClick={() => { onChange(j.key === value ? null : j.key); setOpen(false) }}
              className={cn("flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-body hover:bg-foreground/[0.05]", j.key === value && "bg-foreground/[0.06]")}
              data-testid="screens-journey-item"
            >
              <span className="min-w-0 flex-1 truncate">{j.name}</span>
              <span className="flex-shrink-0 text-meta tabular-nums text-muted-foreground">{t("structure.design.steps", { count: j.steps.length })}</span>
            </button>
          ))}
        </PopoverContent>
      </Popover>
    </div>
  )
}

/**
 * The «Экраны» view: the UX schema as a map on the shared canvas. Each screen is a card with its sketch, name, route, five
 * state dots and how many actions are bound; solid arrows are transitions («2 Создать»); a picked journey lights its path
 * in the brand blue; route sections fold; a large project (over 40 screens) shows rows in folded sections. The strip over the
 * map carries the stage approval, the journey picker, fold-all and the drift count of the code scan (empty scan: nothing).
 */
export function ScreensView({ projectId, chatId, selectedKey, onSelectKey }: DesignModeViewProps) {
  const t = useT()
  const [rootRef, rootWidth] = useMeasuredWidth<HTMLDivElement>()
  const [journey, setJourney] = useState<string | null>(null)
  const [userOpen, setUserOpen] = useState<Set<string> | null>(null)
  const designQuery = useDesignSnapshot(projectId)
  const viewQuery = trpc.design.screens.useQuery({ projectId }, useStructurePollOptions(STRUCTURE_POLL.get))
  const { scan, empty: scanEmpty } = useDesignScan(projectId)
  const overview = designQuery.data?.overview
  const view = viewQuery.data

  // the pictures the layout pipeline attached: a built screen shows its real snapshot on the map in place of the sketch
  const pipelineScreens = designQuery.data?.pipeline?.screens
  const thumbnails = useMemo(() => new Map((pipelineScreens ?? []).flatMap((p) => (p.thumbnail ? [[p.key, p.thumbnail] as const] : []))), [pipelineScreens])
  const map = useMemo(
    () => (overview && view
      ? buildScreensMap({ overview: overview.screens, view, scan, journey, thumbnails, countLabel: (count) => t("structure.designScreens.count", { count }), otherTitle: t("structure.designScreens.rest") })
      : null),
    [overview, view, scan, journey, thumbnails, t],
  )
  const open = useMemo(() => userOpen ?? (map ? initialOpen(map) : new Set<string>()), [userOpen, map])
  // The picked screen and the journey's screens are always on the drawing: their sections open when they change
  const wanted = useMemo(() => (map ? sectionsToShow(map, [selectedKey, ...map.path.screens]) : []), [map, selectedKey])
  useEffect(() => {
    if (!map) return
    const missing = wanted.filter((id) => !open.has(id))
    if (missing.length > 0) setUserOpen(new Set([...open, ...missing]))
    // `open` follows `userOpen` and `map`, which `wanted` follows too
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wanted])
  const toggle = useCallback((id: string) => {
    const next = new Set(open)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    setUserOpen(next)
  }, [open])
  const displayed = useMemo(() => (map ? displayedModel(map, open) : null), [map, open])
  const focus = useMemo(() => (map ? journeyFocus(map, open) : null), [map, open])
  const describeEdge = useCallback((said: EdgeSaid) => arrowText(said, (count) => t("structure.designScreens.moreArrows", { count })), [t])

  if (!overview || !view || !map || !displayed) {
    return (
      <div className="flex h-full items-center justify-center p-6" data-testid="screens-loading">
        {designQuery.isError || viewQuery.isError ? <p className="text-meta text-muted-foreground">{t("structure.design.loadFailed")}</p> : <p className="flex items-center gap-2 text-meta text-muted-foreground"><Loader2 className="h-3.5 w-3.5 animate-spin" />{t("structure.design.loading")}</p>}
      </div>
    )
  }
  if (overview.screens.length === 0) {
    const ask = async () => {
      if (!chatId) return
      const sent = await sendMessageToChat(chatId, t("structure.designScreens.askPrompt")).catch(() => false)
      if (sent) toast.success(t("structure.panel.assignSent"))
      else toast.error(t("structure.panel.assignFailed"))
    }
    return (
      <div className="flex h-full min-h-[240px] flex-col items-center justify-center gap-3 p-6 text-center" data-testid="screens-empty">
        <p className="text-heading font-medium text-foreground">{t("structure.designScreens.empty.title")}</p>
        <p className="max-w-sm text-body text-muted-foreground">{t("structure.designScreens.empty.hint")}</p>
        <button type="button" disabled={!chatId} onClick={() => void ask()} className="flex h-8 items-center gap-1.5 rounded-md bg-foreground/[0.08] px-3 text-body text-foreground hover:bg-foreground/[0.12] disabled:opacity-50" data-testid="screens-ask">
          <Sparkle className="h-3.5 w-3.5" />
          {t("structure.designScreens.empty.ask")}
        </button>
      </div>
    )
  }

  const allOpen = map.sections.length > 0 && map.sections.every((s) => open.has(s.id))
  const driftTotal = scanEmpty ? 0 : scan.drift.length
  const stage = designQuery.data!.stages.ux
  // a new drawing (another count, another journey) is fitted again; opening a section is not
  const viewKey = `${overview.screens.length}|${map.large ? "rows" : "cards"}`
  // in a tab narrower than this the strip keeps the status and the button only
  const tight = rootWidth > 0 && rootWidth < 720
  return (
    <div ref={rootRef} className="h-full min-h-0 min-w-0">
    <CanvasView model={displayed} keepGroupOrder selectedId={selectedKey} onSelect={onSelectKey} onToggleGroup={toggle} focus={focus} describeEdge={describeEdge} viewKey={viewKey} testId="screens-map">
      {({ narrow }) => (
        <>
          <div className="absolute left-2 top-2 z-10 flex min-w-0 max-w-[calc(100%-5.5rem)] flex-nowrap items-center gap-2 overflow-hidden rounded-md bg-background/90 px-1.5 py-0.5" data-testid="screens-strip-left">
            <UxApproval projectId={projectId} stage={stage} blocking={tight ? 0 : designQuery.data!.blocking} compact={narrow || tight} className="flex-nowrap" />
            {driftTotal > 0 && !tight ? <span className="flex-shrink-0 rounded-full bg-amber-500/15 px-2 text-meta leading-5 text-amber-700 dark:text-amber-400" title={t("structure.designScreens.drift.total", { count: driftTotal })} data-testid="screens-drift-total">{t("structure.designScreens.drift.short", { count: driftTotal })}</span> : null}
          </div>
          <div className="absolute right-2 top-2 z-10 flex items-center gap-1.5">
            <JourneyPicker journeys={view.journeys} value={journey} onChange={setJourney} narrow={narrow} />
            {map.sections.length > 0 ? (
              <button type="button" className={cornerButton} onClick={() => setUserOpen(allOpen ? new Set() : new Set(map.sections.map((s) => s.id)))} title={t(allOpen ? "structure.group.collapseAll" : "structure.group.expandAll")} aria-label={t(allOpen ? "structure.group.collapseAll" : "structure.group.expandAll")} data-testid="screens-fold-all">
                {allOpen ? <ChevronsDownUp className="h-3.5 w-3.5" /> : <ChevronsUpDown className="h-3.5 w-3.5" />}
              </button>
            ) : null}
          </div>
        </>
      )}
    </CanvasView>
    </div>
  )
}
