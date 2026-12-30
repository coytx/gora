// Golden dump of the TypeScript canvas core for tests/parity.rs. Run: ts.sh crates/canvas/tests/golden/dump.ts
// Writes /golden/canvas-core/{cases-*.json, root/, hostile/, unsafe-*}. Deterministic (seeded).
import { createHash } from "node:crypto"
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { join, relative } from "node:path"
import * as F from "/src/src/shared/design-canvas/format"
import * as V1 from "/src/src/shared/design-canvas/format-v1"
import { migrateV1Frame } from "/src/src/shared/design-canvas/migrate-v1"
import * as QA from "/src/src/shared/design-canvas/qa"
import * as S from "/src/src/shared/design-canvas/sections"
import * as G from "/src/src/shared/design-canvas/geometry"
import * as T from "/src/src/shared/design-canvas/transform"
import * as VR from "/src/src/shared/design-canvas/variables"
import * as TK from "/src/src/shared/design-canvas/tokens"
import * as BB from "/src/src/shared/design-canvas/brand-bridge"
import * as UK from "/src/src/shared/design-canvas/uikit"
import * as E from "/src/src/shared/design-canvas/edit"
import * as L from "/src/src/shared/design-canvas/links"
import { translit } from "/src/src/shared/design-canvas/translit"
import { projectInteractions } from "/src/src/shared/design-canvas/prototype"
import { mediaRefsOf } from "/src/src/shared/design-canvas/media"
import { canonicalEndpointRef } from "/src/src/shared/design"
import * as STORE from "/src/src/main/lib/design/canvas-store"
import { loadFixtures, loadUnknown } from "/src/src/shared/design-canvas/__tests__/fixtures"
import { sampleFrames } from "/src/src/shared/design-canvas/__tests__/sample-frames"

const OUT = "/golden/canvas-core"
rmSync(OUT, { recursive: true, force: true })
mkdirSync(OUT, { recursive: true })

// ---- deterministic randomness ----
let seed = 20261225
const rnd = (): number => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
const int = (n: number): number => Math.floor(rnd() * n)
const pick = <T>(a: readonly T[]): T => a[int(a.length)]!
const some = <T>(a: readonly T[], n: number): T[] => Array.from({ length: n }, () => pick(a))

type Case = { op: string; in: unknown; out: unknown }
const files: Record<string, Case[]> = {}
let current: Case[] = []
const section = (name: string) => { current = files[name] = [] }
const add = (op: string, input: unknown, out: unknown) => { current.push({ op, in: input, out: out === undefined ? null : out }) }

// ---- boards ----
const sampleRoot = "/data/sample-design"
const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith(".jsonl") ? [join(dir, e.name)] : []))
const sampleFiles = walk(sampleRoot).sort()
const boardOut = (text: string) => {
  const r = F.parseBoard(text)
  const b = r.board
  return {
    ok: r.ok, errors: r.errors, warnings: r.warnings,
    s: b ? F.serializeBoard(b) : null,
    rev: b ? QA.qaRev(b) : null,
    file: b ? F.boardFileName(b.header) : null,
    comps: b ? UK.componentRevs(b, (nodes) => QA.nodesRev(nodes)) : null,
    gate: b ? QA.reviewGate(b) : null,
  }
}
section("sample-boards")
for (const f of sampleFiles) add("boardFile", relative(sampleRoot, f), boardOut(readFileSync(f, "utf8")))

section("fixtures")
const fx = loadFixtures()
for (const b of [...fx.doc.boards, ...loadUnknown().doc.boards]) {
  const text = F.serializeBoard(b)
  add("board", text, boardOut(text))
  add("boardObject", text, { s: text, rev: QA.qaRev(b) })
}
add("media", fx.doc.boards.map((b) => F.serializeBoard(b)), mediaRefsOf(fx.doc.boards))

// ---- mutated boards ----
const POOL: unknown[] = [null, true, false, 0, -1, 1, 2, 1.23456789, -0.00005, 0.00005, 1e21, 1e-7, 1234567.891011, "12", "12.5px", " 3 ", "0x10", "1e3", "Infinity", "NaN", "", "abc", "#fff", "#FFAA00", "#ffaa0080", "#FFAA0080cc", "rgb(1,2,3)", "$accent", "$bg/0.4", "$bad name", "$", [], [1, 2, 3], [1, 2, 3, 4], [[1, 0, 0], [0, 1, 0]], {}, { type: "SOLID", color: "#ABC123" },
  [{ type: "SOLID", color: "#ABCDEF", opacity: "0.5", zzz: 1.000001, "3": 4 }], "MIN", "CENTER", "HORIZONTAL", "NONE", "AUTO", "SOLID", "IMAGE", "x".repeat(121), "x".repeat(401), "😀".repeat(70), "Ёж · кот", "a\u0000b\u001f\u007f\u2028", { b: 1, a: 2, "2": 3, "1": 4 }, { type: "ON_CLICK" }, { kind: "list", endpoint: "GET /a" }]
const kitchen = () => ({
  id: "k:1", type: "FRAME", name: "Kitchen", p: "1:1", x: 1, y: 2.345678, w: 100, h: 50, rotation: 15, flip: "x", visible: false, locked: true, opacity: 0.5, blendMode: "MULTIPLY", isMask: true, maskType: "ALPHA", clipsContent: true,
  constraints: { horizontal: "MAX", vertical: "CENTER" }, layoutMode: "HORIZONTAL", layoutWrap: "WRAP", primaryAxisSizingMode: "AUTO", counterAxisSizingMode: "AUTO", primaryAxisAlignItems: "SPACE_BETWEEN", counterAxisAlignItems: "BASELINE", counterAxisAlignContent: "SPACE_BETWEEN",
  paddingLeft: 1, paddingRight: 2, paddingTop: 3, paddingBottom: 4, itemSpacing: 5, counterAxisSpacing: 6, itemReverseZIndex: true, strokesIncludedInLayout: false, gridColumnCount: 2, gridRowCount: 2, gridColumnGap: 1, gridRowGap: 1, gridColumnsSizing: "1fr 1fr", gridRowsSizing: "auto",
  layoutPositioning: "ABSOLUTE", layoutAlign: "STRETCH", layoutGrow: 1, layoutSizingHorizontal: "FILL", layoutSizingVertical: "HUG", minWidth: 1, maxWidth: 2, minHeight: 3, maxHeight: 4, gridChildHorizontalAlign: "CENTER", gridChildVerticalAlign: "MAX", gridRowSpan: 1, gridColumnSpan: 2, gridRowAnchorIndex: 0, gridColumnAnchorIndex: 1,
  fills: [{ type: "GRADIENT_LINEAR", visible: false, opacity: 0.5, blendMode: "NORMAL", gradientStops: [{ position: 0, color: "#FFF" }, { position: 1, color: "$accent" }], gradientHandlePositions: [{ x: 0, y: 0 }, { x: 1, y: 1 }], extraKey: 1.0000001 }, { type: "IMAGE", imageRef: "media/a.png", scaleMode: "FILL", imageTransform: [[1, 0, 0], [0, 1, 0]], scalingFactor: 1 }],
  strokes: [{ type: "SOLID", color: "#112233" }], strokeWeight: 1.5, strokeAlign: "CENTER", individualStrokeWeights: { top: 1, right: 2, bottom: 3, left: 4 }, strokeDashes: [1, 2], strokeCap: "ROUND", strokeJoin: "BEVEL",
  cornerRadius: 4, rectangleCornerRadii: [1, 2, 3, 4], cornerSmoothing: 0.6, effects: [{ type: "DROP_SHADOW", visible: true, color: "#00000040", offset: { x: 0, y: 4 }, radius: 8, spread: 0, blendMode: "NORMAL", q: 1 }],
  characters: "Привет 😀 world", style: { fontFamily: "Inter", fontPostScriptName: null, fontWeight: 600, fontSize: 14, italic: false, textCase: "UPPER", textDecoration: "UNDERLINE", letterSpacing: 0.123456, lineHeightPx: 20.00005, lineHeightPercentFontSize: 120, lineHeightUnit: "PIXELS", textAlignHorizontal: "LEFT", textAlignVertical: "TOP", textAutoResize: "HEIGHT", textTruncation: "ENDING", maxLines: 2, paragraphSpacing: 1, paragraphIndent: 1, fills: [{ type: "SOLID", color: "#000000" }], hyperlink: { type: "URL", url: "https://a.b" }, opentypeFlags: { LIGA: 0, SS01: 1.000001, "5": 1 }, zz: [1.000001] },
  characterStyleOverrides: [0, 1, 1], styleOverrideTable: { "1": { fontWeight: 700 }, a: { italic: true } }, fillGeometry: [{ path: "M0 0L1 1Z", windingRule: "NONZERO", overrideID: 3 }], strokeGeometry: [], booleanOperation: "UNION", arcData: { startingAngle: 0, endingAngle: 6.283185307, innerRadius: 0.5 }, pointCount: 5, starInnerRadius: 0.38,
  componentId: "9:9", componentProperties: { "Label#1:0": { type: "TEXT", value: "a" }, n: 1.000001 }, overrides: { "3:4": { characters: "x", fills: [{ type: "IMAGE", imageRef: "media/o.png" }] }, "3:4;5:6": { visible: false } }, variantProperties: { State: "Default", "10": "x", "2": "y" },
  interactions: [{ trigger: { type: "AFTER_TIMEOUT", timeout: 0.8 }, actions: [{ type: "NODE", destinationId: "2:1", navigation: "NAVIGATE", transition: { type: "DISSOLVE", duration: 0.3 }, preserveScrollPosition: false }], extra: 1.000001 }, { trigger: null }],
  gora: { role: "button", bind: { kind: "list", endpoint: "endpoint:GET /api/orders", data: "orders", path: "items", as: "text", item: "i", form: "f", field: "x", on: "click", args: { id: "$row.id", "2": "b" }, states: { loading: "1:1", empty: "2:1", error: "3:1" }, planned: true, by: "agent", zzz: 1 }, go: "screen:web/cart", data: { z: 1, a: 1.000001 }, note: "n", icon: "home", kit: "btn", custom: 1.000001 },
  ext: { zeta: 1, alpha: { d: 1, c: [{ b: 1, a: 2 }] }, "10": 1, "9": 2 },
})
/** Walks a random path and replaces, deletes or adds there. */
const mutate = (value: any, depth = 0): void => {
  const keys = Object.keys(value)
  if (keys.length === 0) { if (Array.isArray(value)) value.push(pick(POOL)); else value[pick(["a", "type", "color", "x", "7", "kind"])] = pick(POOL); return }
  const k: any = Array.isArray(value) ? int(value.length) : pick(keys)
  const child = value[k]
  if (child && typeof child === "object" && rnd() < 0.72 && depth < 6) return mutate(child, depth + 1)
  const roll = rnd()
  if (roll < 0.7) value[k] = structuredClone(pick(POOL))
  else if (roll < 0.82) { if (Array.isArray(value)) value.splice(k, 1); else delete value[k] }
  else if (roll < 0.94) { if (Array.isArray(value)) value.push(structuredClone(child)); else value[pick(["foo", "10", "constructor", "Zed", "ext", "type", "color", "visible", "Ключ"])] = structuredClone(pick(POOL)) }
  else value[k] = typeof child === "string" ? child + pick(["", "!", "х".repeat(80)]) : typeof child === "number" ? child + pick([0.00001, 1e9, -0.5]) : structuredClone(child)
}
section("mutations")
const header = () => ({ v: 2, kind: "board", id: "1:1", name: "Доска", page: "0:1", x: 1.5, y: -2, screen: "screen:web/cart", dev: "m390", section: "S", status: "draft", qa: { check: { rev: "abc", errors: 0, warns: 1, measured: true, at: 5 }, shots: { light: { rev: "abc", scale: 2, at: 6 }, dark: { rev: "abd", scale: 2, at: 7 } }, critic: { rev: "abc", blockers: 1, majors: 2, at: 8, summary: "s", rounds: 2 }, comps: { light: { a: "r" }, critic: { b: "q", "2": "w" } } } })
const root = () => ({ id: "1:1", type: "FRAME", name: "root", w: 390, h: 844, fills: [{ type: "SOLID", color: "$bg" }] })
const parsedRt = sampleFiles.map((f) => readFileSync(f, "utf8"))
const lineStrings = ["", "   ", "{", "[1,2]", "5", "\"x\"", "null", "{\"id\":\"a\"}", "{\"type\":\"FRAME\"}", "{\"id\":\"bad id\",\"type\":\"TEXT\"}", "{\"id\":\"q\",\"type\":\"NOPE\",\"name\":5}", "{\"id\":\"q\",\"type\":7}", "{\"id\":\"s\",\"type\":\"TEXT\",\"characters\":\"\\ud83d\"}", "{\"id\":\"inf\",\"type\":\"TEXT\",\"x\":1e400}", "{\"id\":\"dup\",\"type\":\"TEXT\",\"x\":1,\"x\":2}", "{\"id\":\"pr\",\"type\":\"TEXT\",\"__proto__\":{\"a\":1},\"ext\":{\"__proto__\":1,\"b\":2}}", "{\"id\":\"p1\",\"type\":\"FRAME\",\"p\":\"p2\"}", "{\"id\":\"p2\",\"type\":\"FRAME\",\"p\":\"p1\"}", "{\"id\":\"p3\",\"type\":\"FRAME\",\"p\":\"p3\"}", "{\"id\":\"p4\",\"type\":\"FRAME\",\"p\":\"none\"}", "{\"id\":\"p5\",\"type\":\"FRAME\",\"p\":5}"]
for (let i = 0; i < 2500; i++) {
  const h: any = header(); const nodes: any[] = [root()]
  const n = 1 + int(5)
  for (let j = 0; j < n; j++) {
    const node: any = rnd() < 0.6 ? kitchen() : (() => { const lines = pick(parsedRt).split("\n").filter(Boolean); try { return JSON.parse(lines[1 + int(Math.max(1, lines.length - 1))] ?? "{}") } catch { return kitchen() } })()
    node.id = rnd() < 0.1 ? "1:1" : `n:${j}`; if (rnd() < 0.8) node.p = "1:1"
    for (let m = int(4); m > 0; m--) mutate(node)
    nodes.push(node)
  }
  if (rnd() < 0.35) for (let m = 1 + int(3); m > 0; m--) mutate(h)
  if (rnd() < 0.1) mutate(nodes[0])
  const lines = [JSON.stringify(h), ...nodes.map((x) => JSON.stringify(x))]
  if (rnd() < 0.25) lines.splice(1 + int(lines.length), 0, pick(lineStrings))
  if (rnd() < 0.05) lines.splice(1 + int(lines.length), 0, ...some(lineStrings, 4))
  let text = lines.join(pick(["\n", "\n", "\n", "\r\n"])) + pick(["\n", "", "\n\n  \n"])
  if (rnd() < 0.03) text = text.slice(0, int(text.length))
  add("board", text, boardOut(text))
}
for (const t of ["", "\n\n", "x", "{}", "[]", "null", "{\"v\":1}", "\ufeff" + JSON.stringify(header()) + "\n" + JSON.stringify(root()), JSON.stringify(header()), JSON.stringify(header()) + "\n" + lineStrings.join("\n")]) add("board", t, boardOut(t))

// ---- v1 frames and JSON error messages ----
section("v1")
const v1Out = (text: string) => {
  const r = V1.parseFrame(text)
  return { ok: r.ok, errors: r.errors, warnings: r.warnings, s: r.frame ? V1.serializeFrame(r.frame) : null, board: r.frame ? F.serializeBoard(migrateV1Frame(r.frame)) : null }
}
const samples = sampleFrames().map((f) => V1.serializeFrame(f))
for (const t of samples) add("v1", t, v1Out(t))
const V1POOL: unknown[] = [null, true, false, 0, 1, -1, 2.345, 100, 950, 20001, "12px", " 7 PX ", "-3.5", "1.", "+1", "true", "0", "", "abc", "$accent", "$mutd", "$zzz", " #fff ", "red", "rgb(1, 2, 3)", "url(x)", "left", "right", "cover", "contain", "text", "rect", "image", "icon", "button", "input", "media/a.png", "gora-asset://x/y", "http://x/a.png", "screen:web/cart", "screen:Web/cart", "m390", "M390", "x".repeat(41), "x".repeat(2001), [], {}, { a: 1 }, 1e21]
for (let i = 0; i < 2000; i++) {
  const lines: any[] = pick(samples).trim().split("\n").map((l) => JSON.parse(l))
  const picked = [lines[0], ...some(lines.slice(1), 1 + int(5)).map((x) => structuredClone(x))]
  for (let m = 1 + int(5); m > 0; m--) {
    const target = picked[rnd() < 0.3 ? 0 : int(picked.length)]
    const key = rnd() < 0.7 && Object.keys(target).length ? pick(Object.keys(target)) : pick(["v", "screen", "dev", "w", "h", "title", "bg", "x", "y", "id", "t", "p", "text", "ph", "size", "weight", "color", "align", "fill", "r", "stroke", "sw", "src", "fit", "name", "go", "bind", "note", "hide", "lock", "zzz", "constructor", "5"])
    if (rnd() < 0.15) delete target[key]
    else if (rnd() < 0.12) target[key] = picked[1]?.id ?? "a"
    else target[key] = structuredClone(pick(V1POOL))
  }
  if (rnd() < 0.08) picked.shift()
  const text = picked.map((x) => JSON.stringify(x))
  if (rnd() < 0.2) text.splice(int(text.length), 0, pick(["", "nope", "[1]", "{\"t\":", "  "]))
  const joined = (rnd() < 0.05 ? "\ufeff" : "") + text.join(pick(["\n", "\r\n"]))
  add("v1", joined, v1Out(joined))
}
const ALPHA = ["{", "}", "[", "]", "\"", ",", ":", "0", "1", "9", ".", "e", "E", "+", "-", "t", "r", "u", "f", "a", "l", "s", "n", " ", "\\", "\t", "x", "ы", "😀", "true", "null", "\"a\":", "\\u", "\u0001", "\r"]
for (let i = 0; i < 6000; i++) {
  const text = (rnd() < 0.3 ? "{\"v\":1,\"screen\":\"screen:web/a\",\"dev\":\"m390\",\"w\":1,\"h\":1" : "") + some(ALPHA, 1 + int(rnd() < 0.7 ? 8 : 40)).join("")
  add("v1", text, v1Out(text))
}

// ---- metadata files ----
section("meta")
const sampleCanvas = join(sampleRoot, "canvas")
const read = (p: string): string | null => { try { return readFileSync(p, "utf8") } catch { return null } }
const metaTexts = { index: read(join(sampleCanvas, "index.json")), variables: read(join(sampleCanvas, "variables.json")), components: read(join(sampleCanvas, "components.json")), styles: read(join(sampleCanvas, "styles.json")) }
const metaOut = (kind: string, text: string | null) => {
  if (kind === "index") return F.serializeIndex(F.parseIndex(text))
  if (kind === "variables") { try { return F.serializeVariables(F.parseVariables(text)) } catch { return "throws" } }
  return F.serializeRecord(F.parseRecord(text))
}
const seeds: Record<string, unknown> = {
  index: { v: 2, source: { fileKey: "K", name: "n", version: "1" }, pages: [{ id: "0:1", name: "A", dir: "a", backgroundColor: "#fff", flowStartingPoints: [{ nodeId: "1:1", name: "f" }], prototypeDevice: { type: "PRESET", size: { w: 1, h: 2 } } }, { id: "0:2", name: "B", dir: ".." }] },
  variables: { collections: [{ id: "c", name: "C", modes: [{ modeId: "l", name: "Light" }], defaultModeId: "l", variables: [{ id: "v", name: "accent", type: "COLOR", values: { l: "#ABCDEF", "2": "12", d: true, e: 1.000001, f: "text" } }] }] },
  components: { "1:2": { name: "Btn", key: "k", description: "d" }, "10": { name: "x" }, "9": { b: 1, a: [{ d: 1, c: 2 }] } },
}
for (const [kind, text] of Object.entries(metaTexts)) { add(kind, text, metaOut(kind, text)) }
for (const kind of ["index", "variables", "components"]) {
  for (const t of [null, "", "x", "null", "5", "[]", "{}", "\"s\""]) add(kind, t, metaOut(kind, t))
  for (let i = 0; i < 700; i++) {
    const v: any = structuredClone(seeds[kind])
    for (let m = int(4); m > 0; m--) mutate(v)
    const t = JSON.stringify(v)
    add(kind, t, metaOut(kind, t))
  }
}

// ---- sections ----
section("sections")
const NAMES = ["Каталог · фильтры · телефон (v2)", "Каталог · фильтры · компьютер", "Каталог", "Cart — mobile", "Cart | Desktop v2", "Cart - web 1200", "  Профиль (черновик) ", "Phone", "Телефон", "Мобильная версия · Телефон", "a/b / планшет", "", "Оплата–ПК", "x".repeat(130)]
const sboard = (i: number) => ({ id: `b${i}`, name: pick(NAMES), x: pick([0, 96, 486, 1000, 2000.5, -300, int(5000)]), y: pick([0, 176, 1000, 5000, int(3000)]), w: pick([390, 1200, 360]), h: pick([0, 844, 2000, -1, 4000.5]), ...(rnd() < 0.45 ? { section: pick(["A", "B", "Каталог", ""]) } : {}), ...(rnd() < 0.45 ? { screen: pick(["screen:web/a", "screen:web/b", ""]) } : {}) })
for (let i = 0; i < 1500; i++) {
  const boards = Array.from({ length: int(9) }, (_, k) => sboard(k))
  const extra = { ...sboard(99), id: "new" }
  const target = boards.length ? pick(boards) : extra
  add("sectionNameOf", extra.name, S.sectionNameOf(extra.name))
  add("sectionsFor", boards, [...S.sectionsFor(boards)])
  add("sectionFrames", boards, [...S.sectionFrames(boards)])
  add("arrangeSections", boards, S.arrangeSections(boards))
  add("sectionAt", { boards, moved: { ...target, x: target.x + int(2000) - 1000, y: target.y + int(1000) - 500 } }, null)
  const c = current[current.length - 1]!; c.out = S.sectionAt(boards, (c.in as any).moved)
  const sec = pick(["A", "B", "Каталог", "New"])
  add("placeInSection", { boards, id: target.id, section: sec }, S.placeInSection(boards, target.id, sec))
  add("tidySection", { boards, section: sec }, S.tidySection(boards, sec))
  add("placeNewBoard", { boards, board: extra }, S.placeNewBoard(boards, extra))
}

// ---- geometry, transforms, scalars ----
section("geometry")
const num = () => pick([0, 1, -1, 0.5, int(2000) - 500, rnd() * 800 - 200, 390, 844, 1e-7])
const box = () => ({ x: num(), y: num(), w: Math.abs(num()), h: Math.abs(num()) })
const HANDLE = () => pick(G.HANDLES)
for (let i = 0; i < 2000; i++) {
  const zoom = pick([0.03, 0.5, 1, 2.7, 4])
  const view = { x: num(), y: num(), zoom }
  const b = box(), frame = { x: 0, y: 0, w: 390, h: 844 }, others = Array.from({ length: int(4) }, box), h = HANDLE()
  const dx = num(), dy = num()
  const o = { min: pick([undefined, 8]), keepRatio: rnd() < 0.3, fromCenter: rnd() < 0.3, grid: pick([undefined, 0, 4, 8]), threshold: pick([undefined, 2, 20]), disabled: rnd() < 0.1 }
  add("zoomAt", [view, num(), { x: dx, y: dy }], null); current.at(-1)!.out = G.zoomAt(view, (current.at(-1)!.in as any)[1], { x: dx, y: dy })
  add("fitView", [b, 1200, 800, 48, pick([0, 40])], null); { const c = current.at(-1)!; c.out = G.fitView(b, { w: 1200, h: 800 }, 48, (c.in as any)[4]) }
  add("boundsOf", others, G.boundsOf(others))
  add("resizeBox", [b, h, dx, dy, o], G.resizeBox(b, h, dx, dy, o))
  add("snapMove", [b, frame, others, zoom, o], G.snapMove(b, frame, others, zoom, o))
  add("snapResize", [b, h, frame, others, zoom, o], G.snapResize(b, h, frame, others, zoom, o))
  const mode = pick(["move" as const, h])
  add("dragGesture", [b, mode, dx, dy, zoom, frame, others, o], G.dragGesture(b, mode, dx, dy, { zoom }, frame, others, o))
  const rot = pick([0, 30, 45, 90, 180, -17.5, rnd() * 360])
  add("resizeRotated", [b, rot, h, dx, dy, zoom, o], G.resizeRotated({ ...b, rotation: rot }, h, dx, dy, zoom, o))
  const p = { x: b.x + pick([0, b.w / 2, b.w, 3]), y: b.y + pick([0, b.h / 2, b.h, -3]) }
  add("hitHandle", [b, p, zoom, 8], G.hitHandle(b, p, zoom))
  add("roundBox", b, G.roundBox(b))
  const flip = pick([undefined, "x" as const, "y" as const])
  add("linOf", [rot, flip ?? null], T.linOf({ rotation: rot, flip }))
  const m1 = T.linOf({ rotation: rot, flip }), m2 = T.linOf({ rotation: num() })
  add("lin", [m1, m2, dx, dy], { mul: T.mulLin(m1, m2), inv: T.invLin(m1), apply: T.applyLin(m1, { x: dx, y: dy }), id: T.isIdentity(m1), parent: G.parentSpaceDelta(m2, dx, dy) })
  const a = pick([[[1, 0, 5], [0, 1, 6]], [[-1, 0, 5], [0, 1, 6]], [[1, 0, 0], [0, -1, 0]], [[m1[0], m1[2], dx], [m1[1], m1[3], dy]], [[num(), num(), num()], [num(), num(), num()]]])
  const q = [[m2[0], m2[2], num()], [m2[1], m2[3], num()]]
  add("affine", [a, q], { d: T.decomposeTransform(a), mul: T.affineMul(a, q), inv: T.affineInv(a), parse: T.parseTransform(a) })
}
for (const t of [null, 1, "a", [], [[1, 2, 3]], [[1, 2, 3], [4, 5]], [[1, 2, 3], [4, 5, "6"]], [[1, 2, 3], [4, 5, 6]], [[1, 2, 3], [4, 5, 6], [7, 8, 9]]]) add("parseTransform", t, T.parseTransform(t))
for (const f of sampleFiles.slice(0, 120)) { const b = F.parseBoard(readFileSync(f, "utf8")).board; if (b) { const boxes = G.modelBoxes(b); const p = { x: int(400), y: int(800) }; add("modelBoxes", [relative(sampleRoot, f), p], { boxes: [...boxes], hit: G.hitTest(b, boxes, p)?.id ?? null }) } }

section("text")
const CHARS = [..."abzAZ019 -_.·|/—–:;()!?%#$", "а", "б", "ё", "Ё", "ж", "Ж", "щ", "Щ", "ъ", "ь", "э", "ю", "я", "і", "ї", "є", "ґ", "Ґ", "İ", "ǅ", "é", "e\u0301", "ﬁ", "２", "Ⅻ", "😀", "ß", "Σ", "漢", " ", "\n", "K", "ſ"]
const word = () => some(CHARS, int(30)).join("")
for (let i = 0; i < 3000; i++) {
  const s = word()
  add("translit", s, translit(s))
  add("boardFileName", [pick(["1:1", "I2:3;4:5", "a.b_c-d"]), s], null); { const c = current.at(-1)!; const [id, name] = c.in as string[]; c.out = F.boardFileName({ id: id!, name: name! }) }
}
const ENDPOINTS = ["endpoint:GET /api/orders", "endpoint:POST /a/:id/b", "endpoint:api/PUT /A/{X}/<int:id>/[slug]?q=1#f", "endpoint:GET  /x//y/", "endpoint:DELETE /", "GET /a", "endpoint:get /a", "endpoint:PATCH /:id?{[0-9]+}", "  endpoint:HEAD\t/Ы/:Я  ", "endpoint:OPTIONS /a b", "endpoint:u-1/GET /v?"]
for (const e of ENDPOINTS) add("endpoint", e, canonicalEndpointRef(e))
for (let i = 0; i < 1500; i++) { const e = "endpoint:" + pick(["", "api/", "x-1/", "X/"]) + pick(["GET", "POST", "TRACE"]) + pick([" ", "  ", "\u00a0"]) + "/" + some(["a", "B", ":id", "{id}", "<str:n>", "[s]", "/", "//", "?", "#", " ", ":a?", ":a{x}", "{}", "<>", "[]", "Ы", "İ", "."], int(7)).join(""); add("endpoint", e, canonicalEndpointRef(e)) }

// ---- variables, tokens, brand ----
section("colour")
const hexDigit = () => pick([..."0123456789abcdefABCDEF"])
const hex = (n = pick([6, 6, 8])) => "#" + Array.from({ length: n }, hexDigit).join("")
const oklch = () => `${pick(["oklch", "OKLCH", "Oklch"])}(${pick(["", " "])}${pick([rnd().toFixed(int(5)), `${int(101)}%`, "0", "1", "1.2", ".5", "..", "5."])} ${pick([(rnd() * 0.4).toFixed(int(4)), "0", "0.5", "."])} ${pick([String(int(361)), (rnd() * 360).toFixed(2), "720"])}${pick(["", "deg", " DEG"])}${pick(["", "", " / 0.5", "/50%", " / 1", " / 2", " / .", " / 0"])}${pick(["", " "])})`
for (let i = 0; i < 4000; i++) { const s = oklch(); add("oklchToHex", s, BB.oklchToHex(s)) }
for (let i = 0; i < 4000; i++) { const h = hex(6); add("hexToOklch", h, BB.hexToOklch(h)) }
for (let i = 0; i < 600; i++) { const a = hex(), b = hex(), t = pick([0, 0.12, 0.14, 0.22, 0.55, 1, rnd()]); add("mixHex", [a, b, t], BB.mixHex(a, b, t)); add("onColor", a, BB.onColor(a)); const o = pick([1, 0.5, 0, 0.123456, rnd()]); add("cssColor", [a, o], VR.cssColor(a, o)) }
const KEYS = ["token:color.accent", "color.cover-fg", "colour.surface-2", "token:colour.raised", "-lead", "a--b..c", "token:color.2", "color.10", "цвет.x", "x".repeat(60), "accent", "bg", "surface2", "constructor", ""]
for (const k of KEYS) add("tokenNameOf", k, BB.tokenNameOf(k))
const sampleBrand = JSON.parse(readFileSync(join(sampleRoot, "brand.json"), "utf8"))
const brandVars = F.parseVariables(metaTexts.variables)
const brandOut = (brand: any) => {
  const coll = BB.brandCollection(brand)
  const applied = BB.applyBrandToVariables(brandVars, brand)
  return { collection: coll, applied: F.serializeVariables(applied), scales: BB.scalesOf(applied), tokens: BB.brandColorTokens(brand), holders: [...BB.roleHolders(brand)].map(([r, t]) => [r, t.key]) }
}
add("brand", sampleBrand, brandOut(sampleBrand))
const colour = () => pick([hex(), oklch(), "red", "", "#abc"])
const ROLES = ["background", "surface", "text", "text-muted", "accent", "accent-text", "border", "success", "warning", "danger", "other"]
for (let i = 0; i < 500; i++) {
  const pal = () => Object.fromEntries(some(["bg", "surface", "fg", "muted", "border", "accent", "zzz"], int(6)).map((k) => [k, colour()]))
  const brand: any = {
    ...(rnd() < 0.8 ? { palette: pal() } : {}), ...(rnd() < 0.6 ? { paletteDark: pal() } : {}),
    ...(rnd() < 0.5 ? { fonts: { display: pick(["Inter", ""]), ...(rnd() < 0.5 ? { body: "PT Sans", mono: "JetBrains Mono" } : {}) } } : {}),
    ...(rnd() < 0.5 ? { spacing: { unit: 4, scale: some([0, -4, 2, 4, 8, 8, 12, 16, 24, 32, 48, 64, 96, 1.5], int(12)) } } : {}),
    ...(rnd() < 0.5 ? { radii: some(["s", "m", "card", "l", "xl", "pill", "2xl"], int(6)).map((id) => ({ id, px: pick([0, 2, 6, 8, 12, 999, -1]) })) } : {}),
    tokens: Array.from({ length: int(8) }, () => ({ key: pick(KEYS), type: pick(["color", "color", "color", "font"]), ...(rnd() < 0.6 ? { role: pick(ROLES) } : {}), ...(rnd() < 0.5 ? { value: colour() } : {}), ...(rnd() < 0.6 ? { themes: { ...(rnd() < 0.8 ? { light: colour() } : {}), ...(rnd() < 0.6 ? { dark: colour() } : {}) } } : {}) })),
  }
  add("brand", brand, brandOut(brand))
}
const docVars = { collections: [{ id: "a", name: "A", defaultModeId: "1", modes: [{ modeId: "1", name: " Светлая" }, { modeId: "2", name: "Ночная тема" }, { modeId: "3", name: "Day" }], variables: [
  { id: "1", name: "accent", type: "COLOR", values: { "1": "#112233", "2": "#445566aa" } }, { id: "2", name: "link", type: "COLOR", values: { "1": "$accent", "2": "$missing" } }, { id: "3", name: "loop", type: "COLOR", values: { "1": "$loop" } }, { id: "4", name: "w", type: "FLOAT", values: { "1": 4 } }, { id: "5", name: "half", type: "COLOR", values: { "1": "$accent/0.5" } }, { id: "6", name: "onlydark", type: "COLOR", values: { "2": "#010101" } }] }] }
const vdoc = F.parseVariables(JSON.stringify(docVars))
const TOK = ["$accent", "$link", "$loop", "$w", "$half", "$onlydark", "$bg", "$fg", "$muted", "$nope", "$accent/0.4", "$bg/1.5", "$bg/.25", "$bg/x", "$link/0.333", "#fff", "#FFFFFF", "#11223344", "red", "", "$", "$brand.accent", "$half/0.5", "$accentFg"]
for (const theme of ["light", "dark"] as const) {
  const r = VR.colorResolver(vdoc, theme), bare = VR.colorResolver(undefined, theme)
  for (const t of TOK) add("resolver", [t, theme], { hex: r.hex(t), bare: bare.hex(t), has: r.has(t.replace(/^\$/, "")), base: VR.tokenBase(t) })
}
add("defaultVariables", null, F.serializeVariables(VR.defaultVariables()))
for (const t of [null, "", "x", JSON.stringify({ light: { accent: "#000", "bad key": "#fff", x1: "url(a)", okname: "rgb(0, 0, 0)", fg: "Red" }, dark: { bg: "hsl(1 2% 3%)", constructor: "red", a: 5 } }), JSON.stringify({ light: 5, dark: ["red"] })]) {
  const tk = TK.parseTokens(t)
  add("parseTokens", t, { tk, resolved: TOK.map((v) => [TK.resolveColor(v, "light", tk), TK.resolveColor(v, "dark", tk)]) })
}
for (let i = 0; i < 400; i++) { const n = pick(["mutd", "Accent", "bgg", "surfce", "zzzzzz", "f", "dangr", "acentFg", "ACCENTSOFT", word()]); add("suggestToken", n, TK.suggestToken(n, TK.DEFAULT_TOKEN_KEYS)) }

// ---- uikit ----
section("uikit")
const KNAMES = ["Кнопка · primary", "кнопка secondary", "Кнопка: ghost", "button/large", "Button small", "Ёлка", "елка 2", "Еж", "ёж", "10 x", "2 x", "_a", "-a", " a", "A", "a", "Б", "б", "карточка", "Карточка товара", "é", "e"]
for (let i = 0; i < 700; i++) {
  const items = Array.from({ length: int(14) }, (_, k) => ({ id: pick([`i${k}`, `I${k}`, `ё${k}`]), name: pick(KNAMES), w: pick([80, 200, 390, 1200, int(900)]), h: pick([0, 40, 48, 300, 2000, int(500)]), sheet: rnd() < 0.15 }))
  add("arrangeKit", items, [...UK.arrangeKit(items)])
}
const allBoards = sampleFiles.filter((f) => f.startsWith(join(sampleRoot, "canvas"))).map((f) => ({ f: relative(sampleRoot, f), b: F.parseBoard(readFileSync(f, "utf8")).board! })).filter((x) => x.b)
add("kitBoards", allBoards.map((x) => x.f), allBoards.map((x) => UK.isUiKitBoard(x.b)))
for (let i = 0; i < 400; i++) {
  const x = pick(allBoards)
  const fresh = x.b.nodes.filter(() => rnd() < pick([0.3, 0.9, 1]))
  add("rawElements", [x.f, fresh.map((n) => n.id)], UK.rawElements(x.b, x.b.nodes.filter((n) => fresh.some((f) => f.id === n.id))))
}
{
  const kit = allBoards.filter((x) => UK.isUiKitBoard(x.b)).slice(0, 40)
  const placed = allBoards.flatMap((x) => x.b.nodes.filter((n) => n.type === "INSTANCE" && n.componentId))
  for (let i = 0; i < 60; i++) {
    const nodes = some(placed.length ? placed : [], placed.length ? 1 + int(30) : 0)
    add("unseen", { boards: kit.map((x) => x.f), nodes: nodes.map((n) => F.nodeLine(n)) }, UK.unseenComponents(kit.map((x) => x.b), nodes, (id) => id.startsWith("kit"), (ns) => QA.nodesRev(ns)).map((u) => [u.id, u.name, u.board.header.id]))
  }
}

// ---- edits and records ----
section("edit")
for (let i = 0; i < 500; i++) {
  const x = pick(allBoards)
  const board = F.parseBoard(F.serializeBoard(x.b)).board!
  const n = pick(board.nodes)
  const id = rnd() < 0.15 ? `I${n.id};9:9` : rnd() < 0.05 ? "nope" : n.id
  const colorArg = pick(["#000000", "#ff000080", "$accent", "#ABC", "bad"])
  const ops: Array<[string, unknown, () => any]> = [
    ["move", [num(), num()], () => null],
    ["resize", [box()], () => null],
    ["text", [word()], () => null],
    ["fill", [colorArg, rnd() < 0.3 ? [{ type: "SOLID", color: "#11223344", opacity: 0.5 }, { type: "SOLID", color: "#000000", visible: false }] : null], () => null],
    ["set", [{ opacity: pick([1, 0.5, "0.25", "x"]), visible: pick([true, false]), cornerRadius: pick([0, 8]), style: pick([{ fontSize: "12" }, 5]), layoutMode: pick(["NONE", "VERTICAL", "??"]) }], () => null],
  ]
  const [op, args] = pick(ops) as [string, any[], unknown]
  let next: any = board
  if (op === "move") next = E.moveNode(board, id, args[0], args[1])
  else if (op === "resize") next = E.resizeNode(board, id, args[0])
  else if (op === "text") next = E.setText(board, id, args[0])
  else if (op === "fill") next = E.setSolidFill(board, id, args[0], args[1] ?? undefined)
  else next = E.setFields(board, id, args[0])
  add("edit", { board: x.f, id, op, args }, F.serializeBoard(next))
}
for (let i = 0; i < 200; i++) {
  const x = pick(allBoards)
  let b = F.parseBoard(F.serializeBoard(x.b)).board!
  const steps: any[] = []
  for (let k = 1 + int(6); k > 0; k--) {
    const kind = pick(["check", "shot", "critic"])
    const now = 1000 + int(1000)
    const arg = kind === "check" ? { errors: pick([0, 1, 3]), warns: int(3), measured: rnd() < 0.8 } : kind === "shot" ? { theme: pick(["light", "dark"]), scale: pick([1, 2]) } : { blockers: pick([0, 1, 2]), majors: int(3), summary: word().repeat(pick([1, 200])) }
    if (kind === "check") b = QA.recordCheck(b, arg as any, now)
    else if (kind === "shot") b = QA.recordShot(b, (arg as any).theme, (arg as any).scale, now)
    else b = QA.recordCritic(b, arg as any, now)
    if (rnd() < 0.2) { b = { header: b.header, nodes: b.nodes.map((n, j) => (j === 0 ? { ...n, opacity: 0.5 } : n)) }; steps.push({ kind: "dim" }) }
    steps.push({ kind, now, arg })
  }
  // the edit marker comes before the record it was made after
  add("records", { board: x.f, steps }, { header: F.headerLine(b.header), gate: QA.reviewGate(b) })
}

// ---- links ----
section("links")
const ENDS = ["endpoint:GET /api/orders", "endpoint:POST /api/orders", "endpoint:GET /api/products/{}", "endpoint:POST /api/zakazy", "endpoint:GET /api/items"]
const mkDoc = (boards: any[], pages: any[]) => ({ index: { v: 2 as const, pages }, boards: boards.map((b) => F.parseBoard(F.serializeBoard(b)).board!), variables: { collections: [] }, components: {}, styles: {} })
const synth = (n: number) => {
  const boards = Array.from({ length: n }, (_, i) => {
    const id = `b${i}:1`
    const nodes: any[] = [{ id, type: "FRAME", name: pick(["Cart", "Корзина", "Orders", "Каталог товаров"]), w: 390, h: 844 }]
    const count = 3 + int(14)
    for (let j = 0; j < count; j++) {
      const p = j > 0 && rnd() < 0.45 ? nodes[1 + int(j)].id : id
      const type = pick(["FRAME", "FRAME", "RECTANGLE", "TEXT", "INSTANCE", "GROUP"])
      const node: any = { id: `b${i}:${j + 2}`, type, name: pick(["Email", "Пароль", "Заказы", "orders", "Phone", "кнопка", "Card", "Name", "Промокод", "Rectangle 1", "Список · товаров"]), p, x: pick([0, 16]), y: j * 40, w: pick([60, 100, 200, 358]), h: pick([20, 40, 48, 56, 90]) }
      if (type === "TEXT") node.characters = pick(["Заказать", "Войти", "Submit order", "Добавить в корзину", "hello", "  Оплатить\n 500 ₽ ", "Код из SMS", "", "Checkout"])
      if (type === "INSTANCE" && rnd() < 0.5) node.componentId = pick(["9:1", "9:2"])
      if (rnd() < 0.5) node.fills = [{ type: "SOLID", color: "#ffffff" }]
      if (rnd() < 0.3) node.strokes = [{ type: "SOLID", color: "#000000" }]
      nodes.push(node)
    }
    return { header: { id, name: pick(["Cart", "cart", "Заказ", "Home", "Каталог"]), page: "0:1", x: i * pick([470, 500, 0]) + pick([0, 0, 2000]), y: pick([0, 0, 0, 1200]), ...(rnd() < 0.7 ? { screen: pick(["screen:web/a", "screen:web/b", "screen:web/c"]), dev: "m390" } : {}) }, nodes }
  })
  const nodeIds = boards.flatMap((b) => b.nodes.map((x) => x.id))
  for (const b of boards) for (const node of b.nodes) {
    if (rnd() < 0.16) node.interactions = Array.from({ length: 1 + int(2) }, () => ({
      trigger: pick([{ type: "ON_CLICK" }, { type: "AFTER_TIMEOUT", timeout: 0.8 }, { type: "ON_KEY_DOWN", keyCodes: [13] }, { type: "MOUSE_ENTER", delay: 1 }, { type: "NOPE" }, null]),
      actions: Array.from({ length: pick([1, 1, 2]) }, () => pick([
        { type: "NODE", destinationId: pick([...boards.map((x) => x.header.id), pick(nodeIds), "gone", null]), navigation: pick(["NAVIGATE", "SWAP", "OVERLAY", "SCROLL_TO", "CHANGE_TO", undefined]), transition: pick([null, { type: "DISSOLVE", duration: 0.3 }, { type: "PUSH" }]), ...(rnd() < 0.2 ? { args: { id: "$row.id", "2": 5 } } : {}) },
        { type: "BACK" }, { type: "CLOSE" }, { type: "URL", url: pick(["https://x.y", "mailto:a@b.c"]) }, { type: "SET_VARIABLE" }, { type: "CONDITIONAL" }, { type: "ODD" }])),
    }))
    if (rnd() < 0.1) node.gora = { bind: pick(["GET /api/orders", "endpoint:POST /a/:id", "junk", "", { kind: "list", endpoint: "endpoint:GET /api/orders", data: "orders", states: { loading: boards[0]!.header.id, empty: "gone" } }, { kind: "value" }, { kind: "call", endpoint: "endpoint:POST /api/orders", on: "submit", planned: true }, { kind: "form" }, { kind: "form", endpoint: "endpoint:POST /api/x" }, { kind: "field", field: "email" }, { kind: "call" }, { kind: "route" }]), ...(rnd() < 0.3 ? { note: "n" } : {}) }
  }
  const flows = boards.filter(() => rnd() < 0.5).map((b) => ({ nodeId: rnd() < 0.8 ? b.header.id : "gone", name: pick(["Заказ", "Flow 1", "Flow 1", "", "x".repeat(90)]) }))
  return mkDoc(boards, [{ id: "0:1", name: "Страница", dir: "p", flowStartingPoints: flows }, { id: "0:2", name: "B", dir: "q" }])
}
const docText = (doc: any) => ({ boards: doc.boards.map((b: any) => F.serializeBoard(b)), index: F.serializeIndex(doc.index) })
const geoOf = (doc: any) => {
  const boards = new Map<string, any>(doc.boards.map((b: any) => [b.header.id, b]))
  const boxOf = (id: string) => { const b = boards.get(id); return b ? { x: b.header.x, y: b.header.y, w: b.nodes[0]?.w ?? 0, h: b.nodes[0]?.h ?? 0 } : null }
  return { board: boxOf, node: (bid: string, nid: string) => { const b = boards.get(bid); if (!b) return null; const bx = G.modelBoxes(b).get(nid); return bx ? { x: bx.x + b.header.x, y: bx.y + b.header.y, w: bx.w, h: bx.h } : null }, all: () => doc.boards.map((b: any) => boxOf(b.header.id)!), unit: 1.5 }
}
const linkDocs = [fx.doc, ...Array.from({ length: 450 }, () => synth(1 + int(6)))].map((d) => mkDoc(d.boards, d.index.pages))
for (const doc of linkDocs) {
  const links = L.readLinks(doc)
  const screens = ["screen:web/a", "screen:web/b"].map((key) => ({ key, title: "t", actions: pick([[], [{ id: "cv-b0-1-2", kind: "navigate" }, { id: "own", kind: "mutate" }, { id: "old", kind: "navigate", el: "x" }]]), data: pick([[], [{ id: "orders", reads: "r" }, { id: "gone", by: "canvas" }]]), states: pick([[], [{ id: "loading" }], [{ id: "empty", by: "canvas", note: "n" }]]), z: 1 }))
  const nodes = doc.boards.flatMap((b: any) => b.nodes)
  add("doc", docText(doc), {
    links, interactions: projectInteractions(doc), arrows: L.overviewArrows(links, geoOf(doc)).map(({ link, ...a }) => a),
    journeys: L.journeysOfFlows(doc), binds: L.readBinds(doc), suggest: L.suggestBinds(doc, { endpoints: ENDS }), suggestBare: L.suggestBinds(doc),
    check: L.checkLinks(doc, { endpoints: new Set(ENDS) }), checkBare: L.checkLinks(doc),
    labels: nodes.slice(0, 12).map((n: any) => L.labelOfNode(doc.boards.find((b: any) => b.nodes.includes(n))!, n.id)),
    screens: screens.map((s) => [s, L.projectScreen(s as any, doc)]),
  })
  const some3 = () => {
    const node = rnd() < 0.05 ? "nope" : pick(nodes).id
    const link = links.length && rnd() < 0.85 ? pick(links).id : pick([`${node}#0`, `${node}#1.1`, "junk", `${node}#007`, `#1`, `${node}#99999999999999999999999`])
    const to = pick([pick(doc.boards).header.id, pick(nodes).id, "screen:web/a", "cart", " Home ", "nope", ""])
    const patch: any = {}
    if (rnd() < 0.5) patch.on = pick([...L.LINK_TRIGGERS, "tap"])
    if (rnd() < 0.5) patch.do = pick([...L.LINK_DOS, "fly"])
    if (rnd() < 0.6) patch.to = to
    if (rnd() < 0.2) patch.url = pick(["https://a.b/c", "ftp://x", "http://a b", "mailto:a@b.c"])
    if (rnd() < 0.2) patch.ms = pick([0, 500, 1500])
    if (rnd() < 0.2) patch.key = pick(["13", "Enter"])
    if (rnd() < 0.2) patch.tr = pick(["DISSOLVE", "PUSH", "X", ""])
    if (rnd() < 0.2) patch.trMs = pick([0, 0.3])
    if (rnd() < 0.1) patch.args = pick([{}, { id: "1" }])
    return pick([
      { op: "add", node, spec: { on: "click", do: "go", to, ...patch } },
      { op: "set", link, spec: patch }, { op: "set", link, spec: patch }, { op: "remove", link }, { op: "clear", node },
    ])
  }
  for (let k = 0; k < 8; k++) {
    const op: any = some3()
    const r: any = L.applyLinkOp(doc, op)
    add("linkOp", op, r.ok ? { changed: r.changed, link: r.link ?? null, boards: r.doc.boards.map((b: any) => F.serializeBoard(b)) } : { error: r.error })
  }
  for (const suggestion of L.suggestBinds(doc, { endpoints: ENDS }).slice(0, 4)) {
    const op: any = pick([{ op: "apply", node: suggestion.node, suggestion }, { op: "apply", node: suggestion.node, suggestion, by: "agent" }])
    const r: any = L.applyBindOp(doc, op)
    add("bindOp", op, r.ok ? { changed: r.changed, boards: r.doc.boards.map((b: any) => F.serializeBoard(b)) } : { error: r.error })
  }
  for (let k = 0; k < 6; k++) {
    const node = rnd() < 0.05 ? "nope" : pick(nodes).id
    const bind: any = pick([{ kind: "list", endpoint: "GET /api/Orders/:id" }, { kind: "value" }, { endpoint: "endpoint:POST /a", kind: "call", on: "click" }, { kind: "field", field: "x", extra: 1 }, { kind: "nope" }, { kind: "call", endpoint: "junk" }, { kind: "list", endpoint: "", data: "" }, { kind: "form", path: "" }, { kind: "route", args: { a: "b" } }])
    const op: any = pick([{ op: "set", node, bind }, { op: "set", node, bind, by: "agent" }, { op: "clear", node }])
    const r: any = L.applyBindOp(doc, op)
    add("bindOp", op, r.ok ? { changed: r.changed, boards: r.doc.boards.map((b: any) => F.serializeBoard(b)) } : { error: r.error })
  }
}

// ---- the store ----
const stamp = { preserveTimestamps: true, recursive: true }
mkdirSync(join(OUT, "root/.gora/design"), { recursive: true })
cpSync(sampleCanvas, join(OUT, "root/.gora/design/canvas"), stamp as any)
const H = join(OUT, "hostile/.gora/design/canvas")
const put = (rel: string, text: string | Buffer) => { mkdirSync(join(H, rel, ".."), { recursive: true }); writeFileSync(join(H, rel), text) }
const good = (id: string, page = "0:1") => `${JSON.stringify({ ...header(), id, page })}\n${JSON.stringify({ ...root(), id })}\n`
put("index.json", JSON.stringify({ v: 2, pages: [{ id: "0:1", name: "a", dir: "a" }, { id: "0:2", name: "b", dir: "b" }, { id: "0:3", name: "again", dir: "a" }, { id: "0:4", name: "gone", dir: "gone" }, { id: "0:5", name: "bad", dir: "no/slash" }, { id: "0:6", name: "Я", dir: "Z.z" }] }))
put("variables.json", "{broken")
put("components.json", "[1]")
put("styles.json", "x".repeat(2 * 1024 * 1024 + 1))
put("plan.json", "{}")
put("pages/a/good.1-1.jsonl", good("1:1"))
put("pages/a/Z.upper.jsonl", good("z:1", ""))
put("pages/a/bad-header.jsonl", "nope\n")
put("pages/a/errors.jsonl", good("e:1") + "x\n{\"id\":\"q\",\"type\":\"TEXT\",\"x\":\"q\"}\n[]\nnull\n{\"type\":1}\n")
put("pages/a/huge.jsonl", good("h:1") + " ".repeat(2 * 1024 * 1024))
put("pages/a/bom.jsonl", "\ufeff" + good("bom:1"))
put("pages/a/binary.jsonl", Buffer.concat([Buffer.from(good("bin:1")), Buffer.from([0xff, 0xfe, 0x80, 0x0a])]))
put("pages/a/notes.txt", "x")
mkdirSync(join(H, "pages/a/folder.jsonl"), { recursive: true })
symlinkSync("good.1-1.jsonl", join(H, "pages/a/link.jsonl"))
put("pages/b/x.jsonl", good("x:1", "0:2"))
put("pages/Z.z/y.jsonl", good("y:1", "0:6"))
put("pages/orphan/o.jsonl", good("o:1"))
put("web/home.m390.jsonl", samples[0]!)
put("web/cart.web1200.jsonl", samples[1]!)
put("web/broken.m390.jsonl", "{\"v\":2}\n")
put("web/junk.m390.jsonl", "junk\n")
put("web/Bad_Name.m390.jsonl", samples[0]!)
put("web/dotted.name.m390.jsonl", samples[2] ?? samples[0]!)
put("web/nodev.jsonl", samples[0]!)
put("web/note.md", "x")
put("Bad_App/home.m390.jsonl", samples[0]!)
put("root-file.txt", "x")
put(".hidden/home.m390.jsonl", samples[0]!)
symlinkSync("web", join(H, "linked-app"))
symlinkSync("home.m390.jsonl", join(H, "web/link.m390.jsonl"))
put("media/a.png", Buffer.from([137, 80, 78, 71, 1, 2, 3]))
put("media/b.svg", "<svg/>")
put("media/c.jpeg", "jj")
put("media/big.png", Buffer.alloc(8 * 1024 * 1024 + 1))
put("media/d.txt", "x")
mkdirSync(join(H, "media/dir.png"), { recursive: true })
symlinkSync("a.png", join(H, "media/s.png"))
mkdirSync(join(OUT, "unsafe-link/real"), { recursive: true }); symlinkSync("real", join(OUT, "unsafe-link/.gora"))
mkdirSync(join(OUT, "unsafe-file/.gora/design"), { recursive: true }); writeFileSync(join(OUT, "unsafe-file/.gora/design/canvas"), "x")
mkdirSync(join(OUT, "empty-root"), { recursive: true }); writeFileSync(join(OUT, "a-file"), "x")

const sha = (s: string) => createHash("sha1").update(s).digest("hex")
const MEDIA = ["media/a.png", "media/b.svg", "media/c.jpeg", "media/big.png", "media/d.txt", "media/dir.png", "media/s.png", "media/nope.png", "media/../x.png", "media/a.PNG", "x/a.png", "media/a.png"]
const storeCases = async () => {
  section("store")
  for (const name of ["root", "hostile", "empty-root", "unsafe-link", "unsafe-file", "a-file", "nowhere"]) {
    const dir = join(OUT, name)
    try {
      const loaded = await STORE.readCanvas(dir)
      const rev = await STORE.canvasRevision(dir)
      const refs = name === "hostile" ? MEDIA : mediaRefsOf(loaded.doc.boards)
      const media = await STORE.mediaOfRefs(dir, refs)
      add("read", name, {
        files: loaded.files, gaps: loaded.gaps,
        boards: loaded.doc.boards.map((b) => sha(F.serializeBoard(b))),
        index: F.serializeIndex(loaded.doc.index), variables: F.serializeVariables(loaded.doc.variables), components: F.serializeRecord(loaded.doc.components), styles: F.serializeRecord(loaded.doc.styles),
        rev: rev.rev, revFiles: rev.files, refs, media: Object.entries(media).map(([k, v]) => [k, v.length, sha(v)]),
      })
    } catch (e: any) { add("read", name, { code: e.code ?? "?", message: e.message }) }
  }
}

storeCases().then(() => {
  let total = 0
  for (const [name, cases] of Object.entries(files)) {
    writeFileSync(join(OUT, `cases-${name}.json`), JSON.stringify(cases))
    total += cases.length
    console.log(name, cases.length)
  }
  console.log("total", total, statSync(join(OUT, "cases-store.json")).size)
})
