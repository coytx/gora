import { memo, useCallback, useMemo, useState, type ComponentType } from "react"
import { STRUCTURE_POLL, useStructurePollOptions } from "./structure-poll"
import {
  Loader2,
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  GitBranch,
  Sparkles,
  StickyNote,
  X,
} from "../../icons/gora"
import { useT } from "../../lib/i18n"
import { trpc } from "../../lib/trpc"
import { cn } from "../../lib/utils"
import { useDock } from "../dock/use-dock"
import type { FlowStepView, FlowView, StructureItemView } from "../../../shared/structure"
import { STEP_ICON } from "./structure-style"
import { flowLayout } from "./native-layouts"
import { flattenFlow, type FlowIconKey, type FlowLayout, type FlowListRow, type FlowNode, type Tr } from "./flow-layout"
import { useViewBranch, withBranch } from "./structure-branch-context"

export interface FlowPanelProps {
  projectId: string
  item: StructureItemView
  variant: "compact" | "wide"
  onExpandFlow?(key: string): void
  onClose?(): void
  /** Asks an agent to describe the steps of an action the scanner reads no steps for. */
  onDescribeSteps?(item: StructureItemView): Promise<void>
}

type Icon = ComponentType<{ className?: string }>

/** One icon per step kind. Shared with the sequence diagram so a step looks the same in both. */
export const FLOW_ICON: Record<FlowIconKey, Icon> = {
  ...STEP_ICON,
  branch: GitBranch,
  note: StickyNote,
}

export function FlowStepIcon({ icon, className }: { icon: FlowIconKey; className?: string }) {
  const Cmp = FLOW_ICON[icon]
  return <Cmp className={className} />
}

/** The sequence diagram's message kind (and label, for the database) as the step icon it shares with the flow. */
export function seqIconKey(kind: string, label: string): FlowIconKey {
  switch (kind) {
    case "request":
    case "input":
      return "input"
    case "middleware":
      return "check"
    case "db":
      // i18n-ignore: matches the generated SQL-style label, not interface text
      return /^\s*(select|query|читает)/i.test(label) ? "read" : "write"
    case "call":
    case "external":
      return "call"
    case "publish":
    case "consume":
      return "event"
    case "respond":
      return "respond"
    case "throw":
      return "error"
    case "branch":
      return "branch"
    default:
      return "note"
  }
}

const PAGE = 6
const ERROR_TEXT = "text-rose-600 dark:text-rose-400"

/** The server flow of one endpoint, polled while the panel is open. */
export function useFlow(projectId: string, key: string) {
  return trpc.structure.flow.useQuery(withBranch({ projectId, key }, useViewBranch()), useStructurePollOptions(STRUCTURE_POLL.flow))
}

function findStep(steps: FlowStepView[], id: string): FlowStepView | null {
  for (const s of steps) {
    if (s.id === id) return s
    const inner = findStep([...(s.kind === "call" || s.kind === "tx" ? s.steps : []), ...(s.kind === "branch" ? [...s.then, ...(s.else ?? [])] : [])], id)
    if (inner) return inner
  }
  return null
}

function useShowInCode() {
  const { openPanel } = useDock()
  return useCallback((file: string, line: number) => void openPanel("files", { reveal: { kind: "file", path: file, line } }), [openPanel])
}

function Tags({ ai, inexact, planned, loop }: { ai: boolean; inexact: boolean; planned: boolean; loop: boolean }) {
  const t = useT()
  if (!ai && !inexact && !planned && !loop) return null
  const chip = "rounded-sm border border-hairline px-1 text-meta leading-4 text-muted-foreground"
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      {ai ? <span className={chip}>{t("structure.flow.tag.ai")}</span> : null}
      {inexact ? <span className={cn(chip, "border-amber-500/50 text-amber-600 dark:text-amber-400")}>{t("structure.flow.tag.inexact")}</span> : null}
      {planned ? <span className={cn(chip, "border-dashed")}>{t("structure.flow.tag.planned")}</span> : null}
      {loop ? <span className={chip}>{t("structure.flow.tag.loop")}</span> : null}
    </span>
  )
}

function StatsLine({ view }: { view: FlowView }) {
  const t = useT()
  const s = view.stats
  const parts = [
    s.tablesRead > 0 ? t("structure.flow.stat.reads", { count: s.tablesRead }) : null,
    s.tablesWritten > 0 ? t("structure.flow.stat.writes", { count: s.tablesWritten }) : null,
    s.external > 0 ? t("structure.flow.stat.external", { count: s.external }) : null,
    view.outcomes.length > 0 ? t("structure.flow.stat.outcomes", { count: view.outcomes.length }) : null,
  ].filter((x): x is string => !!x)
  if (!parts.length) return null
  return <p className="text-meta text-muted-foreground" data-testid="flow-stats">{parts.join(" · ")}</p>
}

// ---------------------------------------------------------------------------------------------------------------
// Compact: the numbered plain list inside the detail panel
// ---------------------------------------------------------------------------------------------------------------

function StepRow({ row }: { row: FlowListRow }) {
  const t = useT()
  return (
    <li
      className={cn("flex min-w-0 items-start gap-2 py-1", row.planned && "opacity-70")}
      style={{ paddingLeft: row.indent * 14 }}
      data-testid="flow-row"
      data-planned={row.planned || undefined}
    >
      <span className="mt-px w-4 flex-shrink-0 text-right text-meta tabular-nums text-muted-foreground">{row.n}</span>
      <FlowStepIcon icon={row.icon} className={cn("mt-0.5 h-3.5 w-3.5 flex-shrink-0", row.error ? ERROR_TEXT : "text-muted-foreground")} />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className={cn("break-words text-[13px] leading-5 text-foreground", row.planned && "italic")}>{row.text}</span>
        {row.exit || row.ai || row.inexact || row.planned ? (
          <span className="flex min-w-0 flex-wrap items-center gap-1">
            {row.exit ? (
              <span className={cn("max-w-full truncate rounded-full border border-rose-500/40 px-1.5 text-meta leading-4", ERROR_TEXT)} data-testid="flow-row-exit" title={row.exit}>
                {row.exit}
              </span>
            ) : null}
            <Tags ai={row.ai} inexact={row.inexact} planned={row.planned} loop={false} />
          </span>
        ) : null}
      </div>
      <span className="sr-only">{row.planned ? t("structure.flow.tip.planned") : ""}</span>
    </li>
  )
}

/**
 * Why there are no steps. An item that is only in the plan has no code yet. An item that is in code but has no read
 * flow is in a language the scanner reads no steps for (it sees only what data is touched): say exactly that, and
 * offer the AI's description when the tab gives a way to ask for it.
 */
function NoSteps({ item, onDescribeSteps }: { item: StructureItemView; onDescribeSteps?: (item: StructureItemView) => Promise<void> }) {
  const t = useT()
  const [asked, setAsked] = useState(false)
  if (!item.inCode) return <p className="text-meta text-muted-foreground" data-testid="flow-nocode">{t("structure.flow.noCode")}</p>
  return (
    <div className="flex min-w-0 flex-col items-start gap-1.5" data-testid="flow-unread">
      <p className="text-meta text-muted-foreground">{t("structure.flow.unread")}</p>
      {asked ? (
        <p className="flex items-center gap-1.5 text-meta text-muted-foreground" data-testid="flow-describing"><Loader2 className="h-3 w-3 animate-spin" />{t("structure.flow.describing")}</p>
      ) : onDescribeSteps ? (
        <button type="button" className="flex h-6 items-center rounded-md bg-foreground/[0.06] px-2 text-meta text-foreground hover:bg-foreground/[0.10]" onClick={() => { setAsked(true); void onDescribeSteps(item).catch(() => setAsked(false)) }} data-testid="flow-describe">
          {t("structure.flow.describe")}
        </button>
      ) : null}
    </div>
  )
}

function CompactFlow({ item, view, loading, onDescribeSteps }: { item: StructureItemView; view: FlowView | undefined; loading: boolean; onDescribeSteps?: (item: StructureItemView) => Promise<void> }) {
  const t = useT()
  const [all, setAll] = useState(false)
  const rows = useMemo(() => (view ? flattenFlow(view.steps, t as Tr) : []), [view, t])
  if (!view) return <p className="text-meta text-muted-foreground">{loading ? t("structure.flow.loading") : t("structure.flow.noSteps")}</p>
  const shown = all ? rows : rows.slice(0, PAGE)
  return (
    <div className="flex min-w-0 flex-col gap-1" data-testid="flow-compact">
      {!view.hasCode && (rows.length === 0 || !item.inCode) ? <NoSteps item={item} onDescribeSteps={onDescribeSteps} /> : null}
      {rows.length === 0 && view.hasCode ? <p className="text-meta text-muted-foreground">{t("structure.flow.noSteps")}</p> : null}
      {rows.length > 0 ? <ol className="flex min-w-0 flex-col" data-testid="flow-list">{shown.map((r) => <StepRow key={r.id} row={r} />)}</ol> : null}
      {rows.length > PAGE ? (
        <button type="button" className="self-start text-meta text-primary hover:underline" onClick={() => setAll((v) => !v)} data-testid="flow-show-all">
          {all ? t("structure.flow.collapseCall") : t("structure.flow.showAllCount", { count: rows.length })}
        </button>
      ) : null}
      {view.truncated ? <p className="text-meta text-muted-foreground" data-testid="flow-truncated">{t("structure.flow.truncated")}</p> : null}
      {view.stale && view.hasCode ? <p className="text-meta text-muted-foreground">{t("structure.flow.stale")}</p> : null}
    </div>
  )
}

// ---------------------------------------------------------------------------------------------------------------
// Wide: the vertical flowchart
// ---------------------------------------------------------------------------------------------------------------

function NodeTip({ node, step, layout, onClose }: { node: FlowNode; step: FlowStepView | null; layout: FlowLayout; onClose: () => void }) {
  const t = useT()
  const show = useShowInCode()
  const [copied, setCopied] = useState<string | null>(null)
  const evidence = step?.evidence ?? []
  const left = Math.min(Math.max(node.x, 8), Math.max(8, layout.width - 288))
  return (
    <div
      className="absolute z-20 flex w-[280px] flex-col gap-1.5 rounded-md border border-[hsl(var(--popover-border))] bg-popover p-2 text-popover-foreground shadow-float"
      style={{ left, top: node.y + node.h + 6 }}
      data-testid="flow-tip"
      onClick={(e) => e.stopPropagation()}
    >
      <div className="flex min-w-0 items-start gap-1.5">
        <p className="min-w-0 flex-1 break-words text-body text-foreground">{node.title}</p>
        <button type="button" aria-label={t("structure.flow.close")} className="flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-foreground/[0.06]" onClick={onClose}>
          <X className="h-3 w-3" />
        </button>
      </div>
      <Tags ai={node.ai} inexact={node.inexact} planned={node.planned} loop={node.inLoop} />
      {node.inexact ? <p className="text-meta text-muted-foreground">{t("structure.flow.tip.inexact")}</p> : null}
      {evidence.length ? (
        <div className="flex min-w-0 flex-col gap-1">
          <p className="text-meta text-muted-foreground">{t("structure.flow.evidence")}</p>
          {evidence.map((e, i) => {
            const text = `${e.file}:${e.line}`
            return (
              <div key={`${text}-${i}`} className="flex min-w-0 items-center gap-1">
                <span className="min-w-0 flex-1 break-all font-mono text-meta text-foreground">{text}</span>
                <button
                  type="button"
                  title={t("structure.flow.copyPath")}
                  aria-label={t("structure.flow.copyPath")}
                  className="flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground"
                  onClick={() => void navigator.clipboard?.writeText(text).then(() => { setCopied(text); setTimeout(() => setCopied(null), 1200) }, () => undefined)}
                >
                  {copied === text ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                </button>
                <button type="button" className="flex-shrink-0 text-meta text-primary hover:underline" onClick={() => show(e.file, e.line)} data-testid="flow-show-code">
                  {t("structure.flow.showInCode")}
                </button>
              </div>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}

function Diagram({ view }: { view: FlowView }) {
  const t = useT()
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set())
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set())
  const [openId, setOpenId] = useState<string | null>(null)
  const layout = useMemo(() => flowLayout(view.steps, t as Tr, { expanded, collapsed }), [view.steps, t, expanded, collapsed])
  const open = openId ? layout.nodes.find((n) => n.id === openId) ?? null : null

  const toggleCall = (node: FlowNode) => {
    if (!node.collapsible) return
    const next = (set: ReadonlySet<string>, add: boolean) => {
      const s = new Set(set)
      if (add) s.add(node.stepId)
      else s.delete(node.stepId)
      return s
    }
    const willOpen = !node.collapsible.expanded
    setExpanded((s) => next(s, willOpen))
    setCollapsed((s) => next(s, !willOpen))
  }

  return (
    <div className="relative" style={{ width: layout.width, height: layout.height }} onClick={() => setOpenId(null)} data-testid="flow-diagram">
      <svg className="pointer-events-none absolute inset-0 text-foreground" width={layout.width} height={layout.height} aria-hidden="true">
        {layout.brackets.map((b) => (
          <rect key={b.id} x={b.x} y={b.y} width={b.w} height={b.h} rx={8} fill="currentColor" fillOpacity={b.kind === "tx" ? 0.035 : 0.02} stroke="currentColor" strokeOpacity={0.14} strokeDasharray={b.kind === "call" ? "2 4" : undefined} />
        ))}
        {layout.edges.map((e) => (
          <line key={e.id} x1={e.x1} y1={e.y1} x2={e.x2} y2={e.y2} stroke="currentColor" strokeOpacity={e.kind === "exit" ? 0.3 : 0.22} strokeDasharray={e.dashed ? "3 3" : undefined} />
        ))}
        {layout.nodes.filter((n) => n.shape === "diamond").map((n) => {
          const cx = n.x + n.w / 2
          const cy = n.y + n.h / 2
          return <polygon key={n.id} points={`${cx},${n.y} ${n.x + n.w},${cy} ${cx},${n.y + n.h} ${n.x},${cy}`} fill="hsl(var(--background))" stroke="currentColor" strokeOpacity={0.3} />
        })}
      </svg>
      {layout.brackets.filter((b) => b.label).map((b) => (
        <span key={b.id} className="pointer-events-none absolute truncate text-meta leading-4 text-muted-foreground" style={{ left: b.x + 8, top: b.y + 2, maxWidth: b.w - 16 }}>
          {b.label}
        </span>
      ))}
      {layout.nodes.map((n) => {
        const diamond = n.shape === "diamond"
        const ring = openId === n.id
        return (
          <div
            key={n.id}
            role="button"
            tabIndex={0}
            data-testid="flow-node"
            data-kind={n.kind}
            data-planned={n.planned || undefined}
            className={cn(
              "absolute flex cursor-pointer items-center gap-2 text-left outline-none transition-colors",
              diamond ? "justify-center px-[64px]" : "rounded-md border bg-background px-2.5 hover:bg-foreground/[0.04]",
              !diamond && (n.planned ? "border-dashed border-hairline-strong bg-muted/30" : n.error ? "border-rose-500/40" : "border-hairline"),
              ring && !diamond && "ring-1 ring-foreground/60",
            )}
            style={{ left: n.x, top: n.y, width: n.w, height: n.h }}
            title={n.title}
            onClick={(e) => { e.stopPropagation(); setOpenId(ring ? null : n.id) }}
            onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setOpenId(ring ? null : n.id) } }}
          >
            {diamond ? null : <FlowStepIcon icon={n.icon} className={cn("h-3.5 w-3.5 flex-shrink-0", n.error ? ERROR_TEXT : "text-muted-foreground")} />}
            <span className={cn("min-w-0 flex-1 truncate text-body text-foreground", diamond && "flex-none text-center", n.planned && "italic")}>{n.label}</span>
            {n.ai && !diamond ? <Sparkles className="h-3 w-3 flex-shrink-0 text-muted-foreground" aria-label={t("structure.flow.tip.ai")} /> : null}
            {n.inexact ? <span className="flex-shrink-0 text-meta text-amber-600 dark:text-amber-400" title={t("structure.flow.tip.inexact")}>{t("structure.flow.tag.inexact")}</span> : null}
            {n.collapsible ? (
              <button
                type="button"
                aria-label={n.collapsible.expanded ? t("structure.flow.collapseCall") : t("structure.flow.expandCall")}
                aria-expanded={n.collapsible.expanded}
                data-testid="flow-toggle"
                className="flex h-5 flex-shrink-0 items-center gap-0.5 rounded-sm px-0.5 text-meta text-muted-foreground hover:bg-foreground/[0.08] hover:text-foreground"
                onClick={(e) => { e.stopPropagation(); toggleCall(n) }}
              >
                {n.collapsible.expanded ? <ChevronDown className="h-3 w-3" /> : <><ChevronRight className="h-3 w-3" />{t("structure.flow.nodeCount", { count: n.collapsible.children })}</>}
              </button>
            ) : null}
          </div>
        )
      })}
      {layout.pills.map((p) => (
        <div
          key={p.id}
          data-testid="flow-exit"
          title={p.text}
          className={cn("absolute flex items-center gap-1 rounded-full border border-rose-500/40 bg-background px-2 text-meta", ERROR_TEXT)}
          style={{ left: p.x, top: p.y, width: p.w, height: p.h }}
        >
          <AlertTriangle className="h-3 w-3 flex-shrink-0" />
          <span className="min-w-0 flex-1 truncate">{p.text}</span>
          {p.more > 0 ? <span className="flex-shrink-0 text-muted-foreground">{t("structure.flow.exit.more", { count: p.more })}</span> : null}
        </div>
      ))}
      {open ? <NodeTip node={open} step={findStep(view.steps, open.stepId)} layout={layout} onClose={() => setOpenId(null)} /> : null}
    </div>
  )
}

function Legend() {
  const t = useT()
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-meta text-muted-foreground" data-testid="flow-legend">
      <span className="flex items-center gap-1"><Sparkles className="h-3 w-3" />{t("structure.flow.tag.ai")}</span>
      <span className="flex items-center gap-1"><span className="inline-block h-2.5 w-2.5 rotate-45 border border-foreground/30" />{t("structure.flow.legend.branch")}</span>
      <span className="flex items-center gap-1"><span className={cn("inline-block h-2.5 w-4 rounded-full border border-rose-500/40")} />{t("structure.flow.legend.exit")}</span>
      <span className="flex items-center gap-1"><span className="inline-block h-2.5 w-4 rounded-sm border border-dashed border-hairline-strong" />{t("structure.flow.tag.planned")}</span>
      <span>{t("structure.flow.tag.inexact")}</span>
    </div>
  )
}

function WideFlow({ item, view, loading, onClose }: { item: StructureItemView; view: FlowView | undefined; loading: boolean; onClose?: () => void }) {
  const t = useT()
  const title = item.summary || (item.kind === "endpoint" ? `${item.method ?? ""} ${item.path ?? item.name}`.trim() : item.name)
  const tech = item.kind === "endpoint" ? `${item.method ?? ""} ${item.path ?? item.name}`.trim() : item.name
  return (
    <section className="flex h-full min-h-0 min-w-0 flex-col gap-2" data-testid="flow-wide">
      <header className="flex min-w-0 items-start gap-2">
        <div className="min-w-0 flex-1">
          <p className="truncate text-body font-medium text-foreground">{title}</p>
          {title !== tech ? <p className="truncate font-mono text-meta text-muted-foreground">{tech}</p> : null}
          {view ? <StatsLine view={view} /> : null}
        </div>
        {onClose ? (
          <button type="button" aria-label={t("structure.flow.close")} title={t("structure.flow.close")} className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground" onClick={onClose} data-testid="flow-close">
            <X className="h-3.5 w-3.5" />
          </button>
        ) : null}
      </header>
      <Legend />
      <div className="min-h-0 flex-1 overflow-auto rounded-md border border-hairline p-1">
        {!view ? (
          <p className="p-3 text-meta text-muted-foreground">{loading ? t("structure.flow.loading") : t("structure.flow.noSteps")}</p>
        ) : (
          <div className="flex flex-col gap-2">
            {!view.hasCode && (view.steps.length === 0 || !item.inCode) ? <div className="px-2 pt-2"><NoSteps item={item} /></div> : null}
            {view.steps.length === 0 && view.hasCode ? <p className="p-2 text-meta text-muted-foreground">{t("structure.flow.noSteps")}</p> : null}
            {view.steps.length > 0 ? <Diagram view={view} /> : null}
            {view.truncated ? <p className="px-2 text-meta text-muted-foreground" data-testid="flow-truncated">{t("structure.flow.truncated")}</p> : null}
            {view.stale && view.hasCode ? <p className="px-2 pb-2 text-meta text-muted-foreground">{t("structure.flow.stale")}</p> : null}
          </div>
        )}
      </div>
    </section>
  )
}

/** Business logic of one endpoint: the numbered plain list in the detail panel (compact) or the flowchart (wide). */
export const FlowPanel = memo(function FlowPanel({ projectId, item, variant, onClose, onDescribeSteps }: FlowPanelProps) {
  const query = useFlow(projectId, item.key)
  const view = query.data as FlowView | undefined
  return variant === "compact" ? <CompactFlow item={item} view={view} loading={query.isLoading} onDescribeSteps={onDescribeSteps} /> : <WideFlow item={item} view={view} loading={query.isLoading} onClose={onClose} />
})
