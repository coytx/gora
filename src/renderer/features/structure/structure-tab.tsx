"use client"

import { STRUCTURE_POLL, structurePollOptions } from "./structure-poll"
import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { toast } from "sonner"
import { Button } from "../../components/ui/button"
import { MAIN_BRANCH_ID } from "../../../shared/project-branches"
import { LayerLinks, LayerServer, LayoutGrid, Layers3, List, Loader2, MoreHorizontal, PanelLeft, RefreshCw, Screens, Server, Sparkle, Table, Workflow, Zap } from "../../icons/gora"
import { useLocale, useT } from "../../lib/i18n"
import { cn } from "../../lib/utils"
import { trpc } from "../../lib/trpc"
import { sendMessageToChat } from "../results/use-result-actions"
import { useServiceJobs } from "../service-jobs/use-service-jobs"
import { applyFilters, defaultFilterState, homeMode, loadFilterState, loadViewMode, saveFilterState, saveViewMode, type StructureFilterState, type StructureViewMode } from "./structure-filter-model"
import { DetailPanelFrame } from "./canvas/detail-panel"
import { getDesignMode, resolveDesignModeView, type DesignModeId } from "./design/registry"
import { stageBarModel } from "./design/stage-bar"
import { SchemaRail, type RailItem, type RailMark } from "./structure-rail"
import { headerBtn, headerIcon, MenuRow, TextMenu } from "./text-menu"
import { StructureChromeContext, type StructureChrome } from "./structure-chrome"
import { LayerEmpty } from "./layer-empty"
import { FigmaImportPopover } from "./figma-import-popover"
import { homeInterfaceMode, layerHasContent, loadInterfaceMode, loadLayer, saveInterfaceMode, saveLayer, type InterfaceMode, type StructureLayer } from "./layers-model"
import { DeviationChip } from "./status-chip"
import { countDeviations, DEVIATION_ORDER, deviationOf, type Deviation } from "./structure-deviation"
import { StructureDetail } from "./structure-detail"
import { LARGE_DATA } from "./structure-er-model"
import { dismissPartsSuggestion, PartsMenu, PartsSuggestion, partsSuggestionDismissed, shouldHintGroups } from "./structure-groups"
import { BranchContext, withBranch } from "./structure-branch-context"
import { BranchesView, BranchSwitch, BranchUnread, useProjectBranches } from "./structure-branches"
import { branchArg, loadBranchPick, pickedBranch, saveBranchPick } from "./structure-branches-model"
import { PlanControl } from "./structure-plan"
import { StructureSearch } from "./structure-search"
import { StructureInfo } from "./structure-info"
import { StructureViewTabs, type StructureViewTab } from "./structure-view-tabs"
import { StructureList } from "./structure-list"
import { relativeTime } from "./structure-style"
import { ServiceSwitch } from "./structure-units"
import { activeUnits, selectedUnits } from "./structure-units-model"
import { isNarrow, isStacked, isTiny, useMeasuredWidth } from "./use-measured-width"
import { DesignState } from "./design-state"
import { useDesignLinks } from "./design/links/use-design-links"

// The map and the data view pull in the layout library, the processes view the sequence diagram: each loads on demand
const StructureMap = lazy(() => import("./structure-map").then((m) => ({ default: m.StructureMap })))
const StructureData = lazy(() => import("./structure-data").then((m) => ({ default: m.StructureData })))
const StructureProcesses = lazy(() => import("./structure-processes").then((m) => ({ default: m.StructureProcesses })))
const StructureGaps = lazy(() => import("./structure-gaps").then((m) => ({ default: m.StructureGaps })))
const FlowPanel = lazy(() => import("./structure-flow-panel").then((m) => ({ default: m.FlowPanel })))

/** A section of the tab: what stands in the rail. The server, the four modes of the interface layer, the links. */
type SchemaSection = "server" | InterfaceMode | "links"
/** Below this width of the tab (a phone) the rail lies across the top. */
const ACROSS_BELOW = 440
/** Below this width the rail is 56 px instead of 64. */
const SLIM_BELOW = 640
/** From this width the panel of the server's views stands beside the content. */
const PANEL_FROM = 900
const PANEL_KEY = "gora:structure:panel"
/** From this width of the tab the server's views are named by their words in the strip (narrower: icons with numbers); from the second, each with its number. */
const WORDS_FROM = 340
const WORDS_COUNTS_FROM = 560

const fallback = <Loader2 className="m-4 h-4 w-4 animate-spin text-muted-foreground" />

/** The kinds of the tab's AI requests (service jobs: a background helper does them, the main chat is not used). */
const JOB_DRAFT = "structure.draft"
const JOB_GROUPS = "structure.groups"
const JOB_STEPS = "structure.steps."
const isStructureJob = (kind: string) => kind.startsWith("structure.")

/** A short stable id of a card key for the kind of its «steps» job (one job per action). */
function stepsKind(key: string): string {
  let hash = 5381
  for (let i = 0; i < key.length; i++) hash = ((hash << 5) + hash + key.charCodeAt(i)) >>> 0
  return `${JOB_STEPS}${hash.toString(36)}`
}

/**
 * «Структура»: what the project backend is made of.
 *
 * The layout is the one of a design tool, the same for every section:
 * - at the left edge the rail: every section of the tab (the server, the four steps of the interface layer, the links) as an icon
 *   with its word under it and a dot for where its stage stands. Nothing of the navigation is behind a menu. A phone-wide tab lays
 *   the rail across its top;
 * - beside it the panel of the section, where there is room: the server's views with their counts (narrower, they are tabs of the
 *   strip); the canvas editor of «Экраны» brings its own (pages and layers);
 * - the content: one strip on top (the section's name and where it stands, then its own controls: for the server what deviates,
 *   the branch picker, the services switch, the plan control, the search and the «i»; for the interface sections a «⋯» of named rare
 *   actions), then the view, with the detail panel of the picked card beside it as the inspector (under it in a narrow tab). A view
 *   that fills the section with its own strips (the canvas editor) claims the strip: the tab draws none then;
 * - for the server a quiet last line: when the code was read, and the hidden processes toggle.
 *
 * The tab draws no frame, padding or background of its own around all this: the dock it stands in is the frame.
 *
 * The branch picked in the header is the checkout every view reads (its own scan, kept per branch); the main checkout is
 * the default. The tab opens on the map (on the data for a project with tables and no actions); the owner's pick between those two
 * is remembered. Nothing that simply works is marked; the AI's help is offered once, as one suggestion.
 */
export const StructureTab = memo(function StructureTab({ chatId }: { chatId: string }) {
  const t = useT()
  const locale = useLocale()
  const utils = trpc.useUtils()
  const [rootRef, width] = useMeasuredWidth<HTMLDivElement>()
  const project = trpc.preview.project.useQuery({ chatId }, { retry: false, staleTime: Number.POSITIVE_INFINITY })
  const projectId = project.data?.projectId ?? null
  // The checkout the views read: the project's main one, or a branch the owner picked (remembered per project)
  const branchList = useProjectBranches(projectId)
  const [savedBranch, setSavedBranch] = useState<string | null>(null)
  // the project whose remembered pick has been read: nothing is read by itself before that, so the main views are not scanned for a branch the owner left on
  const [pickLoadedFor, setPickLoadedFor] = useState<string | null>(null)
  const branchId = pickedBranch(branchList?.branches ?? [], savedBranch)
  const branch = branchArg(branchId)
  const query = trpc.structure.get.useQuery(withBranch({ projectId: projectId ?? "" }, branch), { enabled: projectId !== null, ...structurePollOptions(STRUCTURE_POLL.get) })
  const view = query.data
  const refreshMutation = trpc.structure.refresh.useMutation()
  const draftMutation = trpc.structure.requestDraft.useMutation()
  const setMode = trpc.structure.setMode.useMutation()
  const resetGroupsMutation = trpc.structure.resetGroups.useMutation()

  const [filters, setFilters] = useState<StructureFilterState>(defaultFilterState)
  // null: nothing picked yet, the project decides (see homeMode)
  const [pickedMode, setPickedMode] = useState<StructureViewMode | null>(null)
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [askError, setAskError] = useState<string | null>(null)
  const [partsLater, setPartsLater] = useState(false)
  const [onlyDeviation, setOnlyDeviation] = useState<Deviation | null>(null)
  const [showHidden, setShowHidden] = useState(false)
  const [processId, setProcessId] = useState<string | null>(null)
  const [mapProcessId, setMapProcessId] = useState<string | null>(null)
  const [flowFullKey, setFlowFullKey] = useState<string | null>(null)
  const [headerSlot, setHeaderSlot] = useState<ReactNode>(null)
  const [gapsOpen, setGapsOpen] = useState(false)
  // a view that draws one header row of its own (the canvas editor) holds the header while it is shown; the tab's rare actions open from its menu
  const [claims, setClaims] = useState(0)
  const claim = useCallback(() => { setClaims((n) => n + 1); return () => setClaims((n) => Math.max(0, n - 1)) }, [])
  const [figmaOpen, setFigmaOpen] = useState(false)
  const [infoOpen, setInfoOpen] = useState(false)
  // the panel of the server's views: open unless the owner folded it (remembered)
  const [panelPick, setPanelPick] = useState<boolean>(() => { try { return window.localStorage.getItem(PANEL_KEY) !== "0" } catch { return true } })
  // The layer (server / interface / links) and the interface mode the owner picked, per project; the design key picked in an interface view
  const [layerPick, setLayerPick] = useState<StructureLayer | null>(null)
  const [interfacePick, setInterfacePick] = useState<InterfaceMode | null>(null)
  const [designKey, setDesignKey] = useState<string | null>(null)
  const designQuery = trpc.design.get.useQuery({ projectId: projectId ?? "" }, { enabled: projectId !== null, ...structurePollOptions(STRUCTURE_POLL.get) })
  const design = designQuery.data
  // the header's «Связи» number is the layer's own: the screen → request pairs (one query, shared with the layer's view)
  const designLinks = useDesignLinks(design?.exists === true ? projectId : null)
  const setSlot = useCallback((node: ReactNode) => setHeaderSlot(node), [])
  // the branch whose code was last read by itself (a branch the owner picks is read once when it has no scan yet)
  const autoRefreshed = useRef<string | null>(null)

  // Per-project persisted state: load when the project is known
  useEffect(() => {
    if (!projectId) return
    setFilters(loadFilterState(projectId))
    setPickedMode(loadViewMode(projectId))
    setPartsLater(partsSuggestionDismissed(projectId))
    setSavedBranch(loadBranchPick(projectId))
    setLayerPick(loadLayer(projectId))
    setInterfacePick(loadInterfaceMode(projectId))
    setDesignKey(null)
    setPickLoadedFor(projectId)
  }, [projectId])
  const changeBranch = useCallback(
    (next: string) => {
      setSavedBranch(next)
      setSelectedKey(null)
      setOnlyDeviation(null)
      setProcessId(null)
      setMapProcessId(null)
      setFlowFullKey(null)
      if (projectId) saveBranchPick(projectId, next)
    },
    [projectId],
  )
  const changeFilters = useCallback(
    (next: StructureFilterState) => {
      setFilters(next)
      if (projectId) saveFilterState(projectId, next)
    },
    [projectId],
  )
  const changeLayer = useCallback(
    (next: StructureLayer) => {
      setLayerPick(next)
      setDesignKey(null)
      setFlowFullKey(null)
      setGapsOpen(false)
      setHeaderSlot(null)
      if (projectId) saveLayer(projectId, next)
    },
    [projectId],
  )
  const changeInterfaceMode = useCallback(
    (next: InterfaceMode) => {
      setInterfacePick(next)
      setDesignKey(null)
      if (projectId) saveInterfaceMode(projectId, next)
    },
    [projectId],
  )
  const changeMode = useCallback(
    (next: StructureViewMode) => {
      setPickedMode(next)
      setFlowFullKey(null)
      setGapsOpen(false)
      if (next !== "processes") setHeaderSlot(null)
      if (projectId) saveViewMode(projectId, next)
    },
    [projectId],
  )

  const refetch = useCallback(() => void utils.structure.get.invalidate(), [utils])
  // AI requests are service jobs: a background helper of the project's main chat does the work, not the main chat itself.
  // What a job changed arrives through the tab's normal polling; a finished job also refreshes everything at once.
  const jobs = useServiceJobs({ projectId }, { onFinished: (run) => { if (run.serviceJobKind && isStructureJob(run.serviceJobKind)) void utils.structure.invalidate() } })
  const drafting = jobs.running(JOB_DRAFT) !== null
  const groupsJob = jobs.running(JOB_GROUPS)
  const jobProblem = askError ?? jobs.problem(isStructureJob)
  const runRefresh = useCallback(
    async (silent: boolean) => {
      if (!projectId || refreshMutation.isPending) return
      try {
        const result = await refreshMutation.mutateAsync(withBranch({ projectId }, branch))
        if (!result.ok && !silent) {
          toast.error(result.code === "EXTRACTOR_UNAVAILABLE" ? t("structure.toolbar.extractorUnavailable") : t("structure.toolbar.refreshFailed", { error: result.error }))
        }
      } catch (error) {
        if (!silent) toast.error(t("structure.toolbar.refreshFailed", { error: error instanceof Error ? error.message : String(error) }))
      } finally {
        refetch()
      }
    },
    [projectId, branch, refreshMutation, refetch, t],
  )

  // One automatic refresh per mount when the snapshot is stale (or missing)
  useEffect(() => {
    if (!view?.enabled || pickLoadedFor !== projectId || autoRefreshed.current === branchId || refreshMutation.isPending) return
    if (!view.code.stale) return
    autoRefreshed.current = branchId
    void runRefresh(true)
  }, [view?.enabled, view?.code.stale, branchId, pickLoadedFor, projectId, refreshMutation.isPending, runRefresh])

  const items = view?.items ?? []
  const nodeItems = useMemo(() => items.filter((i) => i.kind !== "link"), [items])
  const mode: StructureViewMode = pickedMode ?? homeMode(nodeItems)
  // The service level: only for a project of several own services, and only for the services that still exist
  const units = useMemo(() => activeUnits(view?.units), [view?.units])
  // Nothing but the search and the service narrows the views: there are no status or kind filters to forget about
  const shownFilters = useMemo(() => ({ ...defaultFilterState(), search: filters.search, units: selectedUnits(units, filters.units) }), [filters.search, filters.units, units])
  const pickedUnits = shownFilters.units
  const shownUnits = useMemo(() => (units.length === 0 ? undefined : pickedUnits.length ? units.filter((u) => pickedUnits.includes(u.key)) : units), [units, pickedUnits])
  const processScope = useMemo(
    () => (pickedUnits.length ? new Set(items.filter((i) => i.kind === "endpoint" && !!i.unit && pickedUnits.includes(i.unit)).map((i) => i.key)) : null),
    [items, pickedUnits],
  )
  const visible = useMemo(() => {
    const found = applyFilters(items, shownFilters)
    return onlyDeviation ? found.filter((i) => i.kind !== "link" && deviationOf(i) === onlyDeviation) : found
  }, [items, shownFilters, onlyDeviation])
  const visibleRows = useMemo(() => visible.filter((i) => i.kind !== "link"), [visible])
  const deviations = useMemo(() => countDeviations(nodeItems), [nodeItems])
  // The backend in one sentence
  const summary = useMemo(() => {
    let actions = 0
    let tables = 0
    const parts = new Set<string>()
    const sizes = new Map<string, number>()
    // with services picked, the sentence is about them
    const scoped = pickedUnits.length ? nodeItems.filter((i) => !!i.unit && pickedUnits.includes(i.unit)) : nodeItems
    for (const item of scoped) {
      if (item.kind === "endpoint") {
        actions += 1
        if (item.resource) { const part = `${item.unit ?? ""}/${item.resource}`; parts.add(part); sizes.set(part, (sizes.get(part) ?? 0) + 1) }
      } else if (item.kind === "table") tables += 1
    }
    // (of the picked services: the parts the map shows, an address with one action is not a part)
    return { actions, tables, parts: pickedUnits.length ? [...sizes.values()].filter((n) => n > 1).length : (view?.aiGroups?.groups ?? parts.size) }
  }, [nodeItems, view?.aiGroups?.groups, pickedUnits])
  // Hidden processes are counted for the footer; nothing is polled while another view shows
  const hiddenQuery = trpc.structure.processes.useQuery(
    { projectId: projectId ?? "", includeHidden: true },
    { enabled: projectId !== null && view?.enabled === true, ...structurePollOptions(mode === "processes" ? STRUCTURE_POLL.processes : false) },
  )
  const hiddenCount = (hiddenQuery.data ?? []).filter((p) => p.hidden).length
  // the number on the «Процессы» tab: the processes shown (null until they are known)
  const processCount = hiddenQuery.data ? hiddenQuery.data.length - hiddenCount : null
  // Scanner gaps: what an agent found in code that the scanner did not; a developer note in the footer
  const gapsQuery = trpc.structure.scannerGaps.useQuery({ projectId: projectId ?? "" }, { enabled: projectId !== null && view?.enabled === true, ...structurePollOptions(STRUCTURE_POLL.gaps) })
  const openGaps = gapsQuery.data?.open ?? 0
  const selected = selectedKey ? (nodeItems.find((i) => i.key === selectedKey) ?? null) : null

  if (!projectId || !view) {
    return (
      <div className="flex h-full items-center justify-center bg-tl-background" data-testid="structure-loading">
        {query.isLoading || project.isLoading ? (
          <p className="flex items-center gap-2 text-meta text-muted-foreground"><Loader2 className="h-3.5 w-3.5 animate-spin" />{t("structure.summary.reading")}</p>
        ) : null}
      </div>
    )
  }

  if (!view.enabled) {
    return (
      <div ref={rootRef} className="flex h-full flex-col items-center justify-center gap-3 bg-tl-background p-6 text-center" data-testid="structure-disabled">
        <p className="text-heading font-medium text-foreground">{t("structure.state.enableTitle")}</p>
        <p className="max-w-sm text-body text-muted-foreground">{t("structure.state.enableHint")}</p>
        <Button size="sm" className="h-8 px-4 text-body" disabled={setMode.isPending} onClick={() => void setMode.mutateAsync({ projectId, enabled: true }).then(refetch)} data-testid="structure-enable">
          {t("structure.state.enable")}
        </Button>
      </div>
    )
  }

  const startDraft = async () => {
    setAskError(null)
    try {
      // the prompt depends on whether code already exists: the server reads it first
      const result = await draftMutation.mutateAsync({ projectId })
      await jobs.start({ kind: JOB_DRAFT, title: t("structure.job.draft"), prompt: t(result.mode === "describe" ? "structure.describeExistingPrompt" : "structure.draftPrompt") })
    } catch (error) {
      setAskError(error instanceof Error ? error.message : t("structure.empty.draftFailed"))
    }
  }
  const askGroups = async () => {
    setAskError(null)
    try {
      await jobs.start({ kind: JOB_GROUPS, title: t("structure.job.groups"), prompt: t("structure.groupsPrompt") })
    } catch (error) {
      setAskError(error instanceof Error ? error.message : t("structure.groups.askFailed"))
    }
  }
  const resetGroups = async () => {
    try {
      await resetGroupsMutation.mutateAsync({ projectId })
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("structure.groups.resetFailed"))
    } finally {
      refetch()
    }
  }
  // reads another checkout of the project into its own scan (the branch list's «Сравнить», «Прочитать ветку»)
  const readBranch = async (id: string) => {
    const result = await refreshMutation.mutateAsync(withBranch({ projectId }, branchArg(id)))
    if (!result.ok) throw new Error(result.error)
    refetch()
  }
  // «Описать шаги (ИИ)»: a background helper reads the code of one action and writes its steps in plain words
  const describeSteps = async (item: { key: string; method?: string; path?: string; name: string; evidence: { file: string; line: number }[] }) => {
    setAskError(null)
    try {
      const tech = item.method ? `${item.method} ${item.path ?? ""}`.trim() : item.name
      const code = item.evidence[0] ? `${item.evidence[0].file}:${item.evidence[0].line}` : "—"
      const job = await jobs.start({ kind: stepsKind(item.key), title: t("structure.job.steps", { name: tech }), prompt: t("structure.stepsPrompt", { key: item.key, tech, code }) })
      // a refused start is already shown as the tab's one-line problem; the row goes back to its button
      if (!job.ok) throw new Error(job.message)
    } catch (error) {
      setAskError(error instanceof Error ? error.message : t("structure.proc.askAiFailed"))
      throw error
    }
  }
  // «Поручить агенту изменить…»: the owner's words and the context of the place go to the project chat
  const assign = async (message: string) => {
    const sent = await sendMessageToChat(chatId, message).catch(() => false)
    if (sent) toast.success(t("structure.panel.assignSent"))
    else {
      toast.error(t("structure.panel.assignFailed"))
      throw new Error("not sent")
    }
  }

  const stacked = isStacked(width)
  const refreshing = refreshMutation.isPending
  const hasItems = items.length > 0
  const warnings = view.code.warnings
  const flowItem = flowFullKey ? (nodeItems.find((i) => i.key === flowFullKey) ?? null) : null
  const overlay = gapsOpen || !!flowItem || mode === "branches"
  const setSearch = (search: string) => changeFilters({ ...filters, search })
  const showAll = () => {
    setOnlyDeviation(null)
    changeFilters({ ...filters, search: "", units: [] })
  }
  const branches = branchList?.hasRepo ? branchList.branches : []
  const narrow = isNarrow(width)
  const tiny = isTiny(width)
  // The layers: the server's views are the tab as it always was; the interface and links layers are the design's (see design/registry.ts)
  const layer: StructureLayer = layerPick ?? "server"
  const server = layer === "server"
  const hasClientApp = (view.logic?.apps ?? 0) > 0
  const hasDesignFiles = design?.exists === true
  const layerFilled = layerHasContent({ layer, hasClientApp, hasDesignFiles })
  const interfaceMode: InterfaceMode = interfacePick ?? homeInterfaceMode({ brandApproved: design?.stages.brand.status === "approved", uxApproved: design?.stages.ux.status === "approved", screens: design?.overview.screens.length ?? 0 })
  const designMode: DesignModeId = layer === "links" ? "links" : interfaceMode
  const designEntry = server ? undefined : getDesignMode(designMode)
  const DesignView = resolveDesignModeView(designMode)
  const DesignDetail = designEntry?.detail
  const overview = design?.overview
  const linkCount = designLinks.loaded ? designLinks.wire.counts.links : 0
  const layerCounts = { interface: hasDesignFiles && overview && overview.screens.length > 0 ? overview.screens.length : null, links: hasDesignFiles && linkCount > 0 ? linkCount : null }
  const openDesignMode = (next: DesignModeId) => {
    if (next === "links") changeLayer("links")
    else {
      changeLayer("interface")
      changeInterfaceMode(next)
    }
  }
  // from a design layer to a card of the server layer: the layer switches and the card is picked
  const openServerCard = (key: string) => {
    changeLayer("server")
    setSelectedKey(key)
  }
  const askInterface = async () => {
    const sent = await sendMessageToChat(chatId, t("structure.layers.askPrompt")).catch(() => false)
    if (sent) toast.success(t("structure.panel.assignSent"))
    else toast.error(t("structure.panel.assignFailed"))
  }
  // each view carries the count it is about; the map's is the services (or the parts when the project has one service)
  const serviceCount = pickedUnits.length || units.length
  const mapByServices = units.length > 0
  const tab = (value: StructureViewMode, icon: StructureViewTab["icon"], count: number | null, label: string, what: string | null, testId: string): StructureViewTab => ({ value, icon, count, label, tip: what ? `${label} · ${what}` : label, testId })
  const tabs: StructureViewTab[] = [
    mapByServices
      ? tab("map", Server, serviceCount, t("structure.view.map"), t("structure.summary.services", { count: serviceCount }), "structure-count-services")
      : tab("map", Layers3, summary.parts > 0 ? summary.parts : null, t("structure.view.map"), summary.parts > 0 ? t("structure.summary.parts", { count: summary.parts }) : null, "structure-count-parts"),
    tab("data", Table, summary.tables, t("structure.view.data"), t("structure.summary.tables", { count: summary.tables }), "structure-count-tables"),
    tab("processes", Workflow, processCount, t("structure.view.processes"), processCount !== null ? t("structure.summary.processes", { count: processCount }) : null, "structure-count-processes"),
    tab("list", Zap, summary.actions, t("structure.view.list"), t("structure.summary.actions", { count: summary.actions }), "structure-count-actions"),
  ]
  const unreadBranch = !!branch && !view.code.hasSnapshot
  const readAt = view.code.extractedAt ? (Math.abs(Date.now() - view.code.extractedAt) < 45_000 ? t("structure.summary.readJustNow") : t("structure.summary.readAt", { time: relativeTime(view.code.extractedAt, Date.now(), locale) })) : t("structure.summary.notRead")
  const partsWaiting = groupsJob !== null
  const suggestParts = server && !overlay && !view.aiGroups && (mode === "map" || mode === "list") && (partsWaiting || (shouldHintGroups(view) && !partsLater))
  const quiet = "flex min-w-0 items-center gap-1 rounded-md text-left text-meta text-muted-foreground hover:text-foreground"

  const body = !server ? (
    // the design is on its way, or could not be read: not «there is no interface yet» (which would also offer to ask the agent for one)
    !design && designQuery.isError ? (
      <DesignState kind="error" onRetry={() => void designQuery.refetch()} />
    ) : !design && designQuery.isLoading ? (
      <DesignState kind="loading" />
    ) : !layerFilled ? (
      <LayerEmpty layer={layer === "links" ? "links" : "interface"} onAsk={layer === "interface" ? () => void askInterface() : undefined} />
    ) : (
      <DesignView projectId={projectId} chatId={chatId} layer={layer === "links" ? "links" : "interface"} onOpenMode={openDesignMode} selectedKey={designKey} onSelectKey={setDesignKey} onOpenServer={openServerCard} />
    )
  ) : gapsOpen ? (
    <Suspense fallback={fallback}>
      <StructureGaps projectId={projectId} onClose={() => setGapsOpen(false)} />
    </Suspense>
  ) : flowItem ? (
    <Suspense fallback={fallback}>
      <FlowPanel projectId={projectId} item={flowItem} variant="wide" onClose={() => setFlowFullKey(null)} onExpandFlow={setFlowFullKey} />
    </Suspense>
  ) : mode === "branches" ? (
    <BranchesView
      projectId={projectId}
      branches={branches}
      selectedId={branchId}
      onSelect={changeBranch}
      onOpen={(id) => { changeBranch(id); changeMode("map") }}
      onRead={readBranch}
      onAssign={assign}
      onChanged={() => void readBranch(MAIN_BRANCH_ID).catch(() => undefined)}
    />
  ) : unreadBranch && !hasItems ? (
    <BranchUnread reading={refreshing} onRead={() => void runRefresh(false)} />
  ) : !hasItems ? (
    <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center" data-testid="structure-empty">
      {refreshing ? (
        <p className="flex items-center gap-2 text-body text-muted-foreground" data-testid="structure-empty-reading"><Loader2 className="h-4 w-4 animate-spin" />{t("structure.summary.reading")}</p>
      ) : (
        <>
          <p className="text-heading font-medium text-foreground">{t("structure.state.emptyTitle")}</p>
          <p className="max-w-sm text-body text-muted-foreground">{t("structure.state.emptyHint")}</p>
          {drafting ? (
            <p className="flex items-center gap-2 text-meta text-muted-foreground" data-testid="structure-waiting">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              {t("structure.state.drafting")}
              <button type="button" className="text-meta text-muted-foreground underline-offset-2 hover:text-foreground hover:underline" onClick={() => { const run = jobs.running(JOB_DRAFT); if (run) jobs.open(run.runId) }} data-testid="structure-job-open">{t("structure.job.open")}</button>
            </p>
          ) : (
            <button type="button" className="flex h-8 items-center rounded-md bg-foreground/[0.08] px-3 text-body text-foreground hover:bg-foreground/[0.12] disabled:pointer-events-none disabled:opacity-50" disabled={draftMutation.isPending} onClick={() => void startDraft()} data-testid="structure-draft">
              {t("structure.state.draft")}
            </button>
          )}
        </>
      )}
    </div>
  ) : mode === "processes" ? (
    <Suspense fallback={fallback}>
      <StructureProcesses
        projectId={projectId}
        items={items}
        selectedProcessId={processId}
        onSelectProcess={setProcessId}
        onSelectEndpoint={setSelectedKey}
        onOpenMap={(id) => { setMapProcessId(id); changeMode("map") }}
        showHidden={showHidden}
        headerSlot={setSlot}
        endpointScope={processScope}
        search={filters.search}
      />
    </Suspense>
  ) : visibleRows.length === 0 ? (
    <div className="flex h-full flex-col items-center justify-center gap-3 p-6" data-testid="structure-filtered-empty">
      <p className="text-body text-muted-foreground">{t("structure.state.nothingFound")}</p>
      <button type="button" className="flex h-7 items-center rounded-md bg-foreground/[0.08] px-3 text-meta text-foreground hover:bg-foreground/[0.12]" onClick={showAll} data-testid="structure-reset">
        {t("structure.state.resetSearch")}
      </button>
    </div>
  ) : mode === "map" ? (
    <Suspense fallback={fallback}>
      <StructureMap items={visible} projectId={projectId} selectedKey={selectedKey} onSelect={setSelectedKey} focusProcessId={mapProcessId} units={shownUnits} />
    </Suspense>
  ) : mode === "data" ? (
    <Suspense fallback={fallback}>
      <StructureData items={visible} selectedKey={selectedKey} onSelect={setSelectedKey} search={filters.search} units={shownUnits} resources={view.resources} />
    </Suspense>
  ) : (
    <StructureList items={visible} grouped selectedKey={selectedKey} onSelect={setSelectedKey} units={shownUnits} />
  )
  // The map and the data view own their scroll (pan and zoom); the others scroll as a column
  const drawing = server && !overlay && hasItems && (mode === "map" || mode === "data") && visibleRows.length > 0
  const designCanvas = !server && layerFilled && !!designEntry?.canvas
  // the view fills the section with its own strips: the tab draws no header strip and lends it its own rare actions
  const lent = claims > 0 && designCanvas && !(DesignDetail && designKey)
  const tabActions = [
    ...(projectId !== null ? [{ id: "figma", label: t("structure.figmaImport.label"), onSelect: () => setFigmaOpen(true) }] : []),
    { id: "info", label: t("structure.info.label"), onSelect: () => setInfoOpen(true) },
  ]
  const tabPopovers = (
    <>
      {projectId !== null ? <FigmaImportPopover projectId={projectId} anchored={{ open: figmaOpen, onOpenChange: setFigmaOpen }} /> : null}
      <StructureInfo legend={null} frames={false} warnings={[]} gaps={0} onOpenGaps={() => undefined} layers anchored={{ open: infoOpen, onOpenChange: setInfoOpen }} />
    </>
  )
  const chrome: StructureChrome = { claim, actions: tabActions, popovers: lent ? tabPopovers : null }

  // ---- the shell: the rail of sections, the panel of the section, the content with its strip ----
  const section: SchemaSection = server ? "server" : layer === "links" ? "links" : interfaceMode
  const pickSection = (next: SchemaSection) => {
    if (next === "server" || next === "links") { if (layer !== next) changeLayer(next); return }
    if (layer !== "interface") changeLayer("interface")
    changeInterfaceMode(next)
  }
  const steps = design?.exists && overview ? stageBarModel(design.stages, overview, design.pipeline?.counts) : []
  const stageNote = (m: InterfaceMode): string | undefined => {
    const step = steps.find((s) => s.id === m)
    if (step?.progress) return t("structure.layers.stage.progress", { built: step.progress.built, total: step.progress.total })
    if (step?.state === "review") return t("structure.layers.stage.proposed")
    if (step?.state === "changed") return t("structure.layers.stage.changed")
    if (step?.state === "done") return t("structure.layers.stage.approved")
    return undefined
  }
  const stageMark = (m: InterfaceMode): RailMark => {
    const state = steps.find((s) => s.id === m)?.state
    return state === "done" ? "done" : state === "review" || state === "changed" ? "review" : null
  }
  const deviationCount = DEVIATION_ORDER.filter((d) => d !== "planned").reduce((sum, d) => sum + deviations[d], 0)
  const railItem = (value: InterfaceMode, icon: RailItem["icon"], count: number | null): RailItem<SchemaSection> => ({ value, icon, count, label: t(`structure.layers.mode.${value}`), testId: `structure-mode-${value}`, mark: stageMark(value), note: stageNote(value), layer: "interface" })
  const railItems: RailItem<SchemaSection>[] = [
    { value: "server", icon: LayerServer, label: t("structure.layers.server"), testId: "structure-layer-server", layer: "server", mark: deviationCount > 0 ? "review" : null, note: deviationCount > 0 ? t("structure.layers.note.deviations", { count: deviationCount }) : undefined },
    railItem("brand", Sparkle, design?.counts.tokens || null),
    railItem("screens", Screens, overview?.screens.length || null),
    railItem("layout", LayoutGrid, overview?.screens.filter((x) => x.built).length || null),
    railItem("list", List, null),
    { value: "links", icon: LayerLinks, label: t("structure.layers.links"), testId: "structure-layer-links", layer: "links", count: layerCounts.links, note: layerCounts.links ? t("structure.layers.note.links", { count: layerCounts.links }) : undefined },
  ]
  // a phone-wide tab lays the rail across its top; the dock at its usual width keeps it at the side, a little slimmer
  const across = width > 0 && width < ACROSS_BELOW
  // the panel of the server's views stands beside the content only where there is room for it; narrower, the views are tabs of the strip
  const panelRoom = server && width >= PANEL_FROM
  const panelOpen = panelRoom && panelPick
  const togglePanel = () => { const next = !panelPick; setPanelPick(next); try { window.localStorage.setItem(PANEL_KEY, next ? "1" : "0") } catch { /* not remembered */ } }
  const activeTab = tabs.find((x) => x.value === mode)
  const title = server ? (panelOpen && activeTab && mode !== "branches" ? activeTab.label : t("structure.layers.server")) : layer === "links" ? t("structure.layers.links") : t(`structure.layers.mode.${interfaceMode}`)
  const titleNote = server ? null : layer === "links" ? (layerCounts.links ? t("structure.layers.note.links", { count: layerCounts.links }) : null) : (stageNote(interfaceMode) ?? null)
  const flush = drawing || designCanvas
  const readLine = (
    <div className="flex min-w-0 flex-shrink-0 items-center gap-1 text-[0.6875rem] text-muted-foreground">
      {refreshing ? (
        <span className="flex items-center gap-1.5" data-testid="structure-reading"><Loader2 className="h-3 w-3 animate-spin" />{t("structure.summary.reading")}</span>
      ) : (
        <>
          <span className="min-w-0 truncate whitespace-nowrap" data-testid="structure-read-at">{readAt}</span>
          <button type="button" className="flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-md hover:bg-foreground/[0.06] hover:text-foreground" onClick={() => void runRefresh(false)} title={t("structure.summary.reread")} aria-label={t("structure.summary.reread")} data-testid="structure-refresh">
            <RefreshCw className="h-3 w-3" />
          </button>
        </>
      )}
    </div>
  )
  const hiddenToggle = mode === "processes" && hiddenCount > 0 ? (
    <button type="button" className={cn(quiet, "ml-auto text-[0.6875rem]")} aria-pressed={showHidden} onClick={() => setShowHidden(!showHidden)} data-testid="structure-hidden-toggle">
      {t(showHidden ? "structure.state.hiddenHide" : "structure.state.hiddenShow", { count: hiddenCount })}
    </button>
  ) : null

  return (
    <BranchContext.Provider value={branch}>
    <StructureChromeContext.Provider value={chrome}>
    <div ref={rootRef} className={cn("flex h-full min-h-0 min-w-0 overflow-hidden bg-tl-background", across ? "flex-col" : "flex-row")} data-testid="structure-tab" data-layer={layer} data-mode={server ? mode : designMode} data-branch={branchId}>
      <SchemaRail items={railItems} value={section} onChange={pickSection} across={across} slim={width > 0 && width < SLIM_BELOW} ariaLabel={t("structure.layers.rail")} />

      {panelOpen ? (
        <aside className="flex w-[240px] min-w-0 flex-shrink-0 flex-col border-r border-border" data-testid="structure-panel">
          <div className="flex h-10 flex-shrink-0 items-center gap-1 pl-3 pr-1.5">
            <p className="min-w-0 flex-1 truncate text-caption font-medium text-foreground">{t("structure.layers.server")}</p>
            <button type="button" className={cn(headerBtn, "w-7")} onClick={togglePanel} title={t("structure.layers.hidePanel")} aria-label={t("structure.layers.hidePanel")} data-testid="structure-panel-hide"><PanelLeft {...headerIcon} /></button>
          </div>
          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto border-t border-border pb-1">
            <h3 className="flex h-8 flex-shrink-0 items-center px-3 text-[0.6875rem] font-medium text-muted-foreground">{t("structure.layers.views")}</h3>
            <div role="tablist" aria-orientation="vertical" aria-label={t("structure.view.label")} data-testid="structure-view-list">
              {tabs.map((tab) => {
                const on = tab.value === mode
                const Icon = tab.icon
                return (
                  <button key={tab.value} type="button" role="tab" aria-selected={on} title={tab.tip} onClick={() => changeMode(tab.value)} className={cn("flex h-8 w-full items-center gap-2 px-3 text-left text-caption", on ? "bg-foreground/[0.08] font-medium text-foreground" : "text-foreground/80 hover:bg-foreground/[0.05]")} data-value={tab.value} data-testid={tab.testId} data-count={tab.count ?? undefined}>
                    <Icon className="h-4 w-4 flex-shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1 truncate">{tab.label}</span>
                    {tab.count !== null ? <span className="flex-shrink-0 text-meta font-normal tabular-nums text-muted-foreground">{tab.count}</span> : null}
                  </button>
                )
              })}
            </div>
          </div>
          {!overlay ? <div className="flex h-8 flex-shrink-0 items-center gap-2 border-t border-border px-3" data-testid="structure-footer">{readLine}{hiddenToggle}</div> : null}
        </aside>
      ) : null}

      <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="structure-main">
      <div className={cn("min-h-10 min-w-0 max-w-full flex-shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-border px-3 py-1", lent ? "hidden" : "flex")} data-testid="structure-header" data-lent={lent ? "1" : undefined}>
        <div className="flex min-w-0 flex-shrink-0 items-center gap-1.5" data-testid="structure-toolbar">
          {panelRoom && !panelOpen ? <button type="button" className={cn(headerBtn, "-ml-1.5 w-7")} onClick={togglePanel} title={t("structure.layers.showPanel")} aria-label={t("structure.layers.showPanel")} data-testid="structure-panel-show"><PanelLeft {...headerIcon} /></button> : null}
          {server && !panelOpen ? null : (
            <h2 className="flex min-w-0 items-baseline gap-1.5 whitespace-nowrap text-caption font-medium text-foreground" data-testid="structure-title">
              {title}
              {titleNote ? <span className="text-meta font-normal tabular-nums text-muted-foreground" data-testid="structure-title-note">{titleNote}</span> : null}
            </h2>
          )}
          {server && !panelOpen ? <StructureViewTabs tabs={tabs} value={mode} onChange={changeMode} showLabel={!tiny} words={width >= WORDS_COUNTS_FROM ? "counts" : width >= WORDS_FROM ? "plain" : undefined} ariaLabel={t("structure.view.label")} /> : null}
          {server ? headerSlot : null}
          {server && hasItems && !tiny ? <PartsMenu hasAi={!!view.aiGroups} busy={draftMutation.isPending || partsWaiting} count={mapByServices ? summary.parts : null} onAsk={() => void askGroups()} onReset={() => void resetGroups()} /> : null}
        </div>
        <div className="ml-auto flex min-w-0 max-w-full flex-wrap items-center justify-end gap-1.5" data-testid="structure-header-actions">
          {server ? (
            <>
            {DEVIATION_ORDER.filter((d) => d !== "planned" && deviations[d] > 0).map((d) => (
              <button key={d} type="button" className={cn("flex-shrink-0 rounded-full", onlyDeviation === d && "ring-1 ring-foreground/40")} aria-pressed={onlyDeviation === d} title={t(onlyDeviation === d ? "structure.deviation.clear" : "structure.deviation.only")} onClick={() => { const on = onlyDeviation !== d; setOnlyDeviation(on ? d : null); if (on && mode !== "list") changeMode("list") }} data-testid="structure-deviation-filter" data-deviation={d}>
                <DeviationChip deviation={d} count={deviations[d]} />
              </button>
            ))}
            <BranchSwitch branches={branches} selectedId={branchId} onSelect={changeBranch} onManage={() => changeMode("branches")} compact={narrow} iconOnly={tiny} active={mode === "branches"} />
            <ServiceSwitch units={units} copies={view?.copies} selected={pickedUnits} onSelect={(keys) => changeFilters({ ...filters, units: keys })} onDescribe={() => void startDraft()} describeBusy={drafting || draftMutation.isPending} compact={narrow} />
            {view.plan.exists ? <PlanControl projectId={projectId} plan={view.plan} items={nodeItems} onChanged={refetch} /> : null}
            <StructureSearch value={filters.search} onChange={setSearch} />
            {suggestParts && tiny ? <PartsSuggestion compact waiting={partsWaiting} busy={draftMutation.isPending} onOpenHelper={groupsJob ? () => jobs.open(groupsJob.runId) : undefined} onAsk={() => void askGroups()} onLater={() => { setPartsLater(true); dismissPartsSuggestion(projectId) }} /> : null}
            <StructureInfo parts={hasItems && tiny ? { hasAi: !!view.aiGroups, busy: draftMutation.isPending || partsWaiting, count: mapByServices ? summary.parts : null, onAsk: () => void askGroups(), onReset: () => void resetGroups() } : undefined} legend={drawing ? (mode === "data" ? "data" : "map") : null} frames={mode === "data" && (units.length > 0 || summary.tables > LARGE_DATA)} warnings={warnings} gaps={openGaps} onOpenGaps={() => setGapsOpen(true)} layers={hasDesignFiles || hasClientApp} />
            </>
          ) : lent ? null : (
            // the rare actions of the interface sections, each by its name (the same rows the canvas editor shows in its own menu)
            <span className="relative flex flex-shrink-0" data-testid="structure-more-box">
              <TextMenu label={<MoreHorizontal {...headerIcon} strokeWidth={2.5} />} title={t("structure.layers.more")} testId="structure-more" align="end" chevron={false} width={236} className="text-foreground">
                {(close) => tabActions.map((a) => <MenuRow key={a.id} label={a.label} onSelect={() => { close(); a.onSelect() }} testId={`structure-more-${a.id}`} />)}
              </TextMenu>
              {tabPopovers}
            </span>
          )}
        </div>
      </div>

      {jobProblem ? (
        <p className="min-w-0 flex-shrink-0 truncate border-b border-border px-3 py-1.5 text-meta text-muted-foreground" title={jobProblem} data-testid="structure-job-problem">{jobProblem}</p>
      ) : null}

      {suggestParts && !tiny ? (
        <div className="flex-shrink-0 border-b border-border px-3 py-2">
          <PartsSuggestion compact={width > 0 && width < 560} waiting={partsWaiting} busy={draftMutation.isPending} onOpenHelper={groupsJob ? () => jobs.open(groupsJob.runId) : undefined} onAsk={() => void askGroups()} onLater={() => { setPartsLater(true); dismissPartsSuggestion(projectId) }} />
        </div>
      ) : null}

      <div className={`flex min-h-0 min-w-0 flex-1 ${stacked ? "flex-col" : "flex-row"}`}>
        {/* a drawing (a map, a canvas) runs to the edges of the content: the rail, the strip and the dock are its frame; a column of cards keeps a padding */}
        <div className={cn("min-h-0 min-w-0 flex-1", flush ? "overflow-hidden" : "overflow-y-auto p-3")} data-testid="structure-body" data-flush={flush ? "1" : undefined}>{body}</div>
        {!server && DesignDetail && designKey ? (
          <DetailPanelFrame stacked={stacked}>
            <DesignDetail projectId={projectId} selectedKey={designKey} chatId={chatId} onClose={() => setDesignKey(null)} onSelectKey={setDesignKey} onOpenServer={openServerCard} />
          </DetailPanelFrame>
        ) : null}
        {server && selected ? (
          <DetailPanelFrame stacked={stacked}>
            <StructureDetail
              item={selected}
              items={items}
              projectId={projectId}
              resources={view.resources}
              onExpandFlow={setFlowFullKey}
              onSelect={setSelectedKey}
              onClose={() => setSelectedKey(null)}
              onPickPart={(label) => { setSearch(label); if (mode !== "map" && mode !== "list") changeMode("map") }}
              onAssign={assign}
              onDescribeSteps={describeSteps}
            />
          </DetailPanelFrame>
        ) : null}
      </div>

      {server && !overlay && !panelOpen ? (
        <div className="flex h-7 min-w-0 flex-shrink-0 items-center gap-x-4 border-t border-border px-3" data-testid="structure-footer">
          {readLine}
          {hiddenToggle}
        </div>
      ) : null}
      </div>
    </div>
    </StructureChromeContext.Provider>
    </BranchContext.Provider>
  )
})
