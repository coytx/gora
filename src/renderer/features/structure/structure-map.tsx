import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { STRUCTURE_POLL, useStructurePollOptions } from "./structure-poll"
import { type StructureItemView, type UnitView } from "../../../shared/structure"
import { Popover, PopoverContent, PopoverTrigger } from "../../components/ui/popover"
import { Focus, X, FileCode2 } from "../../icons/gora"
import { useT } from "../../lib/i18n"
import { trpc } from "../../lib/trpc"
import { cn } from "../../lib/utils"
import { CanvasView, type EdgeSaid } from "./canvas/canvas-view"
import { bandOfKind, mapToCanvas, saidBy } from "./structure-map-canvas"
import { buildMapGraph, initialExpanded, processStarts, RELATION_ORDER, type MapWire } from "./structure-map-model"
import "./structure-map-kinds"
import { useViewBranch, withBranch } from "./structure-branch-context"

/** A corner control of the map is an icon on a filled chip; the words are its tooltip. */
const cornerButton = "flex h-7 w-7 items-center justify-center rounded-md bg-muted text-muted-foreground hover:text-foreground"

function ProcessFilter({ projectId, value, onChange, narrow }: { projectId: string; value: string | null; onChange: (id: string | null) => void; narrow?: boolean }) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const branch = useViewBranch()
  const query = trpc.structure.processes.useQuery(withBranch({ projectId, includeHidden: true }, branch), { enabled: projectId !== "", retry: false })
  const processes = (query.data ?? []).filter((p) => !p.hidden)
  const selected = processes.find((p) => p.id === value)
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      {value ? (
        <span className={cn("flex items-center", narrow ? "max-w-[110px]" : "max-w-[220px]")} data-testid="structure-map-process-chip-box"><span className="flex min-w-0 max-w-full items-center gap-1 rounded-full bg-muted py-0.5 pl-2.5 pr-1 text-meta text-foreground" data-testid="structure-map-process-chip">
          <span className="min-w-0 truncate">{selected?.name ?? value}</span>
          <button type="button" className="flex h-4 w-4 items-center justify-center rounded-full text-muted-foreground hover:bg-foreground/[0.08] hover:text-foreground" onClick={() => onChange(null)} aria-label={t("structure.map.clearProcess")} title={t("structure.map.clearProcess")}>
            <X className="h-3 w-3" />
          </button>
        </span></span>
      ) : null}
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button type="button" className={cn(cornerButton, value && "text-foreground")} aria-pressed={!!value} title={t("structure.mapUi.process")} aria-label={t("structure.mapUi.process")} data-testid="structure-map-process-button">
            <Focus className="h-3.5 w-3.5 flex-shrink-0" />
          </button>
        </PopoverTrigger>
        <PopoverContent align="end" className="max-h-72 w-64 overflow-y-auto p-1" data-testid="structure-map-process-list">
          {processes.length === 0 ? <p className="px-2 py-1.5 text-meta text-muted-foreground">{t("structure.map.noProcesses")}</p> : null}
          {processes.map((p) => (
            <button
              key={p.id}
              type="button"
              onClick={() => { onChange(p.id === value ? null : p.id); setOpen(false) }}
              className={cn("flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-body hover:bg-foreground/[0.05]", p.id === value && "bg-foreground/[0.06]")}
              data-testid="structure-map-process-item"
            >
              <span className="min-w-0 flex-1 truncate">{p.name}</span>
            </button>
          ))}
        </PopoverContent>
      </Popover>
    </div>
  )
}

/**
 * The map. Left to right: client apps, endpoint groups, modules, then tables, services and queues. Groups start folded
 * (a small structure opens expanded); the process path and the code files are labelled buttons in the strip at the
 * top, and the tab draws the legend under the map. Read-only.
 *
 * A small map draws every line (structure-layout): columns left to right, wrapped toward the panel's shape; the lines
 * of one card that say the same share a trunk and one label at that card. A click on a node follows its path and dims
 * the rest.
 *
 * A busy map (a large one, or more than DENSE_EDGES links; also a small one in a panel too small to read its lines
 * in) shows structure, not lines: a grid of tiles in the order
 * they are named (structure-grid), fitted whole to the panel. The links of a card appear when the pointer is on it or
 * it is picked: routed around the cards on the spot (structure-route), and every card at the other end says on itself
 * what the link is and how many there are. Too many links of one card are drawn to the frames of the other ends.
 * While nothing is looked at only the few lines of what is built are drawn, none when they are many. Opening a group
 * keeps the order and the clicked tile stays where it was on screen. Zoomed out, the titles stay readable and the
 * small print is dropped (see ZoomDetail).
 *
 * Depth (always on): the nodes stay flat cards but stand on planes by their role
 * (see structure-depth), which shift against each other with the pointer and cast softer shadows the nearer they are.
 *
 * With `units` (a project of several own services) each service is a container around its groups and leaves; links
 * between services run between the containers, dashed when they are a guess. Without it nothing of that shows.
 */
export function StructureMap({
  items,
  projectId,
  selectedKey,
  onSelect,
  focusProcessId,
  units,
}: {
  items: StructureItemView[]
  projectId: string
  selectedKey: string | null
  onSelect: (key: string) => void
  focusProcessId?: string | null
  units?: readonly UnitView[]
}) {
  const t = useT()
  const branch = useViewBranch()
  const query = trpc.structure.map.useQuery(withBranch({ projectId }, branch), { enabled: projectId !== "", ...useStructurePollOptions(STRUCTURE_POLL.map) })
  const wire = (query.data ?? null) as MapWire | null

  // The expansion is decided once per map and per set of services shown, from the first data that is not empty
  const unitsKey = (units ?? []).map((u) => u.key).join("\u0000")
  const [flipped, setFlipped] = useState<{ key: string; set: Set<string> } | null>(null)
  const seed = useRef<{ key: string; set: Set<string> } | null>(null)
  const base = useMemo(() => {
    if (seed.current?.key === unitsKey) return seed.current.set
    if (query.isLoading) return new Set<string>()
    const set = initialExpanded(wire, items, { units })
    if (items.length > 0 || wire) seed.current = { key: unitsKey, set }
    return set
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wire, items, unitsKey, query.isLoading])
  const expanded = flipped?.key === unitsKey ? flipped.set : base
  const toggle = useCallback((id: string) => setFlipped((prev) => { const next = new Set(prev?.key === unitsKey ? prev.set : base); if (next.has(id)) next.delete(id); else next.add(id); return { key: unitsKey, set: next } }), [base, unitsKey])

  // A small structure shows its code files from the start; a big one folds them into «who touches which data»
  const [filesPick, setFilesPick] = useState<boolean | null>(null)
  // (an open group tells a small structure; service containers alone do not)
  const showFiles = filesPick ?? [...base].some((id) => !id.startsWith("unit:"))
  const setShowFiles = (fn: (v: boolean) => boolean) => setFilesPick(fn(showFiles))
  const graph = useMemo(() => buildMapGraph(wire, items, expanded, { viaModules: !showFiles, units }), [wire, items, expanded, showFiles, units])
  const model = useMemo(() => mapToCanvas(graph, t), [graph, t])
  const describeEdge = useCallback((said: EdgeSaid) => saidBy(said, t), [t])

  // The process picked in the strip lights the cards its actions stand for
  const [processId, setProcessId] = useState<string | null>(focusProcessId ?? null)
  useEffect(() => setProcessId(focusProcessId ?? null), [focusProcessId])
  const processes = trpc.structure.processes.useQuery(withBranch({ projectId, includeHidden: true }, branch), { enabled: projectId !== "" && processId !== null, retry: false })
  const focus = useMemo(() => {
    if (!processId) return null
    const keys = (processes.data ?? []).find((p) => p.id === processId)?.endpoints.map((e) => e.key) ?? []
    return processStarts(graph, keys)
  }, [graph, processId, processes.data])

  // The view is fitted for a new map (another set of services, files shown, a filter), not for a group that opens
  const viewKey = `${unitsKey}|${showFiles ? "f" : ""}|${graph.leaves.size}`
  return (
    <CanvasView model={model} selectedId={selectedKey} onSelect={onSelect} onToggleGroup={toggle} focus={focus} describeEdge={describeEdge} relationOrder={RELATION_ORDER} bandOf={bandOfKind} viewKey={viewKey}>
      {({ narrow }) => (
        <>
          <div className="absolute right-2 top-2 z-10 flex items-center gap-1.5">
            <ProcessFilter projectId={projectId} value={processId} onChange={setProcessId} narrow={narrow} />
            <button type="button" className={cn(cornerButton, showFiles && "bg-foreground/[0.14] text-foreground")} onClick={() => setShowFiles((v) => !v)} aria-pressed={showFiles} title={t("structure.mapUi.files")} aria-label={t("structure.mapUi.files")} data-testid="structure-map-files-button">
              <FileCode2 className="h-3.5 w-3.5 flex-shrink-0" />
            </button>
          </div>
          {graph.tooMany ? <p className="pointer-events-none absolute bottom-2 left-1/2 z-10 -translate-x-1/2 rounded-md bg-background px-2 py-1 text-meta text-muted-foreground" data-testid="structure-map-toomany">{t("structure.map.tooMany")}</p> : null}
        </>
      )}
    </CanvasView>
  )
}
