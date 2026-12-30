// Golden outputs of the ORIGINAL TypeScript for module `figma` and `fs_write`:
//   ts.sh tests/figma_golden/dump.ts   (with gen.ts beside it, see run.sh)
import { createHash } from "node:crypto"
import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, appendFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { importFigmaFile, rewriteImageRefs } from "/src/src/shared/design-canvas/figma-import"
import { outlineOf } from "/src/src/shared/design-canvas/figma-outline"
import { parsePluginExport, renderKeyOf } from "/src/src/shared/design-canvas/figma-plugin-export"
import { parseFigmaUrl } from "/src/src/shared/design-canvas/figma-source"
import { parseBoard, parseIndex, parseRecord, parseVariables, serializeBoard, serializeIndex, serializeRecord, serializeVariables } from "/src/src/shared/design-canvas/format"
import { emptyDocument } from "/src/src/shared/design-canvas/model"
import { figmaFixtureFile, unknownFixtureFile, F5_VARIABLES } from "/src/src/shared/design-canvas/__tests__/fixtures/figma-fixtures"
import { mergeImport } from "/src/src/main/lib/design/figma-merge"
import { collectFontUsage } from "/src/src/main/lib/design/figma-fonts"
import { importFromInbox, importFromRest, inboxOutline, listInbox, clearCachedExport } from "/src/src/main/lib/design/figma-import-run"
import { deleteCanvasBoard, placeCanvasBoards, readCanvas, writeCanvasBoard, writeCanvasDocument, writeCanvasMedia } from "/src/src/main/lib/design/canvas-store"
import * as gen from "./gen"

const OUT = "/golden/canvas-figma"
const attempt = <T>(f: () => T): { ok: T } | { error: string } => { try { return { ok: f() } } catch (e) { return { error: (e as Error).message } } }
const attemptAsync = async <T>(f: () => Promise<T>): Promise<{ ok: T } | { error: string }> => { try { return { ok: await f() } } catch (e) { return { error: (e as Error).message, ...((e as any).code ? { code: (e as any).code } : {}) } } }

function docOut(doc: any) {
  const vars = attempt(() => serializeVariables(doc.variables))
  return {
    index: serializeIndex(doc.index),
    variables: "ok" in vars ? vars.ok : null,
    components: serializeRecord(doc.components),
    styles: serializeRecord(doc.styles),
    boards: doc.boards.map(serializeBoard),
  }
}

function importCase(name: string, inputText: string, options: any) {
  const run = attempt(() => {
    const { doc, report } = importFigmaFile(JSON.parse(inputText), JSON.parse(JSON.stringify(options)))
    const first = { ...docOut(doc), report: JSON.stringify(report) }
    const fonts = attempt(() => JSON.stringify(collectFontUsage(doc.boards)))
    // every other picture "downloaded"
    const files = Object.fromEntries(report.imageRefs.filter((_, i) => i % 2 === 0).map((ref, i) => [ref, `media/f${i}.png`]))
    const count = rewriteImageRefs(doc, files)
    return { ...first, fonts, rewritten: count, after: doc.boards.map(serializeBoard) }
  })
  const outline = attempt(() => JSON.stringify(outlineOf(JSON.parse(inputText))))
  return JSON.stringify({ name, input: inputText, options: JSON.stringify(options), out: run, outline }) + "\n"
}

function writeImports() {
  const path = `${OUT}/import.jsonl`
  writeFileSync(path, "")
  const fx = JSON.stringify(figmaFixtureFile())
  appendFileSync(path, importCase("fixture", fx, { variables: F5_VARIABLES, fileKey: "FIXTUREKEY00", importedAt: "2026-12-04T00:00:00Z" }))
  appendFileSync(path, importCase("fixture-bare", fx, {}))
  appendFileSync(path, importCase("fixture-only", fx, { only: ["1:1", "3:1"] }))
  appendFileSync(path, importCase("unknown", JSON.stringify(unknownFixtureFile()), {}))
  for (const bad of ["{}", "null", "[]", "5", "\"x\"", "{\"document\":null}", "{\"document\":{}}", "{\"document\":{\"children\":[null]}}", "{\"document\":{\"type\":\"CANVAS\",\"children\":[{\"type\":\"FRAME\"}]}}", "{\"document\":{\"children\":[]},\"components\":{\"a\":null}}", "{\"document\":{\"children\":[]},\"styles\":{\"a\":null}}",
    "{\"document\":{\"type\":\"CANVAS\",\"children\":[{\"type\":\"TEXT\",\"id\":\"1:1\",\"characterStyleOverrides\":[1],\"styleOverrideTable\":{\"1\":null}}]}}", "{\"document\":{\"type\":\"CANVAS\",\"children\":[{\"type\":\"FRAME\",\"id\":\"1:1\",\"interactions\":[null]}]}}",
    "{\"document\":{\"type\":\"CANVAS\",\"flowStartingPoints\":[null]}}", "{\"document\":{\"type\":\"CANVAS\",\"children\":[{\"type\":\"FRAME\",\"id\":\"1:1\",\"name\":\"\\ud800x\",\"characters\":\"\\udc00\",\"absoluteBoundingBox\":{\"x\":1e400,\"y\":-1e400,\"width\":1e308,\"height\":5}}]}}"]) {
    appendFileSync(path, importCase("hostile", bad, {}))
  }
  // a chain deeper than the limit, and more nodes than a board may hold
  let deep: any = { id: "1:999", type: "FRAME", name: "leaf" }
  for (let i = 230; i > 0; i--) deep = { id: `1:${i}`, type: "FRAME", name: "n", children: [deep] }
  appendFileSync(path, importCase("deep", JSON.stringify({ document: { type: "CANVAS", children: [deep] } }), {}))
  const wide = { id: "1:0", type: "FRAME", name: "wide", absoluteBoundingBox: { x: 0, y: 0, width: 10, height: 10 }, children: Array.from({ length: 5100 }, (_, i) => ({ id: `2:${i}`, type: "RECTANGLE", name: "r" })) }
  appendFileSync(path, importCase("wide", JSON.stringify({ document: { type: "CANVAS", children: [wide] } }), {}))
  appendFileSync(path, importCase("many-boards", JSON.stringify({ document: { type: "CANVAS", children: Array.from({ length: 1205 }, (_, i) => ({ id: `3:${i}`, type: i % 2 ? "FRAME" : "RECTANGLE", name: "b" })) } }), {}))
  for (let seed = 1; seed <= 2500; seed++) {
    const { input, options } = gen.file(seed)
    appendFileSync(path, importCase(`gen-${seed}`, JSON.stringify(input), options))
  }
}

function writePlugin() {
  const path = `${OUT}/plugin.jsonl`
  writeFileSync(path, "")
  const add = (text: string) => {
    const out = attempt(() => { const x = parsePluginExport(text); return JSON.stringify(x) })
    appendFileSync(path, JSON.stringify({ input: text, out }) + "\n")
  }
  for (const bad of ["null", "[]", "{}", "{\"document\":5}", "{\"document\":[]}", "not json", "{\"document\":{},", ""]) add(bad)
  for (let seed = 1; seed <= 600; seed++) {
    const r = gen.rng(seed + 90000)
    const g = { components: [] as string[], counter: 0 }
    const input: any = gen.file(seed + 5000).input
    const used: any = {}
    for (let i = r.int(4); i > 0; i--) {
      const n = gen.node(r, g, 1)
      used[r.pick(["9:1", "9:2", "10", "2", "zz"])] = r.chance(0.9) ? (n && typeof n === "object" && !Array.isArray(n) ? { ...n, type: "COMPONENT", ...(r.chance(0.7) ? { key: "kk", description: "d" } : {}), ...(r.chance(0.1) ? { id: "constructor" } : {}) } : n) : r.pick([null, "x", 5])
    }
    const gora: any = { format: "gora-figma-export" }
    if (r.chance(0.8)) gora.usedComponents = used
    if (r.chance(0.8)) gora.variables = r.pick([F5_VARIABLES, { variables: {}, variableCollections: {} }, { variables: { a: 1 } }, null, "v", { variables: { a: { id: "a" } }, variableCollections: {} }])
    if (r.chance(0.7)) gora.images = r.pick([{ a: { file: "media/a.png" } }, {}, null, []])
    if (r.chance(0.7)) gora.renders = r.pick([{ "1:1": { base64: "aGk=" } }, {}, "x"])
    if (r.chance(0.6)) gora.fileKey = r.pick(["KEY", 5, ""])
    if (r.chance(0.6)) gora.exportedAt = r.pick(["2026-01-01T00:00:00Z", null])
    if (r.chance(0.6)) gora.report = r.pick([{ warnings: ["a", 5, "b"] }, { warnings: Array.from({ length: 60 }, (_, i) => `w${i}`) }, { warnings: "x" }, null])
    input.gora = r.chance(0.95) ? gora : r.pick([null, 5, "g", []])
    if (r.chance(0.1)) input.components = r.pick([null, [], "c"])
    add(JSON.stringify(input))
  }
  const keys = ["1:2", "I12:34;56:78", "a b//c", "__x__", "Юникод:1", "", "---", "1;;2", "🎉"]
  writeFileSync(`${OUT}/render-keys.json`, JSON.stringify(keys.map((k) => [k, renderKeyOf(k)])))
}

function writeUrls() {
  const urls = ["https://www.figma.com/file/ABCDEFGHIJ/Name?node-id=1-2", "https://figma.com/design/ABCDEFGHIJKLMNOPQRSTUV/x?node-id=1%3A2&t=1", "  https://www.figma.com/proto/abcdefghij1234?node-id=12:34;56:78  ", "https://www.figma.com/board/abcdefghij1234/", "http://figma.com/file/ABCDEFGHIJ", "https://evil.com/file/ABCDEFGHIJ", "https://www.figma.com.evil.com/file/ABCDEFGHIJ", "https://FIGMA.com/file/ABCDEFGHIJ", "https://figma.com/File/ABCDEFGHIJ", "https://figma.com/file/short", "https://figma.com/file/" + "a".repeat(41), "https://figma.com/file/ABCDEFGHIJ?node-id=abc", "https://figma.com/file/ABCDEFGHIJ?node-id=1-2&node-id=3-4", "https://figma.com/file/ABCDEFGHIJ?node-id=", "figma.com/file/ABCDEFGHIJ", "https://user@figma.com:444/file/ABCDEFGHIJ", "https://figma.com/files/ABCDEFGHIJ", "https://figma.com/file//ABCDEFGHIJ", "https://figma.com/file/ABCDEFGHIJ#x", "https://figma.com/x/../file/ABCDEFGHIJ", "https:\\\\figma.com\\file\\ABCDEFGHIJ", "", "not a url", "https://xn--figma.com/file/ABCDEFGHIJ", "https://figma.com/file/ABCDEFGHI%4A", "\u00a0https://figma.com/file/ABCDEFGHIJ\n", "https://figma.com/file/ABCDEFGHIJ?node-id=1-2-3", "https://figma.com/file/ABCDEFGHIJ?node-id=1+2", "https://figma.com./file/ABCDEFGHIJ"]
  writeFileSync(`${OUT}/urls.json`, JSON.stringify(urls.map((u) => [u, parseFigmaUrl(u)])))
}

/** A document as the disk would give it back. */
function typed(d: any) {
  const o = docOut(d)
  return { ...emptyDocument(), index: parseIndex(o.index), boards: o.boards.map((t: string) => parseBoard(t).board!).filter(Boolean), variables: parseVariables(o.variables), components: parseRecord(o.components), styles: parseRecord(o.styles) } as any
}

function writeMerges() {
  const path = `${OUT}/merge.jsonl`
  writeFileSync(path, "")
  let made = 0
  for (let seed = 1; made < 500 && seed < 4000; seed++) {
    const r = gen.rng(seed + 31337)
    // names cut in the middle of an emoji are left to the import cases: the canvas reader of the port reads them differently
    const a = gen.file(seed), inputText = JSON.stringify(a.input).replaceAll("x".repeat(399) + "🎉tail", "long name")
    let first: any
    try { first = importFigmaFile(JSON.parse(inputText), a.options).doc } catch { continue }
    if (!first.boards.length) continue
    // what the owner did in Gora
    const old = typed(first)
    for (const b of old.boards) {
      if (r.chance(0.3)) b.header.screen = r.pick(["app/home", ""])
      if (r.chance(0.3)) b.header.status = r.pick(["draft", "review", "approved"])
      for (const n of [...b.nodes]) {
        if (r.chance(0.2)) n.gora = r.pick([{ role: "button" }, {}, { note: "n", go: "1:1" }])
        if (r.chance(0.12)) b.nodes.push({ id: r.pick([`g${b.nodes.length}`, `n-${b.nodes.length}`, `${b.nodes.length}:x`]), type: "RECTANGLE", name: "mine", p: r.pick([n.id, `g${b.nodes.length - 1}`, "gone", undefined]), x: 1 })
      }
    }
    const oldTyped = typed(old)
    // the file in Figma changed: nodes and boards gone, renamed, new
    const changed = JSON.parse(inputText)
    const mutate = (n: any) => { if (!n || typeof n !== "object" || !Array.isArray(n.children)) return; n.children = n.children.filter(() => !r.chance(0.15)); n.children.forEach(mutate); if (r.chance(0.1)) n.children.push({ id: `55:${r.int(1000)}`, type: "FRAME", name: "new" }) }
    mutate(changed.document)
    if (r.chance(0.3) && Array.isArray(changed.document.children)) changed.document.children.push({ id: "0:77", type: "CANVAS", name: r.pick(["Страница", "Page 1", "components"]), children: [{ id: "66:1", type: "FRAME", name: "x" }] })
    let fresh: any
    try { fresh = importFigmaFile(changed, a.options).doc } catch { continue }
    const source = r.chance(0.08) ? null : oldTyped
    const oldOut = source ? docOut(source) : null
    const merged = mergeImport(source, fresh)
    appendFileSync(path, JSON.stringify({ old: oldOut, fresh: JSON.stringify(changed), options: JSON.stringify(a.options), out: { ...docOut(merged.doc), stats: JSON.stringify(merged.stats) } }) + "\n")
    made++
  }
}

async function writeBig() {
  mkdirSync(`${OUT}/big`, { recursive: true })
  const big = await gen.bigExport()
  const text = JSON.stringify(big)
  writeFileSync(`${OUT}/big/export.json`, text)
  const x = parsePluginExport(text)
  writeFileSync(`${OUT}/big/plugin.json`, JSON.stringify(x))
  const { doc, report } = importFigmaFile(x.file, { variables: x.variables, fileKey: x.fileKey!, importedAt: "2026-12-04T00:00:00Z" })
  writeFileSync(`${OUT}/big/import.json`, JSON.stringify({ ...docOut(doc), report: JSON.stringify(report), outline: JSON.stringify(outlineOf(x.file)), fonts: JSON.stringify(collectFontUsage(doc.boards)) }))
  console.log("big: bytes", text.length, "boards", report.boards, "nodes", report.nodes, "images", report.imageRefs.length, "instances", JSON.stringify(report.instances), "issues", report.issues.length)
}

// ---- disk ----
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex").slice(0, 24)
function tree(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string, rel: string) => {
    for (const name of readdirSync(dir).sort()) {
      const p = join(dir, name), r = rel ? `${rel}/${name}` : name
      if (r === "design/import") continue
      const st = lstatSync(p)
      if (st.isSymbolicLink()) out.push(`${r} link`)
      else if (st.isDirectory()) { out.push(`${r}/`); walk(p, r) }
      else {
        let data = readFileSync(p)
        if (name === "index.json") data = Buffer.from(data.toString("utf8").replace(/"importedAt":\s*"[^"]*"/, "\"importedAt\":\"T\""))
        out.push(`${r} ${sha(data)}`)
      }
    }
  }
  try { walk(join(root, ".gora"), "") } catch { /* nothing written yet */ }
  return out
}

async function writeDisk() {
  const steps: any[] = []
  const base = "/tmp/fsroot"
  rmSync(base, { recursive: true, force: true })
  mkdirSync(base, { recursive: true })
  const root = base
  const { doc } = importFigmaFile(figmaFixtureFile(), { variables: F5_VARIABLES, fileKey: "FIXTUREKEY00", importedAt: "2026-12-04T00:00:00Z" })
  const doc0 = docOut(doc)
  const step = async (op: string, args: any, run: () => Promise<any>) => {
    const out = await attemptAsync(run)
    steps.push({ op, args, out, tree: tree(root) })
  }
  const media = [gen.picture("a"), gen.picture("b", 10), Buffer.alloc(0)]
  for (const [i, ext] of [[0, "png"], [1, ".PNG"], [2, "svg"], [0, "Jpeg"], [0, "bmp"], [0, ""], [0, "..png"]] as const) await step("media", { data: media[i]!.toString("base64"), ext }, () => writeCanvasMedia(root, media[i]!, ext))
  await step("media-big", { size: 8 * 1024 * 1024 + 1, ext: "png" }, () => writeCanvasMedia(root, Buffer.alloc(8 * 1024 * 1024 + 1), "png"))
  await step("board-nocanvas-page", { dir: "p", text: doc0.boards[0] }, () => writeCanvasBoard(root, "p", doc0.boards[0]!))
  const full = typed(doc)
  await step("document", { doc: doc0, replace: false }, () => writeCanvasDocument(root, full))
  const dir = full.index.pages[0].dir
  const board = full.boards[0]
  const renamed = serializeBoard({ header: { ...board.header, name: "Новое имя" }, nodes: board.nodes.map((n: any, i: number) => (i === 0 ? { ...n, name: "Новое имя" } : n)) })
  const texts: Array<[string, string, string | undefined]> = [
    [dir, renamed, board.header.id], [dir, renamed, undefined], ["..", renamed, undefined], [".", renamed, undefined], ["a/b", renamed, undefined], ["", renamed, undefined],
    [dir, renamed, "9:9"], [dir, "", undefined], [dir, "junk\n{", undefined], [dir, renamed.replace("\"page\":\"" + board.header.page + "\"", "\"page\":\"0:404\""), undefined], ["nope", renamed, undefined],
    [dir, renamed.split("\n")[0]! + "\n" + Array.from({ length: 50 }, (_, i) => `{"id":"q${i}","type":"NOPE","name":1}`).join("\n"), undefined],
    [dir, renamed + "{\"id\":\"zz\",\"type\":\"RECTANGLE\",\"name\":\"z\",\"p\":\"" + board.header.id + "\",\"w\":\"5\"}\n", undefined],
  ]
  for (const [d, text, expect] of texts) await step("board", { dir: d, text, expect: expect ?? null }, async () => { const w = await writeCanvasBoard(root, d, text, expect); return { path: w.path, text: w.text, warnings: JSON.stringify(w.warnings) } })
  const ids = full.boards.map((b: any) => b.header.id)
  for (const moves of [
    [{ id: ids[1], x: 10.5, y: -3 }, { id: ids[2], x: 1, y: 2, section: "Раздел" }, { id: "nope", x: 0, y: 0 }],
    [{ id: ids[2], x: 1, y: 2 }, { id: ids[1], x: 10.5, y: -3 }],
    [{ id: ids[2], x: 1, y: 2, section: null }, { id: ids[0], x: 0, y: 0, section: "" }],
  ]) await step("place", { moves }, async () => { const p = await placeCanvasBoards(root, moves as any); return { moved: p.moved, keys: Object.keys(p.keys) } })
  await step("delete", { dir, id: ids[3], name: full.boards[3].header.name }, () => deleteCanvasBoard(root, dir, full.boards[3].header))
  await step("delete", { dir, id: ids[3], name: full.boards[3].header.name }, () => deleteCanvasBoard(root, dir, full.boards[3].header))
  await step("delete", { dir: "nope", id: "1:1", name: "x" }, () => deleteCanvasBoard(root, "nope", { id: "1:1", name: "x" }))
  await step("delete", { dir: "a/b", id: "1:1", name: "x" }, () => deleteCanvasBoard(root, "a/b", { id: "1:1", name: "x" }))
  // a second document: renamed boards, dotted ids (the stale rule takes the last dot part), a board too large, a page missing
  const second = typed(doc)
  second.boards = second.boards.slice(0, 4).map((b: any) => ({ header: { ...b.header, name: b.header.name + " 2" }, nodes: b.nodes }))
  const dot = (id: string, name: string, page: string) => ({ header: { id, name, page, x: 0, y: 0 }, nodes: [{ id, type: "FRAME", name, w: 10, h: 10 }] })
  const page = second.index.pages[0].id
  second.boards.push(dot("a.7", "dotted", page), dot("b.7", "other dotted", page), dot("big", "big", page), dot("lost", "lost", "0:404"))
  second.boards.at(-2).nodes[0].ext = { blob: "x".repeat(2 * 1024 * 1024) }
  const secondTexts = (d: any) => ({ index: serializeIndex(d.index), variables: serializeVariables(d.variables), components: serializeRecord(d.components), styles: serializeRecord(d.styles), boards: d.boards.map(serializeBoard) })
  await step("document", { doc: secondTexts(second), replace: false }, () => writeCanvasDocument(root, second))
  const third = typed(doc)
  third.boards = [dot("z.7", "third", page), dot("1:1", "F1 again", page)]
  await step("document", { doc: secondTexts(third), replace: false }, () => writeCanvasDocument(root, third))
  await step("document", { doc: secondTexts(third), replace: true }, () => writeCanvasDocument(root, third, { replace: true }))
  const empty = typed(doc)
  empty.boards = []
  await step("document", { doc: secondTexts(empty), replace: false }, () => writeCanvasDocument(root, empty))
  await step("document", { doc: secondTexts(empty), replace: true }, () => writeCanvasDocument(root, empty, { replace: true }))
  await step("document", { doc: secondTexts(full), replace: true }, () => writeCanvasDocument(root, full, { replace: true }))
  // something in the way
  mkdirSync(join(root, ".gora/design/canvas/media/0000000000000000.png"), { recursive: true })
  await step("mkdir-blocker", {}, async () => null)
  writeFileSync(join(root, ".gora/design/canvas/pages/blocked"), "file")
  const blocked = typed(doc)
  blocked.index.pages = [{ id: page, name: "P", dir: "blocked" }]
  await step("write-blocker", { path: ".gora/design/canvas/pages/blocked", text: "file" }, async () => null)
  await step("document", { doc: secondTexts(blocked), replace: false }, () => writeCanvasDocument(root, blocked))
  await step("root-missing", {}, () => writeCanvasMedia(root + "/nope", media[0]!, "png"))
  writeFileSync(`${OUT}/disk.json`, JSON.stringify(steps))
  rmSync(base, { recursive: true, force: true })
  console.log("disk steps", steps.length, steps.filter((s) => "error" in s.out).length, "errors")
}

async function writeInbox() {
  const root = "/tmp/inbox"
  rmSync(root, { recursive: true, force: true })
  const stamp = "20261204-101500"
  const dir = join(root, ".gora/design/import", stamp)
  const put = (rel: string, data: string | Buffer) => { mkdirSync(dirname(join(dir, rel)), { recursive: true }); writeFileSync(join(dir, rel), data) }
  const fixture: any = figmaFixtureFile()
  const exportOf = (file: any) => JSON.stringify({ ...file, name: "Макет \"A\" \\ 1", gora: { format: "gora-figma-export", fileKey: "FIXTUREKEY00", variables: F5_VARIABLES, images: { IMGWIDE: { file: "media/IMGWIDE.png" } }, renders: {}, report: { warnings: ["from the plugin"] } } })
  const first = exportOf(fixture)
  put("export.json", first)
  put("media/IMGWIDE.png", gen.picture("wide"))
  // other inbox entries for the list
  for (const [s, head] of [["20261203-000001", "{\"name\":\"bad \\q escape\"}"], ["20261203-000002-7", "no name here"], ["20261203-000003", "{ \"name\" : \"Ünïcode ✓\" }"], ["bad-stamp", "{\"name\":\"no\"}"], ["20261202-000000", "{\"name\":\"\"}"]]) { mkdirSync(join(root, ".gora/design/import", s!), { recursive: true }); writeFileSync(join(root, ".gora/design/import", s!, "export.json"), head!) }
  mkdirSync(join(root, ".gora/design/import", "20261201-000000"), { recursive: true })
  const list = await listInbox(root)
  const outline = JSON.stringify(await inboxOutline(root, stamp))
  const runs: any[] = []
  const run = async (exportText: string, frames: string[] | undefined) => {
    clearCachedExport()
    put("export.json", exportText)
    const progress: string[] = []
    const out = await attemptAsync(async () => JSON.stringify(await importFromInbox(root, stamp, frames, { fonts: false, fidelity: false }, { progress: (p) => progress.push(`${p.phase} ${p.done}/${p.total}`) })))
    runs.push({ export: exportText, frames: frames ?? [], out, progress, tree: tree(root) })
  }
  await run(first, undefined)
  // the owner adds notes in Gora, the designer removes a board's node and renames a frame
  const canvas = await readCanvas(root)
  const edits: any[] = []
  for (const [i, b] of canvas.doc.boards.entries()) {
    if (i > 2) break
    const nodes = b.nodes.map((n, j) => (j === 1 || j === 2 ? { ...n, gora: { role: "button", note: `note ${j}` } } : n))
    nodes.push({ id: `mine-${i}`, type: "RECTANGLE", name: "mine", p: b.nodes[0]!.id, x: 3, y: 4, w: 5, h: 6 } as any)
    const text = serializeBoard({ header: { ...b.header, screen: "web/home", status: "review" }, nodes })
    const dirName = canvas.doc.index.pages.find((p) => p.id === b.header.page)!.dir
    await writeCanvasBoard(root, dirName, text)
    edits.push({ dir: dirName, text })
  }
  const changed = JSON.parse(JSON.stringify(fixture))
  const frames = changed.document.children[0].children
  frames[0].children.splice(0, 2)
  frames[1].name = "Renamed frame"
  frames.splice(3, 1)
  await run(exportOf(changed), undefined)
  await run(exportOf(changed), ["1:1"])
  await run(exportOf({ ...fixture, document: { type: "DOCUMENT", children: [] } }), undefined)
  writeFileSync(`${OUT}/inbox.json`, JSON.stringify({ picture: gen.picture("wide").toString("base64"), list: JSON.stringify(list), others: ["20261203-000001", "20261203-000002-7", "20261203-000003", "bad-stamp", "20261202-000000"].map((s) => [s, readFileSync(join(root, ".gora/design/import", s, "export.json"), "utf8")]), outline, edits, runs }))
  console.log("inbox runs", runs.map((r) => ("ok" in r.out ? "ok" : r.out.error)).join(" | "))
  rmSync(root, { recursive: true, force: true })
}

async function writeRest() {
  const runs: any[] = []
  for (const mode of ["plain", "variables", "no-fills", "no-file"]) {
    const root = "/tmp/rest"
    rmSync(root, { recursive: true, force: true })
    mkdirSync(root, { recursive: true })
    const client: any = {
      getFile: async () => { if (mode === "no-file") throw new Error("Figma answered 404"); return { ...figmaFixtureFile(), ...(mode === "plain" ? { skipped: ["9:9", "8:8", "7:7", "6:6", "5:5", "4:4"] } : {}) } },
      getVariables: async () => (mode === "variables" ? F5_VARIABLES : null),
      getImageFills: async () => { if (mode === "no-fills") throw new Error("403"); return { IMGWIDE: "u1" } },
      download: async () => ({ bytes: gen.picture("wide") }),
      getRenders: async () => ({}),
    }
    const progress: string[] = []
    const out = await attemptAsync(async () => JSON.stringify(await importFromRest(root, client, { fileKey: "FIXTUREKEY00", nodeIds: mode === "variables" ? ["1:1", "2:1"] : [] }, { fonts: false, fidelity: false }, { progress: (p) => progress.push(`${p.phase} ${p.done}/${p.total}`) })))
    runs.push({ mode, out, progress, tree: tree(root) })
    rmSync(root, { recursive: true, force: true })
  }
  writeFileSync(`${OUT}/rest.json`, JSON.stringify({ file: JSON.stringify(figmaFixtureFile()), variables: JSON.stringify(F5_VARIABLES), picture: gen.picture("wide").toString("base64"), runs }))
}

async function main() {
  mkdirSync(OUT, { recursive: true })
  writeImports()
  writePlugin()
  writeUrls()
  writeMerges()
  await writeBig()
  await writeDisk()
  await writeInbox()
  await writeRest()
  console.log("done")
}
main().catch((e) => { console.error(e); process.exit(1) })
