// Times compact.ts, kit/** and plan.ts on the inputs of examples/bench_compact.rs: median of 5 runs after 2 warm-ups.
// Run: ts.sh crates/canvas/tests/golden/bench_compact.ts (after dump_compact.ts, which writes sample-spec.json)
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import * as C from "/src/src/shared/design-canvas/compact"
import * as K from "/src/src/shared/design-canvas/kit"
import * as P from "/src/src/shared/design-canvas/plan"
import * as S from "/src/src/shared/design-canvas/skill"
import * as F from "/src/src/shared/design-canvas/format"

const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith(".jsonl") ? [join(dir, e.name)] : []))
const boards = walk("/data/sample-design").sort().flatMap((p) => { const b = F.parseBoard(readFileSync(p, "utf8")).board; return b ? [b] : [] })
const spec = JSON.parse(readFileSync("/golden/canvas-compact/sample-spec.json", "utf8"))

const comps: Array<{ id: string; name: string; kids: Array<[string, string, string, string]> }> = spec.comps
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
const hook = K.makeCompHook(lookup)
const compPrint = K.makeCompPrint(lookup)
const boardRef = (ref: string) => { const b = spec.boards.find((x: { id: string; screen?: string; name?: string }) => (x.screen && x.screen === ref) || x.id === ref || `#${x.id}` === ref || x.name === ref); return b ? { id: b.id, ...(b.screen ? { screen: b.screen } : {}) } : null }
const boardRefOf = (id: string) => { const b = spec.boards.find((x: { id: string; screen?: string }) => x.id === id); return b ? (b.screen ?? `board:${b.id}`) : null }
const make = (lossless = true): C.ExpandCtx & C.CompactCtx => {
  const used = new Set<string>()
  const counters: Record<string, number> = {}
  return {
    newId: (p) => { let id: string; do { counters[p] = (counters[p] ?? 0) + 1; id = `${p}${counters[p]}` } while (used.has(id)); used.add(id); return id },
    claimId: (id) => { let r = id, k = 2; while (used.has(r)) r = `${id}-${k++}`; used.add(r); return r },
    boardRef, boardRefOf, vars: spec.vars, scales: spec.scales, comp: hook, compPrint, lossless,
  }
}

let sink = 0
const bench = (what: string, f: () => number) => {
  const times: number[] = []
  for (let i = 0; i < 7; i++) { const t = performance.now(); sink += f(); if (i >= 2) times.push(performance.now() - t) }
  times.sort((a, b) => a - b)
  console.log(`${what}\t${times[2]!.toFixed(2)}`)
}

const lossy = make(false), lossless = make(true)
const texts = boards.map((b) => C.compactTree(b.nodes, lossless))
const scenes = [...K.KIT_SHOWCASE.map((s) => s.scene), S.CANVAS_SKILL_EXAMPLE, S.CANVAS_PAGE_EXAMPLE]
console.log(`# boards ${boards.length}, nodes ${boards.reduce((s, b) => s + b.nodes.length, 0)}, text bytes ${texts.reduce((s, t) => s + Buffer.byteLength(t), 0)}, scenes ${scenes.length}`)
bench("expand showcase+examples x20", () => { let n = 0; for (let i = 0; i < 20; i++) for (const s of scenes) n += C.expandScene(s, make()).nodes.length; return n })
bench("expand real boards' text", () => texts.reduce((n, t) => n + C.expandScene(t, make()).nodes.length, 0))
bench("compactTree lossy, real boards", () => boards.reduce((n, b) => n + C.compactTree(b.nodes, lossy).length, 0))
bench("compactTree lossless, real boards", () => boards.reduce((n, b) => n + C.compactTree(b.nodes, lossless).length, 0))
bench("expandPatch, every real node", () => boards.reduce((n, b) => n + b.nodes.reduce((m, node) => m + Object.keys(C.expandPatch(node, "w=fill fill=$surface r=m t=title gap=8 go=back", lossless, null).patch).length, 0), 0))
const kitted = scenes.map((s) => C.expandScene(s, make()).nodes)
bench("reKit every kit element of the scenes", () => kitted.reduce((n, nodes) => n + nodes.filter((x) => x.gora?.kit).reduce((m, x) => m + (C.reKit(nodes, x.id, [["label", "Новое"]], make(), null)?.nodes.length ?? 0), 0), 0))
bench("kitShowcaseBoards x20", () => { let n = 0; for (let i = 0; i < 20; i++) n += K.kitShowcaseBoards().length; return n })
const good = { kind: "tool", promise: "Everything about your stock in one place", people: [{ who: "owner of a shop", from: "a link from a friend", question: "what is left", fear: "it is hard", back: "the morning report" }, { who: "seller", from: "the owner asked", question: "where is this", fear: "I will break it", back: "every sale" }], places: ["Stock"], screens: Array.from({ length: 400 }, (_, i) => ({ screen: `screen:web/s${i}`, name: `Screen ${i} · phone`, seconds5: "what is left and what ran out", action: "open the list", blocks: [{ name: "stock", why: "the owner sees what is left at once" }], cut: ["charts: in Sales"] })) }
const planText = JSON.stringify(P.mergePlan(good, null).plan)
bench("parsePlan of 400 screens x20", () => { let n = 0; for (let i = 0; i < 20; i++) n += P.parsePlan(planText)!.screens.length; return n })
console.log(`# ${sink}`)
