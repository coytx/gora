// Golden dump for tests/parity.rs: the code generator of the TypeScript over the fixtures, the real project and seeded fuzz documents.
// Run: ts.sh crates/codegen/tests/golden.ts   (writes /golden/codegen/)
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { generate, screensOf } from "/src/src/main/lib/design/codegen/generate"
import { classesOf } from "/src/src/main/lib/design/codegen/css-tw"
import { parseEndpoint, hookNameOf, actionNameOf, resourceOf } from "/src/src/main/lib/design/codegen/bindings"
import { pascal, camel, kebab, jsxText, jsxAttr, classAttr, jsxAttrName } from "/src/src/main/lib/design/codegen/jsx"
import { tokenSlug } from "/src/src/main/lib/design/codegen/tokens"
import { outlineOf } from "/src/src/main/lib/design/codegen/outline"
import { writeGenerated } from "/src/src/main/lib/design/codegen/write"
import { codegenFactsFor, codegenAcceptanceFindings } from "/src/src/main/lib/design/codegen/facts"
import { bindingDoc } from "/src/src/main/lib/design/codegen/__tests__/doc"
import { readCanvas } from "/src/src/main/lib/design/canvas-store"
import { projectFonts } from "/src/src/main/lib/design/figma-fonts"
import { serializeBoard, parseBoard, serializeVariables, parseVariables, boardFileName } from "/src/src/shared/design-canvas/format"
import { emptyDocument } from "/src/src/shared/design-canvas/model"
import { loadFixtures, loadUnknown } from "/src/src/shared/design-canvas/__tests__/fixtures"

const OUT = "/golden/codegen"
fs.rmSync(OUT, { recursive: true, force: true })
fs.mkdirSync(OUT, { recursive: true })
const fd = fs.openSync(`${OUT}/cases.jsonl`, "w")
const emit = (o: unknown) => fs.writeSync(fd, JSON.stringify(o) + "\n")
const sha = (b: string | Uint8Array) => createHash("sha256").update(typeof b === "string" ? Buffer.from(b, "utf8") : b).digest("hex")
const counts: Record<string, number> = {}
const count = (k: string, n = 1) => (counts[k] = (counts[k] ?? 0) + n)

let seed = 20261225
const rnd = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
const int = (n: number) => Math.floor(rnd() * n)
const pick = <T>(a: readonly T[]): T => a[int(a.length)]!
const chance = (p: number) => rnd() < p

const WORDS = ["Button", "Card", "Список заказов", "a b", "x_y", "1st", "", " ", "class", "default", "key", "children", "gid", "onClick", "className", "Ünï", "İK", "😀 emoji", "a\"b", "a\\b", "a{b}", "a<b>&c", "line\nbreak", "tab\there", "cr\rx", "\u2028sep", "color/Surface Alt", "colors.x", "Colour-y", "$z", "--", "label", "title", "text", "labelText", "0", "10", "2", "variant", "__proto__", "nbsp\u00a0end\u00a0", "trail \ud83d", "_under_score_"]
const word = () => pick(WORDS)
const text = () => chance(0.7) ? word() : Array.from({ length: 1 + int(8) }, () => pick(["a", "B", " ", "\"", "\\", "{", "}", "<", ">", "&", "\n", "ю", "Ж", "😀", "_", "-", ".", "/", "=", ",", "'", "0", "7"])).join("")
const ENDPOINTS = ["endpoint:GET /api/orders", "GET /api/orders/:id", "POST /api/orders", "PUT /api/order/{id}", "PATCH /api/users/[id]/settings", "DELETE /api/categories/:id", "endpoint: get /api/profile", "OPTIONS /api/status", "GET /api", "GET //evil", "GET /a\\b", "endpoint:GET /api/status", "POST /api/order-items", "GET /api/кейсы", "GET /api/orders?x=\"1\"", "bogus", "", "title", "price.value", "GET", "post"]

interface Doc { name: string; boards: any[]; variables: any }
const roundTrip = (name: string, doc: { boards: any[]; variables: any }): { doc: Doc; boards: string[]; variables: string } => {
  const boards: string[] = []
  const parsed: any[] = []
  for (const b of doc.boards) {
    const t = serializeBoard(b)
    const p = parseBoard(t)
    if (!p.board) { count("boardRejected"); continue }
    boards.push(t)
    parsed.push(p.board)
  }
  let vt: string
  try { vt = serializeVariables(doc.variables) } catch { vt = serializeVariables({ collections: [] } as any) }
  return { doc: { name, boards: parsed, variables: parseVariables(vt) }, boards, variables: vt }
}

const media = (src: string) => src.includes("missing") || src.startsWith("fig:") ? null : { bytes: Buffer.concat([Buffer.from(src, "utf8"), Buffer.from(Array.from({ length: 256 }, (_v, i) => i))]), ext: "png" }
const routeCustom = (key: string) => key.length % 3 === 0 ? null : key.length % 3 === 1 ? "" : `/x/${key}`
const synthFonts = { families: ["Inter", "Brand \"X\"", "Manrope"], css: "@font-face{font-family:'Inter';font-weight:400;src:url(data:font/woff2;base64,AAAA) format('woff2');}@font-face{font-family:'Inter';font-weight:700;src:url(data:font/woff2;base64,AAAA) format('woff2');}@font-face{font-family:'Manrope';src:url(data:font/woff2;base64,SGVsbG8gd29ybGQ) format('woff2');unicode-range:U+0400-04FF;}@font-face{font-family:'Unused';src:url(data:font/woff2;base64,QQ==) format('woff2');}" }
let sampleFonts = { css: "", families: [] as string[] }

function optionSets(doc: Doc, fontsName: string) {
  const fonts = fontsName === "sample" ? sampleFonts : synthFonts
  const keys = screensOf(doc, { includeFree: true }).map((s) => s.key)
  const refs = [...new Set(doc.boards.flatMap((b) => b.nodes.map((n: any) => typeof n.gora?.bind === "string" ? parseEndpoint(n.gora.bind)?.ref : typeof n.gora?.bind?.endpoint === "string" ? parseEndpoint(n.gora.bind.endpoint)?.ref : undefined).filter(Boolean)))] as string[]
  const sets: Array<{ o: any; wire: any }> = []
  const add = (wire: any) => {
    const o: any = { ...wire }
    delete o.media; delete o.fonts; delete o.routeOf; delete o.merge
    if (wire.media) o.media = media
    if (wire.fonts) o.fonts = fonts
    if (wire.routeOf) o.routeOf = routeCustom
    if (wire.merge) o.responsive = "merge"
    sets.push({ o, wire })
  }
  add({ media: true, fonts: true })
  add({})
  add({ target: "vite", media: true, fonts: true })
  add({ nodeIds: true, media: true, fonts: true })
  add({ theme: "dark", media: true })
  add({ includeFree: true, media: true, fonts: true })
  add({ merge: true, routeOf: true, plannedEndpoints: refs.filter((_r, i) => i % 2 === 0), includeFree: true })
  add({ only: [...keys.filter((_k, i) => i % 3 === 0), "screen:web/none"], includeFree: true, media: true })
  add({ includeFree: true, nodeIds: true, theme: "dark", target: "vite", media: true, fonts: true, routeOf: true })
  return sets
}

function genCases(name: string, source: { boards: any[]; variables: any }, fontsName: string, which: number[] | null, keepAll: boolean) {
  const { doc, boards, variables } = roundTrip(name, source)
  emit({ k: "doc", name, boards, variables })
  const sets = optionSets(doc, fontsName)
  sets.forEach(({ o, wire }, i) => {
    if (which && !which.includes(i)) return
    const c: any = { k: "gen", doc: name, set: i, options: wire, fonts: fontsName }
    try {
      const r = generate(doc as any, o)
      const manifest = String(r.files.find((f) => f.kind === "manifest")!.content)
      c.manifest = manifest
      c.files = r.files.map((f) => ({ path: f.path, kind: f.kind, owner: f.owner, screen: f.screen ?? null, sha: sha(f.content), ...((keepAll || i === 0) && typeof f.content === "string" && f.kind !== "manifest" ? { content: f.content } : {}) }))
      count("files", r.files.length); count("screens", r.screens.length); count("warnings", r.warnings.length)
      for (const f of r.files) count(`kind:${f.kind}`)
    } catch (e) { c.error = String(e); count("genThrew") }
    emit(c); count("gen")
  })
  return doc
}

function outlineCases(doc: Doc, step: number) {
  doc.boards.forEach((b, i) => {
    if (i % step) return
    for (const max of [80, 3]) {
      try { emit({ k: "outline", doc: doc.name, board: i, max, out: outlineOf(b, doc as any, max) }); count("outline") } catch (e) { count("outlineThrew") }
    }
  })
}

// ---- decorating real boards with the Gora layer ----
function decorate(source: any[], variables: any, level: number) {
  const boards = structuredClone(source)
  const ids = boards.map((b: any) => b.header.id)
  for (const b of boards) {
    const root = b.nodes[0]
    if (!root) continue
    if (root.type !== "COMPONENT" && root.type !== "COMPONENT_SET") {
      if (!b.header.screen && chance(0.7)) b.header.screen = pick(["screen:web/home", "screen:web/orders.list", "screen:app/Кейсы.detail", "screen:web/a b", "screen:web/index", "weird", `screen:web/s${int(40)}`])
      if (chance(0.2)) b.header.dev = pick(["m390", "web1200", "t800", "x1", ""])
    }
    for (const n of b.nodes) {
      if (!chance(level)) continue
      const g: any = { ...(n.gora ?? {}) }
      const kind = int(10)
      if (kind === 0) { g.bind = pick(ENDPOINTS); g.data = { list: pick(["orders", "items", "a-b", "x", "orders"]), ...(chance(0.3) ? { call: pick(["doIt", "no way"]) } : {}) } }
      else if (kind === 1) g.data = { ...(g.data ?? {}), read: pick(["title", "price", "title", "a.b", "__proto__", "no way", "length"]) }
      else if (kind === 2) { g.bind = pick(ENDPOINTS); g.data = { read: pick(["name", "user.name", "title"]), ...(chance(0.5) ? { id: pick(["me", "orders", "bad id", 7, "items"]) } : {}) } }
      else if (kind === 3) g.bind = pick(ENDPOINTS)
      else if (kind === 4) g.bind = { kind: pick(["list", "value", "field", "form", "call", "route"]), ...(chance(0.8) ? { endpoint: pick(ENDPOINTS) } : {}), ...(chance(0.6) ? { data: pick(["orders", "me", ""]) } : {}), ...(chance(0.4) ? { item: pick(["title", "a.b", ""]) } : {}), ...(chance(0.4) ? { path: pick(["name", "title"]) } : {}) }
      else if (kind === 5) g.go = pick(["screen:web/cart", "screen:web/home", "screen:web/orders.list", "", "x"])
      else if (kind === 6) n.interactions = [{ trigger: pick([{ type: "ON_CLICK" }, { type: "ON_HOVER" }, null]), actions: [{ type: "NODE", navigation: pick(["NAVIGATE", "OVERLAY"]), destinationId: pick([...ids, "nowhere"]) }] }]
      else if (kind === 7 && n.type === "TEXT") n.characters = text()
      else if (kind === 8) n.name = text()
      else if (kind === 9 && n.fills?.length) n.fills = [{ type: "SOLID", color: pick(["$color/brand", "$bg", "$fg", "$nope", "#123456"]) }]
      if (Object.keys(g).length) n.gora = g
      if (chance(0.1) && n.type === "TEXT") n.style = { ...(n.style ?? {}), fontFamily: pick(["Inter", "Manrope", "Brand \"X\"", "PT Sans", "Geist", "Oswald", "O'Neil", ""]) }
    }
  }
  const vars = structuredClone(variables)
  vars.collections.push({ id: "fz", name: "Fz", modes: [{ modeId: "l", name: "Светлая" }, { modeId: "d", name: "Dark mode" }], defaultModeId: "l", variables: ["color/brand", "bg", "Color/BG", "цвет фона", "color/brand 2", "colors.fg", "a/b", "---"].map((name, i) => ({ id: `fz${i}`, name, type: "COLOR", values: { l: pick(["#112233", "#aabbccdd", "$bg", "$color/brand"]), ...(chance(0.7) ? { d: pick(["#000000", "$fg", "$a/b"]) } : {}) } })) })
  return { boards, variables: vars }
}

// ---- small documents of components, instances, lists and hostile strings ----
function fuzzDoc(i: number) {
  const doc: any = bindingDoc()
  const set = doc.boards[0]
  const nodes = doc.boards.flatMap((b: any) => b.nodes)
  if (chance(0.5)) set.nodes[0].name = text()
  for (const n of nodes) {
    if (n.type === "TEXT") {
      if (chance(0.5)) n.characters = text()
      if (chance(0.3)) n.name = text()
      if (chance(0.15)) n.style = { ...n.style, fontFamily: word() }
      if (chance(0.1)) n.characterStyleOverrides = [1, 1, 0], n.styleOverrideTable = { "1": { fontWeight: 700 } }
    }
    if (n.type === "COMPONENT" && chance(0.5)) {
      if (chance(0.5)) n.variantProperties = Object.fromEntries(Array.from({ length: int(3) }, () => [word(), text()]))
      else { delete n.variantProperties; n.name = pick([text(), "a=1, b = 2", " =x", "k= ", "  =  ", "k=v,k=w", "10=a, 2=b", "noeq", "a=b\nc", "x==y"]) }
    }
    if (n.type === "INSTANCE") {
      if (chance(0.4)) n.overrides = { [`${n.componentId}t`]: { characters: text() } }
      if (chance(0.15)) n.overrides = { [`${n.componentId}t`]: { fills: [{ type: "SOLID", color: "#ff0000" }] } }
      if (chance(0.1)) n.componentId = pick(["c:1", "c:2", "nope", "c:0"])
      if (chance(0.2)) n.opacity = 0.5
    }
    if (chance(0.15)) n.gora = { ...(n.gora ?? {}), bind: pick(ENDPOINTS), data: { list: pick(["orders", "l2"]), read: word(), id: word(), call: word() } }
    if (chance(0.05)) n.gora = { ...(n.gora ?? {}), go: text() }
    if (chance(0.05)) n.visible = false
    if (chance(0.05)) n.fills = [{ type: "IMAGE", imageRef: pick(["media/a b.png", "media/x.webp", "media/missing.png", "fig:abc"]), scaleMode: pick(["FILL", "FIT", "TILE", "STRETCH"]) }]
    if (chance(0.04)) n.effects = [{ type: "DROP_SHADOW", color: "$color/brand", offset: { x: 0, y: 4 }, radius: 12 }]
    if (chance(0.03)) n.isMask = true
    if (chance(0.03)) n.type = pick(["VECTOR", "ELLIPSE", "LINE", "STAR", "RECTANGLE", "BOOLEAN_OPERATION"])
    if (chance(0.03)) n.gora = { ...(n.gora ?? {}), icon: pick(["home", "search", "nope"]) }
  }
  if (chance(0.3)) { const copy = structuredClone(set); copy.header.id = "c2:0"; copy.nodes = copy.nodes.map((n: any) => ({ ...n, id: `z${n.id}`, ...(n.p ? { p: `z${n.p}` } : {}) })); copy.header.id = `z${set.nodes[0].id}`; doc.boards.push(copy) }
  if (chance(0.2)) doc.boards.push({ header: { id: "lone", name: "Lone", page: "p", x: 0, y: 0 }, nodes: [{ id: "lone", type: "COMPONENT", name: word(), w: 40, h: 20 }] })
  if (chance(0.3)) doc.boards.push({ header: { id: "free", name: text(), page: "p", x: 0, y: 0 }, nodes: [{ id: "free", type: "FRAME", name: "r", w: pick([390, 500, 500.4, 501, 800]), h: 700 }] })
  if (chance(0.2)) { const m = doc.boards.find((b: any) => b.header.id === "m1"); if (m) m.header.screen = pick(["screen:web/home", "screen:a/b.c d.E", "screen:web/Корзина", "plain"]) }
  return { boards: doc.boards, variables: doc.variables }
}

// ---- pure helpers ----
function helperCases() {
  const styles = ["position", "display", "box-sizing", "flex-direction", "flex-wrap", "justify-content", "align-items", "align-content", "align-self", "justify-self", "gap", "padding", "width", "height", "min-width", "max-width", "min-height", "max-height", "flex", "left", "top", "overflow", "opacity", "border-radius", "background", "color", "font-size", "font-weight", "line-height", "letter-spacing", "text-align", "text-transform", "font-style", "text-decoration", "box-shadow", "font-family"]
  const values = ["relative", "absolute", "sticky", "flex", "grid", "none", "block", "border-box", "content-box", "column", "row", "wrap", "nowrap", "flex-start", "center", "flex-end", "space-between", "baseline", "stretch", "12px 12px", "0px 0px", "0 8px", "8px 0", "4px 4px 4px 4px", "0 0 0 0", "1px 2px 1px 2px", "0px 2px 0px 2px", "1px 2px 3px 4px", "0px 1px 0px 2px", "5px", "", " 7px ", "fit-content", "max-content", "auto", "0", "0px", "100%", "1 1 0px", "0 0 auto", "1 0 10px", "hidden", "visible", "8px 8px 8px 8px", "8px 0px 8px 0px", "linear-gradient(#ffffff,#ffffff)", "linear-gradient(#ffffff,#fffffe)", "linear-gradient(rgba(0, 0, 0, 0.5),rgba(0, 0, 0, 0.5))", "linear-gradient(rgb(1,2,3),rgb(1,2,3))", "linear-gradient(90deg, #fff 0%, #000 100%)", "linear-gradient(#abcdef12,#abcdef12)", "italic", "normal", "underline", "line-through", "overline", "uppercase", "capitalize", "left", "justify", "a_b \"c\" \\ d\n e", "url(\"x\")"]
  for (let i = 0; i < 4000; i++) {
    const style: Record<string, string> = {}
    for (let k = 1 + int(6); k > 0; k--) style[pick(styles)] = pick(values)
    const hints = chance(0.3) ? { bg: "surface", text: "fg" } : {}
    emit({ k: "css", style: Object.entries(style), hints, out: classesOf(style, hints) }); count("css")
  }
  const paths = [...ENDPOINTS, "GET /api/buses/:id", "GET /api/class/:id", "GET /status/:x", "POST /api/news", "GET /api/1st", "DELETE /api/:id", "FOO /api/x", "GET\u00a0/nb", "GET  /two  ", "endpoint:endpoint:GET /x", "endpoint:GET/x", " \nGET /trim\n "]
  for (const p of paths) {
    const e = parseEndpoint(p)
    emit({ k: "endpoint", bind: p, out: e ? [e.method, e.path, e.ref, resourceOf(e), hookNameOf(e), actionNameOf(e)] : null }); count("endpoint")
  }
  for (let i = 0; i < 3000; i++) {
    const s = i < WORDS.length ? WORDS[i]! : text() + (chance(0.5) ? word() : "")
    emit({ k: "names", s, out: [pascal(s), camel(s), kebab(s), tokenSlug(s), jsxText(s), jsxAttr("n", s), classAttr(s), jsxAttrName(s)] }); count("names")
  }
}

;(async () => {
  // the real project
  fs.mkdirSync("/tmp/sample/.gora/design", { recursive: true })
  fs.cpSync("/data/sample-design/canvas", "/tmp/sample/.gora/design/canvas", { recursive: true })
  sampleFonts = await projectFonts("/tmp/sample")
  emit({ k: "fonts", families: sampleFonts.families, sha: sha(sampleFonts.css), len: sampleFonts.css.length })
  const sample = (await readCanvas("/tmp/sample")).doc
  const sampleDoc = genCases("sample", sample, "sample", null, false)
  outlineCases(sampleDoc, 1)
  // every screen of the real project on its own
  for (const s of screensOf(sampleDoc as any, { includeFree: true })) {
    try {
      const r = generate(sampleDoc as any, { only: [s.key], includeFree: true, media })
      emit({ k: "screen", doc: "sample", key: s.key, manifest: String(r.files.find((f) => f.kind === "manifest")!.content) }); count("perScreen")
    } catch (e) { emit({ k: "screen", doc: "sample", key: s.key, error: String(e) }) }
  }
  for (const [i, level] of [0.02, 0.08, 0.3, 0.8].entries()) genCases(`sample-decorated-${i}`, decorate(sampleDoc.boards, sampleDoc.variables, level), "sample", null, false)

  // fixtures
  const fx = loadFixtures().doc
  fx.boards.filter((b) => /^[1-5]:1$/.test(b.header.id)).forEach((b, i) => { b.header.screen = `screen:web/f${i + 1}` })
  outlineCases(genCases("fixtures", fx, "synth", null, true), 1)
  genCases("fixtures-free", loadFixtures().doc, "synth", null, true)
  genCases("unknown", loadUnknown().doc, "synth", [0, 5, 8], true)
  for (const [i, level] of [0.1, 0.4].entries()) genCases(`fixtures-decorated-${i}`, decorate(fx.boards, fx.variables, level), "synth", null, true)
  outlineCases(genCases("binding", bindingDoc(), "synth", null, true), 1)
  genCases("empty", emptyDocument(), "synth", [0], true)
  for (let i = 0; i < 700; i++) genCases(`fuzz-${i}`, fuzzDoc(i), "synth", [pick([0, 0, 3, 5, 8, 6])], true)

  helperCases()

  // writing: the same generation twice with hand edits in between
  for (const [n, cyr] of [[0, false], [1, true]] as const) {
    const source: any = bindingDoc()
    if (cyr) for (const b of source.boards) for (const node of b.nodes) if (node.type === "TEXT") node.characters = `Заказ ${node.characters}`
    const { doc, boards, variables } = roundTrip(`write-${n}`, source)
    emit({ k: "doc", name: `write-${n}`, boards, variables })
    const r = generate(doc as any, {})
    const dir = fs.mkdtempSync("/tmp/w-")
    fs.mkdirSync(`${dir}/src/components`, { recursive: true })
    fs.writeFileSync(`${dir}/src/components/Button.tsx`, "// the project own\n")
    const steps: any[] = [await writeGenerated(dir, r)]
    fs.writeFileSync(`${dir}/src/screens/web/orders-list/Screen.tsx`, "// mine\n")
    fs.writeFileSync(`${dir}/src/lib/cx.ts`, "// hand edited\n")
    steps.push(await writeGenerated(dir, r))
    const doc2 = structuredClone(doc) as any
    for (const b of doc2.boards) for (const node of b.nodes) if (node.type === "TEXT") node.characters = `${node.characters}!`
    steps.push(await writeGenerated(dir, generate(doc2, {})))
    steps.push(await writeGenerated(dir, r, { force: true }))
    emit({ k: "write", doc: `write-${n}`, steps }); count("write")
  }

  // facts: every other board of the real project approved
  const loaded = await readCanvas("/tmp/sample")
  const approvedFiles: Array<{ path: string; text: string }> = []
  let at = 0
  for (const f of loaded.files) {
    if (at++ % 3 === 0) continue
    const abs = `/tmp/sample/.gora/design/${f.path}`
    const lines = fs.readFileSync(abs, "utf8").split("\n")
    const head = JSON.parse(lines[0]!)
    head.status = "approved"
    lines[0] = JSON.stringify(head)
    fs.writeFileSync(abs, lines.join("\n"))
    approvedFiles.push({ path: f.path, text: lines[0]! })
  }
  const all = [...new Set((await readCanvas("/tmp/sample")).doc.boards.map((b) => b.header.screen).filter(Boolean))] as string[]
  const run = await codegenFactsFor("/tmp/sample", [...all, "screen:web/none"], { write: false })
  emit({ k: "facts", approve: approvedFiles, screens: [...all, "screen:web/none"], facts: [...run.facts.entries()], mockups: [...run.mockups.entries()], warnings: run.warnings })
  count("facts", run.facts.size)

  // the closing gate
  const frame = (pass: boolean, px: number, ratio: number) => ({ screen: "s", board: "m1", dev: "m390", pixelRatio: ratio, boxesOver: pass ? [] : [{ id: "m1l", px }, { id: "x", px: 1 }], pass, thresholds: { pixelRatio: 0.015, boxPx: 4 } })
  const reports = [
    { screens: [{ key: "a", hash: "h", pass: false, frames: [frame(false, 9, 0.04), frame(true, 0, 0), frame(false, 2.5, 0.00125)] }] },
    { screens: [{ key: "a", hash: "other", pass: false, frames: [frame(false, 9, 0.04)] }] },
    { screens: [{ key: "a", hash: "h", pass: true, frames: [] }, { key: "b", hash: "h2", pass: false, frames: [{ ...frame(false, 3, 1), boxesOver: [] }] }] },
    null,
  ]
  for (const report of reports) {
    const dir = fs.mkdtempSync("/tmp/g-")
    fs.mkdirSync(`${dir}/.gora/design/codegen`, { recursive: true })
    const manifest = { screens: [{ key: "a", hash: "h" }, { key: "b", hash: "h2" }] }
    fs.writeFileSync(`${dir}/.gora/design/codegen/manifest.json`, JSON.stringify(manifest))
    fs.writeFileSync(`${dir}/.gora/design/codegen/acceptance.json`, JSON.stringify(report))
    emit({ k: "gate", report: JSON.stringify(report), manifest: JSON.stringify(manifest), claimed: ["a", "b", "c"], out: await codegenAcceptanceFindings(dir, ["a", "b", "c"]) }); count("gate")
  }
  fs.closeSync(fd)
  console.log(counts, "bytes", fs.statSync(`${OUT}/cases.jsonl`).size)
})()
