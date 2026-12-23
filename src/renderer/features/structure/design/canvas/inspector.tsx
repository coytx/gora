"use client"

import { useEffect, useRef, useState, type ReactNode } from "react"
import { normalizeColor, type CanvasNode, type Effect, type FieldName, type Paint, type TypeStyle, type VariablesFile } from "../../../../../shared/design-canvas/model"
import { defaultVariables, type ColorResolver } from "../../../../../shared/design-canvas/variables"
import { ColorPicker } from "../../../../components/ui/color-picker"
import { ChevronRight, Eye, EyeOff, Link2, Plus, X } from "../../../../icons/gora"
import { useT } from "../../../../lib/i18n"
import { MenuLine, MenuRow, TextMenu } from "../../text-menu"
import { cn } from "../../../../lib/utils"
import { qaEmpty, type QaLine, type QaState } from "./board-qa"
import { AlignBottomGlyph, AlignHCenterGlyph, AlignLeftGlyph, AlignRightGlyph, AlignTopGlyph, AlignVCenterGlyph, LayoutColumnGlyph, LayoutRowGlyph, RadiusGlyph, SizeFillGlyph, SizeFixedGlyph, SizeHugGlyph, TextCenterGlyph, TextLeftGlyph, TextRightGlyph } from "./canvas-glyphs"
import { iconBtn, NumberField, Section, Select, Seg, TextField } from "./fields"
import type { AlignHow } from "./tree-ops"

export interface InspectorGeom {
  x: number | undefined
  y: number | undefined
  w: number | undefined
  h: number | undefined
  xyDisabled: boolean
  whDisabled: boolean
  setX: (v: number) => void
  setY: (v: number) => void
  setW: (v: number) => void
  setH: (v: number) => void
}
type Patch = Partial<Record<FieldName, unknown>>
export interface InspectorProps {
  /** Stands in place of the name line (the screen's own head when the screen itself is selected). */
  head?: ReactNode
  /** The selected nodes as they are drawn (an instance's child is its component's node with the overrides). The first one is the one the fields show. */
  nodes: CanvasNode[]
  canEdit: boolean
  notes: string[]
  geom: InspectorGeom
  /** The shown node is a child of an auto-layout that lays it out. */
  flowChild: boolean
  resolver: ColorResolver
  variables: VariablesFile
  patchEach: (fn: (n: CanvasNode) => Patch, group?: string) => void
  onText: (v: string) => void
  onAlign: (how: AlignHow) => void
  /** Bumped when the note marker of the shown node is clicked: the note field takes the focus. */
  noteFocus: number
}

const sizeOf = (n: CanvasNode, axis: "h" | "v"): "FIXED" | "HUG" | "FILL" => (axis === "h" ? n.layoutSizingHorizontal : n.layoutSizingVertical) ?? "FIXED"
const hexOf = (v: string | undefined): string | null => (v ? (v.startsWith("$") ? null : v.slice(0, 7)) : null)
const withAlpha = (old: string | undefined, hex: string): string => (old && /^#[0-9a-f]{8}$/i.test(old) && /^#[0-9a-f]{6}$/i.test(hex) ? `${hex}${old.slice(7)}` : hex)

/** The names of the colour variables of the document and of the built-in `Gora` set, each once. */
export function colorVariableNames(v: VariablesFile): string[] {
  const out = new Set<string>()
  for (const c of [...v.collections, ...defaultVariables().collections]) for (const x of c.variables) if (x.type === "COLOR") out.add(x.name)
  return [...out]
}

function PaintRows({ paints, kind, canEdit, resolver, variables, onChange }: { paints: readonly Paint[]; kind: "fill" | "stroke"; canEdit: boolean; resolver: ColorResolver; variables: VariablesFile; onChange: (i: number, patch: Partial<Paint> | null) => void }) {
  const t = useT()
  const [picking, setPicking] = useState<number | null>(null)
  const names = colorVariableNames(variables)
  return (
    <div className="flex flex-col gap-1" data-testid={`canvas-${kind}-list`}>
      {paints.map((p, i) => {
        const solid = p.type === "SOLID"
        const bound = solid && typeof p.color === "string" && p.color.startsWith("$") ? p.color : null
        const hex = solid && p.color ? resolver.hex(p.color) : null
        return (
          <div key={i} className="flex flex-col gap-1" data-testid={`canvas-${kind}-row`}>
            <div className="flex items-center gap-1">
              {solid ? (
                bound ? (
                  <span className="h-5 w-5 flex-shrink-0 rounded border border-border" style={{ background: hex ?? "repeating-linear-gradient(135deg,#d1d5db 0 3px,#f3f4f6 3px 6px)" }} data-testid={kind === "fill" ? "canvas-fill-swatch" : "canvas-stroke-swatch"} aria-hidden />
                ) : (
                  <ColorPicker size="sm" value={hexOf(p.color)} disabled={!canEdit} onChange={(h) => onChange(i, { color: withAlpha(p.color, h) })} aria-label={t(`structure.designCanvasEditor.${kind}`)} />
                )
              ) : (
                <span className="h-5 w-5 flex-shrink-0 rounded border border-border bg-foreground/[0.08]" aria-hidden />
              )}
              {solid ? (
                bound ? (
                  <span className="min-w-0 flex-1 truncate text-meta tabular-nums text-foreground" title={t("structure.designCanvas.panel.token", { name: bound.slice(1) })}>{tokenLabel(t, bound.slice(1))}</span>
                ) : (
                  <TextField className="flex-1" value={(p.color ?? "").replace(/^#/, "").toUpperCase()} disabled={!canEdit} onCommit={(v) => { const c = normalizeColor(`#${v.replace(/^#/, "")}`); if (typeof c === "string" && /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/.test(c)) onChange(i, { color: c }) }} testId={`canvas-${kind}-hex`} />
                )
              ) : (
                <span className="min-w-0 flex-1 truncate text-meta text-muted-foreground">{t(`structure.designCanvasEditor.paintType.${p.type}`)}</span>
              )}
              <TextField className="w-11 flex-shrink-0 text-right" value={String(Math.round((p.opacity ?? 1) * 100))} disabled={!canEdit} onCommit={(v) => { const n = Number(v.replace("%", "").replace(",", ".")); if (Number.isFinite(n)) onChange(i, { opacity: Math.min(100, Math.max(0, n)) / 100 }) }} testId={`canvas-${kind}-opacity`} />
              {solid && canEdit ? (
                bound ? (
                  <button type="button" className={cn(iconBtn, "h-5 w-5")} onClick={() => onChange(i, { color: hex ?? "#000000" })} title={t("structure.designCanvas.panel.unbind")} aria-label={t("structure.designCanvas.panel.unbind")} data-testid={kind === "fill" ? "canvas-fill-unbind" : "canvas-stroke-unbind"}><Link2 className="h-3 w-3" /></button>
                ) : (
                  <button type="button" className={cn(iconBtn, "h-5 w-5", picking === i && "bg-foreground/[0.08] text-foreground")} onClick={() => setPicking(picking === i ? null : i)} title={t("structure.designCanvasEditor.bindVariable")} aria-label={t("structure.designCanvasEditor.bindVariable")} data-testid={`canvas-${kind}-bind`}><Link2 className="h-3 w-3" /></button>
                )
              ) : null}
              {canEdit ? (
                <>
                  <button type="button" className={cn(iconBtn, "h-5 w-5")} onClick={() => onChange(i, { visible: p.visible === false })} title={t(p.visible === false ? "structure.designCanvas.show" : "structure.designCanvas.hide")} aria-label={t(p.visible === false ? "structure.designCanvas.show" : "structure.designCanvas.hide")}>{p.visible === false ? <EyeOff className="h-3 w-3" /> : <Eye className="h-3 w-3" />}</button>
                  <button type="button" className={cn(iconBtn, "h-5 w-5")} onClick={() => onChange(i, null)} title={t("structure.designCanvasEditor.remove")} aria-label={t("structure.designCanvasEditor.remove")} data-testid={`canvas-${kind}-remove`}><X className="h-3 w-3" /></button>
                </>
              ) : null}
            </div>
            {picking === i && !bound && canEdit ? (
              <Select value="" options={names.map((n) => ({ value: n, label: tokenLabel(t, n) }))} placeholder={t("structure.designCanvasEditor.pickVariable")} label={t("structure.designCanvasEditor.bindVariable")} testId={`canvas-${kind}-variable`} onChange={(v) => { if (v) { onChange(i, { color: `$${v}` }); setPicking(null) } }} />
            ) : null}
          </div>
        )
      })}
    </div>
  )
}

/** A token's name in Russian where the built-in set has one (a Figma variable keeps its own name). */
const BUILTIN_TOKENS: ReadonlySet<string> = new Set(["bg", "fg", "muted", "surface", "border", "accent", "accentFg", "danger"])
function tokenLabel(t: (k: string, v?: Record<string, string | number>) => string, name: string): string {
  return BUILTIN_TOKENS.has(name) ? t(`structure.designCanvasEditor.token.${name}`) : name
}
const WEIGHTS = [300, 400, 500, 600, 700, 800] as const
const EFFECT_TYPES = ["DROP_SHADOW", "INNER_SHADOW", "LAYER_BLUR", "BACKGROUND_BLUR"] as const

/**
 * The right panel: sections for what the selection can have (position and size, radius, auto-layout, text, fill, stroke, effects,
 * the layer itself, the owner's note). It shows the first selected node and writes to every selected one, so a colour or a radius
 * is set for all of them at once.
 */
export function Inspector(p: InspectorProps) {
  const t = useT()
  const k = (s: string, v?: Record<string, string | number>) => t(`structure.designCanvasEditor.${s}`, v)
  const n = p.nodes[0]
  const noteRef = useRef<HTMLTextAreaElement | null>(null)
  useEffect(() => { if (p.noteFocus > 0) noteRef.current?.focus() }, [p.noteFocus])
  const [radiusEach, setRadiusEach] = useState(false)
  if (!n) return <p className="text-meta text-muted-foreground">{t("structure.designCanvas.panel.none")}</p>
  const { canEdit, patchEach, geom } = p
  const multi = p.nodes.length > 1
  const allText = p.nodes.every((x) => x.type === "TEXT")
  const isText = n.type === "TEXT"
  const container = n.type === "FRAME" || n.type === "COMPONENT" || n.type === "INSTANCE" || n.type === "SECTION"
  const roundable = n.type === "FRAME" || n.type === "RECTANGLE" || n.type === "COMPONENT" || n.type === "INSTANCE"
  const flow = n.layoutMode === "HORIZONTAL" || n.layoutMode === "VERTICAL"
  const style: TypeStyle = n.style ?? {}
  const setStyle = (part: Partial<TypeStyle>) => patchEach((x) => ({ style: { ...(x.style ?? {}), ...part } }))
  const fills = n.fills ?? []
  const strokes = n.strokes ?? []
  const effects = n.effects ?? []
  const editPaints = (field: "fills" | "strokes") => (i: number, patch: Partial<Paint> | null) => patchEach((x) => {
    const list = (x[field] ?? []) as Paint[]
    if (i >= list.length) return {}
    return { [field]: patch === null ? list.filter((_, j) => j !== i) : list.map((q, j) => (j === i ? { ...q, ...patch } : q)) }
  })
  const setEffect = (i: number, patch: Partial<Effect> | null) => patchEach((x) => {
    const list = (x.effects ?? []) as Effect[]
    if (i >= list.length) return {}
    return { effects: patch === null ? list.filter((_, j) => j !== i) : list.map((q, j) => (j === i ? { ...q, ...patch } : q)) }
  })
  const setSizing = (axis: "h" | "v", mode: "FIXED" | "HUG" | "FILL") => patchEach((x) => {
    const patch: Patch = axis === "h" ? { layoutSizingHorizontal: mode } : { layoutSizingVertical: mode }
    if (x.layoutMode === "HORIZONTAL" || x.layoutMode === "VERTICAL") {
      const primary = (x.layoutMode === "HORIZONTAL") === (axis === "h")
      patch[primary ? "primaryAxisSizingMode" : "counterAxisSizingMode"] = mode === "HUG" ? "AUTO" : "FIXED"
    }
    return patch
  })
  const radii = n.rectangleCornerRadii
  const showSizing = p.flowChild || flow
  const align = (how: AlignHow, icon: typeof AlignLeftGlyph, label: string) => (
    <button key={how} type="button" className={cn(iconBtn, "h-6 w-6")} disabled={!canEdit || geom.xyDisabled} onClick={() => p.onAlign(how)} title={label} aria-label={label} data-testid={`canvas-align-${how}`}>{(() => { const I = icon; return <I className="h-3.5 w-3.5" /> })()}</button>
  )

  return (
    <div className="flex flex-col gap-2" data-testid="canvas-inspector">
      {p.head ?? (
        <div className="flex min-w-0 items-baseline gap-1.5">
          <p className="min-w-0 truncate text-body font-medium text-foreground" title={n.name}>{multi ? k("many", { count: p.nodes.length }) : n.name}</p>
          <p className="flex-shrink-0 text-meta text-muted-foreground">{multi ? "" : t(`structure.designCanvas.type.${n.type}`)}</p>
        </div>
      )}
      {p.notes.length ? <p className="text-meta leading-snug text-muted-foreground">{p.notes.join(" · ")}</p> : null}

      <Section title={k("sectionPosition")}>
        <div className="grid grid-cols-2 gap-1.5">
          <NumberField label={t("structure.designCanvas.panel.x")} value={geom.x} disabled={!canEdit || geom.xyDisabled} onCommit={geom.setX} />
          <NumberField label={t("structure.designCanvas.panel.y")} value={geom.y} disabled={!canEdit || geom.xyDisabled} onCommit={geom.setY} />
          <NumberField label={t("structure.designCanvas.panel.w")} value={geom.w} disabled={!canEdit || geom.whDisabled} onCommit={geom.setW} />
          <NumberField label={t("structure.designCanvas.panel.h")} value={geom.h} disabled={!canEdit || geom.whDisabled} onCommit={geom.setH} />
          <NumberField label="°" value={n.rotation ?? 0} disabled={!canEdit || geom.whDisabled} onCommit={(v) => patchEach(() => ({ rotation: v }))} title={t("structure.designCanvas.panel.rotation")} />
          {roundable ? <NumberField label={<RadiusGlyph className="h-3 w-3" />} value={n.cornerRadius ?? (radii ? radii[0] : 0)} disabled={!canEdit} onCommit={(v) => patchEach(() => ({ cornerRadius: Math.max(0, v), rectangleCornerRadii: undefined }))} title={k("radius")} testId="canvas-field-radius" /> : <NumberField label="%" value={Math.round((n.opacity ?? 1) * 100)} disabled={!canEdit} onCommit={(v) => patchEach(() => ({ opacity: Math.min(100, Math.max(0, v)) / 100 }))} title={k("opacity")} testId="canvas-field-opacity" />}
        </div>
        <div className="flex items-center gap-0.5">
          {align("left", AlignLeftGlyph, k("alignLeft"))}{align("hcenter", AlignHCenterGlyph, k("alignHCenter"))}{align("right", AlignRightGlyph, k("alignRight"))}
          <span className="mx-1 h-4 w-px bg-border" />
          {align("top", AlignTopGlyph, k("alignTop"))}{align("vcenter", AlignVCenterGlyph, k("alignVCenter"))}{align("bottom", AlignBottomGlyph, k("alignBottom"))}
          {roundable ? <button type="button" className={cn(iconBtn, "ml-auto h-6 w-6", radiusEach && "bg-foreground/[0.08] text-foreground")} onClick={() => setRadiusEach(!radiusEach)} title={k("radiusEach")} aria-label={k("radiusEach")} aria-pressed={radiusEach}><RadiusGlyph className="h-3.5 w-3.5" /></button> : null}
        </div>
        {roundable && (radiusEach || radii) ? (
          <div className="grid grid-cols-4 gap-1" data-testid="canvas-radii">
            {[0, 1, 2, 3].map((i) => <NumberField key={i} label="" value={(radii ?? [n.cornerRadius ?? 0, n.cornerRadius ?? 0, n.cornerRadius ?? 0, n.cornerRadius ?? 0])[i]} disabled={!canEdit} onCommit={(v) => patchEach((x) => { const cur = x.rectangleCornerRadii ?? [x.cornerRadius ?? 0, x.cornerRadius ?? 0, x.cornerRadius ?? 0, x.cornerRadius ?? 0]; return { rectangleCornerRadii: cur.map((r, j) => (j === i ? Math.max(0, v) : r)) } })} testId={`canvas-radius-${i}`} className="[&>span]:hidden" />)}
          </div>
        ) : null}
      </Section>

      {container || showSizing ? (
        <Section title={k("sectionLayout")}>
          {container ? (
            <Seg value={(n.layoutMode ?? "NONE") as "NONE" | "HORIZONTAL" | "VERTICAL"} label={k("layoutDirection")} disabled={!canEdit} testId="canvas-layout-mode" onPick={(v) => patchEach(() => ({ layoutMode: v }))}
              options={[{ value: "NONE", label: k("layoutNone"), title: k("layoutNone") }, { value: "HORIZONTAL", label: <LayoutRowGlyph className="h-3.5 w-3.5" />, title: k("layoutRow") }, { value: "VERTICAL", label: <LayoutColumnGlyph className="h-3.5 w-3.5" />, title: k("layoutColumn") }]} />
          ) : null}
          {flow ? (
            <>
              <div className="grid grid-cols-2 gap-1.5">
                <NumberField label={k("gap")} value={n.itemSpacing ?? 0} disabled={!canEdit} onCommit={(v) => patchEach(() => ({ itemSpacing: Math.max(0, v) }))} testId="canvas-field-gap" title={k("gapTitle")} className="[&>span]:w-auto" />
                <NumberField label={k("padH")} value={n.paddingLeft ?? 0} disabled={!canEdit} onCommit={(v) => patchEach(() => ({ paddingLeft: Math.max(0, v), paddingRight: Math.max(0, v) }))} testId="canvas-field-padh" title={k("padHTitle")} className="[&>span]:w-auto" />
                <NumberField label={k("padV")} value={n.paddingTop ?? 0} disabled={!canEdit} onCommit={(v) => patchEach(() => ({ paddingTop: Math.max(0, v), paddingBottom: Math.max(0, v) }))} testId="canvas-field-padv" title={k("padVTitle")} className="[&>span]:w-auto" />
              </div>
              <Seg value={n.primaryAxisAlignItems ?? "MIN"} label={k("alignMain")} disabled={!canEdit} testId="canvas-align-main" onPick={(v) => patchEach(() => ({ primaryAxisAlignItems: v }))}
                options={[{ value: "MIN", label: k("start"), title: k("alignMainStart") }, { value: "CENTER", label: k("center"), title: k("alignMainCenter") }, { value: "MAX", label: k("end"), title: k("alignMainEnd") }, { value: "SPACE_BETWEEN", label: k("between"), title: k("alignMainBetween") }]} />
              <Seg value={n.counterAxisAlignItems ?? "MIN"} label={k("alignCross")} disabled={!canEdit} testId="canvas-align-cross" onPick={(v) => patchEach(() => ({ counterAxisAlignItems: v }))}
                options={[{ value: "MIN", label: k("start"), title: k("alignCrossStart") }, { value: "CENTER", label: k("center"), title: k("alignCrossCenter") }, { value: "MAX", label: k("end"), title: k("alignCrossEnd") }]} />
              {n.layoutMode === "HORIZONTAL" ? (
                <label className="flex items-center gap-1.5 text-meta text-muted-foreground">
                  <input type="checkbox" checked={n.layoutWrap === "WRAP"} disabled={!canEdit} onChange={(e) => patchEach(() => ({ layoutWrap: e.target.checked ? "WRAP" : "NO_WRAP" }))} data-testid="canvas-layout-wrap" />
                  {k("wrap")}
                </label>
              ) : null}
            </>
          ) : null}
          {showSizing ? (
            <div className="grid grid-cols-2 gap-1.5" data-testid="canvas-sizing">
              {(["h", "v"] as const).map((axis) => (
                <div key={axis} className="flex min-w-0 items-center gap-1 text-meta text-muted-foreground">
                  <span className="w-4 flex-shrink-0 text-center">{t(axis === "h" ? "structure.designCanvas.panel.w" : "structure.designCanvas.panel.h")}</span>
                  <Seg value={sizeOf(n, axis)} label={t(axis === "h" ? "structure.designCanvas.panel.w" : "structure.designCanvas.panel.h")} disabled={!canEdit} testId={`canvas-sizing-${axis}`} onPick={(v) => setSizing(axis, v)}
                    options={[{ value: "FIXED", label: <SizeFixedGlyph className="h-3.5 w-3.5" />, title: k("sizeFixed") }, { value: "HUG", label: <SizeHugGlyph className={cn("h-3.5 w-3.5", axis === "v" && "rotate-90")} />, title: k("sizeHug") }, ...(p.flowChild ? [{ value: "FILL" as const, label: <SizeFillGlyph className={cn("h-3.5 w-3.5", axis === "v" && "rotate-90")} />, title: k("sizeFill") }] : [])]} />
                </div>
              ))}
            </div>
          ) : null}
          {container ? (
            <label className="flex items-center gap-1.5 text-meta text-muted-foreground">
              <input type="checkbox" checked={n.clipsContent === true} disabled={!canEdit} onChange={(e) => patchEach(() => ({ clipsContent: e.target.checked }))} data-testid="canvas-clip" />
              {k("clip")}
            </label>
          ) : null}
        </Section>
      ) : null}

      {isText ? (
        <Section title={k("sectionText")}>
          {!multi ? (
            <textarea className="min-h-[56px] w-full resize-y rounded bg-foreground/[0.06] p-1.5 text-body text-foreground outline-none focus:ring-1 focus:ring-ring disabled:opacity-50" value={n.characters ?? ""} disabled={!canEdit} onChange={(e) => p.onText(e.target.value)} aria-label={t("structure.designCanvas.panel.text")} data-testid="canvas-field-text" />
          ) : null}
          {allText ? (
            <>
              <div className="grid grid-cols-[1fr_1.35fr] gap-1.5">
                <TextField className="col-span-2" value={style.fontFamily ?? ""} disabled={!canEdit} placeholder={k("fontFamily")} onCommit={(v) => setStyle({ fontFamily: v.trim() || undefined })} testId="canvas-field-font" />
                <NumberField label="Aa" value={style.fontSize} disabled={!canEdit} onCommit={(v) => setStyle({ fontSize: Math.max(1, v) })} testId="canvas-field-size" title={k("fontSize")} />
                <Select value={String(style.fontWeight ?? 400)} options={[...new Set([...WEIGHTS, style.fontWeight ?? 400])].sort((a, b) => a - b).map((w) => ({ value: String(w), label: k(`weight${w}`) }))} disabled={!canEdit} label={k("fontWeight")} testId="canvas-field-weight" onChange={(v) => setStyle({ fontWeight: Number(v) })} />
                <NumberField label={k("lineHeight")} value={style.lineHeightPx} disabled={!canEdit} onCommit={(v) => setStyle({ lineHeightPx: Math.max(0, v), lineHeightUnit: "PIXELS" })} testId="canvas-field-lineheight" title={k("lineHeightTitle")} className="[&>span]:w-auto" />
                <NumberField label={k("letterSpacing")} value={style.letterSpacing ?? 0} disabled={!canEdit} onCommit={(v) => setStyle({ letterSpacing: v })} testId="canvas-field-tracking" title={k("letterSpacingTitle")} className="[&>span]:w-auto" />
              </div>
              <Seg value={style.textAlignHorizontal ?? "LEFT"} label={k("textAlign")} disabled={!canEdit} testId="canvas-text-align" onPick={(v) => setStyle({ textAlignHorizontal: v })}
                options={[{ value: "LEFT", label: <TextLeftGlyph className="h-3.5 w-3.5" />, title: k("textLeft") }, { value: "CENTER", label: <TextCenterGlyph className="h-3.5 w-3.5" />, title: k("textCenter") }, { value: "RIGHT", label: <TextRightGlyph className="h-3.5 w-3.5" />, title: k("textRight") }]} />
              <Select value={style.textAutoResize ?? "NONE"} options={[{ value: "WIDTH_AND_HEIGHT", label: k("resizeAuto") }, { value: "HEIGHT", label: k("resizeHeight") }, { value: "NONE", label: k("resizeFixed") }]} disabled={!canEdit} label={k("textResize")} testId="canvas-text-resize" onChange={(v) => setStyle({ textAutoResize: v as TypeStyle["textAutoResize"] })} />
            </>
          ) : null}
        </Section>
      ) : null}

      <Section title={isText ? k("textColor") : t("structure.designCanvas.panel.fill")} testId="canvas-section-fill" action={canEdit ? <button type="button" className={cn(iconBtn, "h-5 w-5")} onClick={() => patchEach((x) => ({ fills: [...(x.fills ?? []), { type: "SOLID", color: x.type === "TEXT" ? "$fg" : "#d9dce3" }] }))} title={k("addFill")} aria-label={k("addFill")} data-testid="canvas-fill-add"><Plus className="h-3 w-3" /></button> : null}>
        <PaintRows paints={fills} kind="fill" canEdit={canEdit} resolver={p.resolver} variables={p.variables} onChange={editPaints("fills")} />
      </Section>

      {!isText ? (
        <Section title={k("stroke")} testId="canvas-section-stroke" action={canEdit ? <button type="button" className={cn(iconBtn, "h-5 w-5")} onClick={() => patchEach((x) => ({ strokes: [...(x.strokes ?? []), { type: "SOLID", color: "#16181d" }], ...((x.strokes ?? []).length === 0 ? { strokeWeight: x.strokeWeight ?? 1, strokeAlign: x.strokeAlign ?? "INSIDE" } : {}) }))} title={k("addStroke")} aria-label={k("addStroke")} data-testid="canvas-stroke-add"><Plus className="h-3 w-3" /></button> : null}>
          <PaintRows paints={strokes} kind="stroke" canEdit={canEdit} resolver={p.resolver} variables={p.variables} onChange={editPaints("strokes")} />
          {strokes.length ? (
            <div className="grid grid-cols-2 gap-1.5">
              <NumberField label={k("strokeWeight")} value={n.strokeWeight ?? 1} disabled={!canEdit} onCommit={(v) => patchEach(() => ({ strokeWeight: Math.max(0, v) }))} testId="canvas-field-strokew" className="[&>span]:w-auto" />
              <Select value={n.strokeAlign ?? "INSIDE"} options={[{ value: "INSIDE", label: k("strokeInside") }, { value: "CENTER", label: k("strokeCenter") }, { value: "OUTSIDE", label: k("strokeOutside") }]} disabled={!canEdit} label={k("strokeAlign")} testId="canvas-stroke-align" onChange={(v) => patchEach(() => ({ strokeAlign: v }))} />
            </div>
          ) : null}
        </Section>
      ) : null}

      <Section title={k("effects")} testId="canvas-section-effects" action={canEdit ? <button type="button" className={cn(iconBtn, "h-5 w-5")} onClick={() => patchEach((x) => ({ effects: [...(x.effects ?? []), { type: "DROP_SHADOW", color: "#00000040", offset: { x: 0, y: 4 }, radius: 8, spread: 0 }] }))} title={k("addEffect")} aria-label={k("addEffect")} data-testid="canvas-effect-add"><Plus className="h-3 w-3" /></button> : null}>
        {effects.map((e, i) => {
          const shadow = e.type === "DROP_SHADOW" || e.type === "INNER_SHADOW"
          return (
            <div key={i} className="flex flex-col gap-1" data-testid="canvas-effect-row">
              <div className="flex items-center gap-1">
                <Select value={e.type} options={EFFECT_TYPES.map((x) => ({ value: x, label: k(`effect.${x}`) }))} disabled={!canEdit} label={k("effectType")} testId="canvas-effect-type" onChange={(v) => setEffect(i, { type: v })} />
                {canEdit ? <button type="button" className={cn(iconBtn, "h-5 w-5")} onClick={() => setEffect(i, { visible: e.visible === false })} title={t(e.visible === false ? "structure.designCanvas.show" : "structure.designCanvas.hide")} aria-label={t(e.visible === false ? "structure.designCanvas.show" : "structure.designCanvas.hide")}>{e.visible === false ? <EyeOff className="h-3 w-3" /> : <Eye className="h-3 w-3" />}</button> : null}
                {canEdit ? <button type="button" className={cn(iconBtn, "h-5 w-5")} onClick={() => setEffect(i, null)} title={k("remove")} aria-label={k("remove")} data-testid="canvas-effect-remove"><X className="h-3 w-3" /></button> : null}
              </div>
              <div className="grid grid-cols-2 gap-1.5">
                {shadow ? (
                  <>
                    <NumberField label="X" value={e.offset?.x ?? 0} disabled={!canEdit} onCommit={(v) => setEffect(i, { offset: { x: v, y: e.offset?.y ?? 0 } })} testId="canvas-effect-x" />
                    <NumberField label="Y" value={e.offset?.y ?? 0} disabled={!canEdit} onCommit={(v) => setEffect(i, { offset: { x: e.offset?.x ?? 0, y: v } })} testId="canvas-effect-y" />
                  </>
                ) : null}
                <NumberField label={k("blur")} value={e.radius ?? 0} disabled={!canEdit} onCommit={(v) => setEffect(i, { radius: Math.max(0, v) })} testId="canvas-effect-blur" className="[&>span]:w-auto" />
                {shadow ? <NumberField label={k("spread")} value={e.spread ?? 0} disabled={!canEdit} onCommit={(v) => setEffect(i, { spread: v })} testId="canvas-effect-spread" className="[&>span]:w-auto" /> : null}
              </div>
              {shadow ? (
                <div className="flex items-center gap-1">
                  <ColorPicker size="sm" value={hexOf(e.color)} disabled={!canEdit} onChange={(h) => setEffect(i, { color: withAlpha(e.color, h) })} aria-label={k("effectColor")} />
                  <span className="text-meta tabular-nums text-muted-foreground">{(e.color ?? "#000000").toUpperCase()}</span>
                </div>
              ) : null}
            </div>
          )
        })}
      </Section>

      {roundable ? (
        <Section title={k("layer")}>
          <div className="grid grid-cols-2 gap-1.5">
            {<NumberField label="%" value={Math.round((n.opacity ?? 1) * 100)} disabled={!canEdit} onCommit={(v) => patchEach(() => ({ opacity: Math.min(100, Math.max(0, v)) / 100 }))} title={k("opacity")} testId="canvas-field-opacity" />}
          </div>
        </Section>
      ) : null}

      <Section title={k("note")}>
        <textarea ref={noteRef} className="min-h-[44px] w-full resize-y rounded bg-foreground/[0.06] p-1.5 text-meta text-foreground outline-none placeholder:text-muted-foreground focus:ring-1 focus:ring-ring disabled:opacity-50" value={n.gora?.note ?? ""} disabled={!canEdit || multi} placeholder={k("notePlaceholder")} onChange={(e) => { const v = e.target.value; patchEach((x) => { const g = { ...(x.gora ?? {}) }; if (v.trim()) g.note = v; else delete g.note; return { gora: g } }, "note") }} aria-label={k("note")} data-testid="canvas-field-note" />
      </Section>
    </div>
  )
}

const QA_DOT: Record<QaState, string> = { ok: "bg-emerald-500", warn: "bg-amber-500", bad: "bg-red-500", stale: "bg-foreground/30", none: "bg-transparent ring-1 ring-inset ring-foreground/30" }

/** What the right panel shows when nothing is selected: the screen itself (name, size, status and its checks), as Figma shows the page's frame. */
export function BoardPanel({ name, w, h, device, status, dirty, canEdit, qa, brief, section, onRename, onSize, onOpenChecks }: { name: string; /** The section the board stands in, the ones it could, and a new one by its own name. */ section?: { name: string | null; others: readonly string[]; fresh: string | null; onPick?: (name: string | null) => void }; w: number; h: number; device?: string; status?: string; dirty: boolean; canEdit: boolean; qa?: readonly QaLine[]; /** Only the head and the checks: the screen itself is selected and the sections under it are its own. */ brief?: boolean; onRename: (v: string) => void; onSize: (w: number, h: number) => void; /** Opens the «Проверки» tab of the inspector. */ onOpenChecks?: () => void }) {
  const t = useT()
  const k = (s: string, v?: Record<string, string | number>) => t(`structure.designCanvasEditor.${s}`, v)
  const open = qa ? qa.filter((l) => l.state === "bad" || l.state === "warn" || l.state === "stale").length : 0
  return (
    <div className="flex flex-col gap-2.5" data-testid="canvas-board-panel">
      <div className="flex min-w-0 items-baseline gap-1.5">
        <p className="min-w-0 truncate text-caption font-medium text-foreground" title={name}>{name}</p>
        <p className="flex-shrink-0 text-meta text-muted-foreground">{k("boardKind")}</p>
      </div>
      <Section title={k("boardName")}>
        <TextField value={name} disabled={!canEdit} onCommit={(v) => { if (v.trim()) onRename(v.trim()) }} testId="canvas-board-name" />
      </Section>
      {brief ? null : (
        <Section title={k("boardSize")}>
          <div className="grid grid-cols-2 gap-1.5">
            <NumberField label={t("structure.designCanvas.panel.w")} value={w} disabled={!canEdit} onCommit={(v) => onSize(Math.max(1, v), h)} testId="canvas-board-w" />
            <NumberField label={t("structure.designCanvas.panel.h")} value={h} disabled={!canEdit} onCommit={(v) => onSize(w, Math.max(1, v))} testId="canvas-board-h" />
          </div>
          {device ? <p className="text-meta text-muted-foreground">{device}</p> : null}
        </Section>
      )}
      {section && (section.name || section.onPick) ? (
        <Section title={k("section.one")}>
          <TextMenu label={<span className="min-w-0 truncate" data-testid="canvas-board-section">{section.name ?? k("section.none")}</span>} title={k("section.pick")} testId="canvas-board-section-menu" width={220} className="max-w-full text-caption">
            {(close) => (
              <>
                {section.fresh ? <MenuRow label={k("section.fresh", { name: section.fresh })} disabled={!section.onPick} onSelect={() => { close(); section.onPick?.(section.fresh) }} testId="canvas-board-section-new" /> : null}
                {section.others.map((name) => <MenuRow key={name} label={name} current={name === section.name} disabled={!section.onPick} onSelect={() => { close(); section.onPick?.(name) }} />)}
                {section.name ? <><MenuLine /><MenuRow label={k("section.leave")} disabled={!section.onPick} onSelect={() => { close(); section.onPick?.(null) }} testId="canvas-board-section-leave" /></> : null}
              </>
            )}
          </TextMenu>
        </Section>
      ) : null}
      <Section title={k("boardStatus")}>
        <div className="flex min-h-6 min-w-0 items-center gap-2 text-meta">
          <span className={cn("h-1.5 w-1.5 flex-shrink-0 rounded-full", status === "approved" ? "bg-emerald-500" : status === "review" ? "bg-amber-500" : "bg-foreground/30")} aria-hidden />
          <span className="min-w-0 truncate text-foreground" data-testid="canvas-board-status">{status ? t(`structure.designCanvas.status.${status}`) : k("statusNone")}</span>
          {dirty ? <span className="ml-auto flex-shrink-0 text-muted-foreground" data-testid="canvas-board-dirty">{k("boardDirty")}</span> : null}
        </div>
      </Section>
      {qa ? (
        <Section title={k("qa.title")} action={onOpenChecks ? <button type="button" className="flex h-5 flex-shrink-0 items-center gap-0.5 rounded px-1 text-meta text-muted-foreground hover:bg-foreground/[0.08] hover:text-foreground" onClick={onOpenChecks} data-testid="canvas-board-qa-open">{k("qa.open")}<ChevronRight className="h-3 w-3" /></button> : undefined}>
          <div className="flex min-h-6 min-w-0 items-center gap-2 text-meta" data-testid={qaEmpty(qa) ? "canvas-board-qa-none" : "canvas-board-qa"}>
            <span className={cn("h-1.5 w-1.5 flex-shrink-0 rounded-full", qaEmpty(qa) ? "bg-foreground/30" : QA_DOT[qa.some((l) => l.state === "bad") ? "bad" : open ? "warn" : "ok"])} aria-hidden />
            <span className={cn("min-w-0 truncate", qaEmpty(qa) ? "text-muted-foreground" : "text-foreground")}>{qaEmpty(qa) ? k("qa.empty") : open ? k("qa.attention", { count: open }) : k("qa.allOk")}</span>
          </div>
        </Section>
      ) : null}
    </div>
  )
}

/** The «Проверки» tab of the inspector: what the record of checks of the screen says, line by line, and the way to ask for them. */
export function BoardChecks({ name, status, lines, onAsk }: { name: string; status?: string; lines: readonly QaLine[]; onAsk?: () => void }) {
  const t = useT()
  const k = (s: string, v?: Record<string, string | number>) => t(`structure.designCanvasEditor.${s}`, v)
  const none = qaEmpty(lines)
  return (
    <div className="flex flex-col gap-2.5" data-testid="canvas-board-checks">
      <div className="flex min-w-0 items-baseline gap-1.5">
        <p className="min-w-0 truncate text-caption font-medium text-foreground" title={name}>{name}</p>
        <p className="flex-shrink-0 text-meta text-muted-foreground">{status ? t(`structure.designCanvas.status.${status}`) : k("statusNone")}</p>
      </div>
      <Section title={k("qa.title")}>
        {none ? <p className="text-meta text-muted-foreground" data-testid="canvas-board-checks-none">{k("qa.empty")}</p> : (
          <ul className="-mx-1 flex flex-col" data-testid="canvas-board-checks-list">
            {lines.map((l) => (
              <li key={l.id} className="flex h-8 items-center gap-2 rounded-md px-1 text-meta" data-qa={l.id} data-state={l.state}>
                <span className={cn("h-1.5 w-1.5 flex-shrink-0 rounded-full", QA_DOT[l.state])} aria-hidden />
                <span className="min-w-0 flex-1 truncate text-foreground">{k(`qa.${l.id}`)}</span>
                <span className={cn("flex-shrink-0 tabular-nums", l.state === "bad" ? "text-red-600 dark:text-red-400" : l.state === "warn" ? "text-amber-700 dark:text-amber-400" : "text-muted-foreground")}>{l.state === "bad" ? k("qa.errors", { count: l.count ?? 0 }) : l.state === "warn" ? k("qa.warns", { count: l.count ?? 0 }) : k(`qa.${l.state}`)}</span>
              </li>
            ))}
          </ul>
        )}
        <p className="text-meta text-muted-foreground">{k("qa.hint")}</p>
        {onAsk ? <button type="button" className="mt-1 flex h-8 items-center justify-center rounded-lg bg-foreground/[0.08] px-3 text-caption font-medium text-foreground hover:bg-foreground/[0.12]" onClick={onAsk} data-testid="canvas-board-checks-ask">{k("qa.ask")}</button> : null}
      </Section>
    </div>
  )
}
