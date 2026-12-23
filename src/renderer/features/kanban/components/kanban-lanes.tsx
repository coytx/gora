import { memo, useMemo, useState, type ReactNode } from "react"
import { ChevronRight, Subagents } from "../../../icons/gora"
import { useT } from "../../../lib/i18n"
import { cn } from "../../../lib/utils"
import { ProjectIcon } from "../../../components/ui/project-icon"
import type { KanbanCardData } from "./kanban-card"
import { renderCard, STATUS_DOT, STATUS_TITLE_KEY, type KanbanCardHandlers } from "./kanban-column"
import { useIncrementalList } from "../lib/use-incremental"
import { boardStatuses, buildLanes, NO_PROJECT_LANE, SUBAGENT_LANE, type Lane } from "../lib/group-by-project"

/** Cards a lane shows per column before «Ещё N». */
const PER_CELL = 3
const gridOf = (columns: number) => cn("grid gap-3", columns > 4 ? "grid-cols-[188px_repeat(5,minmax(150px,1fr))]" : "grid-cols-[188px_repeat(4,minmax(150px,1fr))]")

interface KanbanLanesProps extends KanbanCardHandlers {
  cards: KanbanCardData[]
  /** A quiet line over the «Готово» column header (the auto-archive note). */
  doneNote?: ReactNode
}

type KanbanLane = Lane<KanbanCardData>

function LaneLabel({ lane, name, children }: { lane: KanbanLane; name: string; children?: ReactNode }) {
  return (
    <div className="flex items-center gap-2 min-w-0">
      {lane.key === SUBAGENT_LANE ? <Subagents className="size-4 text-muted-foreground" aria-hidden /> : lane.key !== NO_PROJECT_LANE && <ProjectIcon project={lane.project} className="h-4 w-4 rounded-[5px]" />}
      <span className="truncate text-[13px] font-medium text-foreground" title={name}>
        {name}
      </span>
      {children}
    </div>
  )
}

/** Counts of a lane by status: orange where somebody waits, the rest quiet. */
function LaneCounts({ lane }: { lane: KanbanLane }) {
  const t = useT()
  const items: Array<[string, string]> = []
  if (lane.counts["needs-input"] > 0) items.push(["text-wait", t("shell.board.lane.waiting", { n: lane.counts["needs-input"] })])
  if (lane.counts["in-progress"] > 0) items.push(["", t("shell.board.lane.working", { n: lane.counts["in-progress"] })])
  if (lane.counts.draft > 0) items.push(["", t("shell.board.lane.drafts", { n: lane.counts.draft })])
  if (lane.counts.unfinished > 0) items.push(["", t("shell.board.lane.unfinished", { n: lane.counts.unfinished })])
  if (lane.counts.done > 0) items.push(["", t("shell.board.lane.done", { n: lane.counts.done })])
  return (
    <div className="mt-1 flex flex-col gap-0.5 text-[12px] tabular-nums text-muted-foreground">
      {items.map(([tone, text]) => (
        <span key={text} className={cn("truncate", tone)}>
          {text}
        </span>
      ))}
    </div>
  )
}

/** One status cell of a lane: three cards, or all of them (rendered a page at a time as the owner scrolls). */
function LaneCell({ list, all, handlers }: { list: KanbanCardData[]; all: boolean; handlers: KanbanCardHandlers }) {
  const { shown, hasMore, sentinelRef } = useIncrementalList(list.length, "viewport")
  const count = all ? shown : Math.min(PER_CELL, list.length)
  return (
    <div className="min-w-0 space-y-2">
      {list.slice(0, count).map((card) => renderCard(card, handlers))}
      {all && hasMore && <div key={shown} ref={sentinelRef} aria-hidden="true" className="h-px" />}
    </div>
  )
}

const LaneRow = memo(function LaneRow({ lane, name, statuses, handlers, onFold }: { lane: KanbanLane; name: string; statuses: ReturnType<typeof boardStatuses>; handlers: KanbanCardHandlers; onFold?: () => void }) {
  const t = useT()
  const [all, setAll] = useState(false)
  const hidden = statuses.reduce((sum, status) => sum + Math.max(0, lane.cards[status].length - PER_CELL), 0)
  return (
    <div className={gridOf(statuses.length)}>
      <div className="min-w-0 pt-2 pr-1">
        <LaneLabel lane={lane} name={name} />
        <LaneCounts lane={lane} />
        {onFold && (
          <button type="button" onClick={onFold} className="mt-1 text-[12px] text-muted-foreground hover:text-foreground">
            {t("shell.board.lane.fold")}
          </button>
        )}
        {hidden > 0 && (
          <button type="button" onClick={() => setAll((value) => !value)} className="mt-1 block text-[12px] text-muted-foreground hover:text-foreground">
            {all ? t("shell.board.lane.less") : t("shell.board.lane.more", { n: hidden })}
          </button>
        )}
      </div>
      {statuses.map((status) => {
        return <LaneCell key={status} list={lane.cards[status]} all={all} handlers={handlers} />
      })}
    </div>
  )
})

/** A lane whose cards are all done: one line, «Готово 12», opened by a click. */
function FoldedLane({ lane, name, onOpen }: { lane: KanbanLane; name: string; onOpen: () => void }) {
  const t = useT()
  return (
    <button
      type="button"
      onClick={onOpen}
      title={t("shell.board.lane.unfold", { name })}
      className="flex h-8 w-full items-center gap-2 rounded-[12px] px-2 text-left hover:bg-fill-1"
    >
      <ChevronRight className="h-3 w-3 flex-shrink-0 text-muted-foreground" />
      <LaneLabel lane={lane} name={name} />
      <span className="ml-auto flex-shrink-0 text-[12px] tabular-nums text-muted-foreground">{t("shell.board.lane.done", { n: lane.counts.done })}</span>
    </button>
  )
}

/** «По проектам»: one swimlane per project, the status columns aligned across all of them. */
export const KanbanLanes = memo(function KanbanLanes({ cards, doneNote, ...handlers }: KanbanLanesProps) {
  const t = useT()
  const lanes = useMemo(() => buildLanes(cards), [cards])
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set())
  const toggle = (key: string) =>
    setOpened((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  const totals = useMemo(() => {
    const sum = { draft: 0, "in-progress": 0, "needs-input": 0, unfinished: 0, done: 0 }
    for (const card of cards) sum[card.status]++
    return sum
  }, [cards])
  const statuses = boardStatuses(totals.unfinished)

  return (
    <div className="h-full overflow-auto">
      <div className={cn("mx-auto max-w-6xl px-4 pb-8", statuses.length > 4 ? "min-w-[1000px]" : "min-w-[800px]")}>
        <div className={cn(gridOf(statuses.length), "sticky top-0 z-10 bg-background py-2")}>
          <div />
          {statuses.map((status) => (
            <div key={status} className="min-w-0">
              <div className="flex items-center gap-2 px-1">
                <span className={cn("h-2 w-2 flex-shrink-0 rounded-full", STATUS_DOT[status])} />
                <span className="truncate text-[13px] font-medium text-foreground">{t(STATUS_TITLE_KEY[status])}</span>
                <span className="text-[12px] tabular-nums text-muted-foreground">{totals[status]}</span>
              </div>
              {status === "done" && doneNote && <div className="px-1 pt-1 text-[12px] text-muted-foreground">{doneNote}</div>}
            </div>
          ))}
        </div>
        {lanes.length === 0 && <div className="py-16 text-center text-[13px] text-muted-foreground/60">{t("shell.board.emptyColumn")}</div>}
        <div className="flex flex-col gap-5">
          {lanes.map((lane) => {
            const name = lane.key === NO_PROJECT_LANE ? t("shell.board.noProject") : lane.name || t("shell.board.card.localProject")
            if (lane.folded && !opened.has(lane.key)) return <FoldedLane key={lane.key} lane={lane} name={name} onOpen={() => toggle(lane.key)} />
            return <LaneRow key={lane.key} lane={lane} name={name} statuses={statuses} handlers={handlers} onFold={lane.folded ? () => toggle(lane.key) : undefined} />
          })}
        </div>
      </div>
    </div>
  )
})
