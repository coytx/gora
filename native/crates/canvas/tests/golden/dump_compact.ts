// Golden dump of compact.ts, kit/** and plan.ts for tests/parity_compact.rs. Run: ts.sh crates/canvas/tests/golden/dump_compact.ts
// Writes /golden/canvas-compact/cases-*.json. Deterministic (seeded).
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as C from "/src/src/shared/design-canvas/compact"
import * as K from "/src/src/shared/design-canvas/kit"
import { MACROS, MACRO_NAMES, makeArgs } from "/src/src/shared/design-canvas/kit/macros"
import * as P from "/src/src/shared/design-canvas/plan"
import * as S from "/src/src/shared/design-canvas/skill"
import * as F from "/src/src/shared/design-canvas/format"
import * as M from "/src/src/shared/design-canvas/model"
import { CANVAS_ICONS, CANVAS_ICON_NAMES } from "/src/src/shared/design-canvas/canvas-icons"
import { loadFixtures, loadUnknown } from "/src/src/shared/design-canvas/__tests__/fixtures"

const OUT = "/golden/canvas-compact"
rmSync(OUT, { recursive: true, force: true })
mkdirSync(OUT, { recursive: true })

let seed = 20261225
const rnd = (): number => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
const int = (n: number): number => Math.floor(rnd() * n)
const pick = <T>(a: readonly T[]): T => a[int(a.length)]!
const chance = (p: number): boolean => rnd() < p
const times = <T>(n: number, f: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => f(i))

type Case = { op: string; in: unknown; out: unknown }
let current: Case[] = []
let file = ""
let total = 0
const flush = () => { if (file) { writeFileSync(join(OUT, `cases-${file}.json`), JSON.stringify(current)); total += current.length; console.error(`${file}: ${current.length}`) } }
const section = (name: string) => { flush(); file = name; current = [] }
const add = (op: string, input: unknown, out: unknown) => { current.push({ op, in: input, out: out === undefined ? null : out }) }
const guard = (f: () => unknown): unknown => { try { return f() } catch (e) { return { threw: String((e as Error).constructor.name) } } }

// ---- contexts ----
interface Comp { id: string; name: string; kids: Array<[string, string, string, string]> }
interface Spec { used?: string[]; fonts?: string[]; vars?: string[]; scales?: { space?: Record<string, number>; radius?: Record<string, number> }; boards?: Array<{ id: string; screen?: string; name?: string }>; comps?: Comp[]; hook?: boolean; lossless?: boolean }
function makeCtx(spec: Spec): C.ExpandCtx & C.CompactCtx {
  const used = new Set(spec.used ?? [])
  const counters: Record<string, number> = {}
  const comps = spec.comps ?? []
  const lookup = {
    find: (ref: string) => {
      const l = ref.toLowerCase()
      const c = comps.find((x) => x.id === ref) ?? comps.find((x) => x.name.toLowerCase() === l)
      if (!c) return null
      const kids = new Map<string, { id: string; type: string }>()
      for (const [n, id, type] of c.kids) if (!kids.has(n)) kids.set(n, { id, type })
      return { id: c.id, name: c.name, kids }
    },
    nameOf: (id: string) => comps.find((x) => x.id === id)?.name ?? null,
    childName: (c: string, k: string) => comps.find((x) => x.id === c)?.kids.find((x) => x[1] === k)?.[3] ?? null,
  }
  const find = (ref: string) => (spec.boards ?? []).find((b) => (b.screen && b.screen === ref) || b.id === ref || `#${b.id}` === ref || b.name === ref)
  const hook = spec.hook === false ? undefined : K.makeCompHook(lookup)
  return {
    newId: (p) => { let id: string; do { counters[p] = (counters[p] ?? 0) + 1; id = `${p}${counters[p]}` } while (used.has(id)); used.add(id); return id },
    claimId: (id) => { let r = id, k = 2; while (used.has(r)) r = `${id}-${k++}`; used.add(r); return r },
    boardRef: (ref) => { const b = find(ref); return b ? { id: b.id, ...(b.screen ? { screen: b.screen } : {}) } : null },
    boardRefOf: (id) => { const b = (spec.boards ?? []).find((x) => x.id === id); return b ? (b.screen ?? `board:${b.id}`) : null },
    ...(spec.fonts ? { fonts: spec.fonts } : {}),
    ...(spec.vars ? { vars: spec.vars } : {}),
    ...(spec.scales ? { scales: spec.scales } : {}),
    ...(hook ? { comp: hook } : {}),
    compPrint: K.makeCompPrint(lookup),
    lossless: spec.lossless ?? true,
  }
}

const COMPS: Comp[] = [
  { id: "c1", name: "Price tag", kids: [["title", "c1.t", "TEXT", "Title"], ["box", "c1.b", "FRAME", "Box"], ["price", "c1.p", "TEXT", "Price"], ["10", "c1.n", "TEXT", "10"]] },
  { id: "c2", name: "Шапка", kids: [["заголовок", "c2.t", "TEXT", "Заголовок"]] },
  { id: "9:12", name: "Card", kids: [] },
]
const BOARDS = [{ id: "home", screen: "screen:web/home", name: "Главная" }, { id: "b2", name: "Second board" }, { id: "1:1", screen: "screen:app/chats", name: "Чаты" }]
const VARS = ["bg", "fg", "muted", "surface", "surface2", "border", "accent", "accentFg", "accentSoft", "danger", "success", "warning", "overlay", "raised", "brand/500", "x"]
const spec0: Spec = { comps: COMPS, boards: BOARDS, vars: VARS }
const specs: Spec[] = [
  spec0,
  { ...spec0, fonts: ["Unbounded", "Inter"], scales: { space: { m: 14, huge: 80, "2": 3 }, radius: { card: 22, m: 7 } } },
  { ...spec0, used: ["fr1", "fr3", "a", "a-2", "tx1", "home", "hero"] },
  { hook: false },
  {},
]

// ---- serialising ----
const sorted = (v: unknown): unknown => (Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, sorted((v as Record<string, unknown>)[k])])) : v)
const clean = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T
const resultOut = (r: C.ExpandResult) => ({ nodes: clean(r.nodes), lines: r.nodes.map((n) => F.nodeLine(n)), errors: r.errors, warnings: r.warnings, idMap: Object.entries(r.idMap) })

const seenText = new Set<string>()
const made: Array<{ nodes: M.CanvasNode[]; spec: number }> = []
function expandCase(text: string, specAt = 0, options: { parentId?: string; parent?: C.SceneParent; web?: boolean } = {}, then = true): M.CanvasNode[] {
  const key = JSON.stringify([text, specAt, options])
  if (seenText.has(key)) return []
  seenText.add(key)
  let r: C.ExpandResult
  try { r = C.expandScene(text, makeCtx(specs[specAt]!), options) } catch (e) { add("expand", { text, spec: specAt, options }, { threw: String(e) }); return [] }
  add("expand", { text, spec: specAt, options }, resultOut(r))
  if (then && r.nodes.length) made.push({ nodes: r.nodes, spec: specAt })
  return r.nodes
}
/** compactTree of every top node, compactNode of every node, and the lossless text expanded again. */
function compactCases(nodes: M.CanvasNode[], specAt: number, again = true): void {
  if (!nodes.length) return
  const ids = new Set(nodes.map((n) => n.id))
  const tops = nodes.filter((n) => n.p === undefined || !ids.has(n.p))
  for (const lossless of [true, false]) {
    for (const top of tops.slice(0, 6)) {
      const ctx = makeCtx({ ...specs[specAt]!, lossless })
      const text = guard(() => C.compactTree(nodes, ctx, top.id))
      add("tree", { nodes: clean(nodes), root: top.id, spec: specAt, lossless }, text)
      if (lossless && again && typeof text === "string") expandCase(text, specAt, {}, false)
    }
  }
}

// ---- 1. every scene the TypeScript carries ----
section("scenes")
const sources = ["compact.test.ts", "kit/kit.test.ts", "plan.test.ts", "skill.test.ts"].map((f) => readFileSync(`/src/src/shared/design-canvas/${f}`, "utf8"))
const literals: string[] = []
for (const src of sources) {
  for (const m of src.matchAll(/`((?:[^`\\]|\\.)*)`|"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'/g)) {
    const raw = m[1] ?? m[2] ?? m[3] ?? ""
    if (raw.includes("${")) continue
    const s = raw.replace(/\\n/g, "\n").replace(/\\t/g, "\t").replace(/\\(["'`\\])/g, "$1")
    const word = s.trim().split(/\s/)[0]!.toLowerCase()
    if (word && /^(frame|row|col|column|stack|grid|rect|ellipse|line|poly|star|vec|vector|bool|text|img|image|pic|group|comp|inst|component|section|slice)$/.test(word)) literals.push(s)
  }
}
const scenes = [...literals, ...K.KIT_SHOWCASE.map((s) => s.scene), S.CANVAS_SKILL_EXAMPLE, S.CANVAS_PAGE_EXAMPLE]
for (const k of Object.values(K.KIT_USAGE)) scenes.push(k.split("  ")[0]!.replace(/\|[^ "=]+/g, ""), k.split("  ")[0]!)
for (const s of scenes) {
  for (let at = 0; at < specs.length; at++) expandCase(s, at)
  expandCase(`frame 1440x900 col\n${s.split("\n").map((l) => `  ${l}`).join("\n")}`, 0)
  expandCase(s, 0, { parentId: "p", parent: { type: "FRAME", layout: "VERTICAL" } })
  expandCase(s, 1, { parentId: "p", parent: { type: "FRAME", layout: "HORIZONTAL" }, web: true })
  expandCase(s, 0, { parentId: "p", parent: { type: "FRAME", layout: null } })
}
for (const m of made.splice(0)) compactCases(m.nodes, m.spec)

// ---- 2. every macro with its keys ----
section("macros")
const VALUES: Record<string, string[]> = {
  kind: ["primary", "secondary", "ghost", "danger", "soft", "Primary", "nope", "outline", "flat", "raised", "plain", "card", "list", "text", "info", "warn", "error", "offline", "accent", "success", "muted", "ok", "err", "idle", "run", "kb"],
  size: ["s", "m", "l", "XL", "44", "32", "40", "0", "-3", "12.5", "1e2", "0x20", "abc"],
  state: ["disabled", "loading", "pressed", "selected", "focus", "error", "run", "done", "weird", ""],
  items: ["A,B,C", "Все,Ждут:3,В работе", "home:Главная,message:Чаты:3,star:Пространства", " a , ,b ", "x:1:2:3", "one", ""],
  tabs: ["home:Главная,search:Поиск", "a:b:12,c"],
  actions: ["search,plus", "Отмена|Удалить", "OK", "a|b|c", " , "],
  options: ["Сейчас|Позже", "a", "|"],
  active: ["0", "1", "2", "-1", "1.0", "abc", " 1 "],
  labels: ["all", "active", "none", "some"],
  rows: ["4", "0.5", "2.5", "99", "-1", "x"],
  pad: ["0,16", "8", "m,l"], gap: ["12", "xl", "0"],
  switch: ["on", "off", "0", "", "no"],
  from: ["me", "agent", "you"],
  link: ["Заголовок|site.ru", "Title", "|host", "a|b|c"],
  files: ["Смета.pdf,Фото.png", "a.JPEG", "noext", "x.gif,y.webp"],
  tools: ["image,link", "", "a b"],
  badge: ["2", "99+"], count: ["12", "120 / 500"],
  who: ["Илья Ким", "Claude", "a", "  x  ", "ß ß", "12 34", "?? !!", "👩‍🚀 K"],
}
const ICONS = ["search", "plus", "home", "brain", "folder", "logo", "no-such", "chevron-right"]
const WORDS = ["Войти", "Склад", "a \"quoted\" word", "two\nlines", "", "Очень длинное название чата, которое не влезает", "x", "42", "https://a.b/c"]
const value = (key: string): string => (key === "icon" || key === "trail" || key === "avatar" || key === "fab" ? (key === "avatar" ? pick(VALUES.who!) : pick(ICONS)) : VALUES[key] && chance(0.85) ? pick(VALUES[key]!) : pick(WORDS))
const EXTRA = ["w=fill", "w=200", "h=40", "fill=$surface", "stroke=$accent/2", "r=12", "op=0.5", "go=screen:web/home", "go=back", "#my-id", "#a", "n=\"Имя узла\"", "grow", "abs 10,20", "wide", "web", "120x40", "bind=user.name", "role=button", "hide", "lock", "mt=4", "gap=4"]
for (const name of MACRO_NAMES) {
  const reads = MACROS[name.toLowerCase()]!.reads.filter((k) => k !== "_")
  for (let i = 0; i < 90; i++) {
    const toks = ["comp", chance(0.03) ? name.toLowerCase() : chance(0.03) ? name.toUpperCase() : name]
    if (chance(0.55)) toks.push(JSON.stringify(pick(WORDS)))
    for (const k of reads) if (chance(i < 20 ? 0.15 : 0.35)) toks.push(chance(0.25) && ["wide", "web", "disabled", "loading", "pressed", "selected", "focus", "error", "on", "back", "chev", "switch", "line", "inset", "dot", "hug", "status", "attach"].includes(k) ? k : `${k}=${JSON.stringify(value(k))}`)
    if (chance(0.25)) toks.push(pick(EXTRA))
    if (chance(0.1)) toks.push(pick(EXTRA))
    const kids = chance(0.3) ? `\n  comp ${pick(MACRO_NAMES)} "kid"\n  text "child"${chance(0.3) ? "\n  comp Sheet \"S\"\n    text \"in\"" : ""}${chance(0.2) ? "\n  rect 10x10 abs 0,0" : ""}${chance(0.2) ? "\n  comp Fab" : ""}` : ""
    const line = toks.join(" ") + kids
    const under = chance(0.3) ? `frame ${pick(["390x844", "1440x900"])} ${pick(["col", "row", ""])}\n  ${line.split("\n").join("\n  ")}` : line
    expandCase(under, pick([0, 0, 0, 1, 2]), {}, chance(0.45))
  }
}
for (const m of made.splice(0)) compactCases(m.nodes, m.spec, chance(0.4))

// ---- 3. random nodes and keys ----
section("random")
const COLORS = ["$fg", "$bg", "$nope", "$acccent", "#fff", "#1A2b3c", "#11223344", "rgb(1,2,3)", "rgba(1,2,3,0.5)", "none", "$fg/0.5", "#000/0", "$a b", "red", "transparent", "lin(90,$bg,$fg)", "lin(180,#000@0,#fff@0.3,#f00@1)", "rad($accent,$accent/0)", "ang(#000,#fff)", "dia(#000,#fff)", "lin(45.5,#000)", "lin(x,#000,#fff)", "img:media/a.png", "img:media/a.png/contain", "img:x/tile", "img:/stretch", "$bg,$fg/0.2", "#zzz", "#12", "", "lin(-30,$fg@1,$bg@0)", "rgb(300,2,3)"]
const NUMS = ["0", "1", "12", "-4", "0.5", "1.25", "100", "1000000", "3px", "1e3", "abc", "", "999999999999999999999", ".5", "-.5", "007", "1,2", "-0"]
const num = () => (chance(0.8) ? pick(NUMS.slice(0, 9)) : pick(NUMS))
const nums = (n: number) => times(n, num).join(",")
const KEY_VALUES: Record<string, () => string> = {
  x: num, y: num, w: () => pick([num(), "fill", "hug", "Fill"]), h: () => pick([num(), "fill", "hug"]),
  gap: () => pick([num(), "m", "xl", "huge", nums(2), "none"]), pad: () => pick([num(), "m", nums(2), nums(3), nums(4), nums(5), "m,l", "s,huge"]),
  jc: () => pick(["start", "center", "end", "between", "space-between", "min", "max", "around", "CENTER"]), ai: () => pick(["start", "center", "end", "baseline", "stretch", "between"]),
  wrap: () => pick(["true", "", "no"]), abs: () => "true", grow: () => pick(["1", "true"]), clip: () => pick(["true", "false"]), noclip: () => "true",
  fill: () => pick(COLORS), stroke: () => `${pick(COLORS)}${chance(0.5) ? `/${pick(["1", "2", "0.5", "x", ""])}` : ""}${chance(0.4) ? `/${pick(["in", "out", "center", "inside", "mid"])}` : ""}`,
  dash: () => nums(int(3) + 1), sides: () => nums(pick([1, 4, 4, 2])), r: () => pick([num(), "m", "card", "full", "xl", nums(4), nums(2), "24,24,0,0"]),
  smooth: num, op: () => pick(["0.5", "1", "0", "2", "-1", "50%", "x"]), blend: () => pick(["multiply", "screen", "overlay", "darken", "normal", "pass", "Multiply", "weird", "softlight", "soft-light", "color-dodge", "luminosity"]),
  rot: num, shadow: () => pick(["soft", "float", "0,8,24,#0003", "0,8,24,2,$fg/0.2", "1,2", "0,2,4,-1,#000", "big", "a,b,c,#000"]), ishadow: () => pick(["0,1,2,#0005", "soft", "0,1,2,3,$fg"]),
  blur: num, bblur: num, mask: () => pick(["", "alpha", "lum", "luminance", "vec", "vector", "x"]),
  font: () => pick(["Geist/600/20", "Geist/bold/20/24", "/500/12", "\"PT Sans\"/400", "Unbounded/900/40/44", "Comic/1/2/3/4", "Inter//16", "Geist", "x/y/z"]),
  c: () => pick(COLORS), ta: () => pick(["left", "center", "right", "just", "justified", "middle"]), va: () => pick(["top", "mid", "middle", "bottom", "x"]),
  ls: num, lh: num, case: () => pick(["upper", "lower", "title", "none", "smallcaps", "UPPER", "x"]), u: () => "true", strike: () => "true", italic: () => pick(["true", "false", "no"]),
  auto: () => pick(["wh", "h", "none", "truncate", "width", "height", "x"]), lines: num,
  go: () => pick(["back", "screen:web/home", "home", "#b2", "Second board", "url:https://x.y", "https://a.b", "overlay:screen:app/chats", "overlay:nope", "nope", "board:1:1", "mailto:a@b.c", ""]),
  on: () => pick(["click", "press", "hover", "drag", "tap", "x"]), anim: () => pick(["fade", "slide", "slide-left", "slide-right", "push", "push-left", "movein", "dissolve", "smart", "slide-up", "slide-down", "moveout", "x"]),
  ms: () => pick(["300", "0", "150.5", "x", "-1"]), ease: () => pick(["out", "in", "inout", "linear", "bounce"]),
  bind: () => pick(["user.name", "a b", "", "{x}"]), data: () => pick(["users", "items[]", ""]), repeat: () => pick(["users", "3", ""]), role: () => pick(["button", "link", "input", "tab", "my role", ""]),
  note: () => pick(["a note", "line\nbreak", "\"q\"", ""]), icon: () => pick(ICONS.concat(["Search", "searc", "hom"])), hide: () => pick(["true", "false"]), lock: () => pick(["true", "no"]),
  t: () => pick(["title", "h", "h1", "body", "label", "sub", "cap", "btn", "mega", "hero", "display", "Title", "nope"]), ts: () => pick(["body", "x"]),
  constraints: () => pick(["l,t", "r,b", "lr,tb", "c,c", "scale,scale", "l", "x,y", "left,top", "center,stretch"]),
  raw: () => pick(['{"rotation":45}', '{"blendMode":"MULTIPLY","x":null}', '{"ext":{"z":1,"a":[1,2]}}', "{", "[1]", "null", '{"nope":1}', '{"w":"a"}', '{"characters":"raw text"}', '{"fills":[{"type":"SOLID","color":"#000000"}]}', '{"id":"zzz","type":"TEXT","p":"q","name":"n"}', '{"gora":{"role":"a","kit":"comp Chip"}}', '{"cornerRadius":-1}', '{"w":1e999}', '{"h":null,"layoutSizingVertical":null}', '{"style":{"fontSize":12,"bogus":1}}']),
  n: () => pick(WORDS), grid: () => pick(["2x3", "3", "0x0", "a", "2x", "12x1"]), src: () => pick(["media/a.png", "https://x/y.png", ""]), d: () => pick(["M0 0L10 10", "M0 0 h10 v10 Z", "junk", ""]),
  pts: num, bool: () => pick(["union", "sub", "subtract", "int", "xor", "exclude", "x"]), id: () => pick(["my", "a", "bad id", "Очень"]), minw: num, maxw: num, minh: num, maxh: num,
  text: () => pick(WORDS), name: () => pick(WORDS), characters: () => pick(WORDS), W: num, Fill: () => pick(COLORS), size: () => pick(["10x10", "x"]), widht: num, paddingTop: num, opacity: num, cornerRadius: num, itemSpacing: num, layoutMode: () => "VERTICAL",
}
const TYPES = ["frame", "row", "col", "grid", "rect", "ellipse", "line", "poly", "star", "vec", "vector", "bool", "text", "text", "text", "img", "group", "component", "section", "column", "stack", "Frame", "TEXT", "slice"]
const BAD_TYPES = ["framee", "tex", "colum", "box", "\"str\"", "k=v", "#id", "comp", "inst", "Sheett", "Unknown", "Price", "constructor_x"]
const FLAG_WORDS = ["row", "col", "wrap", "abs", "clip", "noclip", "hide", "lock", "mask", "u", "underline", "strike", "italic", "i", "grow", "wide", "web", "stack", "column", "ROW", "Grow", "disabled", "selected"]
const token = (): string => {
  const k = int(10)
  if (k < 5) { const key = pick(Object.keys(KEY_VALUES)); const v = KEY_VALUES[key]!(); return `${key}=${/[\s"]/.test(v) || v === "" ? JSON.stringify(v) : v}` }
  if (k === 5) return pick(FLAG_WORDS)
  if (k === 6) return pick([`${num()}x${num()}`, "120x40", "390×844", "10px x 20", "100pxx200px", `${num()},${num()}`, "10,20", "-5,-5"])
  if (k === 7) return pick(["#a", "#hero", "#1:2", "#", "#bad id", "hero", "a", "logo_1", "Hero", "main-title"])
  if (k === 8) return JSON.stringify(pick(WORDS))
  return pick(["word", "words", "x", "Название", "\"unterminated", "k=\"a b\" ", "=v", "a=b=c", "'single'", "tab\there"])
}
const randomLine = (): string => {
  const t = chance(0.04) ? pick(BAD_TYPES) : pick(TYPES)
  const toks = [t]
  if (t.toLowerCase() === "text" && chance(0.85)) toks.push(JSON.stringify(pick(WORDS)))
  if (t === "comp") toks.push(pick(["Price tag", "\"Price tag\"", "c1", "Шапка", "9:12", "Card", "Button", "nope"]), chance(0.6) ? pick(["title=Hi", "price=\"10 ₽\"", "box=1", "10=ten", "заголовок=Привет", "w=200"]) : "title=A")
  if (t === "inst") toks.push(pick(["comp=c1", "comp=\"Price tag\"", "c1", "component=c2", ""]))
  for (let i = int(chance(0.5) ? 3 : 7); i > 0; i--) toks.push(token())
  return toks.join(" ")
}
const randomScene = (): string => {
  const lines = [randomLine()]
  let depth = 0
  for (let i = int(7); i > 0; i--) { depth = Math.max(1, Math.min(depth + pick([-1, 0, 0, 1]), 5)); lines.push("  ".repeat(depth) + randomLine()) }
  if (chance(0.05)) lines.push(randomLine())
  if (chance(0.05)) lines.splice(1, 0, "", "    ", "# comment")
  return lines.join(chance(0.04) ? "\r\n" : "\n")
}
for (let i = 0; i < 2600; i++) expandCase(randomScene(), pick([0, 0, 1, 2, 3, 4]), chance(0.2) ? { parentId: "p", parent: { type: "FRAME", layout: pick(["HORIZONTAL", "VERTICAL", "GRID", null]) }, web: chance(0.3) } : {}, chance(0.25))
for (const key of Object.keys(KEY_VALUES)) for (let i = 0; i < 14; i++) { const v = KEY_VALUES[key]!(); expandCase(`${pick(["frame", "text \"t\"", "rect", "col", "row"])} ${key}=${JSON.stringify(v)}`, pick([0, 1]), {}, chance(0.3)) }
for (const s of ["", "\n\n", "  frame", "frame\n      rect\n  rect", times(70, (i) => `${"  ".repeat(i)}frame`).join("\n"), "comp", "inst", "text", "comp ", "text \"a\" \"b\" c", "frame a b c", "text hello world", "text t1 hello", "frame 10x10 \"Name\"", "rect\t10x10", "frame #x\n  rect #x\n  rect #x\n  rect #10\n  rect #2"]) { expandCase(s, 0); expandCase(s, 2) }
section("random-compact")
for (const m of made.splice(0)) compactCases(m.nodes, m.spec, chance(0.5))

// ---- 4. nodes with fields no short form covers ----
section("fields")
const P2 = () => ({ x: pick([0, 0.5, 1, -2, 0.123456]), y: pick([0, 0.5, 1, 2]) })
const rn = () => pick([0, 1, 2, 4, 8, 12.5, 0.125, 1 / 3, 100, 390, -3, 1e-7, 123456.789])
const color = () => pick(["#000000", "#FF00aa", "$fg", "$bg", "#11223344", "$brand/500"])
const paint = (): unknown => {
  const type = pick(["SOLID", "SOLID", "SOLID", "GRADIENT_LINEAR", "GRADIENT_RADIAL", "GRADIENT_ANGULAR", "GRADIENT_DIAMOND", "IMAGE"])
  const extra = chance(0.15) ? { visible: pick([true, false]) } : {}
  if (type === "SOLID") return { type, color: color(), ...(chance(0.25) ? { opacity: pick([0, 0.5, 1, 0.333]) } : {}), ...(chance(0.05) ? { blendMode: "MULTIPLY" } : {}), ...extra }
  if (type === "IMAGE") return { type, imageRef: pick(["media/a.png", "", "x y"]), ...(chance(0.6) ? { scaleMode: pick(["FILL", "FIT", "TILE", "STRETCH"]) } : {}), ...extra }
  const n = pick([1, 2, 2, 3])
  const handles = chance(0.5) ? [{ x: 0.5, y: 0 }, { x: 0.5, y: 1 }, { x: 1, y: 0 }] : times(pick([1, 2, 3]), P2)
  return { type, gradientStops: times(n, (i) => ({ position: chance(0.6) ? (n > 1 ? i / (n - 1) : 0) : pick([0, 0.25, 0.5, 1]), color: color() })), gradientHandlePositions: handles, ...extra }
}
const FIELDS: Partial<Record<M.FieldName, () => unknown>> = {
  x: rn, y: rn, w: () => Math.abs(rn()), h: () => Math.abs(rn()), rotation: rn, visible: () => pick([true, false]), locked: () => pick([true, false]), opacity: () => pick([0, 0.5, 1]),
  blendMode: () => pick(["PASS_THROUGH", "NORMAL", "MULTIPLY", "SCREEN", "OVERLAY", "DARKEN", "LIGHTEN", "COLOR_DODGE", "LINEAR_BURN", "SOFT_LIGHT", "LUMINOSITY", "LINEAR_DODGE", "HARD_LIGHT", "DIFFERENCE", "EXCLUSION", "HUE", "SATURATION", "COLOR", "COLOR_BURN"]),
  isMask: () => pick([true, false]), maskType: () => pick(["ALPHA", "VECTOR", "LUMINANCE"]), clipsContent: () => pick([true, false]),
  constraints: () => ({ horizontal: pick(["MIN", "MAX", "CENTER", "STRETCH", "SCALE", "LEFT"]), vertical: pick(["MIN", "MAX", "CENTER", "STRETCH", "SCALE", "TOP"]) }),
  layoutMode: () => pick(["NONE", "HORIZONTAL", "VERTICAL", "GRID"]), layoutWrap: () => pick(["NO_WRAP", "WRAP"]), primaryAxisSizingMode: () => pick(["FIXED", "AUTO"]), counterAxisSizingMode: () => pick(["FIXED", "AUTO"]),
  primaryAxisAlignItems: () => pick(["MIN", "CENTER", "MAX", "SPACE_BETWEEN"]), counterAxisAlignItems: () => pick(["MIN", "CENTER", "MAX", "BASELINE"]), counterAxisAlignContent: () => pick(["AUTO", "SPACE_BETWEEN"]),
  paddingLeft: rn, paddingRight: rn, paddingTop: rn, paddingBottom: rn, itemSpacing: rn, counterAxisSpacing: rn,
  layoutSizingHorizontal: () => pick(["FIXED", "HUG", "FILL"]), layoutSizingVertical: () => pick(["FIXED", "HUG", "FILL"]), layoutPositioning: () => pick(["AUTO", "ABSOLUTE"]), layoutAlign: () => pick(["INHERIT", "STRETCH", "MIN"]), layoutGrow: () => pick([0, 1]),
  minWidth: () => Math.abs(rn()), maxWidth: () => Math.abs(rn()), minHeight: () => Math.abs(rn()), maxHeight: () => Math.abs(rn()), gridColumnCount: () => pick([1, 2, 3]), gridRowCount: () => pick([1, 2]),
  fills: () => times(pick([0, 1, 1, 1, 2]), paint), strokes: () => times(pick([0, 1, 1, 2]), paint), strokeWeight: () => Math.abs(rn()), strokeAlign: () => pick(["INSIDE", "OUTSIDE", "CENTER"]),
  individualStrokeWeights: () => ({ top: pick([0, 1]), right: 0, bottom: pick([0, 2]), left: 0.5 }), strokeDashes: () => times(int(3), () => pick([2, 4])), strokeCap: () => pick(["NONE", "ROUND"]), strokeJoin: () => pick(["MITER", "ROUND"]),
  cornerRadius: () => Math.abs(rn()), rectangleCornerRadii: () => [pick([0, 4]), 8, pick([0, 12.5]), 0], cornerSmoothing: () => pick([0, 0.6, 1]),
  effects: () => times(pick([0, 1, 2]), () => { const type = pick(["DROP_SHADOW", "INNER_SHADOW", "LAYER_BLUR", "BACKGROUND_BLUR"]); return type.endsWith("BLUR") ? { type, ...(chance(0.9) ? { radius: pick([0, 4, 20]) } : {}), ...(chance(0.3) ? { visible: true } : {}) } : { type, ...(chance(0.8) ? { color: pick(["#000000", "#00000033", "$fg", ""]) } : {}), ...(chance(0.9) ? { offset: { x: rn(), y: rn() } } : {}), ...(chance(0.9) ? { radius: 8 } : {}), ...(chance(0.5) ? { spread: pick([0, 2, -1]) } : {}), ...(chance(0.4) ? { visible: pick([true, false]), blendMode: "NORMAL" } : {}) } }),
  characters: () => pick(WORDS),
  style: () => {
    const s: Record<string, unknown> = {}
    const named = chance(0.35) ? pick(Object.values((K.kitCatalog(), { title: { size: 24, weight: 700, lh: 30 }, body: { size: 16, weight: 400, lh: 24 }, sub: { size: 14, weight: 400, lh: 20 }, cap: { size: 12, weight: 400, lh: 16 }, label: { size: 14, weight: 600, lh: 20 } }))) : null
    if (named) Object.assign(s, { fontFamily: "Geist", fontWeight: named.weight, fontSize: named.size, lineHeightPx: named.lh, lineHeightUnit: "PIXELS" })
    else {
      if (chance(0.5)) s.fontFamily = pick(["Geist", "PT Sans", "A (b)", "x=y", "Inter", "a/b"])
      if (chance(0.5)) s.fontWeight = pick([100, 400, 500, 700, 900])
      if (chance(0.5)) s.fontSize = pick([12, 16, 17.5, 96])
      if (chance(0.3)) s.lineHeightPx = pick([16, 24.5])
      if (chance(0.3)) s.lineHeightUnit = pick(["PIXELS", "FONT_SIZE_%", "INTRINSIC_%"])
    }
    if (chance(0.25)) s.letterSpacing = pick([0, -0.5, 1, -0.01])
    if (chance(0.25)) s.textAlignHorizontal = pick(["LEFT", "CENTER", "RIGHT", "JUSTIFIED"])
    if (chance(0.15)) s.textAlignVertical = pick(["TOP", "CENTER", "BOTTOM"])
    if (chance(0.15)) s.textCase = pick(["ORIGINAL", "UPPER", "LOWER", "TITLE", "SMALL_CAPS", "SMALL_CAPS_FORCED"])
    if (chance(0.15)) s.textDecoration = pick(["NONE", "UNDERLINE", "STRIKETHROUGH"])
    if (chance(0.15)) s.italic = pick([true, false])
    if (chance(0.3)) s.textAutoResize = pick(["WIDTH_AND_HEIGHT", "HEIGHT", "NONE", "TRUNCATE"])
    if (chance(0.15)) s.textTruncation = pick(["DISABLED", "ENDING"])
    if (chance(0.15)) s.maxLines = pick([1, 3])
    if (chance(0.05)) s.paragraphSpacing = 4
    return s
  },
  characterStyleOverrides: () => [0, 1, 1], styleOverrideTable: () => ({ "1": { fontWeight: 700 } }),
  pointCount: () => pick([3, 5, 7]), booleanOperation: () => pick(["UNION", "SUBTRACT", "INTERSECT", "EXCLUDE"]),
  componentId: () => pick(["c1", "c2", "9:12", "kit:Button", "kit:Button-danger", "kit:Input", "kit:Chip-on", "kit:ListRow", "kit:Icon", "kit:Avatar", "nope", ""]),
  overrides: () => Object.fromEntries(times(pick([0, 1, 2, 3]), () => [pick(["c1.t", "c1.p", "c1.n", "c2.t", "kit:Button.label", "kit:Input.hint", "kit:Input.value", "kit:Input.label", "kit:Input.field", "kit:ListRow.sub", "kit:ListRow.title", "kit:ListRow.meta", "kit:Chip-on.label", "7", "zz"]), pick([{ characters: "Hi" }, { characters: "a b", visible: true }, { characters: "v", fills: [{ type: "SOLID", color: "$fg" }] }, { visible: false }, { strokes: [{ type: "SOLID", color: "$danger" }] }, {}])])),
  interactions: () => times(pick([0, 1, 1, 1, 2]), () => ({
    ...(chance(0.95) ? { trigger: { type: pick(["ON_CLICK", "ON_CLICK", "ON_PRESS", "ON_HOVER", "ON_DRAG", "AFTER_TIMEOUT"]) } } : {}),
    ...(chance(0.97) ? { actions: times(pick([0, 1, 1, 1, 2]), () => {
      const type = pick(["NODE", "NODE", "BACK", "URL", "CLOSE"])
      if (type === "URL") return { type, ...(chance(0.8) ? { url: pick(["https://a.b", "x y"]) } : {}) }
      if (type !== "NODE") return { type }
      return { type, destinationId: pick(["home", "b2", "1:1", "nope"]), ...(chance(0.6) ? { navigation: pick(["NAVIGATE", "OVERLAY", "SWAP"]) } : {}), ...(chance(0.5) ? { transition: { type: pick(["DISSOLVE", "SMART_ANIMATE", "SLIDE_IN", "PUSH", "MOVE_IN", "SLIDE_OUT", "MOVE_OUT"]), ...(chance(0.5) ? { direction: pick(["LEFT", "RIGHT", "TOP", "BOTTOM"]) } : {}), ...(chance(0.7) ? { duration: pick([0.3, 0.15, 1, 0]) } : {}), ...(chance(0.5) ? { easing: { type: pick(["EASE_OUT", "EASE_IN", "EASE_IN_AND_OUT", "LINEAR", "CUSTOM_CUBIC_BEZIER"]) } } : {}) } } : {}) }
    }) } : {}),
  })),
  gora: () => ({
    ...(chance(0.3) ? { role: pick(["button", "a b"]) } : {}), ...(chance(0.15) ? { icon: "search" } : {}), ...(chance(0.2) ? { bind: pick(["user.name", { source: "x" }]) } : {}),
    ...(chance(0.2) ? { data: pick([{ source: "users" }, { repeat: "items" }, { source: "a", repeat: "b" }, { other: 1 }, {}]) } : {}), ...(chance(0.2) ? { note: "n \"q\"" } : {}), ...(chance(0.2) ? { go: pick(["back", "screen:web/home"]) } : {}),
    ...(chance(0.25) ? { kit: pick(['comp Button "Go"', "comp Chip \"Все\" on", "comp Card kind=flat", "comp Screen \"Чаты\"", "comp Avatar \"A B\"", "comp", "comp Nope"]) } : {}), ...(chance(0.05) ? { mystery: 1 } : {}),
  }),
  ext: () => ({ figma: { z: 1, a: "b" }, n: 1 }),
  vectorPaths: () => [{ path: "M0 0L1 1", windingRule: "NONZERO" }],
}
const schemas = M.FIELD_SCHEMAS as unknown as Record<string, { safeParse: (v: unknown) => { success: boolean; data?: unknown } }>
const unknownFields = Object.keys(FIELDS).filter((f) => !schemas[f])
if (unknownFields.length) console.error("not fields:", unknownFields)
const mutate = (n: M.CanvasNode): M.CanvasNode => {
  const out = clean(n) as unknown as Record<string, unknown>
  for (let i = pick([1, 1, 2, 3, 5]); i > 0; i--) {
    const f = pick(Object.keys(FIELDS)) as M.FieldName
    if (chance(0.15) && f !== "componentId") { delete out[f]; continue }
    const v = FIELDS[f]!()
    if (f === "ext") { out.ext = v; continue }
    const p = schemas[f]?.safeParse(v)
    if (!p) continue
    if (p.success) out[f] = p.data
  }
  if (chance(0.1)) out.name = pick(["", "Frame", "Text", "Имя", "Instance", "a \"b\""])
  return clean(out) as unknown as M.CanvasNode
}
const corpus: Array<{ nodes: M.CanvasNode[]; spec: number }> = []
for (const s of scenes.slice(0, 400)) { const r = C.expandScene(s, makeCtx(spec0)); if (r.nodes.length) corpus.push({ nodes: r.nodes, spec: 0 }) }
for (let i = 0; i < 700; i++) { const r = C.expandScene(randomScene(), makeCtx(spec0)); if (r.nodes.length) corpus.push({ nodes: r.nodes, spec: 0 }) }
console.error("corpus", corpus.length)
const parents: Array<C.SceneParent | null> = [null, { type: "FRAME", layout: "VERTICAL" }, { type: "FRAME", layout: "HORIZONTAL" }, { type: "FRAME", layout: null }]
const pool = corpus.flatMap((c) => c.nodes)
for (let i = 0; i < 3000; i++) {
  const node = mutate(pick(pool))
  const parent = pick(parents)
  const lossless = chance(0.8)
  const spec = pick([0, 0, 0, 1, 4])
  const line = guard(() => C.compactNode(node, makeCtx({ ...specs[spec]!, lossless }), parent))
  add("node", { node, parent, lossless, spec }, line)
  if (lossless && typeof line === "string" && chance(0.35)) expandCase(line, spec, parent ? { parentId: "p", parent } : {}, false)
}
for (let i = 0; i < 350; i++) {
  const base = pick(corpus)
  const nodes = base.nodes.map((n) => (chance(0.25) ? mutate(n) : n))
  compactCases(nodes, base.spec, chance(0.2))
}

// ---- 5. set: patch and kit calls ----
section("patch")
const patchToken = (): string => (chance(0.1) ? pick(["show", "unlock", "nope", "Grow", "10x20", "3,4", "\"new text\""]) : token())
for (let i = 0; i < 2500; i++) {
  const node = chance(0.5) ? mutate(pick(pool)) : pick(pool)
  const parent = pick(parents)
  const spec = pick([0, 1, 4])
  const input: string | Array<[string, string]> = chance(0.75) ? times(pick([1, 1, 2, 3, 5]), patchToken).join(" ") : times(pick([1, 2, 3]), () => { const key = pick(Object.keys(KEY_VALUES)); return [key, KEY_VALUES[key]!()] as [string, string] })
  add("patch", { node: clean(node), input, parent, spec }, guard(() => { const r = C.expandPatch(node, input, makeCtx(specs[spec]!), parent); return { patch: Object.entries(r.patch).map(([k, v]) => (v === undefined ? [k] : [k, clean(v)])), name: r.name ?? null, errors: r.errors, warnings: r.warnings } }))
}

section("rekit")
const kitScenes: string[] = [...K.KIT_SHOWCASE.map((s) => s.scene), S.CANVAS_SKILL_EXAMPLE]
for (const name of MACRO_NAMES) for (let i = 0; i < 6; i++) kitScenes.push(`comp ${name} ${JSON.stringify(pick(WORDS) || "t")} ${i % 2 ? "icon=search" : ""} ${i === 4 ? "items=a,b,c" : ""}${i === 5 ? "\n  text \"kid\"\n  comp Chip \"c\"" : ""}`)
const EDITS: Array<[string, string]> = [["label", "New"], ["text", "Другое"], ["title", "T"], ["_", "u"], ["kind", "secondary"], ["kind", "nope"], ["size", "l"], ["icon", "plus"], ["state", "disabled"], ["disabled", "true"], ["wide", "true"], ["sub", "s"], ["active", "1"], ["items", "x,y"], ["badge", "3"], ["switch", "off"], ["chev", "true"], ["value", "v"], ["actions", "a|b"], ["rows", "2"], ["from", "me"]]
for (const scene of kitScenes) {
  const base = C.expandScene(scene, makeCtx(spec0))
  if (!base.nodes.length) continue
  const roots = base.nodes.filter((n) => n.gora?.kit)
  for (const root of roots.slice(0, 5)) {
    for (let i = 0; i < 4; i++) {
      let nodes = base.nodes
      if (chance(0.25)) nodes = nodes.map((n) => (n === root || chance(0.05) ? mutate(n) : n))
      const edits = times(pick([0, 1, 1, 2]), () => pick(EDITS))
      const parent = pick(parents)
      const spec = 0
      const used = nodes.map((n) => n.id)
      const ctx = makeCtx({ ...specs[spec]!, used })
      add("rekit", { nodes: clean(nodes), root: root.id, edits, parent, spec, used }, guard(() => { const r = C.reKit(nodes, root.id, edits, ctx, parent); return r ? { nodes: clean(r.nodes), removed: r.removed, errors: r.errors, warnings: r.warnings } : null }))
      add("subtree", { nodes: clean(nodes), root: root.id }, C.subtreeOf(nodes, root.id).map((n) => n.id))
    }
    add("propKeys", root.gora!.kit, K.kitPropKeys(C.tokenizeLine(root.gora!.kit!)[1]?.text ?? ""))
  }
}

section("tokens")
const PIECES = ["a", "frame", " ", "  ", "\t", "\"", "\\", "\\\"", "=", "#", "\n", "n", "x", "Ш", "🚀", "\u00a0", "\u2028", "'", "{", "}", "[", "]", ",", ":", "raw=", "\\n", "\\u0041", "\\ud800", "10x20", "/", "|", "\r", "`"]
for (let i = 0; i < 4000; i++) add("tokenize", times(int(14), () => pick(PIECES)).join(""), null)
for (const c of current) c.out = C.tokenizeLine(c.in as string).map((t) => [t.kind, t.key ?? null, t.text])
const dumpTree = (ns: C.SceneNode[]): unknown => ns.map((n) => [n.no, n.toks.length, dumpTree(n.children)])
for (let i = 0; i < 1500; i++) { const text = times(int(9), () => `${" ".repeat(int(7))}${chance(0.1) ? "\t" : ""}${pick(["frame", "text \"a\"", "", "# c", "//", "rect 1x1", "  ", "raw={\"a\": 1}"])}`).join(pick(["\n", "\n", "\r\n"])); add("tree-parse", text, dumpTree(C.parseSceneTree(text))) }
for (let i = 0; i < 600; i++) {
  const props: string | Array<[string, string]> = chance(0.7) ? times(int(6), () => pick(["label=a", "kind=b", "wide", "Size=l", "w=fill", "\"Text here\"", "disabled", "10x20", "fill=$bg", "n=\"a b\""])).join(" ") : times(int(4), () => [pick(["label", "w", "Kind", "wide", "fill"]), "v w"] as [string, string])
  const keys = K.kitPropKeys(pick(MACRO_NAMES))!
  add("split", { props, keys }, C.splitKitEdits(props, keys))
}

// ---- 6. real boards and fixtures ----
section("boards")
const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith(".jsonl") ? [join(dir, e.name)] : []))
const boardSpec = (boards: M.Board[], variables: M.CanvasDocument["variables"] | null): Spec => {
  const comps: Comp[] = []
  for (const b of boards) for (const n of b.nodes) if (n.type === "COMPONENT" || n.type === "COMPONENT_SET") comps.push({ id: n.id, name: n.name, kids: C.subtreeOf(b.nodes, n.id).slice(1).map((k) => [k.name.toLowerCase(), k.id, k.type, k.name]) })
  const scales: Spec["scales"] = { space: {}, radius: {} }
  return { comps, boards: boards.map((b) => ({ id: b.header.id, ...(b.header.screen ? { screen: b.header.screen } : {}), name: b.header.name })), vars: VARS, ...(variables ? { scales } : {}), used: boards.flatMap((b) => b.nodes.map((n) => n.id)) }
}
const sample = walk("/data/sample-design").sort().flatMap((path) => { const r = F.parseBoard(readFileSync(path, "utf8")); return r.board ? [{ path, board: r.board }] : [] })
console.error("sample boards", sample.length, "nodes", sample.reduce((s, b) => s + b.board.nodes.length, 0))
const sampleSpec = boardSpec(sample.map((b) => b.board), null)
writeFileSync(join(OUT, "sample-spec.json"), JSON.stringify(sampleSpec))
const fx = loadFixtures()
const fixtureBoards = [...fx.doc.boards, ...loadUnknown().doc.boards]
const fxSpec = boardSpec(fixtureBoards, null)
for (const lossless of [true, false]) {
  for (const { path, board } of sample) {
    const text = C.compactTree(board.nodes, makeCtx({ ...sampleSpec, lossless }))
    add("sample-tree", { path: path.slice("/data/sample-design/".length), lossless }, text)
  }
  for (const b of fixtureBoards) {
    const text = C.compactTree(b.nodes, makeCtx({ ...fxSpec, lossless }))
    add("fx-tree", { nodes: clean(b.nodes), spec: fxSpec, lossless }, text)
  }
}
// the lossless text of the real boards, expanded again
for (const [i, { path, board }] of sample.entries()) {
  if (i % 4) continue
  const text = C.compactTree(board.nodes, makeCtx(sampleSpec))
  add("sample-expand", { path: path.slice("/data/sample-design/".length) }, resultOut(C.expandScene(text, makeCtx({ ...sampleSpec, used: [] }))))
}

// ---- 7. kit, skill, icons ----
section("kit")
add("catalog", null, K.kitCatalog())
add("help", null, K.KIT_HELP)
add("names", null, { components: K.KIT_COMPONENT_NAMES, macros: K.KIT_MACRO_NAMES })
for (const n of [...MACRO_NAMES, "button", "SETTINGROW", "nope", "Icon", ""]) add("propKeysName", n, K.kitPropKeys(n))
const docOf = (boards: M.Board[]) => ({ index: { pages: [] as M.PageInfo[] }, boards, variables: { collections: [] }, components: {} as Record<string, unknown>, styles: {} }) as unknown as M.CanvasDocument
const docOut = (d: M.CanvasDocument, ids: string[]) => ({ ids, pages: d.index.pages, components: d.components, boards: d.boards.filter((b) => ids.includes(b.header.id)).map((b) => ({ header: b.header, nodes: clean(b.nodes), text: F.serializeBoard(b) })) })
const ALL = ["kit:Button", "kit:Button-secondary", "kit:Button-ghost", "kit:Button-danger", "kit:Input", "kit:Chip", "kit:Chip-on", "kit:ListRow", "kit:Badge", "kit:Divider", "kit:Avatar", "kit:Icon"]
{ const d = docOf([]); add("ensureKit", { ids: [...ALL, "nope", "kit:Button"], first: [] }, docOut(d, K.ensureKit(d, [...ALL, "nope", "kit:Button"]))) }
{ const d = docOf([]); K.ensureKit(d, ["kit:Input"]); add("ensureKit", { ids: ["kit:Input", "kit:Chip"], first: ["kit:Input"] }, docOut(d, K.ensureKit(d, ["kit:Input", "kit:Chip"]))) }
{ const d = docOf([]); add("showcase", null, docOut(d, K.addKitShowcase(d))); add("showcaseAgain", null, K.addKitShowcase(d)) }
for (let i = 0; i < 40; i++) { const nodes = times(int(8), () => pick([{ type: "INSTANCE", componentId: pick([...ALL, "c1", ""]) }, { type: "FRAME", componentId: "kit:Button" }])); add("idsUsed", nodes, K.kitIdsUsed(nodes as unknown as M.CanvasNode[])) }
add("skill", null, { id: S.CANVAS_SKILL_ID, process: S.CANVAS_PROCESS, craft: S.CANVAS_CRAFT_RULES, mobile: S.CANVAS_MOBILE_PATTERNS, example: S.CANVAS_SKILL_EXAMPLE, looks: S.CANVAS_SHEET_LOOKS, kind: S.CANVAS_KIND, pageRules: S.CANVAS_PAGE_RULES, pageExample: S.CANVAS_PAGE_EXAMPLE, skill: S.CANVAS_SKILL, template: P.PLAN_TEMPLATE, showcase: K.KIT_SHOWCASE, usage: Object.entries(K.KIT_USAGE) })
add("icons", null, CANVAS_ICON_NAMES.map((n) => [n, CANVAS_ICONS[n]]))
add("tables", null, { sceneKeys: C.SCENE_KEYS, typeLabel: Object.entries(C.TYPE_LABEL) })

// ---- 8. plan ----
section("plan")
const TEXTS = ["", "x", "abcd", "who comes here", "  padded text value  ", "Очень длинная строка про то, что понимает человек за пять секунд на первом экране продукта и ещё немного", "é".repeat(130), "👩‍🚀".repeat(30), "a".repeat(109), "a".repeat(111), "a".repeat(500), "line\nbreak", "\u00a0nbsp\u00a0"]
const anyOf = (): unknown => (chance(0.85) ? pick(TEXTS) : pick([1, null, true, [], {}, ["a"], { name: "Obj place" }]))
const maybe = (o: Record<string, unknown>, k: string, v: () => unknown, p = 0.8) => { if (chance(p)) o[k] = v() }
const screenName = (): string => pick(["Главная · телефон", "Главная · компьютер", "Главная", "Home | web", "Home / phone", "Home - 390", "Home — desktop", "Chats (phone)", "Chats", "a-b", "  Spaced   ", "(x)", "screen:web/home", "Склад – веб", "X\u00a0·\u00a0y", ""])
const rScreen = () => { const o: Record<string, unknown> = {}; maybe(o, "screen", () => (chance(0.8) ? pick(["screen:web/home", "screen:app/chats", "Главная", "s3", "s4"]) : anyOf())); maybe(o, "name", () => screenName()); maybe(o, "seconds5", anyOf); maybe(o, "action", anyOf); maybe(o, "blocks", () => (chance(0.9) ? times(pick([0, 1, 2, 10, 31]), () => ({ name: anyOf(), why: anyOf() })) : anyOf())); maybe(o, "cut", () => (chance(0.9) ? times(pick([0, 2, 45]), anyOf) : anyOf())); return o }
const rPerson = () => { const o: Record<string, unknown> = {}; for (const k of ["who", "from", "question", "fear", "back"]) maybe(o, k, anyOf, 0.9); return o }
const rPlan = (): unknown => {
  if (chance(0.05)) return pick([null, 1, "plan", [], true])
  const o: Record<string, unknown> = {}
  maybe(o, "kind", () => pick(["page", "tool", "app", null, 1]))
  maybe(o, "sizes", () => (chance(0.9) ? times(int(4), () => pick(["phone", "web", "tv", 1])) : "web"))
  maybe(o, "promise", anyOf)
  maybe(o, "people", () => (chance(0.9) ? times(pick([0, 1, 2, 3, 4, 5, 7]), rPerson) : anyOf()))
  maybe(o, "places", () => (chance(0.9) ? times(pick([0, 1, 3, 5, 6]), anyOf) : anyOf()))
  maybe(o, "screens", () => (chance(0.95) ? times(pick([0, 1, 2, 4]), rScreen) : anyOf()))
  return o
}
const good = { kind: "tool", sizes: ["phone", "web"], promise: "Everything about your stock in one place", people: [{ who: "owner of a shop", from: "a link from a friend", question: "what is left in stock", fear: "it is hard to learn", back: "the morning report" }, { who: "seller at the desk", from: "the owner asked", question: "where is this thing", fear: "I will break it", back: "every sale" }], places: ["Stock", "Sales"], screens: [{ screen: "screen:web/home", name: "Главная", seconds5: "what is left and what ran out", action: "open the list", blocks: [{ name: "stock", why: "the owner sees what is left at once" }], cut: ["charts: in Sales"] }] }
let old: P.DesignPlan | null = null
for (let i = 0; i < 500; i++) {
  if (chance(0.15)) old = null
  if (chance(0.15)) old = P.mergePlan(good, null).plan
  const input = chance(0.1) ? good : rPlan()
  const r = P.mergePlan(input, old)
  add("mergePlan", { input, old }, { plan: r.plan, problems: r.problems, file: `${JSON.stringify(r.plan, null, 2)}\n` })
  if (chance(0.6)) old = r.plan
}
for (const n of [400, 401, 405]) { const input = { ...good, screens: times(n, (i) => ({ ...good.screens[0], screen: `s${i}` })) }; const r = P.mergePlan(input, null); add("mergePlan", { input, old: null }, { plan: r.plan, problems: r.problems, file: `${JSON.stringify(r.plan, null, 2)}\n` }) }
for (const text of [null, "", "{", "null", "[]", JSON.stringify(good), JSON.stringify(P.mergePlan(good, null).plan), JSON.stringify({ ...good, promise: "short" }), JSON.stringify({ ...good, extra: 1 })]) add("parsePlan", text, P.parsePlan(text))
for (let i = 0; i < 400; i++) { const name = chance(0.5) ? screenName() : `${screenName()}${pick([" ", "·", " · ", "- ", " (", "|", " / ", "\t—\n"])}${screenName()}`; add("screenBase", name, P.screenBase(name)) }
const plan = P.mergePlan({ ...good, screens: [...good.screens, { ...good.screens[0], screen: "s2", name: "Chats · phone" }, { ...good.screens[0], screen: "Склад", name: "" }] }, null).plan
for (let i = 0; i < 500; i++) {
  const rBoard = () => ({ header: { id: pick(["a", "b", "c", "d"]), name: screenName(), page: pick(["p1", "p1", "kit"]), x: 0, y: 0, ...(chance(0.5) ? { screen: pick(["screen:web/home", "screen:app/chats", "s2"]) } : {}), ...(chance(0.6) ? { qa: { ...(chance(0.8) ? { critic: { rev: pick(["r1", "r2"]), blockers: 0, majors: pick([0, 2, 3, 7]), at: 1, summary: pick(TEXTS), ...(chance(0.7) ? { rounds: pick([0, 1, 2, 3, 4]) } : {}) } } : {}) } } : {}) }, nodes: chance(0.9) ? [{ id: "n", type: "FRAME", name: "n", ...(chance(0.95) ? { w: pick([390, 699, 700, 1440]) } : {}) }] : [] }) as unknown as M.Board
  const boards = times(int(5), rBoard)
  const board = chance(0.6) && boards.length ? pick(boards) : rBoard()
  const withPlan = chance(0.9) ? (chance(0.2) ? { ...plan, sizes: ["web" as const] } : plan) : null
  const ref = { ...(chance(0.6) ? { screen: pick(["screen:web/home", "s2", "nope", ""]) } : {}), ...(chance(0.8) ? { name: screenName() } : {}) }
  const at = boards.indexOf(board)
  add("planGate", { board, boards, at, plan: withPlan, rev: "r1" }, { gate: P.planGate(board, boards, withPlan, "r1"), pair: boards.indexOf(P.pairOf(board, boards) as M.Board), of: P.planOf(plan, ref)?.screen ?? null, ref })
}
flush()
console.error("cases", total)
