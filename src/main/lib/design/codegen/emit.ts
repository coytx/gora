/**
 * RNode (the one renderer's tree) to JSX with Tailwind classes. The tree already carries every decision about Figma's layout; this
 * file keeps the structure, spells the CSS as classes (css-tw.ts), and adds what a design does not draw: instances become component
 * calls, bound nodes become data and handlers, text of a component becomes its props. Pure: no files, no browser.
 */
import { CANVAS_FONT, type RNode } from "../../../../shared/design-canvas/render"
import type { CanvasNode } from "../../../../shared/design-canvas/model"
import { classesOf, type TokenHints } from "./css-tw"
import { classAttr, indent, jsxAttrName, jsxText, str } from "./jsx"
import { actionNameOf, parseEndpoint, resourceOf, type ActionUse, type DataUse } from "./bindings"

/** What the emitter asks of the component registry (components.ts implements it). */
export interface ComponentCalls {
  /** The lines of `<Name ... />` for an instance node, or null when the instance cannot be one (it differs from its component beyond text). */
  call(rn: RNode, cn: CanvasNode, env: EmitEnv, scope: EmitScope, depth: number, extra: string[], cursor: boolean): string[] | null
}

export interface EmitEnv {
  /** Variable name to the token class part (`color/surface` to `surface`). */
  tokens: Map<string, string>
  /** Write `data-gora-node` on every element (the acceptance build only). */
  nodeIds: boolean
  warnings: string[]
  fonts: Set<string>
  /** `media/<hash>.<ext>` refs the markup uses. */
  media: Set<string>
  routeOf: (screenKey: string) => string | null
  /** The screen a board is linked to (Figma prototype links name a board). */
  screenOfBoard: (boardId: string) => string | undefined
  components: ComponentCalls | null
  /** Component names used (their import lines). */
  uses: Set<string>
  data: Map<string, DataUse>
  actions: Map<string, ActionUse>
  /** Sample rows and objects the frame shows, by data id (the fixtures file). */
  samples: Map<string, unknown>
  flags: { data: boolean; actions: boolean; go: boolean }
}

export interface RowScope { listId: string; fields: Map<string, string> }
export interface EmitScope {
  /** The resolved nodes of the tree by their `data-id`. */
  byId: Map<string, CanvasNode>
  /** Inside a component body: ids are derived from the `gid` prop. */
  inComponent: boolean
  /** TEXT node id to the prop that holds its text (component bodies). */
  slots?: Map<string, string>
  row?: RowScope
}

export interface EmitOptions {
  /** A screen view's root: fluid width up to the frame width. */
  fluidRoot?: boolean
  /** A component variant's root: only its own look; the use passes the placement in `className`. */
  compRoot?: boolean
  extraAttrs?: string[]
  /** The TEXT node a `data-text` box belongs to. */
  textOf?: CanvasNode
  family?: string
}

const SVG_TAGS = new Set(["svg", "g", "path", "defs", "linearGradient", "radialGradient", "stop"])
const dataAttr = (k: string): boolean => k.startsWith("data-")

export const isElement = (c: RNode | string): c is RNode => typeof c !== "string"

/** The plain text of a `data-text` box when it is one run (the one case a text becomes a prop or a field). */
export function plainTextOf(rn: RNode): string | null {
  const kids = rn.children ?? []
  return kids.every((k) => typeof k === "string") ? (kids as string[]).join("") : null
}
/** The TEXT box inside a TEXT node's RNode (its only child). */
export const textBoxOf = (rn: RNode): RNode | undefined => (rn.children ?? []).find((c): c is RNode => isElement(c) && c.attrs?.["data-text"] === "1")

function solidHint(cn: CanvasNode | undefined, env: EmitEnv, text: boolean): string | undefined {
  if (!cn) return undefined
  const paints = (cn.fills ?? []).filter((p) => p.visible !== false)
  const p = paints[0]
  if (paints.length !== 1 || !p || p.type !== "SOLID" || (p.opacity ?? 1) !== 1 || typeof p.color !== "string" || !p.color.startsWith("$")) return undefined
  void text
  return env.tokens.get(p.color.slice(1))
}

const MEDIA_URL = /url\("gora:(media\/[^"]+)"\)/g

function styleOf(rn: RNode, env: EmitEnv, o: EmitOptions): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v0] of Object.entries(rn.style ?? {})) {
    let v = v0
    if (k === "font-family") {
      if (v.trim() === CANVAS_FONT && !o.family && !o.textOf) continue
      const fam = o.family ?? o.textOf?.style?.fontFamily
      if (v.trim() === CANVAS_FONT && fam && fam !== "PT Sans") { env.fonts.add(fam); v = `'${fam.replace(/'/g, "")}','PT Sans',sans-serif` }
      // a family the renderer wrote itself (a loaded brand font): the app has to load it too
      const named = /^'([^']+)',/.exec(v)?.[1]
      if (named && named !== "Geist" && named !== "PT Sans") env.fonts.add(named)
    }
    if (v.includes("gora:media/")) v = v.replace(MEDIA_URL, (_m, ref: string) => { env.media.add(ref); return `url("/${ref}")` })
    out[k] = v
  }
  return out
}

/** The route a navigation goes to, from the node's Gora link or its Figma prototype link. */
function goOf(cn: CanvasNode | undefined, env: EmitEnv): string | null {
  if (!cn) return null
  let key = cn.gora?.go
  if (!key) {
    const unlinked: string[] = []
    for (const it of cn.interactions ?? []) {
      if (it.trigger?.type !== "ON_CLICK") continue
      for (const x of it.actions ?? []) {
        const a = x as { type?: string; navigation?: string; destinationId?: unknown }
        if (a.type !== "NODE" || a.navigation !== "NAVIGATE" || typeof a.destinationId !== "string") continue
        const to = env.screenOfBoard(a.destinationId)
        if (to) { key = to; break }
        unlinked.push(a.destinationId)
      }
      if (key) break
    }
    if (!key && unlinked.length) env.warnings.push(`${cn.id}: a prototype link to a board that is not linked to a screen is not generated`)
  }
  if (!key) return null
  const route = env.routeOf(key)
  if (!route) env.warnings.push(`${cn.id}: go ${key} has no route`)
  return route
}

/** The handlers a node's Gora link, prototype link or bound request add (never inside a component body: the use adds them). */
function behaviorOf(cn: CanvasNode | undefined, env: EmitEnv): { extra: string[]; cursor: boolean; endpoint: ReturnType<typeof parseEndpoint> } {
  const endpoint = parseEndpoint(cn?.gora?.bind)
  const extra: string[] = []
  const named = typeof cn?.gora?.data?.call === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(cn.gora.data.call) ? cn.gora.data.call : null
  const action = endpoint && endpoint.method !== "GET" ? (named ?? actionNameOf(endpoint)) : null
  const route = goOf(cn, env)
  if (action && endpoint) {
    env.actions.set(action, { name: action, endpoint })
    env.flags.actions = true
    extra.push(`onClick={() => actions?.${action}?.()}`)
  } else if (route) {
    env.flags.go = true
    extra.push(`onClick={() => go?.(${str(route)})}`)
  }
  if (extra.length) extra.push(`role="button"`, "tabIndex={0}")
  return { extra, cursor: extra.length > 0, endpoint }
}

function gidAttr(id: string | undefined, env: EmitEnv, scope: EmitScope, o: EmitOptions): string | null {
  if (!env.nodeIds || id === undefined) return null
  if (!scope.inComponent) return `data-gora-node=${str(id)}`
  return o.compRoot ? "data-gora-node={gid}" : `data-gora-node={gp(${str(id)})}`
}

function svgAttrs(rn: RNode): string[] {
  return Object.entries(rn.attrs ?? {}).filter(([k]) => !dataAttr(k)).map(([k, v]) => `${jsxAttrName(k)}=${/["\\]/.test(v) ? `{${str(v)}}` : `"${v}"`}`)
}

/** The lines of one element and everything under it. */
export function emitNode(rn: RNode | string, env: EmitEnv, scope: EmitScope, depth: number, o: EmitOptions = {}): string[] {
  if (typeof rn === "string") return [`${indent(depth)}${jsxText(rn)}`]
  const id = rn.attrs?.["data-id"]
  const cn = id !== undefined ? scope.byId.get(id) : undefined
  const pad = indent(depth)

  const beh = scope.inComponent ? { extra: [] as string[], cursor: false, endpoint: null } : behaviorOf(cn, env)
  const extra: string[] = [...(o.extraAttrs ?? []), ...beh.extra]

  // an instance of a component: a call with props, when it is the same as the component
  if (cn && cn.type === "INSTANCE" && id !== undefined && !id.startsWith("I") && env.components && !o.fluidRoot && !o.compRoot) {
    const call = env.components.call(rn, cn, env, scope, depth, extra, beh.cursor)
    if (call) return call
  }

  const style = styleOf(rn, env, o)
  let family = o.family
  if (cn?.type === "TEXT") family = cn.style?.fontFamily

  // the root of a screen view is fluid up to the frame's width; the root of a component variant carries no placement
  let rootClasses = ""
  if (o.fluidRoot) {
    const w = /^([0-9.]+)px$/.exec(style.width ?? "")
    if (w) { delete style.width; rootClasses += `w-full max-w-[${w[1]}px] mx-auto ` }
    const h = /^([0-9.]+)px$/.exec(style.height ?? "")
    if (h) { delete style.height; rootClasses += `min-h-[${h[1]}px] ` }
  }
  const textBox = rn.attrs?.["data-text"] === "1"
  const hints: TokenHints = { bg: solidHint(cn, env, false), text: textBox ? solidHint(o.textOf, env, true) : undefined }
  const placementSkip = o.compRoot ? new Set<string>(PLACEMENT_FOR_ROOT) : null
  let cls = (rootClasses + classesOf(style, hints, (p) => !!placementSkip && placementSkip.has(p))).trim()
  if (beh.cursor) cls = `${cls} cursor-pointer`.trim()

  // a list: the first child is the row, the others are the samples of it
  let childLines: string[] | null = null
  if (beh.endpoint && beh.endpoint.method === "GET" && cn && typeof cn.gora?.data?.list === "string") childLines = emitList(rn, cn, beh.endpoint, env, scope, depth)

  const gid = gidAttr(id, env, scope, o)
  const attrs: string[] = []
  if (SVG_TAGS.has(rn.tag)) attrs.push(...svgAttrs(rn))
  if (rn.tag === "img") attrs.push(...svgAttrs(rn), `alt=""`)
  if (o.compRoot) attrs.push(`className={cx(${str(cls)}, className)}`, "onClick={onClick}", "{...(onClick ? { role: \"button\", tabIndex: 0 } : {})}")
  else if (cls) attrs.push(classAttr(cls))
  if (gid) attrs.push(gid)
  attrs.push(...extra)
  const open = `${rn.tag}${attrs.length ? ` ${attrs.join(" ")}` : ""}`

  if (rn.html !== undefined) return [`${pad}<${open} dangerouslySetInnerHTML={{ __html: ${str(rn.html)} }} />`]
  if (childLines) return [`${pad}<${open}>`, ...childLines, `${pad}</${rn.tag}>`]

  // the text box of a TEXT node: a prop, a field, or the literal
  if (textBox) {
    const tid = o.textOf?.id
    const slot = tid !== undefined ? scope.slots?.get(tid) : undefined
    const field = tid !== undefined ? scope.row?.fields.get(tid) : undefined
    const object = !scope.inComponent && !scope.row && o.textOf ? objectRead(o.textOf, env, plainTextOf(rn)) : null
    if (slot) return [`${pad}<${open}>{${slot}}</${rn.tag}>`]
    if (field) { env.flags.data = true; return [`${pad}<${open}>{row.${field}}</${rn.tag}>`] }
    if (object) { env.flags.data = true; return [`${pad}<${open}>{${object}}</${rn.tag}>`] }
  }

  const kids = rn.children ?? []
  if (kids.length === 0) return [`${pad}<${open} />`]
  if (kids.every((k) => typeof k === "string")) return [`${pad}<${open}>${(kids as string[]).map(jsxText).join("")}</${rn.tag}>`]
  const inner: string[] = []
  for (const k of kids) {
    inner.push(...emitNode(k, env, scope, depth + 1, textChildOpts(rn, cn, family, o)))
  }
  return [`${pad}<${open}>`, ...inner, `${pad}</${rn.tag}>`]
}

/** What a child needs from its parent: the TEXT node of a text box, the font family of the runs. */
function textChildOpts(rn: RNode, cn: CanvasNode | undefined, family: string | undefined, o: EmitOptions): EmitOptions {
  void rn
  return { textOf: cn?.type === "TEXT" ? cn : o.textOf, family }
}

const PLACEMENT_FOR_ROOT = ["position", "left", "right", "top", "bottom", "width", "height", "min-width", "max-width", "min-height", "max-height", "flex", "align-self", "justify-self", "grid-column", "grid-row", "transform", "transform-origin", "opacity", "mix-blend-mode"]

/** `data?.profile?.name` for a text bound to one field of a single object. */
function objectRead(cn: CanvasNode, env: EmitEnv, text: string | null): string | null {
  const ep = parseEndpoint(cn.gora?.bind)
  const read = cn.gora?.data?.read
  if (!ep || ep.method !== "GET" || typeof read !== "string" || !/^[A-Za-z_][A-Za-z0-9_.]*$/.test(read)) return null
  const rawId = cn.gora?.data?.id
  const okId = typeof rawId === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(rawId)
  if (typeof rawId === "string" && !okId) env.warnings.push(`gora.data.id ${JSON.stringify(rawId)} on ${cn.id} is not an identifier: using the resource name`)
  const id = okId ? (rawId as string) : resourceOf(ep)
  const use = env.data.get(id) ?? { id, endpoint: ep, kind: "object" as const, fields: new Set<string>() }
  const first = read.split(".")[0]!
  use.fields.add(first)
  env.data.set(id, use)
  const sample = (env.samples.get(id) as Record<string, string> | undefined) ?? {}
  sample[first] = text ?? ""
  env.samples.set(id, sample)
  return `data?.${id}?.${read.split(".").join("?.")}`
}

/** Fields of a row template: the nodes of the template that name a field. */
function collectFields(rn: RNode, scope: EmitScope, out: Map<string, string>): void {
  const id = rn.attrs?.["data-id"]
  const cn = id !== undefined ? scope.byId.get(id) : undefined
  if (cn?.type === "TEXT" && typeof cn.gora?.data?.read === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(cn.gora.data.read)) out.set(cn.id, cn.gora.data.read)
  for (const k of rn.children ?? []) if (isElement(k)) collectFields(k, scope, out)
}
/** Text of the node at the same place of a sibling row. */
function sampleOf(template: RNode, sibling: RNode, scope: EmitScope, fields: Map<string, string>, row: Record<string, string>): void {
  const id = template.attrs?.["data-id"]
  const field = id !== undefined ? fields.get(id) : undefined
  if (field) { const box = textBoxOf(sibling); row[field] = (box && plainTextOf(box)) ?? "" }
  const a = (template.children ?? []).filter(isElement), b = (sibling.children ?? []).filter(isElement)
  for (let i = 0; i < a.length && i < b.length; i++) sampleOf(a[i]!, b[i]!, scope, fields, row)
}

function emitList(rn: RNode, cn: CanvasNode, endpoint: NonNullable<ReturnType<typeof parseEndpoint>>, env: EmitEnv, scope: EmitScope, depth: number): string[] {
  const listId = String(cn.gora!.data!.list)
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(listId)) { env.warnings.push(`${cn.id}: the list id ${JSON.stringify(listId)} is not a name`); return [] }
  const kids = (rn.children ?? []).filter(isElement)
  const [template, ...rest] = kids
  if (!template) { env.warnings.push(`${cn.id}: a list without a row template`); return [] }
  const fields = new Map<string, string>()
  collectFields(template, scope, fields)
  const rows: Array<Record<string, string>> = []
  for (const s of [template, ...rest]) { const row: Record<string, string> = {}; sampleOf(template, s, scope, fields, row); rows.push(row) }
  const use: DataUse = env.data.get(listId) ?? { id: listId, endpoint, kind: "list", fields: new Set() }
  for (const f of fields.values()) use.fields.add(f)
  env.data.set(listId, use)
  env.samples.set(listId, rows)
  env.flags.data = true
  const pad = indent(depth + 1)
  const rowScope: EmitScope = { ...scope, row: { listId, fields } }
  const inner = emitNode(template, env, rowScope, depth + 3, { extraAttrs: ["key={i}"] })
  return [`${pad}{(data?.${listId} ?? []).map((row, i) => (`, ...inner, `${pad}))}`]
}

