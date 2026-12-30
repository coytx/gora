import { memo, useMemo, type ComponentType } from "react"
import { AlertTriangle, Box, Cpu, Database, Globe, Laptop, Server, Sparkles, Workflow } from "../../icons/gora"
import { useT } from "../../lib/i18n"
import { cn } from "../../lib/utils"
import type { OwnerStatus, ProcessView } from "../../../shared/structure"
import { FlowStepIcon, seqIconKey } from "./structure-flow-panel"
import { sequenceLayout } from "./native-layouts"
import { SEQ_GEO, type SeqExitRow, type SeqMsgRow } from "./sequence-layout"
import { useMeasuredWidth } from "./use-measured-width"

export interface StructureSequenceProps {
  process: ProcessView
  onSelectEndpoint(key: string): void
}

const ACTOR_ICON: Record<string, ComponentType<{ className?: string }>> = {
  client: Laptop,
  api: Server,
  db: Database,
  external: Globe,
  queue: Workflow,
  worker: Cpu,
}

const STATUS_DOT: Record<OwnerStatus, { fill: string; stroke?: string }> = {
  ok: { fill: "rgb(16 185 129)" },
  planned: { fill: "transparent", stroke: "currentColor" },
  attention: { fill: "rgb(245 158 11)" },
}
const ERROR_TEXT = "text-rose-600 dark:text-rose-400"

function Arrow({ row }: { row: SeqMsgRow }) {
  const dash = row.dashed || row.status === "planned" ? "4 3" : undefined
  const dot = STATUS_DOT[row.status]
  const y = row.arrowY
  if (row.self) {
    const d = `M ${row.x1} ${y} H ${row.x2} V ${y + 12} H ${row.x1 + 4}`
    return (
      <g>
        <path d={d} fill="none" stroke="currentColor" strokeOpacity={0.55} strokeDasharray={dash} />
        <path d={`M ${row.x1 + 9} ${y + 8} L ${row.x1 + 4} ${y + 12} L ${row.x1 + 9} ${y + 16}`} fill="none" stroke="currentColor" strokeOpacity={0.55} />
        <circle cx={row.x1} cy={y} r={3} fill={dot.fill} stroke={dot.stroke ?? "none"} strokeDasharray={row.status === "planned" ? "1.5 1.5" : undefined} />
      </g>
    )
  }
  const dir = row.x2 >= row.x1 ? 1 : -1
  return (
    <g>
      <line x1={row.x1} y1={y} x2={row.x2 - dir * 1} y2={y} stroke="currentColor" strokeOpacity={0.55} strokeDasharray={dash} />
      <path d={`M ${row.x2 - dir * 7} ${y - 4} L ${row.x2} ${y} L ${row.x2 - dir * 7} ${y + 4}`} fill="none" stroke="currentColor" strokeOpacity={0.7} />
      <circle cx={row.x1} cy={y} r={3} fill={dot.fill} stroke={dot.stroke ?? "none"} strokeDasharray={row.status === "planned" ? "1.5 1.5" : undefined} />
    </g>
  )
}

function Message({ row, onSelect }: { row: SeqMsgRow; onSelect: (key: string) => void }) {
  const t = useT()
  const left = Math.min(row.x1, row.x2)
  const right = Math.max(row.x1, row.x2)
  const style = row.self
    ? { left: row.x1 + SEQ_GEO.selfW + 8, top: row.y, width: 170 }
    : { left: left + 8, top: row.y, width: Math.max(40, right - left - 16) }
  const clickable = !!row.ref
  const content = (
    <>
      {row.label ? (
        <span className={cn("flex min-w-0 items-center gap-1", row.self ? "justify-start" : "justify-center")}>
          {row.kind !== "return" ? <FlowStepIcon icon={seqIconKey(row.kind, row.title)} className="h-3 w-3 flex-shrink-0 text-muted-foreground" /> : null}
          <span className={cn("truncate text-meta font-medium leading-4 text-foreground", row.status === "planned" && "italic")}>{row.label}</span>
          {row.ai ? <Sparkles className="h-2.5 w-2.5 flex-shrink-0 text-muted-foreground" aria-label={t("structure.seq.aiNote")} /> : null}
          {row.inexact ? <span className="flex-shrink-0 text-meta leading-4 text-amber-600 dark:text-amber-400">{t("structure.seq.inexact")}</span> : null}
        </span>
      ) : null}
    </>
  )
  const noteStyle = row.self ? { left: row.x1 + SEQ_GEO.selfW + 8, top: row.arrowY + 14, width: 260 } : { left: left + 8, top: row.arrowY + 4, width: Math.max(40, right - left - 16) }
  return (
    <>
      <div
        role={clickable ? "button" : undefined}
        tabIndex={clickable ? 0 : undefined}
        data-testid="seq-msg"
        data-kind={row.kind}
        data-status={row.status}
        data-dashed={row.dashed || undefined}
        title={row.note ? `${row.title}: ${row.note}` : row.title}
        className={cn("absolute rounded-sm", clickable && "cursor-pointer hover:bg-foreground/[0.05]")}
        style={style}
        onClick={clickable ? () => onSelect(row.ref!.flowKey) : undefined}
        onKeyDown={clickable ? (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onSelect(row.ref!.flowKey) } } : undefined}
      >
        {content}
      </div>
      {row.note ? (
        <p data-testid="seq-note" className={cn("pointer-events-none absolute truncate text-meta leading-[14px] text-muted-foreground", row.self ? "text-left" : "text-center")} style={noteStyle}>
          {row.note}
        </p>
      ) : null}
    </>
  )
}

function Exit({ row, onSelect }: { row: SeqExitRow; onSelect: (key: string) => void }) {
  const left = row.x + SEQ_GEO.exitGap
  return (
    <>
      <svg className="pointer-events-none absolute text-foreground" style={{ left: row.x, top: row.y }} width={SEQ_GEO.exitGap + 2} height={row.h} aria-hidden="true">
        <line x1={0} y1={row.h / 2} x2={SEQ_GEO.exitGap} y2={row.h / 2} stroke="currentColor" strokeOpacity={0.3} />
      </svg>
      <div
        data-testid="seq-exit"
        title={row.title}
        role={row.ref ? "button" : undefined}
        className={cn("absolute flex items-center gap-1 rounded-full border border-rose-500/40 bg-background px-2 text-meta", ERROR_TEXT, row.ref && "cursor-pointer")}
        style={{ left, top: row.y, width: row.w, height: row.h - 2 }}
        onClick={row.ref ? () => onSelect(row.ref!.flowKey) : undefined}
      >
        <AlertTriangle className="h-3 w-3 flex-shrink-0" />
        <span className="min-w-0 truncate">{row.label}</span>
      </div>
    </>
  )
}

/** Swimlane diagram of one process: who talks to whom, step by step. Click a message to open its endpoint. */
export const StructureSequence = memo(function StructureSequence({ process, onSelectEndpoint }: StructureSequenceProps) {
  const t = useT()
  const [ref, width] = useMeasuredWidth<HTMLDivElement>()
  const layout = useMemo(() => sequenceLayout(process.actors, process.items, Math.max(width, 0)), [process.actors, process.items, width])
  const laneW = layout.lanes.length > 1 ? layout.lanes[1]!.x - layout.lanes[0]!.x : 160

  if (process.items.length === 0) return <p className="py-4 text-meta text-muted-foreground" data-testid="seq-empty">{t("structure.seq.empty")}</p>

  return (
    <div ref={ref} className="flex min-w-0 flex-col gap-2" data-testid="structure-sequence">
      <div className="overflow-x-auto">
        <div className="relative" style={{ width: layout.width, height: layout.height }}>
          <svg className="pointer-events-none absolute inset-0 text-foreground" width={layout.width} height={layout.height} aria-hidden="true">
            {layout.lanes.map((l) => (
              <line key={l.id} x1={l.x} y1={layout.headerH} x2={l.x} y2={layout.height - 6} stroke="currentColor" strokeOpacity={0.14} strokeDasharray="3 4" />
            ))}
            {layout.frags.map((f) => (
              <g key={f.id}>
                <rect x={f.x} y={f.y} width={f.w} height={f.h} rx={6} fill="currentColor" fillOpacity={0.03 + f.depth * 0.015} stroke="currentColor" strokeOpacity={0.18} />
                {f.elseY !== undefined ? <line x1={f.x} y1={f.elseY} x2={f.x + f.w} y2={f.elseY} stroke="currentColor" strokeOpacity={0.2} strokeDasharray="4 3" /> : null}
              </g>
            ))}
            {layout.rows.map((r) => (r.type === "msg" ? <Arrow key={r.id} row={r} /> : null))}
          </svg>
          {layout.lanes.map((l) => {
            const Icon = ACTOR_ICON[l.kind] ?? Box
            return (
              <div key={l.id} data-testid="seq-lane" className="absolute flex h-8 items-center justify-center gap-1.5 rounded-md border border-hairline bg-background px-2" style={{ left: l.x - (laneW - 16) / 2, top: 4, width: laneW - 16 }} title={l.label}>
                <Icon className="h-3.5 w-3.5 flex-shrink-0 text-muted-foreground" />
                <span className="min-w-0 truncate text-meta font-medium text-foreground">{l.label}</span>
              </div>
            )
          })}
          {layout.frags.map((f) => (
            <span key={f.id} data-testid="seq-frag" data-kind={f.kind} className="pointer-events-none absolute flex max-w-[60%] items-center gap-1 truncate text-meta leading-4 text-muted-foreground" style={{ left: f.x + 8, top: f.y + 2 }}>
              <span className="rounded-sm bg-foreground/[0.07] px-1 font-medium text-foreground/80">{t(`structure.seq.frag.${f.kind}`)}</span>
              {f.cond.toLowerCase() !== t(`structure.seq.frag.${f.kind}`) ? <span className="truncate">{f.cond}</span> : null}
            </span>
          ))}
          {layout.rows.map((r) => (r.type === "msg" ? <Message key={r.id} row={r} onSelect={onSelectEndpoint} /> : <Exit key={r.id} row={r} onSelect={onSelectEndpoint} />))}
        </div>
      </div>
      <p className="flex flex-wrap items-center gap-x-3 text-meta text-muted-foreground" data-testid="seq-legend">
        <span>{t("structure.seq.legend.dashed")}</span>
        <span className="flex items-center gap-1"><Sparkles className="h-3 w-3" />{t("structure.seq.aiNote")}</span>
        <span className={cn("flex items-center gap-1", ERROR_TEXT)}><AlertTriangle className="h-3 w-3" />{t("structure.seq.legend.exit")}</span>
      </p>
    </div>
  )
})
