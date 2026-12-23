"use client"

import { useSetAtom } from "jotai"
import { useCallback, useMemo, useState } from "react"
import { toast } from "sonner"
import { Loader2, Sparkle, Wrench } from "../../../../icons/gora"
import { useT } from "../../../../lib/i18n"
import { trpc } from "../../../../lib/trpc"
import { cn } from "../../../../lib/utils"
import { sendMessageToChat } from "../../../results/use-result-actions"
import { useDesignSnapshot } from "../../use-design-snapshot"
import type { DesignModeViewProps } from "../registry"
import { looseScreens, ScreenMockup, useCanvasLibrary } from "../canvas/board-thumb"
import { canvasFocusAtom } from "../canvas/canvas-focus"
import { BuildCard } from "./build-card"
import { BuildMissingDialog } from "./build-missing-dialog"
import { buildMissingButton, buildRows, filterOptions, visibleRows, type BuildFilter } from "./build-model"
import { RescanBar } from "./rescan-bar"
import { useIsOwner } from "./use-owner"

/** Cards drawn before «Показать ещё»: a project near the limit of 400 screens stays light. */
const PAGE = 36

/**
 * The «Вёрстка» view: the screens as a grid of cards with their build status, the real pictures and the result of the checks,
 * with «Собрать недостающее» (the dry run first) and «Принять» on each card. The strip over the grid filters by status and says
 * how many screens are accepted. All facts come from `design.get` (`pipeline`, `overview`); picking a card opens its panel.
 */
export function BuildView({ projectId, chatId, selectedKey, onSelectKey, onOpenMode }: DesignModeViewProps) {
  const t = useT()
  const owner = useIsOwner()
  const design = useDesignSnapshot(projectId)
  const [filter, setFilter] = useState<BuildFilter>("all")
  const [pages, setPages] = useState(1)
  const [dialog, setDialog] = useState(false)
  const library = useCanvasLibrary(projectId)
  const setFocus = useSetAtom(canvasFocusAtom)
  const openMockup = useCallback((board: string) => { setFocus({ projectId, board }); onOpenMode("screens") }, [projectId, setFocus, onOpenMode])
  const data = design.data
  const rows = useMemo(() => (data ? buildRows(data.overview.screens, data.pipeline) : []), [data])
  const options = useMemo(() => filterOptions(rows), [rows])
  const shown = useMemo(() => visibleRows(rows, filter), [rows, filter])
  const names = useMemo(() => new Map(rows.map((r) => [r.key, r.name] as const)), [rows])
  const findings = useMemo(() => ({ findings: data?.overview.findings ?? [], total: data?.overview.findingsTotal ?? { block: 0, warn: 0, hint: 0 }, cap: data?.overview.findingsCap ?? 0 }), [data])

  const loose = useMemo(() => (library && data ? looseScreens(library.doc.boards, rows) : []), [library, data, rows])
  const mockups = library && loose.length > 0 ? (
    <div className="grid min-w-0 gap-3 [grid-template-columns:repeat(auto-fill,minmax(min(100%,264px),1fr))]" data-testid="build-loose">
      {loose.map((s) => (
        <div key={s.boards[0]!.header.id} className="flex min-w-0 flex-col gap-2 rounded-lg border border-foreground/[0.1] p-2.5" data-testid="build-loose-card">
          <ScreenMockup projectId={projectId} boards={s.boards} library={library} title={t("structure.designBuild.mockup")} onOpen={openMockup} />
          <p className="flex min-w-0 items-baseline gap-2"><span className="min-w-0 flex-1 truncate text-body font-medium text-foreground">{s.name}</span><span className="flex-shrink-0 text-meta text-muted-foreground">{t("structure.designBuild.status.planned")}</span></p>
        </div>
      ))}
    </div>
  ) : null

  if (!data) {
    return (
      <div className="flex h-full min-h-[200px] items-center justify-center p-6" data-testid="build-loading">
        {design.isError ? (
          <div className="flex flex-col items-center gap-2">
            <p className="text-meta text-muted-foreground" data-testid="build-error">{t("structure.design.loadFailed")}</p>
            <button type="button" onClick={() => void design.refetch()} className="flex h-7 items-center rounded-md bg-foreground/[0.08] px-3 text-meta text-foreground hover:bg-foreground/[0.12]" data-testid="build-retry">{t("structure.designBuild.retry")}</button>
          </div>
        ) : <p className="flex items-center gap-2 text-meta text-muted-foreground"><Loader2 className="h-3.5 w-3.5 animate-spin" />{t("structure.design.loading")}</p>}
      </div>
    )
  }
  if (rows.length === 0 && mockups) return <div className="flex min-h-0 min-w-0 flex-col gap-3 p-1" data-testid="build-view"><style>{library!.fontCss}</style>{mockups}</div>
  if (rows.length === 0) {
    const ask = async () => {
      if (!chatId) return
      const sent = await sendMessageToChat(chatId, t("structure.designBuild.empty.prompt")).catch(() => false)
      if (sent) toast.success(t("structure.panel.assignSent"))
      else toast.error(t("structure.panel.assignFailed"))
    }
    return (
      <div className="flex h-full min-h-[240px] flex-col items-center justify-center gap-3 p-6 text-center" data-testid="build-empty">
        <p className="text-heading font-medium text-foreground">{t("structure.designBuild.empty.title")}</p>
        <p className="max-w-sm text-body text-muted-foreground">{t("structure.designBuild.empty.hint")}</p>
        <button type="button" disabled={!chatId} onClick={() => void ask()} className="flex h-8 items-center gap-1.5 rounded-md bg-foreground/[0.08] px-3 text-body text-foreground hover:bg-foreground/[0.12] disabled:opacity-50" data-testid="build-ask">
          <Sparkle className="h-3.5 w-3.5" />
          {t("structure.designBuild.empty.ask")}
        </button>
      </div>
    )
  }

  const counts = data.pipeline.counts
  const button = buildMissingButton({ owner, buildable: data.pipeline.buildable, busy: false })
  const visible = shown.slice(0, pages * PAGE)
  return (
    <div className="flex min-h-0 min-w-0 flex-col gap-3 p-1" data-testid="build-view">
      {library ? <style>{library.fontCss}</style> : null}
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2" data-testid="build-toolbar">
        <div className="flex min-w-0 flex-wrap items-center gap-1" role="group" aria-label={t("structure.designBuild.filter.label")}>
          {options.map((o) => (
            <button key={o.id} type="button" aria-pressed={filter === o.id} onClick={() => { setFilter(o.id); setPages(1) }} className={cn("flex h-7 items-center gap-1.5 rounded-md px-2 text-meta transition-colors", filter === o.id ? "bg-foreground/[0.1] text-foreground" : "text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground")} data-testid="build-filter" data-filter={o.id}>
              {t(o.id === "all" ? "structure.designBuild.filter.all" : `structure.designBuild.status.${o.id}`)}
              <span className="tabular-nums">{o.count}</span>
            </button>
          ))}
        </div>
        <p className="px-1 text-meta tabular-nums text-muted-foreground" data-testid="build-summary">{t("structure.designBuild.summary", { accepted: counts.accepted, total: counts.total })}</p>
        <div className="ml-auto flex min-w-0 flex-col items-end gap-0.5">
          <button
            type="button"
            disabled={!button.enabled}
            onClick={() => setDialog(true)}
            title={button.reason === "not-owner" ? t("structure.designBuild.buildMissing.notOwner") : undefined}
            className="flex h-8 items-center gap-1.5 rounded-md bg-[#0034FF] px-3 text-body font-medium text-white hover:bg-[#0034FF]/90 disabled:pointer-events-none disabled:opacity-50"
            data-testid="build-missing" data-reason={button.reason ?? ""}
          >
            <Wrench className="h-3.5 w-3.5" />
            {t("structure.designBuild.buildMissing.button")}
            {data.pipeline.buildable > 0 ? <span className="rounded-full bg-white/20 px-1.5 text-meta leading-4 tabular-nums">{data.pipeline.buildable}</span> : null}
          </button>
          {button.reason === "not-owner" ? <span className="text-[10.5px] text-muted-foreground" data-testid="build-missing-reason">{t("structure.designBuild.buildMissing.notOwner")}</span> : null}
        </div>
      </div>

      <RescanBar projectId={projectId} />

      {visible.length === 0 ? (
        <p className="py-8 text-center text-body text-muted-foreground" data-testid="build-filter-empty">{t("structure.designBuild.filter.empty")}</p>
      ) : (
        <div className="grid min-w-0 gap-3 [grid-template-columns:repeat(auto-fill,minmax(min(100%,264px),1fr))]" data-testid="build-grid">
          {visible.map((row) => <BuildCard key={row.key} projectId={projectId} row={row} findings={findings} owner={owner} selected={selectedKey === row.key} onSelect={onSelectKey} library={library} onOpenMockup={openMockup} />)}
        </div>
      )}
      {shown.length > visible.length ? (
        <button type="button" onClick={() => setPages(pages + 1)} className="mx-auto flex h-8 items-center rounded-md bg-foreground/[0.06] px-3 text-meta text-foreground hover:bg-foreground/[0.1]" data-testid="build-more">{t("structure.designBuild.more", { count: shown.length - visible.length })}</button>
      ) : null}
      {filter === "all" ? mockups : null}
      <BuildMissingDialog projectId={projectId} open={dialog} onOpenChange={setDialog} names={names} />
    </div>
  )
}
