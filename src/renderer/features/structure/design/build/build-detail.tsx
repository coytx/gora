"use client"

import { useMemo, useState } from "react"
import { toast } from "sonner"
import { Loader2 } from "../../../../icons/gora"
import { formatDate, useT } from "../../../../lib/i18n"
import { trpc } from "../../../../lib/trpc"
import { cn } from "../../../../lib/utils"
import { PIPELINE_LIMITS } from "../../../../../shared/design-pipeline"
import { belongsTo } from "../../../../../shared/design-checks"
import { DetailPanel, type DetailSection } from "../../canvas/detail-panel"
import { useDesignSnapshot } from "../../use-design-snapshot"
import type { DesignModeDetailProps } from "../registry"
import { AcceptControl } from "./accept-control"
import { TaskLink } from "./build-card"
import { buildRows, checksSummary } from "./build-model"
import { ChecksBlock } from "./checks-block"
import { impactSection } from "./impact-section"
import { ShotStrip } from "./shot-strip"
import { ShotViewer } from "./shot-viewer"
import { StatusBadge } from "./status-badge"
import { useIsOwner } from "./use-owner"
import { useScreenShots } from "./use-screen-shots"

/** The comment field of the card: a note that changes no acceptance. Owner only (the server refuses anyone else). */
function NoteForm({ projectId, screen, owner }: { projectId: string; screen: string; owner: boolean }) {
  const t = useT()
  const utils = trpc.useUtils()
  const note = trpc.design.noteScreen.useMutation()
  const [text, setText] = useState("")
  if (!owner) return <p className="text-meta text-muted-foreground" data-testid="build-note-readonly">{t("structure.designBuild.notes.ownerOnly")}</p>
  const submit = async () => {
    const body = text.trim()
    if (!body) return
    try {
      await note.mutateAsync({ projectId, screen, text: body })
      setText("")
      toast.success(t("structure.designBuild.notes.saved"))
    } catch (error) {
      toast.error(error instanceof Error && error.message ? error.message : t("structure.designBuild.notes.failed"))
    } finally {
      void utils.design.get.invalidate()
      void utils.design.screenNotes.invalidate()
    }
  }
  return (
    <div className="flex min-w-0 flex-col gap-1.5" data-testid="build-note-form">
      <textarea value={text} onChange={(e) => setText(e.target.value)} maxLength={PIPELINE_LIMITS.noteText} rows={2} placeholder={t("structure.designBuild.notes.placeholder")} aria-label={t("structure.designBuild.notes.label")} className="min-h-[44px] w-full resize-y rounded-md border border-foreground/15 bg-background px-2 py-1 text-body text-foreground placeholder:text-muted-foreground focus:border-[#0034FF] focus:outline-none" data-testid="build-note-text" />
      <button type="button" disabled={note.isPending || text.trim() === ""} onClick={() => void submit()} className="flex h-6 w-fit items-center gap-1 rounded-md bg-foreground/[0.08] px-2 text-meta text-foreground hover:bg-foreground/[0.12] disabled:pointer-events-none disabled:opacity-50" data-testid="build-note-save">
        {note.isPending ? <Loader2 className="h-3 w-3 animate-spin" /> : null}
        {t("structure.designBuild.notes.save")}
      </button>
    </div>
  )
}

function Notes({ projectId, screen }: { projectId: string; screen: string }) {
  const t = useT()
  const query = trpc.design.screenNotes.useQuery({ projectId, screen }, { staleTime: 10_000, refetchOnWindowFocus: false })
  const notes = (query.data as { id: string; text: string; kind: string; at: number }[] | undefined) ?? []
  if (query.isLoading) return <p className="flex items-center gap-1.5 text-meta text-muted-foreground"><Loader2 className="h-3 w-3 animate-spin" />{t("structure.designBuild.notes.loading")}</p>
  if (query.isError) return <p className="text-meta text-muted-foreground" data-testid="build-notes-error">{t("structure.designBuild.notes.loadFailed")}</p>
  if (notes.length === 0) return <p className="text-meta text-muted-foreground" data-testid="build-notes-empty">{t("structure.designBuild.notes.empty")}</p>
  return (
    <ul className="flex flex-col gap-1.5" data-testid="build-notes">
      {[...notes].reverse().map((n) => (
        <li key={n.id} className="flex min-w-0 flex-col gap-0.5 rounded-md bg-foreground/[0.035] px-2 py-1.5" data-testid="build-note" data-kind={n.kind}>
          <span className="flex items-center gap-1.5 text-[10.5px] text-muted-foreground">
            <span className={cn("rounded-full px-1.5 leading-4", n.kind === "accepted" ? "bg-[#0034FF]/10 text-[#0034FF] dark:text-[#6f8cff]" : n.kind === "unaccepted" ? "bg-amber-500/15 text-amber-700 dark:text-amber-400" : "bg-foreground/[0.06]")}>{t(`structure.designBuild.notes.kind.${n.kind}`)}</span>
            {formatDate(n.at, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}
          </span>
          <span className="whitespace-pre-wrap break-words text-body text-foreground">{n.text}</span>
        </li>
      ))}
    </ul>
  )
}

/**
 * The panel of a picked screen of the «Вёрстка» view: its status and build task, the pictures grouped (each opens the viewer), the
 * checks with every finding that is on the screen, the notes written to its card (and the field for one more), and «Влияние»: what a
 * change of this screen touches. «Принять» / «Отменить приёмку» is here too, for the owner.
 */
export function BuildDetail({ projectId, selectedKey, onClose, onSelectKey }: DesignModeDetailProps) {
  const t = useT()
  const owner = useIsOwner()
  const design = useDesignSnapshot(projectId)
  const row = useMemo(() => (design.data ? buildRows(design.data.overview.screens, design.data.pipeline).find((r) => r.key === selectedKey) : undefined), [design.data, selectedKey])
  const { shots, loading, error, loaded } = useScreenShots(projectId, selectedKey, { count: row?.shots ?? 0, version: row?.thumbnail })
  const [viewing, setViewing] = useState<string | null>(null)
  const wrap = (children: React.ReactNode) => <div className="flex min-h-0 min-w-0 flex-1 flex-col [&>div]:max-h-none [&>div]:w-full [&>div]:flex-1 [&>div]:bg-transparent" data-testid="build-detail-root">{children}</div>

  if (!row || !design.data) {
    return wrap(
      <div className="flex min-h-[120px] flex-1 items-center justify-center p-4" data-testid="build-detail-loading">
        {design.isError || (design.data && !row) ? <p className="text-meta text-muted-foreground">{t("structure.designBuild.detail.gone")}</p> : <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />}
      </div>,
    )
  }
  const overview = design.data.overview
  const summary = checksSummary(row, overview.findings, overview.findingsTotal, overview.findingsCap)
  const own = overview.findings.filter((f) => belongsTo(f.where, row.key) && f.severity !== "hint")
  const names = new Map(overview.screens.map((s) => [s.key, s.name] as const))

  const sections: DetailSection[] = [
    {
      id: "shots",
      title: t("structure.designBuild.detail.shots"),
      action: row.shots > 0 ? <span className="text-meta tabular-nums text-muted-foreground">{row.shots}</span> : undefined,
      body: row.shots === 0 ? <p className="text-meta text-muted-foreground" data-testid="build-detail-no-shots">{t(`structure.designBuild.noShots.${row.status === "planned" ? "planned" : row.status === "in_progress" ? "inProgress" : "built"}`)}</p>
        : loading ? <p className="flex items-center gap-1.5 text-meta text-muted-foreground"><Loader2 className="h-3 w-3 animate-spin" />{t("structure.designBuild.shot.loading")}</p>
        : error ? <p className="text-meta text-amber-700 dark:text-amber-400">{t("structure.designBuild.shot.failed")}</p>
        : <ShotStrip shots={shots} onOpen={(s) => setViewing(s.id)} limit={12} />,
    },
    {
      id: "checks",
      title: t("structure.designBuild.detail.checks"),
      body: (
        <div className="flex min-w-0 flex-col gap-2">
          <ChecksBlock summary={summary} />
          {own.length > 0 ? (
            <ul className="flex flex-col gap-1.5" data-testid="build-detail-findings">
              {own.map((f, i) => (
                <li key={`${f.rule}|${f.where}|${i}`} className="flex min-w-0 flex-col gap-0.5" data-testid="build-detail-finding" data-severity={f.severity} data-rule={f.rule}>
                  <span className="break-words text-body text-foreground">{f.message}</span>
                  <span className="break-words text-meta text-muted-foreground">{f.fix}</span>
                  <span className="font-mono text-[11px] text-muted-foreground">{f.rule} · {f.where}</span>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ),
    },
    {
      id: "notes",
      title: t("structure.designBuild.detail.notes"),
      action: row.notesTotal > 0 ? <span className="text-meta tabular-nums text-muted-foreground">{row.notesTotal}</span> : undefined,
      body: <div className="flex min-w-0 flex-col gap-2"><Notes projectId={projectId} screen={row.key} /><NoteForm projectId={projectId} screen={row.key} owner={owner} /></div>,
    },
  ]
  const impact = impactSection({
    projectId, subject: row.key, title: t("structure.designBuild.impact.title"), onSelectKey,
    canSelect: (key) => key.startsWith("screen:") && names.has(key),
    nameOf: (key) => names.get(key),
  })
  if (impact) sections.push(impact)

  return wrap(
    <>
    <DetailPanel
      testId="build-detail"
      title={row.name}
      subtitle={row.route}
      onClose={onClose}
      badge={<StatusBadge status={row.status} />}
      header={
        <div className="flex min-w-0 flex-col gap-2">
          {row.task ? <TaskLink task={row.task} className="-ml-1.5" /> : null}
          <AcceptControl projectId={projectId} row={row} shots={shots} shotsLoaded={loaded && !loading && !error} owner={owner} />
        </div>
      }
      sections={sections}
    />
    {viewing ? <ShotViewer shots={shots} startId={viewing} title={row.name} onClose={() => setViewing(null)} /> : null}
    </>,
  )
}
