/**
 * The Gora kit: ready components an agent places as instances instead of drawing primitives (spec-model.md 8, "gora:kit"), so every
 * screen speaks one visual language and a screen is 10 lines, not 60. Colours are tokens (`$bg $fg $muted $surface $border $accent
 * $accentFg $danger`), so light and dark follow for free; sizes are for a phone (touch targets are 44 and up where a finger lands).
 *
 * Two kinds:
 *  - components (Button, Input, Chip, ListRow, Badge, Divider, Avatar, Icon): a COMPONENT in the document (page "Компоненты Gora", board
 *    `kit:<Name>`), placed as an INSTANCE with props as overrides: `comp Button label="Войти" w=fill`. They are written into the document
 *    the first time an instance uses them (`ensureKit`);
 *  - macros (Card, Section, AppBar, TabBar): frames with children, so the scene text keeps its own children under them. They expand into
 *    plain nodes, because an instance cannot hold other nodes.
 * A variant is its own component (`kit:Button-secondary`): this renderer resolves one component per instance.
 * Pure TypeScript.
 */
import { CANVAS_ICON_NAMES } from "../canvas-icons"
import { expandScene, type CompHook, type ExpandCtx } from "../compact"
import { MACROS, MACRO_NAMES, makeArgs } from "./macros"
import type { Board, CanvasDocument, CanvasNode, FieldName, PageInfo } from "../model"

// i18n-ignore: agent-facing text and Russian kit defaults, not interface text
export const KIT_PAGE: PageInfo = { id: "kit", name: "Компоненты Gora", dir: "kit" }

type Fields = Record<string, unknown>
interface Prop {
  /** The id of the child of the component the prop is shown in. */
  child: string
  /** Overrides of that child for a value. */
  set: (v: string) => Fields
  /** The value back from the overrides (null: this prop is not set). */
  get: (o: Fields) => string | null
  /** The child is hidden in the component: a value shows it. */
  show?: boolean
}
interface KitEntry {
  id: string
  name: string
  /** `kind=secondary` / the flag `on`: how a variant is chosen. */
  variant?: { key: string; value: string; flag?: boolean }
  scene: string
  props: Record<string, Prop>
  /** `gora` of the instance (an instance does not inherit it from the component). */
  gora?: Record<string, unknown>
  /** The instance fills the width of its parent unless `w=` says otherwise. */
  wide?: boolean
}

const text = (child: string, show = false): Prop => ({ child, set: (v) => ({ characters: v, ...(show ? { visible: true } : {}) }), get: (o) => (typeof o.characters === "string" ? o.characters : null), show })
const textColor = (child: string, color: string): Prop => ({ child, set: (v) => ({ characters: v, fills: [{ type: "SOLID", color }] }), get: (o) => (typeof o.characters === "string" && JSON.stringify(o.fills) === JSON.stringify([{ type: "SOLID", color }]) ? o.characters : null) })

const BUTTON = (id: string, variant: string | null, fill: string, stroke: string, color: string): KitEntry => ({
  id, name: "Button", ...(variant ? { variant: { key: "kind", value: variant } } : {}),
  // i18n-ignore: agent-facing text and Russian kit defaults, not interface text
  scene: `component #${id} n=${id.slice(4)} row jc=center ai=center gap=8 pad=0,20 w=hug h=48 r=12 fill=${fill}${stroke ? ` stroke=${stroke}` : ""}\n  text #${id}.label n=label "Кнопка" font="PT Sans"/700/16 c=${color}`,
  props: { label: text(`${id}.label`) }, gora: { role: "button" },
})
const ENTRIES: KitEntry[] = [
  BUTTON("kit:Button", null, "$accent", "", "$accentFg"),
  BUTTON("kit:Button-secondary", "secondary", "$surface", "$border/1/in", "$fg"),
  BUTTON("kit:Button-ghost", "ghost", "none", "", "$accent"),
  BUTTON("kit:Button-danger", "danger", "$danger", "", "$accentFg"),
  {
    id: "kit:Input", name: "Input", wide: true, gora: { role: "input" },
    // i18n-ignore: agent-facing text and Russian kit defaults, not interface text
    scene: `component #kit:Input n=Input col gap=6 w=358 h=hug
  text #kit:Input.label n=label "Поле" font="PT Sans"/400/14 c=$muted
  row #kit:Input.field n=field ai=center pad=0,16 w=fill h=48 r=12 fill=$bg stroke=$border/1/in
    text #kit:Input.value n=value "Введите" font="PT Sans"/400/16 c=$muted
  text #kit:Input.hint n=hint hide "Подсказка" font="PT Sans"/400/13 c=$danger`,
    props: {
      label: text("kit:Input.label"),
      value: textColor("kit:Input.value", "$fg"),
      placeholder: { child: "kit:Input.value", set: (v) => ({ characters: v }), get: (o) => (typeof o.characters === "string" && o.fills === undefined ? o.characters : null) },
      error: { child: "kit:Input.hint", show: true, set: (v) => ({ characters: v, visible: true }), get: (o) => (o.visible === true && typeof o.characters === "string" ? o.characters : null) },
    },
  },
  {
    id: "kit:Chip", name: "Chip", gora: { role: "chip" },
    // i18n-ignore: agent-facing text and Russian kit defaults, not interface text
    scene: `component #kit:Chip n=Chip row jc=center ai=center pad=0,14 w=hug h=36 r=18 fill=$surface stroke=$border/1/in\n  text #kit:Chip.label n=label "Метка" font="PT Sans"/400/14 c=$fg`,
    props: { label: text("kit:Chip.label") },
  },
  {
    id: "kit:Chip-on", name: "Chip", variant: { key: "on", value: "on", flag: true }, gora: { role: "chip" },
    // i18n-ignore: agent-facing text and Russian kit defaults, not interface text
    scene: `component #kit:Chip-on n=Chip-on row jc=center ai=center pad=0,14 w=hug h=36 r=18 fill=$accent\n  text #kit:Chip-on.label n=label "Метка" font="PT Sans"/700/14 c=$accentFg`,
    props: { label: text("kit:Chip-on.label") },
  },
  {
    id: "kit:ListRow", name: "ListRow", wide: true, gora: { role: "link" },
    // i18n-ignore: agent-facing text and Russian kit defaults, not interface text
    scene: `component #kit:ListRow n=ListRow row ai=center gap=12 pad=12,16 w=358 h=hug minh=64 r=16 fill=$bg stroke=$border/1/in
  col #kit:ListRow.text n=text gap=2 w=fill h=hug
    text #kit:ListRow.title n=title "Заголовок" font="PT Sans"/700/16 c=$fg
    text #kit:ListRow.sub n=sub hide "Подпись" font="PT Sans"/400/14 c=$muted
  text #kit:ListRow.meta n=meta hide "Справа" font="PT Sans"/700/16 c=$fg
  frame #kit:ListRow.chev n=chevron 20x20 icon=chevron-right stroke=$muted`,
    props: { title: text("kit:ListRow.title"), sub: text("kit:ListRow.sub", true), meta: text("kit:ListRow.meta", true) },
  },
  {
    id: "kit:Badge", name: "Badge",
    scene: `component #kit:Badge n=Badge row jc=center ai=center pad=0,8 w=hug h=20 r=10 fill=$accent\n  text #kit:Badge.label n=label "1" font="PT Sans"/700/12 c=$accentFg`,
    props: { label: text("kit:Badge.label") },
  },
  { id: "kit:Divider", name: "Divider", wide: true, scene: `component #kit:Divider n=Divider 358x1 fill=$border`, props: {} },
  {
    id: "kit:Avatar", name: "Avatar",
    // i18n-ignore: agent-facing text and Russian kit defaults, not interface text
    scene: `component #kit:Avatar n=Avatar row jc=center ai=center 40x40 r=20 fill=$accent\n  text #kit:Avatar.label n=label "А" font="PT Sans"/700/16 c=$accentFg`,
    props: { label: text("kit:Avatar.label"), text: text("kit:Avatar.label") },
  },
  { id: "kit:Icon", name: "Icon", scene: `component #kit:Icon n=Icon 24x24 icon=star stroke=$fg`, props: {} },
]

export const KIT_COMPONENT_NAMES: readonly string[] = [...new Set(ENTRIES.map((e) => e.name))]
export const KIT_MACRO_NAMES: readonly string[] = MACRO_NAMES
const byId = new Map(ENTRIES.map((e) => [e.id, e] as const))
export const isKitId = (id: string | undefined): boolean => !!id && byId.has(id)

// ---- the hook for `comp <Name> ...` ----
export interface CompLookup {
  /** A component of the document by name or id (COMPONENT / COMPONENT_SET), and its children (name -> id) for props. */
  find(nameOrId: string): { id: string; name: string; kids: Map<string, { id: string; type: string }> } | null
}

export function makeCompHook(lookup: CompLookup): CompHook {
  return (name, kvs, flags, parent) => {
    const lname = name.toLowerCase()
    const macro = MACROS[lname]
    if (macro) {
      const out = macro.build(makeArgs(kvs, flags, parent ?? null))
      return "error" in out ? { kind: "error", message: `${name}: ${out.error}`, ...(out.hint ? { hint: out.hint } : {}) } : { kind: "macro", scene: out.scene, drop: [...macro.reads] }
    }
    const kv = new Map(kvs.map(([k, v]) => [k.toLowerCase(), v] as const))
    const kit = ENTRIES.filter((e) => e.name.toLowerCase() === lname)
    if (kit.length) {
      // the variant: `kind=` value, or a flag
      const wantedKind = kv.get("kind")?.toLowerCase()
      let entry = kit.find((e) => !e.variant) ?? kit[0]!
      const hit = kit.find((e) => e.variant && ((e.variant.flag && flags.has(e.variant.key)) || (!e.variant.flag && wantedKind === e.variant.value)))
      if (wantedKind && !hit && kit.some((e) => e.variant && !e.variant.flag)) return { kind: "error", message: `${name}: kind=${wantedKind} does not exist`, hint: `kinds: ${kit.filter((e) => e.variant && !e.variant.flag).map((e) => e.variant!.value).join(", ")} (or none for the default)` }
      if (hit) entry = hit
      const overrides: Record<string, Record<string, unknown>> = {}
      const rest: Array<[string, string]> = []
      const own: Fields = {}
      const sizeKeys = new Set<string>()
      for (const [k, v] of kvs) {
        const kl = k.toLowerCase()
        if (kl === "kind") continue
        if (kl === "_") continue // the positional text: an Icon has none
        // aliases: a button's `text`/`title` is its label
        const alias = entry.name === "Button" && (kl === "text" || kl === "title") ? "label" : kl
        const prop = entry.props[alias]
        if (prop) { overrides[prop.child] = { ...(overrides[prop.child] ?? {}), ...prop.set(v) }; continue }
        if (entry.name === "Icon" && kl === "c") { own.strokes = [{ type: "SOLID", color: v.startsWith("$") ? v : v }]; continue }
        if (entry.name === "Icon" && kl === "size") { own.w = Number(v); own.h = Number(v); sizeKeys.add("size"); continue }
        if (kl === "w" || kl === "h") sizeKeys.add(kl)
        rest.push([k, v])
      }
      // an Input with an error draws its field in the danger colour
      if (overrides["kit:Input.hint"]) overrides["kit:Input.field"] = { strokes: [{ type: "SOLID", color: "$danger" }] }
      if (entry.name === "Icon" && !kv.has("icon")) return { kind: "error", message: "Icon needs icon=<name>", hint: `icons: ${CANVAS_ICON_NAMES.join(" ")}` }
      if (entry.gora) own.gora = { ...entry.gora }
      if (entry.wide && !sizeKeys.has("w") && !flags.has("grow")) own.layoutSizingHorizontal = "FILL"
      return { kind: "instance", componentId: entry.id, overrides, rest, own: own as Partial<Record<FieldName, unknown>> }
    }
    const user = lookup.find(name)
    if (!user) return null
    // a component of the document: a prop named like a child text sets that text
    const overrides: Record<string, Record<string, unknown>> = {}
    const rest: Array<[string, string]> = []
    for (const [k, v] of kvs) {
      const child = user.kids.get(k.toLowerCase())
      if (child && child.type === "TEXT") overrides[child.id] = { ...(overrides[child.id] ?? {}), characters: v }
      else rest.push([k, v])
    }
    return { kind: "instance", componentId: user.id, overrides, rest }
  }
}

/** The inverse for printing: an instance as `comp <Name> prop=value ...`, or null when its overrides are not props. */
export function makeCompPrint(lookup: { nameOf(componentId: string): string | null; childName(componentId: string, childId: string): string | null }): (n: CanvasNode) => { name: string; kvs: Array<[string, string]>; flags?: string[] } | null {
  return (n) => {
    const id = n.componentId
    if (!id) return null
    const entry = byId.get(id)
    const kvs: Array<[string, string]> = []
    const ov = n.overrides ?? {}
    if (entry) {
      const flags: string[] = []
      if (entry.variant?.flag) flags.push(entry.variant.key)
      else if (entry.variant) kvs.push([entry.variant.key, entry.variant.value])
      for (const [pname, prop] of Object.entries(entry.props)) {
        if (pname === "text") continue
        const o = ov[prop.child]
        const v = o ? prop.get(o) : null
        if (v !== null) kvs.push([pname, v])
      }
      return { name: entry.name, kvs, ...(flags.length ? { flags } : {}) }
    }
    const name = lookup.nameOf(id)
    if (!name) return null
    for (const [childId, fields] of Object.entries(ov)) {
      const cn = lookup.childName(id, childId)
      if (cn && typeof fields.characters === "string") kvs.push([cn.toLowerCase(), fields.characters])
    }
    return { name, kvs }
  }
}

/** The ids of kit components the nodes use that the document does not have yet. */
export function kitIdsUsed(nodes: readonly CanvasNode[]): string[] {
  const out = new Set<string>()
  for (const n of nodes) if (n.type === "INSTANCE" && n.componentId && byId.has(n.componentId)) out.add(n.componentId)
  return [...out]
}

/** Write the kit components that are missing into the document (page `kit`, one board each). Returns the board ids added. */
export function ensureKit(doc: CanvasDocument, ids: readonly string[]): string[] {
  const have = new Set<string>()
  for (const b of doc.boards) for (const n of b.nodes) have.add(n.id)
  const added: string[] = []
  for (const id of ids) {
    const entry = byId.get(id)
    if (!entry || have.has(id)) continue
    const ctx: ExpandCtx = { newId: (p) => `${id}.${p}`, claimId: (x) => x }
    const r = expandScene(entry.scene, ctx)
    if (r.errors.length || !r.nodes.length) throw new Error(`kit component ${id} does not expand: ${r.errors[0]?.message ?? "empty"}`)
    const nodes = r.nodes.map((n) => (n.id === id ? ({ ...n, clipsContent: false } as CanvasNode) : n))
    if (!doc.index.pages.some((p) => p.id === KIT_PAGE.id)) doc.index.pages.push({ ...KIT_PAGE })
    const y = doc.boards.filter((b) => b.header.page === KIT_PAGE.id).reduce((m, b) => Math.max(m, b.header.y + (b.nodes[0]?.h ?? 100) + 60), 0)
    const board: Board = { header: { id, name: `Kit/${entry.name}${entry.variant ? ` (${entry.variant.value})` : ""}`, page: KIT_PAGE.id, x: 0, y }, nodes }
    doc.boards.push(board)
    doc.components[id] = { name: entry.name, description: "Gora kit" }
    for (const n of nodes) have.add(n.id)
    added.push(id)
  }
  return added
}

/** The one-line list of the kit for the tool's error hints; the full catalog is `canvas get format:kit` (kit/catalog.ts). */
export const KIT_HELP = `${MACRO_NAMES.join(" ")} Icon (comp <Name> "text" key=value ...; get format:kit lists the keys and states)`

/** The keys of the call of a kit macro (for `set`: `label=..` on an element of the kit changes its call, not a field), or null when `name` is no macro. */
export function kitPropKeys(name: string): readonly string[] | null {
  const m = MACROS[name.toLowerCase()]
  return m ? [...m.reads, "text", "label", "title"] : null
}
export { kitCatalog, KIT_USAGE } from "./catalog"
export { addKitShowcase, kitShowcaseBoards, KIT_SHOWCASE } from "./showcase"
