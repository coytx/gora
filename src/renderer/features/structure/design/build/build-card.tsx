"use client"

import { memo, useMemo, useState } from "react"
import { ArrowUpRight, Loader2, Lock, MessageSquare } from "../../../../icons/gora"
import { useT } from "../../../../lib/i18n"
import { cn } from "../../../../lib/utils"
import type { DesignFinding } from "../../../../../shared/design-findings"
import { boardsOfScreen, ScreenMockup, type CanvasLibrary } from "../canvas/board-thumb"
import { AcceptControl } from "./accept-control"
import { checksSummary, isRunning, type BuildRow } from "./build-model"
import { ChecksBlock } from "./checks-block"
import { ShotStrip } from "./shot-strip"
import { ShotViewer } from "./shot-viewer"
import { StatusBadge } from "./status-badge"
import { useScreenShots } from "./use-screen-shots"
import { useOpenTaskChat } from "./use-task-chat"

export interface FindingsInput { findings: readonly DesignFinding[]; total: { block: number; warn: number; hint: number }; cap: number }

/** The words under a card that has no picture yet: they depend on where the screen stands. */
function NoShots({ row }: { row: BuildRow }) {
  const t = useT()
  const key = row.status === "planned" ? "planned" : row.status === "in_progress" ? "inProgress" : "built"
  return <p className="rounded-md bg-foreground/[0.03] px-2 py-2 text-meta text-muted-foreground" data-testid="build-no-shots">{t(`structure.designBuild.noShots.${key}`)}</p>
}

export function TaskLink({ task, className }: { task: NonNullable<BuildRow["task"]>; className?: string }) {
  const t = useT()
  const { open, busy } = useOpenTaskChat()
  const running = isRunning(task.status)
  return (
    <button type="button" onClick={(e) => { e.stopPropagation(); void open(task.id) }} disabled={busy} className={cn("flex h-6 w-fit max-w-full items-center gap-1 rounded-md px-1.5 text-meta hover:bg-foreground/[0.06] disabled:opacity-60", running ? "text-[#0034FF] dark:text-[#6f8cff]" : "text-muted-foreground hover:text-foreground", className)} title={t("structure.designBuild.task.open")} data-testid="build-task-link" data-running={running ? "true" : "false"}>
      {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : <ArrowUpRight className="h-3 w-3" />}
      <span className="min-w-0 truncate">{t(running ? "structure.designBuild.task.running" : "structure.designBuild.task.done")}</span>
    </button>
  )
}

/**
 * A screen of the layout grid: its name and route with the build status, the pictures grouped by window, theme and state (each opens the
 * viewer), the short result of the checks, the link to the build task that is on it, and «Принять» / «Отменить приёмку».
 * Picking the card opens its panel (notes, impact).
 */
export const BuildCard = memo(function BuildCard({ projectId, row, findings, owner, selected, onSelect, library, onOpenMockup }: { projectId: string; row: BuildRow; findings: FindingsInput; owner: boolean; selected: boolean; onSelect: (key: string) => void; /** The boards of the canvas: the mockup of this screen stands at the top of its card. */ library?: CanvasLibrary | null; onOpenMockup?: (boardId: string) => void }) {
  const t = useT()
  const { shots, loading, error, loaded } = useScreenShots(projectId, row.key, { count: row.shots, version: row.thumbnail })
  const [viewing, setViewing] = useState<string | null>(null)
  const mockup = useMemo(() => (library ? boardsOfScreen(library.doc.boards, row) : []), [library, row])
  const summary = checksSummary(row, findings.findings, findings.total, findings.cap)
  const lastNote = row.notes[row.notes.length - 1]
  const acceptance = row.status === "built" && (row.acceptance === "design-changed" || row.acceptance === "shots-changed") ? row.acceptance : null
  return (
    <article
      className={cn("flex min-w-0 cursor-pointer flex-col gap-2.5 rounded-xl border bg-foreground/[0.025] p-3 transition-colors hover:bg-foreground/[0.04]", selected ? "border-[#0034FF]" : "border-foreground/10")}
      onClick={() => onSelect(row.key)}
      data-testid="build-card" data-key={row.key} data-status={row.status} aria-current={selected ? "true" : undefined}
    >
      <header className="flex min-w-0 items-start gap-2">
        <button type="button" onClick={(e) => { e.stopPropagation(); onSelect(row.key) }} className="min-w-0 flex-1 text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#0034FF]" data-testid="build-card-title">
          <span className="block truncate text-body font-medium text-foreground">{row.name}</span>
          <span className="block truncate font-mono text-meta text-muted-foreground">{row.route}</span>
        </button>
        <StatusBadge status={row.status} />
      </header>
      {library && mockup.length > 0 && onOpenMockup ? <ScreenMockup projectId={projectId} boards={mockup} library={library} title={t("structure.designBuild.mockup")} onOpen={onOpenMockup} /> : null}
      {row.claimedBy ? <p className="flex items-center gap-1 text-meta text-muted-foreground" title={t("structure.design.claimedBy", { who: row.claimedBy })}><Lock className="h-3 w-3" />{row.claimedBy}</p> : null}
      {row.shots > 0 ? (
        loading ? <p className="flex items-center gap-1.5 text-meta text-muted-foreground" data-testid="build-shots-loading"><Loader2 className="h-3 w-3 animate-spin" />{t("structure.designBuild.shot.loading")}</p>
        : error ? <p className="text-meta text-amber-700 dark:text-amber-400" data-testid="build-shots-error">{t("structure.designBuild.shot.failed")}</p>
        : <ShotStrip shots={shots} onOpen={(s) => setViewing(s.id)} />
      ) : mockup.length > 0 ? null : <NoShots row={row} />}
      <ChecksBlock summary={summary} />
      {acceptance ? <p className="text-meta text-amber-700 dark:text-amber-400" data-testid="build-acceptance-ended">{t(`structure.designBuild.acceptance.${acceptance}`)}</p> : null}
      {row.task ? <TaskLink task={row.task} /> : null}
      {lastNote ? (
        <p className="flex min-w-0 items-start gap-1 text-meta text-muted-foreground" data-testid="build-last-note">
          <MessageSquare className="mt-0.5 h-3 w-3 flex-shrink-0" />
          <span className="min-w-0 line-clamp-2 break-words">{lastNote.text}</span>
        </p>
      ) : null}
      <AcceptControl projectId={projectId} row={row} shots={shots} shotsLoaded={loaded && !loading && !error} owner={owner} className="mt-auto" />
      {viewing ? <ShotViewer shots={shots} startId={viewing} title={row.name} onClose={() => setViewing(null)} /> : null}
    </article>
  )
})
