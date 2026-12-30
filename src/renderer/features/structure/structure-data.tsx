import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { StructureItemView, UnitView } from "../../../shared/structure"
import { ChevronDown, ChevronRight, Database, Key, Link2 } from "../../icons/gora"
import { useT } from "../../lib/i18n"
import { cn } from "../../lib/utils"
import { buildErModel, groupTables, LARGE_DATA, shownEdges, type ErModel, type ErTable } from "./structure-er-model"
import { absoluteRects, labelBox, type LayoutSpecNode, type Pt } from "./canvas/layout"
import { GRID_COL_GAP, GRID_ROW_GAP } from "./canvas/grid"
import { aspectOf, CONTROLS_STRIP, framed, GraphCanvas, usePanelSize, type PlacedEdge, type PlacedNode } from "./canvas/graph-canvas"
import { TS_LAYOUTS } from "./canvas/engines"
import type { LayoutJob } from "./canvas/layout-job"
import { useLayout } from "../../lib/native-core/use-layout"
import { routeLines } from "./native-layouts"
import { OWNER_STATUS_STYLE } from "./structure-style"

const TABLE_W = 220
const HEAD_H = 46
const ROW_H = 20
const MAX_ROWS = 16
/** A big schema draws the references of the table under the pointer; while nothing is looked at, only when they are this few. */
const REST_LINES = 10
const MAX_CARD_LINES = 24

export const tableHeight = (table: ErTable, open: boolean): number =>
  open && !table.missing ? HEAD_H + 4 + Math.min(table.columns.length, MAX_ROWS) * ROW_H + (table.columns.length > MAX_ROWS ? ROW_H : 0) + 6 : HEAD_H

interface TableData extends Record<string, unknown> {
  table: ErTable
  open: boolean
  selected: boolean
  /** The table is at the other end of a reference of the looked-at one: what it says about it. */
  link?: string
  onClick: (key: string) => void
  onHover: (key: string | null) => void
}

/** On a tile at the other end of a drawn reference: the field of the key, or how many references there are. */
function LinkSaid({ text }: { text: string }) {
  return <span className="gora-lod-aux max-w-[60%] flex-shrink-0 truncate rounded bg-foreground/[0.1] px-1.5 py-0.5 text-[10.5px] leading-tight text-foreground" title={text} data-testid="structure-data-link-said">{text}</span>
}

const TableNode = framed<TableData>(function TableNode({ data }) {
  const t = useT()
  const { table, open } = data
  const style = OWNER_STATUS_STYLE[table.status]
  const shown = table.columns.slice(0, MAX_ROWS)
  return (
    <div
      className={cn(
        "flex h-full w-full min-w-0 flex-col overflow-hidden rounded-md border transition-opacity",
        table.missing ? "border-dashed border-hairline-strong bg-transparent" : style.card,
        data.selected ? "border-foreground/60 ring-1 ring-foreground/60" : data.link !== undefined && "ring-1 ring-foreground/25",
        table.dim && "gora-dim opacity-[0.55]",
      )}
      data-testid="structure-data-table"
      data-key={table.key}
      data-status={table.status}
    >
      <button
        type="button"
        onClick={() => data.onClick(table.key)}
        onMouseEnter={() => data.onHover(table.key)}
        onMouseLeave={() => data.onHover(null)}
        aria-expanded={open}
        className="flex h-[46px] w-full flex-shrink-0 items-center gap-2 px-2.5 text-left hover:bg-foreground/[0.04]"
      >
        {/* only a deviation is marked: a table that simply works carries no dot */}
        {table.missing || table.status === "ok" ? null : <span className={cn("h-1.5 w-1.5 flex-shrink-0 rounded-full", style.dot)} aria-hidden="true" data-testid="structure-data-dot" />}
        <span className="flex min-w-0 flex-1 flex-col">
          <span className={cn("gora-lod-title truncate text-body leading-tight", table.missing ? "font-mono text-muted-foreground" : "text-foreground")} title={table.title}>{table.title}</span>
          <span className="gora-lod-sub truncate font-mono text-[10.5px] leading-tight text-muted-foreground">
            {table.missing ? t("structure.data.missing") : table.tech ?? t("structure.summary.fields", { count: table.columns.length })}
          </span>
        </span>
        {data.link ? <LinkSaid text={data.link} /> : table.tech && !table.missing ? <span className="gora-lod-aux flex-shrink-0 text-[10.5px] text-muted-foreground">{table.columns.length}</span> : null}
      </button>
      {open && !table.missing ? (
        <ul className="flex flex-col border-t border-hairline px-2.5 pt-1" data-testid="structure-data-columns">
          {shown.map((c) => (
            <li key={c.name} className={cn("flex h-5 items-center gap-1.5 text-[11.5px]", c.nullable ? "text-muted-foreground" : "text-foreground")}>
              <span className="flex w-3.5 flex-shrink-0 justify-center text-muted-foreground">
                {c.primaryKey ? <Key className="h-3 w-3" aria-label={t("structure.data.primaryKey")} /> : c.foreignKey ? <Link2 className="h-3 w-3" aria-label={t("structure.data.foreignKey")} /> : null}
              </span>
              <span className="min-w-0 flex-1 truncate font-mono">{c.name}</span>
              <span className="flex-shrink-0 font-mono text-[10.5px] text-muted-foreground">{c.type}</span>
            </li>
          ))}
          {table.columns.length > MAX_ROWS ? <li className="flex h-5 items-center pl-5 text-[11px] text-muted-foreground">{t("structure.data.more", { count: table.columns.length - MAX_ROWS })}</li> : null}
        </ul>
      ) : null}
    </div>
  )
})

/** One of the project's own services around its tables: a filled panel with the service name as the header. */
const UnitFrame = framed<{ name: string; count: number; unitKey: string; planned: boolean }>(function UnitFrame({ data }) {
  return (
    <div className={cn("h-full w-full rounded-xl", data.planned ? "border border-dashed border-hairline-strong" : "bg-foreground/[0.04]")} data-testid="structure-data-unit" data-unit={data.unitKey}>
      <div className="flex h-7 items-center gap-1.5 px-2.5 text-meta text-muted-foreground">
        <span className="gora-lod-head min-w-0 flex-1 truncate font-medium text-foreground">{data.name}</span>
        <span className="gora-lod-aux flex-shrink-0">{data.count}</span>
      </div>
    </div>
  )
})

interface GroupData extends Record<string, unknown> {
  id: string
  label: string
  rest: boolean
  count: number
  open: boolean
  dim: boolean
  link?: string
  onClick: (id: string) => void
  onHover: (id: string | null) => void
}

/**
 * A frame of a big schema: the tables of one part. Folded it is one tile with the name and «N таблиц»; open it is the
 * same filled panel as a service frame, its tables inside. A click on the name folds and opens it.
 */
const GroupFrame = framed<GroupData>(function GroupFrame({ data }) {
  const t = useT()
  const label = data.rest ? t("structure.data.restTables") : data.label
  const counted = t("structure.summary.tables", { count: data.count })
  if (data.open) {
    return (
      <div className={cn("h-full w-full rounded-xl bg-foreground/[0.04] transition-opacity", data.dim && "gora-dim opacity-[0.55]")} data-testid="structure-data-group-open" data-group={data.id}>
        <button type="button" onClick={() => data.onClick(data.id)} title={t("structure.group.collapse")} aria-expanded className="flex h-7 w-full items-center gap-1.5 rounded-t-xl px-2.5 text-left text-meta text-muted-foreground hover:text-foreground">
          <ChevronDown className="h-3.5 w-3.5 flex-shrink-0" />
          <span className="gora-lod-head min-w-0 flex-1 truncate font-medium text-foreground">{label}</span>
          {data.link ? <LinkSaid text={data.link} /> : <span className="gora-lod-aux flex-shrink-0">{counted}</span>}
        </button>
      </div>
    )
  }
  return (
    <button type="button" onClick={() => data.onClick(data.id)} onMouseEnter={() => data.onHover(data.id)} onMouseLeave={() => data.onHover(null)} title={t("structure.group.expand")} aria-expanded={false} className={cn("flex h-full w-full min-w-0 items-center gap-2 rounded-lg bg-foreground/[0.06] px-2.5 text-left transition-opacity hover:bg-foreground/[0.09]", data.link !== undefined && "ring-1 ring-foreground/60", data.dim && "gora-dim opacity-[0.55]")} data-testid="structure-data-group" data-group={data.id}>
      <Database className="gora-lod-aux h-3.5 w-3.5 flex-shrink-0 text-muted-foreground" />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="gora-lod-title truncate text-body font-medium leading-tight text-foreground" title={label}>{label}</span>
        <span className="gora-lod-sub truncate text-[10.5px] leading-tight text-muted-foreground">{counted}</span>
      </span>
      {data.link ? <LinkSaid text={data.link} /> : <ChevronRight className="gora-lod-aux h-3.5 w-3.5 flex-shrink-0 text-muted-foreground/70" />}
    </button>
  )
})

// Not "group": the canvas library styles a node type of that name itself (a grey padded box behind the tile)
const NODE_TYPES = { table: TableNode, unit: UnitFrame, frame: GroupFrame }
const unitFrameId = (key: string) => `unit:${key}`
const noToggle = () => undefined

/**
 * The data view: tables as nodes (plain title, table name small, column count), foreign keys as edges from the child
 * to the parent with a 1 / N marker at each end. A click opens the columns and selects the table; hovering a table
 * names the columns of its keys on the edges. The search dims tables that do not match.
 * With `units` (a project of several own services) the tables of one service sit together in its frame; a table of
 * no service, or one that is only referenced, stays outside.
 *
 * A big schema (more than LARGE_DATA tables) is drawn like the busy map: the tables sit in frames by part (see
 * groupTables), the frames start folded, in a grid fitted whole to the panel (structure-grid). With several services
 * the frame of a service folds too, its parts inside it: four services of a hundred tables each open as four tiles; a
 * single service shown is open. The references of a table or a folded frame are drawn while the pointer is on it,
 * routed around the tiles, and the tile at the other end says the field of the key or how many references there are;
 * while nothing is looked at they are drawn only when they are few. Opening a frame keeps the clicked tile in place.
 * Zoomed out, the titles stay readable (see ZoomDetail). A small schema is laid out with its lines (structure-layout):
 * columns wrapped toward the panel's shape, lines routed around the tables.
 */
export function StructureData({ items, selectedKey, onSelect, search, units, resources }: { items: StructureItemView[]; selectedKey: string | null; onSelect(key: string): void; search: string; units?: readonly UnitView[]; /** Names of the parts by resource key (`StructureView.resources`). */ resources?: readonly { key: string; label: string }[] }) {
  const t = useT()
  const model: ErModel = useMemo(() => buildErModel(items, search), [items, search])
  // Service frames: the tables of each unit, in unit order; empty frames are not drawn
  const frames = useMemo(() => {
    if (!units?.length) return []
    const unitOf = new Map(items.filter((i) => i.kind === "table").map((i) => [i.key, i.unit ?? null]))
    return units
      .map((unit) => ({ unit, tables: model.tables.filter((t) => unitOf.get(t.key) === unit.key).map((t) => t.key) }))
      .filter((f) => f.tables.length > 0)
  }, [units, items, model])
  const frameOf = useMemo(() => new Map(frames.flatMap((f) => f.tables.map((key) => [key, unitFrameId(f.unit.key)] as const))), [frames])
  const [open, setOpen] = useState<Set<string>>(new Set())
  const [hovered, setHovered] = useState<string | null>(null)
  // A big schema: frames by part, folded until asked. A search opens the frames that hold a match, a pick opens its own.
  // With services every service has its own parts, and its frame folds as well (a single service shown stays open)
  const large = model.tables.length > LARGE_DATA
  const groups = useMemo(() => {
    if (!large) return []
    const labels = new Map((resources ?? []).map((r) => [r.key, r.label]))
    // (a frame of one table would open into one more tile: such a table stands as itself)
    if (frames.length === 0) return groupTables(model, items, labels).filter((g) => g.tables.length > 1).map((g) => ({ ...g, unit: null as string | null }))
    const out: (ReturnType<typeof groupTables>[number] & { unit: string | null })[] = []
    for (const f of frames) {
      const keys = new Set(f.tables)
      const unit = unitFrameId(f.unit.key)
      for (const g of groupTables({ tables: model.tables.filter((t) => keys.has(t.key)), edges: model.edges }, items, labels)) out.push({ ...g, id: `${unit}/${g.id}`, unit })
    }
    const outside = model.tables.filter((t) => !frameOf.has(t.key))
    if (outside.length) for (const g of groupTables({ tables: outside, edges: model.edges }, items, labels)) out.push({ ...g, unit: null })
    return out.filter((g) => g.tables.length > 1)
  }, [large, model, items, resources, frames, frameOf])
  const groupOf = useMemo(() => new Map(groups.flatMap((g) => g.tables.map((key) => [key, g.id] as const))), [groups])
  const [openGroups, setOpenGroups] = useState<Set<string>>(new Set())
  const searching = search.trim() !== ""
  const shownOpen = useMemo(() => {
    const out = new Set(openGroups)
    const pick = (key: string) => { const group = groupOf.get(key); if (group) out.add(group); const unit = frameOf.get(key); if (unit) out.add(unit) }
    if (selectedKey) pick(selectedKey)
    if (searching) for (const table of model.tables) if (!table.dim) pick(table.key)
    if (frames.length === 1) out.add(unitFrameId(frames[0]!.unit.key))
    return out
  }, [openGroups, selectedKey, groupOf, frameOf, frames, searching, model])
  /** The tile clicked last: it stays where it is on screen when the drawing moves around it. */
  const [anchor, setAnchor] = useState<string | null>(null)
  const toggleGroup = useCallback((id: string) => { setAnchor(id); setHovered(null); setOpenGroups((prev) => { const next = new Set(prev); if (next.has(id)) next.delete(id); else next.add(id); return next }) }, [])
  // What stands for a table on screen: its folded service, else its folded part, else itself
  const endOf = useMemo(() => {
    const out = new Map<string, string>()
    for (const table of model.tables) {
      const unit = large ? frameOf.get(table.key) : undefined
      const end = unit && !shownOpen.has(unit) ? unit : groupOf.get(table.key)
      if (end) out.set(table.key, end)
    }
    return out
  }, [model, groupOf, frameOf, shownOpen, large])
  const lines = useMemo(() => shownEdges(model, endOf, shownOpen), [model, endOf, shownOpen])
  const lineText = useCallback((e: { count?: number; column?: string | null }) => { const text = e.count !== undefined ? t("structure.summary.links", { count: e.count }) : (e.column ?? ""); return text ? labelBox(text).text : "" }, [t])
  const frame = useRef<HTMLDivElement>(null)
  const size = usePanelSize(frame)

  const signature = useMemo(
    () => `${model.tables.map((t) => `${t.key}:${open.has(t.key) ? "o" : "c"}${frameOf.get(t.key) ?? ""}`).join("|")}#${large ? "" : lines.map((e) => e.id).join("|")}#${groups.map((g) => `${g.id}${shownOpen.has(g.id) ? "+" : ""}`).join("|")}#${frames.map((f) => (shownOpen.has(unitFrameId(f.unit.key)) ? "+" : "-")).join("")}@${size ? (large ? `${size.w}x${size.h}` : aspectOf(size)) : ""}`,
    [model, open, frameOf, lines, groups, shownOpen, frames, size, large],
  )
  // A new drawing is fitted (another schema, a filter, a panel of another size); a frame that opens or a table that shows its fields is not
  const fitSignature = useMemo(() => `${model.tables.map((t) => t.key).join("|")}#${model.edges.length}#${frames.length}@${size ? `${size.w}x${size.h}` : ""}`, [model, frames, size])
  // What the layout is made from: while a new one is on its way (see use-layout) the drawing on screen keeps all of it
  const next = { model, frames, frameOf, groups, groupOf, shownOpen, open, lines, large, size, fitSignature }
  const jobOf = ({ model, frames, frameOf, groups, groupOf, shownOpen, open, lines, large, size }: typeof next): LayoutJob & { nodes: LayoutSpecNode[] } => {
    const box = (t: ErTable): LayoutSpecNode => ({ id: t.key, w: TABLE_W, h: tableHeight(t, open.has(t.key)) })
    const byKey = new Map(model.tables.map((t) => [t.key, t]))
    const tile = (id: string): LayoutSpecNode => ({ id, w: TABLE_W, h: HEAD_H })
    const part = (g: { id: string; tables: string[] }): LayoutSpecNode => (shownOpen.has(g.id) ? { id: g.id, w: 0, h: 0, children: g.tables.map((key) => box(byKey.get(key)!)) } : tile(g.id))
    const nodes: LayoutSpecNode[] = large
      ? [
          ...frames.map((f) => { const id = unitFrameId(f.unit.key); return shownOpen.has(id) ? { id, w: 0, h: 0, children: [...groups.filter((g) => g.unit === id).map(part), ...f.tables.filter((key) => !groupOf.has(key)).map((key) => box(byKey.get(key)!))] } : tile(id) }),
          ...groups.filter((g) => g.unit === null).map(part),
          ...model.tables.filter((t) => !groupOf.has(t.key) && !frameOf.has(t.key)).map(box),
        ]
      : [
          ...frames.map((f) => ({ id: unitFrameId(f.unit.key), w: 0, h: 0, children: f.tables.map((key) => box(byKey.get(key)!)) })),
          ...model.tables.filter((t) => !frameOf.has(t.key)).map(box),
        ]
    const room = { width: size!.w - 32, height: size!.h - CONTROLS_STRIP - 32 }
    if (large) return { nodes, grid: nodes, room }
    // Every line gets room at its card for what it may say (a count, or the column of the key on hover)
    const edges = lines.map((e) => {
      const said = e.count !== undefined ? t("structure.summary.links", { count: e.count }) : (e.column ?? "")
      const label = said ? labelBox(said) : null
      return { id: e.id, from: e.from, to: e.to, ...(label ? { label: { w: label.w, h: label.h, text: label.text } } : {}) }
    })
    // Every schema is wrapped toward the panel's shape
    return { nodes, lines: { nodes, edges, aspect: aspectOf(size!) }, room }
  }
  // model and open are folded into the signature
  const { laid, inputs: drawing } = useLayout(size ? signature : null, next, jobOf, TS_LAYOUTS)
  useEffect(() => { if (laid && frame.current) frame.current.dataset.layoutMs = laid.ms.toFixed(1) }, [laid])
  const ready = laid?.result ?? null
  // the boxes of the big schema, to route around: once per layout
  const boxes = useMemo(() => (laid && laid.inputs.large ? absoluteRects(jobOf(laid.inputs).nodes, laid.result) : null), [laid]) // eslint-disable-line react-hooks/exhaustive-deps

  // Everything from here on draws the layout on screen, so it reads what that layout was made from (the current values unless a new
  // layout is still on its way)
  const shown = drawing

  // A big schema: the references of what the pointer is on, else the few there are; routed around the tiles
  const looked = shown.large && hovered !== null ? shown.lines.filter((e) => e.from === hovered || e.to === hovered).sort((a, b) => (b.count ?? 1) - (a.count ?? 1)).slice(0, MAX_CARD_LINES) : []
  const lookedKey = looked.map((e) => e.id).join("|")
  const routed = useMemo(() => {
    if (!boxes) return null
    const drawn = looked.length ? looked : shown.lines.length <= REST_LINES ? shown.lines : []
    if (!drawn.length) return { drawn, routes: new Map<string, Pt[]>() }
    return { drawn, routes: routeLines(boxes.rects, boxes.containers, drawn, { streetX: GRID_COL_GAP / 2, streetY: GRID_ROW_GAP / 2, apart: !looked.length }) }
    // `looked` follows its key
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [boxes, lookedKey, shown.lines])
  const said = useMemo(() => {
    const out = new Map<string, string>()
    for (const e of looked) {
      const far = e.from === hovered ? e.to : e.from
      const text = e.count !== undefined ? t("structure.summary.links", { count: e.count }) : (e.column ?? "")
      if (text) out.set(far, out.has(far) && out.get(far) !== text ? `${out.get(far)}, ${text}` : text)
    }
    return out
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lookedKey, hovered, t])

  const onClick = useCallback((key: string) => {
    setAnchor(key)
    setOpen((prev) => { const next = new Set(prev); if (next.has(key)) next.delete(key); else next.add(key); return next })
    if (items.some((i) => i.key === key)) onSelect(key)
  }, [items, onSelect])

  const nodes: PlacedNode[] = useMemo(() => {
    if (!ready) return []
    const { model, frames, frameOf, groups, groupOf, shownOpen, open, large } = shown
    const out: PlacedNode[] = []
    const dimOf = new Map(model.tables.map((t) => [t.key, !!t.dim]))
    for (const f of frames) {
      const id = unitFrameId(f.unit.key)
      const rect = ready.nodes.get(id)
      if (!rect) continue
      // in a big schema the frame of a service folds like the frame of a part
      if (large) out.push({ id, type: "frame", rect, data: { id, label: f.unit.name, rest: false, count: f.tables.length, open: shownOpen.has(id), dim: searching && f.tables.every((key) => dimOf.get(key)), link: said.get(id), onClick: frames.length === 1 ? noToggle : toggleGroup, onHover: setHovered } satisfies GroupData })
      else out.push({ id, type: "unit", rect, data: { name: f.unit.name, count: f.tables.length, unitKey: f.unit.key, planned: f.unit.source === "plan" } })
    }
    for (const g of groups) {
      if (g.unit && !shownOpen.has(g.unit)) continue
      const rect = ready.nodes.get(g.id)
      if (rect) out.push({ id: g.id, type: "frame", rect, parent: g.unit ?? undefined, data: { id: g.id, label: g.label, rest: g.rest, count: g.tables.length, open: shownOpen.has(g.id), dim: searching && g.tables.every((key) => dimOf.get(key)), link: said.get(g.id), onClick: toggleGroup, onHover: setHovered } satisfies GroupData })
    }
    for (const table of model.tables) {
      const group = groupOf.get(table.key)
      const folded = large && frameOf.has(table.key) && !shownOpen.has(frameOf.get(table.key)!)
      if (folded || (group && !shownOpen.has(group))) continue
      const rect = ready.nodes.get(table.key)
      if (rect) out.push({ id: table.key, type: "table", rect, parent: group ?? frameOf.get(table.key), data: { table, open: open.has(table.key), selected: table.key === selectedKey, link: said.get(table.key), onClick, onHover: setHovered } satisfies TableData })
    }
    return out
  }, [ready, shown.model, shown.frames, shown.frameOf, shown.groups, shown.groupOf, shown.shownOpen, searching, toggleGroup, shown.open, selectedKey, onClick, said, shown.large])

  const edges: PlacedEdge[] = useMemo(() => {
    if (!ready) return []
    const { lines, large } = shown
    const out: PlacedEdge[] = []
    if (large) {
      for (const e of routed?.drawn ?? []) {
        const points = routed!.routes.get(e.id)
        if (!points) continue
        // several references drawn as one line carry no 1 / N marks
        out.push(e.count !== undefined ? { id: e.id, points, strong: looked.length > 0 } : { id: e.id, points, strong: looked.length > 0, fromMark: e.fromCard, toMark: e.toCard })
      }
      return out
    }
    for (const e of lines) {
      const routed = ready.edges.get(e.id)
      if (!routed) continue
      const touched = hovered === e.from || hovered === e.to
      // The layout kept room at a card for the text of the line; without it the line stays unlabelled
      const text = lineText(e)
      const label: PlacedEdge["label"] = routed.label && text && (e.count !== undefined || touched) ? { text, rect: routed.label } : undefined
      if (e.count !== undefined) {
        // Several references drawn as one line: it says how many, and carries no 1 / N marks
        out.push({ id: e.id, points: routed.points, label, dim: hovered !== null && !touched })
        continue
      }
      out.push({ id: e.id, points: routed.points, label, fromMark: e.fromCard, toMark: e.toCard, dim: hovered !== null && !touched })
    }
    return out
    // `looked` follows `routed`
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, shown.lines, hovered, lineText, shown.large, routed])

  return (
    <div ref={frame} className="relative h-full min-h-[260px] min-w-0 overflow-hidden bg-foreground/[0.025]" data-testid="structure-data" data-large={shown.large ? "true" : "false"}>
      <GraphCanvas nodes={nodes} edges={edges} nodeTypes={NODE_TYPES as never} signature={shown.fitSignature} anchor={anchor} />
    </div>
  )
}
