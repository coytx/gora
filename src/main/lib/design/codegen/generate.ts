/**
 * The deterministic code generator (spec-chain section 3.4): a design document with boards linked to screens in, the files of a
 * React + Tailwind app out. Pure: same document, same options, same bytes. Nothing here reads or writes the disk (write.ts does).
 *
 *   src/styles/tokens.css            Tailwind v4 `@theme` from the colour variables (+ `[data-theme="dark"]`)
 *   src/components/<Name>.tsx        one per COMPONENT_SET: typed variant props, text props
 *   src/screens/<app>/<slug>/Screen.view.tsx   markup of the screen's frames, one view per frame (390 / 1200), switched by breakpoint
 *   src/screens/<app>/<slug>/Screen.tsx        the container (hooks, navigation): written once, then owned by agents and people
 *   src/screens/<app>/<slug>/Screen.fixtures.ts  sample data the frames show (the acceptance render uses it)
 *   src/api/<resource>.ts            TanStack Query hooks of the endpoints the screens bind to
 */
import { sha256Hex } from "../../../../shared/design"
import { serializeBoard } from "../../../../shared/design-canvas/format"
import type { Board, CanvasDocument } from "../../../../shared/design-canvas/model"
import { flattenResolved, renderBoard, resolveBoard, type RNode } from "../../../../shared/design-canvas/render"
import { ComponentRegistry } from "./components"
import { apiFile, flattenBinds, API_CLIENT, hookNameOf, resourceOf, rowTypeOf, type ActionUse, type DataUse } from "./bindings"
import { emitNode, type EmitEnv } from "./emit"
import { camel, kebab, pascal } from "./jsx"
import { buildTokens } from "./tokens"

export const GENERATOR_VERSION = "gora-codegen/1"
export type CodegenTarget = "next" | "vite"

export interface CodegenOptions {
  target?: CodegenTarget
  /** `data-gora-node` on every element (the acceptance build). */
  nodeIds?: boolean
  theme?: "light" | "dark"
  /** The bytes of a `media/...` ref of the document; null when the file is missing (a placeholder is drawn). */
  media?: (src: string) => { bytes: Uint8Array; ext: string } | null
  /** The project's downloaded fonts (`projectFonts`): `@font-face` rules with data: URLs and their families. The ones used go into the app. */
  fonts?: { css: string; families: readonly string[] }
  /** The route of a screen key; default: from the key (`screen:web/orders.list` is `/orders/list`). */
  routeOf?: (screenKey: string) => string | null
  /** Endpoints (`POST /api/orders`) the server plan has not built yet: their hooks carry `TODO(server)`. */
  plannedEndpoints?: readonly string[]
  /** Only these screens (keys); default every screen the boards are linked to. */
  only?: readonly string[]
  /** Boards that are not linked to a screen become screens of their own `screen:web/<slug>`. */
  includeFree?: boolean
  /** Set `merge` to ask for one responsive view instead of one view per frame (not implemented: reported, two views are written). */
  responsive?: "views" | "merge"
}

export type FileKind = "tokens" | "component" | "view" | "container" | "fixtures" | "api" | "support" | "media" | "manifest"
export interface GeneratedFile {
  path: string
  content: string | Uint8Array
  kind: FileKind
  /** `generated` is rewritten on every run; `agent` is written once and then left alone. */
  owner: "generated" | "agent"
  screen?: string
}
export interface GeneratedView { board: string; dev: string; exportName: string; width: number; height: number; hash: string }
export interface GeneratedScreen {
  key: string
  base: string
  dir: string
  route: string
  views: GeneratedView[]
  viewPath: string
  containerPath: string
  fixturesPath: string
  bindings: string[]
  /** `${hash}` of every frame together: changes when any frame does. */
  hash: string
}
export interface CodegenManifest {
  generator: string
  target: CodegenTarget
  screens: GeneratedScreen[]
  files: Array<{ path: string; sha256: string; kind: FileKind; owner: GeneratedFile["owner"]; screen?: string }>
  fonts: string[]
  warnings: string[]
}
export interface GenerateResult { files: GeneratedFile[]; screens: GeneratedScreen[]; manifest: CodegenManifest; warnings: string[] }

export const MANIFEST_PATH = ".gora/design/codegen/manifest.json"

const DEV_NAME = (dev: string): string => (dev.startsWith("m") ? "Mobile" : dev.startsWith("t") ? "Tablet" : "Web")
const devOf = (b: Board): string => b.header.dev ?? ((b.nodes[0]?.w ?? 0) <= 500 ? `m${Math.round(b.nodes[0]?.w ?? 390)}` : `web${Math.round(b.nodes[0]?.w ?? 1200)}`)
const devRank = (dev: string): number => (dev.startsWith("m") ? 0 : dev.startsWith("t") ? 1 : 2)
export const frameHash = (board: Board): string => sha256Hex(serializeBoard(board)).slice(0, 16)

/** `screen:web/orders.list` to `{ app: "web", slug: "orders.list" }`. */
export function splitScreenKey(key: string): { app: string; slug: string } {
  const m = /^screen:([^/]+)\/(.+)$/.exec(key)
  return m ? { app: m[1]!, slug: m[2]! } : { app: "web", slug: key.replace(/^screen:/, "") }
}
export function defaultRoute(key: string): string {
  const { slug } = splitScreenKey(key)
  return slug === "home" || slug === "index" ? "/" : `/${slug.split(".").map(kebab).join("/")}`
}

/** Variable names the boards reference (`$color/surface` as `color/surface`). */
function usedTokens(doc: Pick<CanvasDocument, "boards">): Set<string> {
  const out = new Set<string>()
  const scan = (v: unknown) => { if (typeof v === "string" && v.startsWith("$")) out.add(v.slice(1)) }
  for (const b of doc.boards) for (const n of b.nodes) {
    for (const p of [...(n.fills ?? []), ...(n.strokes ?? [])]) { scan(p.color); for (const s of p.gradientStops ?? []) scan(s.color) }
    for (const e of n.effects ?? []) scan(e.color)
  }
  return out
}

/** The screens of a document: boards grouped by the screen they are linked to, frames of one screen ordered phone first. */
export function screensOf(doc: Pick<CanvasDocument, "boards">, options: Pick<CodegenOptions, "only" | "includeFree"> = {}): Array<{ key: string; boards: Board[] }> {
  const groups = new Map<string, Board[]>()
  for (const b of doc.boards) {
    const t = b.nodes[0]?.type
    if (!b.nodes[0] || t === "COMPONENT_SET" || t === "COMPONENT") continue
    let key = b.header.screen
    if (!key) { if (!options.includeFree) continue; key = `screen:web/${kebab(b.header.name)}` }
    const list = groups.get(key)
    if (list) list.push(b)
    else groups.set(key, [b])
  }
  return [...groups.entries()]
    .filter(([key]) => !options.only?.length || options.only.includes(key))
    .map(([key, boards]) => ({ key, boards: boards.sort((a, b) => devRank(devOf(a)) - devRank(devOf(b)) || a.header.id.localeCompare(b.header.id)) }))
    .sort((a, b) => a.key.localeCompare(b.key))
}

const sha = (c: string | Uint8Array): string => sha256Hex(typeof c === "string" ? c : Buffer.from(c).toString("latin1"))
const stamp = (hash: string): string => `// @gora-generated frame=${hash} generator=${GENERATOR_VERSION}: never edit this file by hand; change the frame and generate again`

export function generate(docIn: CanvasDocument, options: CodegenOptions = {}): GenerateResult {
  const doc = flattenBinds(docIn)
  const target = options.target ?? "next"
  const warnings: string[] = []
  const files: GeneratedFile[] = []
  const tokens = buildTokens(doc, usedTokens(doc))
  const mediaFiles = new Map<string, { bytes: Uint8Array; ext: string }>()
  const mediaMarker = (src: string): string | null => {
    const m = options.media?.(src)
    if (!m) return null
    mediaFiles.set(src, m)
    return `gora:${src}`
  }
  const plannedSet = new Set(options.plannedEndpoints ?? [])
  const screens = screensOf(doc, options)
  const boardScreen = new Map<string, string>()
  for (const b of doc.boards) if (b.header.screen) boardScreen.set(b.header.id, b.header.screen)
  for (const b of doc.boards) { const root = b.nodes[0]; if (root) boardScreen.set(root.id, b.header.screen ?? "") }
  const routeOf = options.routeOf ?? defaultRoute
  const baseEnv: EmitEnv = {
    tokens: tokens.classOf, nodeIds: !!options.nodeIds, warnings, fonts: new Set(), media: new Set(),
    routeOf, screenOfBoard: (id) => boardScreen.get(id) || undefined,
    components: null, uses: new Set(), data: new Map(), actions: new Map(), samples: new Map(), flags: { data: false, actions: false, go: false },
  }
  const registry = new ComponentRegistry(doc, { media: mediaMarker, fonts: options.fonts?.families, nodeIds: !!options.nodeIds, warnings })
  baseEnv.components = registry

  const allReads: DataUse[] = []
  const allActions: ActionUse[] = []
  const outScreens: GeneratedScreen[] = []

  for (const screen of screens) {
    const { app, slug } = splitScreenKey(screen.key)
    const base = pascal(slug, "Screen")
    const dir = `src/screens/${app}/${slug.split(".").map(kebab).join("-")}`
    const env: EmitEnv = { ...baseEnv, uses: new Set(), data: new Map(), actions: new Map(), samples: new Map(), flags: { data: false, actions: false, go: false } }
    const views: GeneratedView[] = []
    const bodies: Array<{ view: GeneratedView; lines: string[]; flags: EmitEnv["flags"] }> = []
    const seenDev = new Set<string>()
    for (const board of screen.boards) {
      const dev = devOf(board)
      const rank = DEV_NAME(dev)
      if (seenDev.has(rank)) { warnings.push(`${screen.key}: a second ${rank} frame (${board.header.name}) is not generated: one frame per size`); continue }
      seenDev.add(rank)
      const root = board.nodes[0]!
      const tree: RNode = renderBoard(board, { doc, theme: options.theme, media: mediaMarker, fonts: options.fonts?.families })
      const byId = new Map(flattenResolved(resolveBoard(board, { doc })).map((e) => [e.n.id, e.n]))
      env.flags = { data: false, actions: false, go: false }
      const lines = emitNode(tree, env, { byId, inComponent: false }, 2, { fluidRoot: true })
      const view: GeneratedView = { board: board.header.id, dev, exportName: `${base}${rank}View`, width: Math.round(root.w ?? 0), height: Math.round(root.h ?? 0), hash: frameHash(board) }
      views.push(view)
      bodies.push({ view, lines, flags: { ...env.flags } })
    }
    if (options.responsive === "merge") warnings.push(`${screen.key}: merging the frames into one responsive view is not implemented; one view per frame is written`)
    if (views.length === 0) continue

    // the data and actions this screen uses
    const reads = [...env.data.values()]
    const actions = [...env.actions.values()]
    allReads.push(...reads)
    allActions.push(...actions)
    const propsName = `${base}ViewProps`
    const imports = new Set<string>()
    for (const r of reads) if (r.fields.size) imports.add(rowTypeOf(resourceOf(r.endpoint)))
    const importByResource = new Map<string, string[]>()
    for (const r of reads) if (r.fields.size) { const res = resourceOf(r.endpoint); importByResource.set(res, [...new Set([...(importByResource.get(res) ?? []), rowTypeOf(res)])]) }
    const head: string[] = [stamp(views.map((v) => v.hash).join("+")), ""]
    for (const [res, types] of [...importByResource.entries()].sort()) head.push(`import type { ${types.join(", ")} } from "@/api/${res}"`)
    for (const u of [...env.uses].sort()) head.push(`import { ${u} } from "@/components/${u}"`)
    const dataType = reads.length ? `{ ${reads.map((r) => `${r.id}?: ${r.fields.size ? `${rowTypeOf(resourceOf(r.endpoint))}${r.kind === "list" ? "[]" : ""}` : "unknown"}`).join("; ")} }` : null
    const propLines = [
      ...(dataType ? [`  data?: ${dataType}`] : []),
      ...(actions.length ? [`  actions?: { ${actions.map((a) => `${a.name}?: () => void`).join("; ")} }`] : []),
      ...(bodies.some((b) => b.flags.go) ? ["  go?: (to: string) => void"] : []),
    ]
    head.push("", `export interface ${propsName} {`, ...propLines, "}", "")
    const out: string[] = [...head]
    for (const b of bodies) {
      const used = [b.flags.data ? "data" : "", b.flags.actions ? "actions" : "", b.flags.go ? "go" : ""].filter(Boolean)
      out.push(`export function ${b.view.exportName}(${used.length ? `{ ${used.join(", ")} }` : "_props"}: ${propsName}) {`, "  return (", ...b.lines, "  )", "}", "")
    }
    const combined = `${base}View`
    if (bodies.length === 1) out.push(`export const ${combined} = ${bodies[0]!.view.exportName}`, "")
    else {
      const show = (b: (typeof bodies)[number], i: number): string => {
        const rank = devRank(b.view.dev)
        const next = bodies[i + 1] ? devRank(bodies[i + 1]!.view.dev) : null
        const cls = [i === 0 ? "" : "hidden", i === 0 ? "" : `min-[${rank === 1 ? 481 : 901}px]:block`, next === null ? "" : `min-[${next === 1 ? 481 : 901}px]:hidden`].filter(Boolean).join(" ")
        return `      <div${cls ? ` className="${cls}"` : ""}><${b.view.exportName} {...props} /></div>`
      }
      out.push(`export function ${combined}(props: ${propsName}) {`, "  return (", "    <>", ...bodies.map(show), "    </>", "  )", "}", "")
    }
    const viewPath = `${dir}/Screen.view.tsx`
    files.push({ path: viewPath, content: `${out.join("\n").trimEnd()}\n`, kind: "view", owner: "generated", screen: screen.key })

    // fixtures: what the frames show
    const fixtureLines = [stamp(views.map((v) => v.hash).join("+")), `import type { ${propsName} } from "./Screen.view"`, "", `export const sample: NonNullable<${propsName}["data"]> = {`]
    if (dataType) for (const r of reads) fixtureLines.push(`  ${r.id}: ${JSON.stringify(env.samples.get(r.id) ?? (r.kind === "list" ? [] : {}))},`)
    fixtureLines.push("}", "")
    const fixturesPath = `${dir}/Screen.fixtures.ts`
    files.push({ path: fixturesPath, content: dataType ? fixtureLines.join("\n") : `${stamp("none")}\nexport const sample = undefined\n`, kind: "fixtures", owner: "generated", screen: screen.key })

    // the container: written once
    const containerPath = `${dir}/Screen.tsx`
    files.push({ path: containerPath, content: container({ target, base, combined, reads, actions, go: bodies.some((b) => b.flags.go) }), kind: "container", owner: "agent", screen: screen.key })

    outScreens.push({
      key: screen.key, base, dir, route: routeOf(screen.key) ?? defaultRoute(screen.key), views, viewPath, containerPath, fixturesPath,
      bindings: [...reads.map((r) => `read ${r.endpoint.ref} -> data.${r.id}`), ...actions.map((a) => `call ${a.endpoint.ref} -> actions.${a.name}`)], hash: sha256Hex(views.map((v) => v.hash).join("+")).slice(0, 16),
    })
    baseEnv.fonts = new Set([...baseEnv.fonts, ...env.fonts])
    for (const m of env.media) baseEnv.media.add(m)
  }

  // components are written after the screens (so every instance has been seen), whether or not they are used
  for (const f of registry.files({ ...baseEnv, uses: new Set() })) files.push({ path: f.path, content: f.content, kind: "component", owner: "generated" })
  for (const m of baseEnv.media) { const f = mediaFiles.get(m); if (f) files.push({ path: `public/${m}`, content: f.bytes, kind: "media", owner: "generated" }) }
  for (const [src, f] of mediaFiles) if (!baseEnv.media.has(src) && !files.some((x) => x.path === `public/${src}`)) files.push({ path: `public/${src}`, content: f.bytes, kind: "media", owner: "generated" })

  // the data layer, one file per resource
  const byResource = new Map<string, { reads: DataUse[]; actions: ActionUse[] }>()
  const bucket = (r: string) => { let b = byResource.get(r); if (!b) { b = { reads: [], actions: [] }; byResource.set(r, b) } return b }
  for (const r of allReads) bucket(resourceOf(r.endpoint)).reads.push(r)
  for (const a of allActions) bucket(resourceOf(a.endpoint)).actions.push(a)
  if (byResource.size) files.push({ path: "src/api/client.ts", content: API_CLIENT, kind: "api", owner: "generated" })
  for (const [resource, b] of [...byResource.entries()].sort()) {
    // merge the fields of every screen that reads the resource, and drop repeated hooks
    files.push({ path: `src/api/${resource}.ts`, content: apiFile({ resource, reads: b.reads, actions: dedupeActions(b.actions), planned: plannedSet }), kind: "api", owner: "generated" })
  }
  const faces = fontFiles(options.fonts?.css ?? "", baseEnv.fonts)
  for (const f of faces.files) files.push({ path: f.path, content: f.bytes, kind: "media", owner: "generated" })
  files.push({ path: "src/styles/tokens.css", content: faces.css ? `${tokens.css}\n${faces.css}\n` : tokens.css, kind: "tokens", owner: "generated" })
  files.push({ path: "src/lib/cx.ts", content: `// @gora-generated: joins class names\nexport const cx = (...parts: Array<string | false | null | undefined>): string => parts.filter(Boolean).join(" ")\n`, kind: "support", owner: "generated" })
  files.push({ path: "src/styles/globals.css", content: `@import "tailwindcss";\n@import "./tokens.css";\n\n/* the project's own global styles go below: this file is yours */\n`, kind: "support", owner: "agent" })

  files.sort((a, b) => a.path.localeCompare(b.path))
  const manifest: CodegenManifest = {
    generator: GENERATOR_VERSION, target, screens: outScreens,
    files: files.map((f) => ({ path: f.path, sha256: sha(f.content), kind: f.kind, owner: f.owner, ...(f.screen ? { screen: f.screen } : {}) })),
    fonts: [...baseEnv.fonts].sort(), warnings: [...new Set(warnings)],
  }
  files.push({ path: MANIFEST_PATH, content: `${JSON.stringify(manifest, null, 2)}\n`, kind: "manifest", owner: "generated" })
  return { files, screens: outScreens, manifest, warnings: manifest.warnings }
}

/** The `@font-face` rules of the families the markup names, with each font as a file of the app instead of a data: URL. */
function fontFiles(css: string, used: ReadonlySet<string>): { css: string; files: Array<{ path: string; bytes: Buffer }> } {
  const files = new Map<string, Buffer>()
  const rules: string[] = []
  for (const [rule] of css.matchAll(/@font-face\{[^}]*\}/g)) {
    const family = /font-family:'([^']*)'/.exec(rule)?.[1]
    const data = /url\(data:font\/woff2;base64,([A-Za-z0-9+/=]+)\)/.exec(rule)
    if (!family || !data || !used.has(family)) continue
    const name = `fonts/${sha256Hex(data[1]!).slice(0, 12)}.woff2`
    files.set(`public/${name}`, Buffer.from(data[1]!, "base64"))
    rules.push(rule.replace(data[0], () => `url("/${name}")`))
  }
  return { css: rules.join("\n"), files: [...files].map(([path, bytes]) => ({ path, bytes })) }
}

function dedupeActions(list: ActionUse[]): ActionUse[] {
  const seen = new Set<string>()
  return list.filter((a) => (seen.has(a.name) ? false : (seen.add(a.name), true)))
}

/** The container of a screen: hooks, navigation, and the view. Written once. */
function container(i: { target: CodegenTarget; base: string; combined: string; reads: DataUse[]; actions: ActionUse[]; go: boolean }): string {
  const hooks = new Map<string, { names: string[]; resource: string }>()
  for (const r of i.reads) { const res = resourceOf(r.endpoint); const h = hooks.get(res) ?? { names: [], resource: res }; if (!h.names.includes(hookNameOf(r.endpoint))) h.names.push(hookNameOf(r.endpoint)); hooks.set(res, h) }
  for (const a of i.actions) { const res = resourceOf(a.endpoint); const h = hooks.get(res) ?? { names: [], resource: res }; const n = hookNameOf(a.endpoint); if (!h.names.includes(n)) h.names.push(n); hooks.set(res, h) }
  const lines: string[] = [i.target === "next" ? `"use client"` : "", i.go ? (i.target === "next" ? `import { useRouter } from "next/navigation"` : `import { useNavigate } from "react-router-dom"`) : ""]
  for (const h of [...hooks.values()].sort((a, b) => a.resource.localeCompare(b.resource))) lines.push(`import { ${h.names.sort().join(", ")} } from "@/api/${h.resource}"`)
  lines.push(`import { ${i.combined} } from "./Screen.view"`, "", `// This container is yours: the markup is generated in Screen.view.tsx (never edit it); data, state and navigation live here.`, `export default function ${i.base}Screen() {`)
  if (i.go) lines.push(i.target === "next" ? "  const router = useRouter()" : "  const navigate = useNavigate()")
  for (const r of i.reads) lines.push(`  const ${camel(r.id)} = ${hookNameOf(r.endpoint)}()`)
  for (const a of i.actions) lines.push(`  const ${a.name} = ${hookNameOf(a.endpoint)}()`)
  const props: string[] = []
  if (i.reads.length) props.push(`data={{ ${i.reads.map((r) => `${r.id}: ${camel(r.id)}.data`).join(", ")} }}`)
  if (i.actions.length) props.push(`actions={{ ${i.actions.map((a) => `${a.name}: () => ${a.name}.mutate(undefined)`).join(", ")} }}`)
  if (i.go) props.push(i.target === "next" ? "go={(to) => router.push(to)}" : "go={(to) => navigate(to)}")
  lines.push(`  return <${i.combined}${props.length ? ` ${props.join(" ")}` : ""} />`, "}", "")
  return lines.filter((l, idx) => l !== "" || idx > 1).join("\n")
}
