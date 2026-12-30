// Records /golden/design/*.json from the TypeScript for tests/parity.rs: run with ts.sh (it imports from /src).
import { createHash } from "node:crypto"
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { approveStage } from "/src/src/main/lib/design/approval"
import { designClosingBlock } from "/src/src/main/lib/design/closing"
import { editBrandColor } from "/src/src/main/lib/design/brand-colors"
import { buildLinks } from "/src/src/main/lib/design/links"
import { designContextFor } from "/src/src/main/lib/design/orchestrator-context"
import { acceptScreenNow, commentScreenNow, unacceptScreenNow } from "/src/src/main/lib/design/pipeline/accept"
import { claimScreens, loadApprovals, loadClaims, loadScan } from "/src/src/main/lib/design/profile-store"
import { readDesignModel } from "/src/src/main/lib/design/store"
import { designTaskStatusChanged } from "/src/src/main/lib/design/task-lifecycle"
import { runDesignTool, type DesignToolDeps } from "/src/src/main/lib/design/tool-run"
import { buildDesignSnapshot } from "/src/src/main/lib/design/snapshot"
import { serverGroupsOf } from "/src/src/main/lib/design/pipeline/build"
import { applyPlanOps, approvePlan, saveLogic, saveSnapshot, setStructureEnabled } from "/src/src/main/lib/structure/kv-store"
import { memoryKv } from "/src/src/main/lib/structure/__tests__/memory-kv"
import { buildMapFor, buildStructureView } from "/src/src/main/lib/structure/view"
import { brandFixture, canon, completeBrandFixture, componentFixture, journeyFixture, screenFixture, identityFixture, rationaleFixture } from "/src/src/main/lib/design/__tests__/helpers"

const OUT = "/golden/design"
const BASE = 1_000_000
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("png")])
const S = "screen:web/orders.list"
const CHAT = "chat-1"

type Step = Record<string, any>

function normalize(text: string, root: string, ids: Map<string, string>): string {
  return text
    .split(root).join("$ROOT")
    .replace(/(shot|note)-[0-9a-f]{10,12}/g, (m, k) => { let v = ids.get(m); if (!v) { v = `${k}-#${ids.size}`; ids.set(m, v) } return v })
    .replace(/(design-(?:screen|owner-notes|codegen|brand|components))-[0-9a-f]{8}/g, "$1-N")
    .replace(/\\?"durationMs\\?":\d+/g, (m) => m.replace(/\d+$/, "0"))
}

function tree(root: string, sub = ".gora"): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (dir: string) => {
    if (!existsSync(dir)) return
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.isFile()) {
        const bytes = readFileSync(p)
        out[p.slice(root.length + 1)] = bytes.length > 20000 ? `sha256:${createHash("sha256").update(bytes).digest("hex")}` : bytes.toString("utf8")
      }
    }
  }
  walk(join(root, sub))
  return out
}

interface Setup {
  name: string
  /** files written into the root before the steps */
  files?: Record<string, string>
  copy?: { from: string; to: string }
  structure?: "none" | "orders"
  sameRoot?: boolean
  commit?: "yes" | "no" | "unknown"
}

const ev = [{ file: "src/api.ts", line: 3 }]
const endpoint = (method: string, path: string) => ({ key: `endpoint:${method} ${path.replace(/:[a-z]+/g, "{}")}`, kind: "endpoint" as const, name: `${method} ${path}`, method: method as never, path, evidence: ev, confidence: "exact" as const, origin: "extractor" as const })
const tableItem = (name: string) => ({ key: `table:${name}`, kind: "table" as const, name, evidence: ev, confidence: "exact" as const, origin: "extractor" as const })
const linkItem = (from: string, relation: "reads" | "writes", to: string) => ({ key: `link:${from}>${relation}>${to}`, kind: "link" as const, name: `${from} ${relation} ${to}`, evidence: ev, confidence: "exact" as const, origin: "extractor" as const, details: { from, to, relation } })

function seedStructure(kv: ReturnType<typeof memoryKv>) {
  setStructureEnabled("p1", true, kv)
  saveSnapshot("p1", {
    v: 1, source: "main", root: "/r", extractedAt: BASE, durationMs: 1, filesScanned: 3, stacks: ["hono"], truncated: false, warnings: [],
    items: [endpoint("GET", "/api/orders"), endpoint("GET", "/api/health"), tableItem("orders"), tableItem("audit"), linkItem("endpoint:GET /api/orders", "reads", "table:orders")],
  } as never, kv)
  saveLogic("p1", { v: 1, source: "main", extractedAt: BASE, flows: [], apps: [], clientCalls: [], modules: [], truncated: false, warnings: [],
    edges: [{ id: "e1", from: "endpoint:GET /api/orders", to: "table:orders", relation: "reads", count: 1, evidence: [], confidence: "exact" }] } as never, kv)
  applyPlanOps("p1", {
    mode: "propose",
    nodes: [{ kind: "endpoint", name: "Cancel", method: "POST", path: "/api/orders/:id/cancel" }, { kind: "endpoint", name: "Refund", method: "POST", path: "/api/orders/:id/refund" }, { kind: "table", name: "refunds" }],
    links: [{ from: "POST /api/orders/:id/refund", to: "table:refunds", relation: "writes" }],
  } as never, kv, BASE)
  approvePlan("p1", kv, BASE)
}

const out: any[] = []
mkdirSync(OUT, { recursive: true })

async function scenario(setup: Setup, steps: Step[]) {
  const root = `/tmp/gd/${setup.name}/root`
  const preview = `/tmp/gd/${setup.name}/preview`
  rmSync(`/tmp/gd/${setup.name}`, { recursive: true, force: true })
  mkdirSync(root, { recursive: true })
  for (const [rel, content] of Object.entries(setup.files ?? {})) {
    mkdirSync(dirname(join(root, rel)), { recursive: true })
    writeFileSync(join(root, rel), content)
  }
  if (setup.copy) cpSync(setup.copy.from, join(root, setup.copy.to), { recursive: true })
  const initial = setup.copy ? undefined : setup.files
  const kv = memoryKv()
  if (setup.structure === "orders") seedStructure(kv)
  const initialKv = Object.fromEntries(kv.data)
  const view = buildStructureView("p1", BASE, { sqlite: kv })
  const groups = [...serverGroupsOf(view)].map(([endpointKey, g]) => ({ endpoint: endpointKey, key: g.key, part: g.part, spec: g.spec }))
  const map = view.enabled ? buildMapFor("p1", { sqlite: kv }, BASE) : null
  let now = BASE
  const commit = setup.commit ?? "yes"
  const projectPath = setup.sameRoot ? root : "/project-main"
  const assets = new Map<string, true>()
  let assetN = 0
  const shotAssets = {
    createFromBufferSync: (i: { data: Buffer }) => { const id = `asset${String(++assetN).padStart(6, "0")}`; assets.set(id, true); return { id, size: i.data.length, sha256: createHash("sha256").update(i.data).digest("hex") } },
    resolveFile: (id: string) => (assets.has(id) ? {} : null),
    remove: (id: string) => assets.delete(id),
  }
  const tasks = new Map<string, { id: string; taskChatId: string; title: string; status: string }>()
  const created: any[] = []
  const make = (key: string, title: string) => {
    const have = tasks.get(key)
    if (have) return { taskId: have.id, taskChatId: have.taskChatId, created: false, status: have.status }
    const t = { id: `task-${tasks.size + 1}`, taskChatId: `taskchat-${tasks.size + 1}`, title, status: "queued" }
    tasks.set(key, t)
    return { taskId: t.id, taskChatId: t.taskChatId, created: true, status: t.status }
  }
  const deps = (): DesignToolDeps => ({
    sqlite: kv, enabled: true, now: () => now,
    resolveRoot: (chat) => (chat === "no-project" ? null : { projectId: "p1", root, projectPath }),
    shots: { assets: () => shotAssets as never, previewRoots: () => [preview] },
    build: {
      view: () => buildStructureView("p1", now, { sqlite: kv }),
      orchestratorChat: () => "orch",
      taskByKey: (_c, key) => tasks.get(key) ?? null,
      createTask: async (spec) => { created.push({ kind: "design", spec }); return make(spec.idempotencyKey, spec.title) },
      server: { createTask: async (spec) => { created.push({ kind: "server", key: spec.idempotencyKey }); const m = make(spec.idempotencyKey, spec.title); return { taskId: m.taskId, created: m.created } }, start: () => {} },
      commitState: async () => commit,
      commitFiles: async () => null,
    },
  })
  const ids = new Map<string, string>()
  const results: any[] = []
  let shotN = 0
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!
    now = BASE + (i + 1) * 1000
    let answer: unknown
    if (step.op === undefined) {
      const chat = step.chat ?? CHAT
      let args = step.args === undefined ? undefined : JSON.parse(JSON.stringify(step.args)) // as it arrives over the wire
      if (step.picture !== undefined) {
        mkdirSync(join(preview, chat), { recursive: true })
        const path = join(preview, chat, `shot-${++shotN}.png`)
        writeFileSync(path, step.picture === "png" ? PNG : Buffer.from(step.picture))
        args = { ...args, path }
      }
      answer = await runDesignTool(args, { chatId: chat }, step.role ?? "orchestrator", { ...deps(), ...(step.short ? { short: true } : {}) })
    } else if (step.op === "file") {
      mkdirSync(dirname(join(root, step.path)), { recursive: true })
      if (step.content === null) rmSync(join(root, step.path), { force: true })
      else writeFileSync(join(root, step.path), step.content)
      answer = null
    } else try {
      const loaded = await readDesignModel(root)
      const common = { projectId: "p1", loaded, now, sqlite: kv, shots: { assets: () => shotAssets as never } }
      if (step.op === "approve") { const r = approveStage("p1", step.stage, loaded, now, kv) as any; answer = r.ok ? { ok: true, hash: r.hash } : { ok: false, error: r.error } }
      else if (step.op === "accept") answer = acceptScreenNow({ ...common, screen: step.screen, comment: step.comment, withoutShots: step.withoutShots, seenShotIds: step.seen })
      else if (step.op === "unaccept") answer = unacceptScreenNow({ ...common, screen: step.screen, comment: step.comment })
      else if (step.op === "note") answer = commentScreenNow({ ...common, screen: step.screen, text: step.text })
      else if (step.op === "claim") answer = { claimed: claimScreens("p1", step.chat, step.keys, undefined, now, kv).claimed.map((c) => c.key) }
      else if (step.op === "closing") answer = await designClosingBlock(step.chat ?? CHAT, { now: () => now, sqlite: kv, enabled: true, resolveRoot: () => ({ projectId: "p1", root, projectPath }), shots: { assets: () => shotAssets as never } })
      else if (step.op === "context") answer = designContextFor(loaded, "p1", kv)
      else if (step.op === "status") answer = designTaskStatusChanged({ projectId: "p1", taskId: step.taskId, taskChatId: step.taskChatId, idempotencyKey: step.key, status: step.status }, now, kv)
      else if (step.op === "snapshot") answer = (await buildDesignSnapshot({ projectId: "p1", root, now, sqlite: kv })).snapshot
      else if (step.op === "color") { try { const r = await editBrandColor(root, step.edit); answer = { ok: true, name: r.name, brand: r.brand } } catch (e: any) { answer = { ok: false, error: e.message } } }
      else if (step.op === "links") answer = buildLinks(loaded, { view, map, scan: loadScan("p1", kv) })
    } catch { answer = { threw: true } }
    results.push({ ...step, answer: normalize(JSON.stringify(answer ?? null), root, ids) })
  }
  const kvOut = Object.fromEntries([...kv.data].map(([k, v]) => [k, normalize(v ?? "", root, ids)]))
  out.push({
    name: setup.name, files: initial ?? null, copy: setup.copy ?? null, sameRoot: !!setup.sameRoot, commit, initialKv, view, groups, map,
    steps: results, kv: kvOut, tree: tree(root), created: JSON.parse(normalize(JSON.stringify(created), root, ids)),
  })
  console.log(setup.name, results.length, JSON.stringify(results.map((x: any, i: number) => [i, x.op ?? x.args?.action, x.answer.length]).sort((a: any, b: any) => b[2] - a[2]).slice(0, 4)), "kv", JSON.stringify(kvOut).length, "tree", JSON.stringify(out[out.length - 1].tree).length)
  writeFileSync(join(OUT, `${setup.name}.json`), JSON.stringify(out[out.length - 1]))
}

const call = (args: Record<string, unknown>, extra: Step = {}): Step => ({ args, ...extra })
const task = (args: Record<string, unknown>, extra: Step = {}): Step => ({ args, role: "task", ...extra })
const op = (name: string, extra: Step = {}): Step => ({ op: name, ...extra })

const brandFile = canon("brand", completeBrandFixture())
const seeded = {
  ".gora/design/brand.json": brandFile,
  ".gora/design/components/button.json": canon("component", componentFixture()),
  ".gora/design/screens/web/orders.list.json": canon("screen", screenFixture()),
}
const app = {
  "package.json": JSON.stringify({ name: "web", dependencies: { react: "18", "react-router-dom": "6", tailwindcss: "4" } }),
  "src/main.tsx": `import { createBrowserRouter } from "react-router-dom"\nimport Orders from "./orders"\nimport Settings from "./settings"\nexport const router = createBrowserRouter([{ path: "/orders", element: <Orders /> }, { path: "/settings", element: <Settings /> }])\n`,
  "src/orders.tsx": `import { Button } from "./button"\nexport default function Orders() {\n  const load = () => fetch("/api/orders")\n  const cancel = (id: string) => fetch(\`/api/orders/\${id}/cancel\`, { method: "POST" })\n  return <div style={{ color: "#ff0000", padding: 13 }}><h1>🚀 Orders</h1><Button onClick={load}>Load</Button></div>\n}\n`,
  "src/settings.tsx": `export default function Settings() {\n  return <div className="bg-gradient-to-r from-purple-500 to-indigo-500">Settings</div>\n}\n`,
  "src/button.tsx": `export function Button(props: any) { return <button {...props} /> }\n`,
  "src/index.css": `:root { --color-accent: #00897b; --space-4: 16px; }\n.x { color: var(--missing-thing); margin: 7px }\n`,
}

const ODD: unknown[] = [null, true, false, 0, -1, 1, 1.5, 1e21, "", " ", "x", "Orders", "заказы 🚀", "a".repeat(81), "b".repeat(401), "c".repeat(2001), [], {}, [null], [""], ["x", "x"], { id: "x" }, [{ id: "x" }], "screen:web/orders.list", "component:button", "token:color.accent",
  "endpoint:GET /api/orders", "GET /api/orders/:id", "/orders", "orders", "#fff", "oklch(0.5 0.1 200)", "16px", "__proto__", "constructor", "Big Id", "a-b.c_d", "\u{1F600}".repeat(50), "line\nbreak", "<b>&\"'</b>"]

function rng(seed: number) {
  let s = seed >>> 0 || 1
  return (n: number) => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s % n }
}

/** A value with a few random places replaced, removed or added. */
function mutate(value: any, r: (n: number) => number): any {
  const copy = JSON.parse(JSON.stringify(value))
  const places: [any, string | number][] = []
  const walk = (v: any) => {
    if (Array.isArray(v)) v.forEach((x, i) => { places.push([v, i]); walk(x) })
    else if (v && typeof v === "object") for (const k of Object.keys(v)) { places.push([v, k]); walk(v[k]) }
  }
  walk(copy)
  for (let n = 1 + r(3); n > 0 && places.length; n--) {
    const [holder, key] = places[r(places.length)]!
    const how = r(6)
    if (how === 0) delete holder[key]
    else if (how === 1 && Array.isArray(holder)) holder.push(JSON.parse(JSON.stringify(holder[key as number] ?? null)))
    else if (how === 2 && !Array.isArray(holder)) holder[["extra", "note", "label", "id", "planned", "to", "calls", "kind"][r(8)]!] = ODD[r(ODD.length)]
    else holder[key] = ODD[r(ODD.length)]
  }
  return copy
}

function sequence(seed: number, keys: string[], steps: number): Step[] {
  const r = rng(seed * 2654435761)
  const pick = <T,>(list: readonly T[]): T => list[r(list.length)]!
  const screens = [...keys.filter((k) => k.startsWith("screen:")).slice(0, 8), "screen:web/fresh", "screen:web/orders.list"]
  const components = [...keys.filter((k) => k.startsWith("component:")).slice(0, 5), "component:button", "component:fresh"]
  const journeys = [...keys.filter((k) => k.startsWith("journey:")).slice(0, 3), "journey:cancel", "journey:fresh"]
  const any = () => pick([...screens, ...components, ...journeys, "brand", "brand-option:x", "token:color.accent", "nonsense", ""])
  const out: Step[] = []
  for (let i = 0; i < steps; i++) {
    const who = r(5) === 0 ? { role: "task", chat: pick(["chat-1", "chat-2"]) } : {}
    const action = r(20)
    const screen = pick(screens)
    if (action < 4) out.push(call({ action: "set_screen", key: screen, data: r(3) === 0 ? mutate(screenFixture(), r) : mutate(pick([{ purpose: "p" }, { route: "/x" }, { source: { file: "a.tsx" } }, screenFixture(), { actions: screenFixture().actions }]), r), replace: r(4) === 0 }, who))
    else if (action < 6) out.push(call({ action: "set_component", key: pick(components), data: mutate(componentFixture(), r), replace: r(3) === 0 }, who))
    else if (action === 6) out.push(call({ action: "set_journey", key: pick(journeys), data: mutate(journeyFixture(), r) }, who))
    else if (action === 7) out.push(call({ action: "set_brand", data: r(2) ? mutate(completeBrandFixture(), r) : mutate(brandFixture(), r), replace: r(3) === 0 }, who))
    else if (action === 8) out.push(call({ action: "get", key: any(), ...(r(3) === 0 ? { include: ["links"] } : {}) }, who))
    else if (action === 9) out.push(call(mutate({ action: "get", key: screen, filter: { kind: "screens", search: "a" }, include: ["format"], keys: [screen], note: "n" }, r), who))
    else if (action === 10) out.push(call({ action: "claim", keys: [screen, ...(r(2) ? [pick(screens)] : [])], ...(r(2) ? { note: String(pick(ODD)).slice(0, 100) } : {}) }, who))
    else if (action === 11) out.push(call({ action: "release", ...(r(2) ? { keys: [screen] } : {}) }, who))
    else if (action === 12) out.push(call({ action: "bind", key: `${screen}@${pick(["cancel", "sort", "open", "nope"])}`, endpoint: pick(["GET /api/orders", "POST /api/orders/:id/cancel", "POST /x", "bad"]), ...(r(2) ? { planned: true } : {}), ...(r(4) === 0 ? { dataId: pick(["orders", "one"]) } : {}) }, who))
    else if (action === 13) out.push(call({ action: "impact", key: pick([any(), "GET /api/orders", "table:orders", "table:orders.id", "process:x"]) }, who))
    else if (action === 14) out.push(call({ action: "remove", key: r(2) ? any() : screen }, who))
    else if (action === 15) out.push(call({ action: "check", ...(r(2) ? { key: any() } : {}) }, who))
    else if (action === 16) out.push(pick([op("approve", { stage: "brand" }), op("approve", { stage: "ux" }), op("context"), op("snapshot"), op("links")]))
    else if (action === 17) out.push(call({ action: "plan_build", ...(r(2) ? { create: true } : {}), ...(r(3) === 0 ? { keys: [screen] } : {}), ...(r(4) === 0 ? { withServer: false } : {}) }, who))
    else if (action === 18) out.push(call({ action: "attach_shot", key: screen, state: pick(["ready", "loading", "empty", "nope"]), viewport: pick(["desktop", "phone", "wall"]), theme: pick(["light", "dark"]) }, { picture: "png", ...who }))
    else out.push(pick([op("accept", { screen, withoutShots: r(2) === 0 }), op("unaccept", { screen }), op("note", { screen, text: String(pick(ODD)) }), op("closing"), op("claim", { chat: "chat-1", keys: [screen] })]))
  }
  return out
}

async function fuzz(from: string, keys: string[]) {
  for (let seed = 1; seed <= 6; seed++) await scenario({ name: `fuzz-${seed}`, files: seeded, structure: seed % 2 ? "orders" : "none", commit: seed === 6 ? "no" : "yes" }, sequence(seed, [], 250))
  for (let seed = 7; seed <= 8; seed++) await scenario({ name: `fuzz-real-${seed}`, copy: { from, to: ".gora/design" }, structure: "orders" }, sequence(seed, keys, 80))
}

async function main() {
  await scenario({ name: "build", structure: "none" }, [
    call({ action: "get" }), call({ action: "get", include: ["format"] }), call({ action: "get", key: "brand" }), call({ action: "get", key: "component:button" }),
    call({ action: "set_brand", data: brandFixture() }),
    call({ action: "set_component", key: "component:button", data: componentFixture() }),
    call({ action: "set_screen", key: S, data: screenFixture() }),
    call({ action: "set_journey", key: "journey:cancel", data: journeyFixture() }),
    call({ action: "get" }), call({ action: "get", key: S }), call({ action: "get", key: "brand" }), call({ action: "get", key: "component:button" }), call({ action: "get", key: "journey:cancel" }),
    call({ action: "get", include: ["links"] }), call({ action: "get", filter: { kind: "screens", search: "ORDER" } }), call({ action: "get", filter: { kind: "brand-history" } }),
    call({ action: "set_screen", key: S, data: { purpose: "New purpose" } }), call({ action: "set_screen", key: S, data: { purpose: "New purpose" } }),
    call({ action: "set_screen", key: S, data: { source: { file: "a.tsx" } } }), call({ action: "set_screen", key: S, data: { source: null } }),
    call({ action: "set_screen", key: S, data: { route: "orders" } }), call({ action: "set_screen", key: S, data: { key: "screen:web/other" } }),
    call({ action: "set_screen", key: "component:x", data: {} }), call({ action: "set_screen", data: {} }), call({ action: "set_screen", key: S }),
    call({ action: "set_screen", key: S, data: { actions: [{ id: "open", kind: "navigate", to: "screen:web/missing" }] } }),
    call({ action: "check" }), call({ action: "check", key: S }), call({ action: "check", key: "component:button" }), call({ action: "check", key: "brand" }),
    call({ action: "set_brand", manifest: { apps: [{ id: "web", name: "Web" }] } }), call({ action: "set_brand", manifest: { apps: "no" } }), call({ action: "set_brand" }), call({ action: "set_brand", replace: true }),
    call({ action: "set_brand", data: { essence: 5, tokens: [{ key: "x", type: "color" }] } }),
    call({}), call(null as never), call({ action: "nope" }), call({ action: "get", keys: Array(21).fill("a"), key: 5, include: ["x"], filter: { kind: "a", more: 1 } }),
    call({ action: "set_screen", key: S, data: [] }), call({ action: "get", key: "x".repeat(401) }),
    call({ action: "get" }, { chat: "no-project" }), call({ action: "claim", keys: [S] }), call({ action: "set_brand", data: brandFixture() }, { role: "task" }),
    call({ action: "set_brand", data: {} }, { short: true }), call({ action: "get", key: S, data: {} }, { short: true }),
    call({ action: "get", key: "screen:web/none" }), call({ action: "get", key: "nonsense" }),
    op("file", { path: ".gora/design/screens/web/bad.json", content: "{\n  \"key\": \"screen:web/bad\",\n  oops\n}\n" }),
    call({ action: "get" }), call({ action: "get", key: "screen:web/bad" }), call({ action: "check" }), call({ action: "get", include: ["format"], key: 7 }),
    op("context"), op("snapshot"), op("links"),
  ])

  await scenario({ name: "brand", files: seeded }, [
    call({ action: "get", key: "brand" }),
    call({ action: "set_brand", data: { ...completeBrandFixture(), essence: "Second" }, replace: true }),
    call({ action: "set_brand", data: { ...completeBrandFixture(), essence: "Third" }, replace: true }),
    call({ action: "set_brand", data: { ...completeBrandFixture(), essence: "Third" }, replace: true }),
    ...[4, 5, 6, 7, 8].map((n) => call({ action: "set_brand", data: { ...completeBrandFixture(), essence: `Brand ${n}` }, replace: true })),
    call({ action: "get", filter: { kind: "brand-history" } }),
    call({ action: "set_brand", data: { essence: "" }, replace: true }), call({ action: "set_brand", data: { key: "x" }, replace: true }),
    call({ action: "set_brand", data: { ...brandFixture(), ...identityFixture("oklch(0.55 0.2 275)"), rationale: rationaleFixture() } }),
    call({ action: "check", key: "brand" }),
    call({ action: "set_brand", data: { rationale: { why: "modern", projectDetail: "x", sources: [], basedOn: "scan" } } }),
    call({ action: "remove", key: "brand" }), call({ action: "remove", key: "brand-option:nope" }), call({ action: "remove" }), call({ action: "remove", key: "token:color.accent" }),
    op("color", { edit: { name: "accent", light: "#112233", dark: "#445566" } }), op("color", { edit: { name: "promo", light: "#AA2233", dark: "#445566" } }),
    op("color", { edit: { name: "promo", remove: true } }), op("color", { edit: { name: "accent", remove: true } }),
    call({ action: "get", key: "brand" }),
  ])

  await scenario({ name: "claims", files: seeded }, [
    task({ action: "set_screen", key: S, data: { source: { file: "src/orders.tsx" } } }),
    task({ action: "claim", keys: [S, "screen:web/none", "component:button"], note: "  mine " }),
    task({ action: "claim" }),
    task({ action: "claim", keys: [S] }, { chat: "chat-2" }),
    task({ action: "set_screen", key: S, data: { purpose: "no" } }), task({ action: "set_screen", key: S, data: { source: { file: "src/orders.tsx" } } }),
    task({ action: "set_component", key: "component:button", data: {} }),
    task({ action: "set_screen", key: "screen:web/none", data: {} }),
    task({ action: "bind", key: `${S}@cancel`, endpoint: "POST /api/orders/:id/cancel" }),
    task({ action: "bind", key: `${S}@cancel`, endpoint: "POST /api/orders/:id/cancel", planned: true }),
    task({ action: "get", key: S }), task({ action: "get" }),
    op("snapshot"),
    task({ action: "release", keys: ["screen:web/none"] }), task({ action: "release" }), task({ action: "release" }),
    task({ action: "bind", key: `${S}@cancel`, endpoint: "POST /api/orders/:id/cancel" }),
    call({ action: "release" }),
  ])
  await scenario({ name: "owncopy", files: seeded, sameRoot: true }, [
    task({ action: "claim", keys: [S] }), task({ action: "set_screen", key: S, data: { source: { file: "a.tsx" } } }), task({ action: "bind", key: `${S}@cancel`, endpoint: "POST /x" }),
  ])

  await scenario({ name: "bind", files: seeded, structure: "orders" }, [
    call({ action: "bind" }), call({ action: "bind", key: S }), call({ action: "bind", key: "token:color.accent", endpoint: "GET /api/orders" }),
    call({ action: "bind", key: S, endpoint: "GET /api/orders" }), call({ action: "bind", key: "screen:web/none@x", endpoint: "GET /api/orders" }),
    call({ action: "bind", key: `${S}@nope`, endpoint: "GET /api/orders" }), call({ action: "bind", key: `${S}@sort`, endpoint: "GET /api/orders" }),
    call({ action: "bind", key: S, dataId: "nope", endpoint: "GET /api/orders" }),
    call({ action: "bind", key: S, dataId: "orders", endpoint: "GET /api/orders" }),
    call({ action: "bind", key: `${S}@cancel`, endpoint: "  POST   /api/orders/:id/cancel " }),
    call({ action: "bind", key: `${S}@cancel`, endpoint: "POST /api/orders/:id/refund" }),
    call({ action: "bind", key: `${S}@cancel`, endpoint: "DELETE /api/orders/:id" }),
    call({ action: "bind", key: `${S}@cancel`, endpoint: "DELETE /api/orders/:id", planned: true }),
    call({ action: "bind", key: `${S}@cancel`, endpoint: "something" }),
    call({ action: "bind", key: `${S}@cancel`, endpoint: "endpoint:GET /api/health" }),
    call({ action: "get", key: S }), op("links"),
    ...["GET /api/orders", "table:orders", "table:orders.status", "table:refunds", "endpoint:POST /api/orders/:id/refund", "component:button", "token:color.accent", S, `${S}@cancel`, "journey:none", "service:x", "zzz", "GET /nothing"].map((key) => call({ action: "impact", key })),
    call({ action: "impact" }),
  ])

  await scenario({ name: "approval", files: seeded, structure: "orders" }, [
    op("approve", { stage: "brand" }), op("approve", { stage: "ux" }), call({ action: "get" }),
    call({ action: "set_screen", key: S, data: { purpose: "Changed" } }), op("approve", { stage: "ux" }),
    call({ action: "set_brand", data: { essence: "Changed" } }), op("approve", { stage: "brand" }),
    call({ action: "set_journey", key: "journey:cancel", data: journeyFixture() }),
    call({ action: "remove", key: "component:button" }), call({ action: "remove", key: "component:button" }), call({ action: "remove", key: S }), call({ action: "get" }),
    op("approve", { stage: "ux" }),
  ])

  await scenario({ name: "code", files: { ...seeded, ...app }, structure: "orders" }, [
    call({ action: "check" }),
    call({ action: "set_screen", key: S, data: { source: { file: "src/orders.tsx" }, data: [] } }),
    call({ action: "refresh" }), call({ action: "check" }), call({ action: "check", key: S }),
    call({ action: "extract" }), call({ action: "extract", only: ["screens"], prefix: "/settings" }), call({ action: "extract", only: [] }),
    call({ action: "extract", adopt: true }), call({ action: "extract", adopt: true }),
    call({ action: "get" }), call({ action: "get", key: S }),
    op("accept", { screen: S }), op("accept", { screen: "screen:web/none" }),
    call({ action: "attach_shot", key: S, state: "ready", viewport: "desktop", theme: "light" }, { picture: "png" }),
    call({ action: "attach_shot", key: S, state: "ready", viewport: "desktop", theme: "light" }, { picture: "png" }),
    call({ action: "attach_shot", key: S, state: "empty", viewport: "phone", theme: "dark" }, { picture: "png" }),
    call({ action: "attach_shot", key: S, state: "banana", viewport: "phone", theme: "dark" }, { picture: "png" }),
    call({ action: "attach_shot", key: S, state: "Bad State", viewport: "phone", theme: "dark" }, { picture: "png" }),
    call({ action: "attach_shot", key: S, state: "ready", viewport: "phone", theme: "dark" }, { picture: "plain text" }),
    call({ action: "attach_shot", key: S, state: "ready", viewport: "phone", theme: "dark" }, { picture: "" }),
    call({ action: "attach_shot", key: S, state: "ready", viewport: "phone", theme: "dark", path: "/etc/passwd" }),
    call({ action: "attach_shot", key: S, state: "ready", viewport: "phone", theme: "dark", path: "relative" }),
    call({ action: "attach_shot", key: "screen:web/none", state: "ready", viewport: "phone", theme: "dark" }, { picture: "png" }),
    call({ action: "attach_shot", key: "component:button", state: "ready", viewport: "phone", theme: "dark" }, { picture: "png" }),
    call({ action: "attach_shot", key: S }),
    task({ action: "attach_shot", key: S, state: "error", viewport: "desktop", theme: "light" }, { picture: "png" }),
    call({ action: "get", key: S }), op("accept", { screen: S, comment: " nice " }), call({ action: "get", key: S }),
    call({ action: "attach_shot", key: S, state: "loading", viewport: "desktop", theme: "light" }, { picture: "png" }),
    op("unaccept", { screen: S, comment: "fix the header" }), op("note", { screen: S, text: "  second note  " }), call({ action: "get", key: S }), op("snapshot"),
    task({ action: "claim", keys: [S] }), task({ action: "check" }), op("closing"), op("closing", { chat: "nobody" }),
    op("context"),
    ...["token:color.accent", "component:button", "GET /api/orders", "table:orders", S].map((key) => call({ action: "impact", key })),
    op("links"),
    call({ action: "remove", key: S }), op("links"),
  ])

  const clean = {
    ...seeded,
    ...app,
    "src/orders.tsx": `import { Button } from "./button"\nexport default function Orders() {\n  const load = () => fetch("/api/orders")\n  const cancel = (id: string) => fetch(\`/api/orders/\${id}/cancel\`, { method: "POST" })\n  if (isLoading) return <p>Loading</p>\n  if (error) return <p>Error</p>\n  if (!orders.length) return <p>No orders</p>\n  return <div><Button onClick={load}>Load</Button></div>\n}\n`,
    "src/settings.tsx": `export default function Settings() {\n  return <div>Settings</div>\n}\n`,
    "src/index.css": `:root { --color-accent: #00897b; --space-4: 16px; }\n`,
    ".gora/design/screens/web/orders.list.json": canon("screen", screenFixture("orders.list", { source: { file: "src/orders.tsx" } })),
    ".gora/design/screens/web/settings.json": canon("screen", screenFixture("settings", { route: "/settings", data: [], actions: [], source: { file: "src/settings.tsx" } })),
  }
  const T = "screen:web/settings"
  await scenario({ name: "accept", files: clean, structure: "none", sameRoot: true }, [
    op("accept", { screen: S }), call({ action: "refresh" }), call({ action: "refresh" }), call({ action: "get", key: S }), call({ action: "check" }),
    op("accept", { screen: S }), op("accept", { screen: T }), op("accept", { screen: S, withoutShots: true }), call({ action: "get", key: S }),
    op("approve", { stage: "brand" }), op("approve", { stage: "ux" }), op("context"), op("snapshot"), call({ action: "plan_build" }),
    call({ action: "attach_shot", key: T, state: "ready", viewport: "desktop", theme: "light" }, { picture: "png" }),
    call({ action: "attach_shot", key: T, state: "ready", viewport: "phone", theme: "dark" }, { picture: "png" }),
    op("accept", { screen: T, seen: ["shot-000000000000"] }), op("accept", { screen: T, comment: "good" }), op("accept", { screen: T }),
    call({ action: "get", key: T }), call({ action: "get" }), op("context"), op("snapshot"),
    call({ action: "set_screen", key: T, data: { purpose: "Changed after acceptance" } }), call({ action: "get", key: T }), op("context"),
    op("note", { screen: T, text: "n".repeat(3000) }), op("note", { screen: T, text: "again" }), op("unaccept", { screen: T, comment: "c".repeat(3000) }), op("unaccept", { screen: T }),
    call({ action: "plan_build", create: true }), call({ action: "get", key: T }), call({ action: "impact", key: T }), op("closing", { chat: "taskchat-1" }),
    call({ action: "extract" }), call({ action: "extract", adopt: true }), call({ action: "extract", only: ["components", "tokens"] }),
    op("file", { path: "src/settings.tsx", content: `export default function Settings() {\n  return <div style={{ color: "#123456" }}>🚀</div>\n}\n` }),
    call({ action: "check" }), task({ action: "claim", keys: [T] }), task({ action: "check", key: T }), op("closing"), call({ action: "refresh" }), op("closing"),
    call({ action: "remove", key: T }), op("snapshot"), op("links"),
  ])

  const designed = {
    ...seeded,
    ".gora/design/screens/web/orders.list.json": canon("screen", screenFixture("orders.list", { source: { file: "src/app/orders/page.tsx" } })),
    ".gora/design/screens/web/orders.detail.json": canon("screen", screenFixture("orders.detail", { route: "/orders/:id", data: [{ id: "one", reads: "endpoint:GET /api/invoices" }], actions: [] })),
    ".gora/design/screens/web/home.json": canon("screen", screenFixture("home", { route: "/", data: [], actions: [] })),
    ".gora/design/screens/web/settings.json": canon("screen", screenFixture("settings", { route: "/settings", data: [], actions: [{ id: "save", kind: "mutate", calls: "endpoint:POST /api/orders/:id/refund", onSuccess: "x", onError: "y" }] })),
  }
  await scenario({ name: "plan", files: designed, structure: "orders" }, [
    call({ action: "plan_build" }), op("approve", { stage: "brand" }), call({ action: "plan_build" }), op("approve", { stage: "ux" }),
    call({ action: "plan_build" }), call({ action: "plan_build", withServer: false }), call({ action: "plan_build", keys: [S, "screen:web/none"] }),
    op("note", { screen: S, text: "keep <the> header" }),
    call({ action: "plan_build", create: true }), call({ action: "plan_build", create: true }), call({ action: "plan_build" }),
    call({ action: "get" }), call({ action: "get", key: S }), op("context"), op("closing", { chat: "taskchat-3" }),
    call({ action: "impact", key: "token:color.accent" }), call({ action: "impact", key: "POST /api/orders/:id/cancel" }),
    op("status", { taskId: "task-3", taskChatId: "taskchat-3", key: "design-build:x", status: "running" }), call({ action: "get", key: S }),
    op("status", { taskId: "task-3", taskChatId: "taskchat-3", key: "design-build:x", status: "done" }), call({ action: "get", key: S }),
    call({ action: "set_screen", key: S, data: { purpose: "Edited after" } }), call({ action: "plan_build" }),
  ])
  await scenario({ name: "plan-new", files: designed, structure: "none", commit: "no" }, [
    call({ action: "plan_build" }), call({ action: "set_brand", manifest: { project: "new" } }), call({ action: "plan_build" }),
    op("approve", { stage: "brand" }), op("approve", { stage: "ux" }), call({ action: "plan_build" }), call({ action: "plan_build", create: true }),
  ])
  await scenario({ name: "plan-unknown", files: {}, commit: "unknown" }, [
    call({ action: "plan_build" }), call({ action: "set_screen", key: S, data: screenFixture() }), call({ action: "plan_build" }), op("approve", { stage: "ux" }), call({ action: "plan_build", create: true }),
  ])

  // the real project's design (read-only copy)
  const real = "/data/sample-design"
  const from = existsSync(join(real, ".gora/design")) ? join(real, ".gora/design") : existsSync(join(real, "design")) ? join(real, "design") : real
  const keys: string[] = []
  {
    const loaded = await readDesignModel((() => { rmSync("/tmp/gd-probe", { recursive: true, force: true }); cpSync(from, "/tmp/gd-probe/.gora/design", { recursive: true }); return "/tmp/gd-probe" })())
    for (const e of [...loaded.screens, ...loaded.components, ...loaded.journeys, ...loaded.brandOptions]) keys.push(e.key)
    console.log("real", { screens: loaded.screens.length, components: loaded.components.length, journeys: loaded.journeys.length, gaps: loaded.gaps.length, brand: !!loaded.brand, files: loaded.files.length })
  }
  const step = Math.max(1, Math.floor(keys.length / 60))
  const some = keys.filter((_, i) => i % step === 0)
  const screensOnly = keys.filter((k) => k.startsWith("screen:"))
  await scenario({ name: "real", copy: { from, to: ".gora/design" }, structure: "orders" }, [
    call({ action: "get" }), call({ action: "get", include: ["links"] }), call({ action: "get", key: "brand" }), call({ action: "check" }),
    ...some.map((key) => call({ action: "get", key })),
    ...some.slice(0, 20).map((key) => call({ action: "impact", key })),
    ...some.filter((k) => k.startsWith("screen:")).slice(0, 8).map((key) => call({ action: "check", key })),
    call({ action: "get", filter: { kind: "components" } }), call({ action: "get", filter: { search: "a" } }),
    op("context"), op("snapshot"), op("links"), call({ action: "plan_build" }),
    op("approve", { stage: "brand" }), op("approve", { stage: "ux" }), call({ action: "plan_build" }), call({ action: "plan_build", create: true }),
    ...screensOnly.slice(0, 5).map((key) => call({ action: "set_screen", key, data: { purpose: "Edited purpose" } })),
    ...screensOnly.slice(0, 3).map((key) => call({ action: "remove", key })),
    call({ action: "get" }),
  ])
  rmSync(join(OUT, "scenarios.json"), { force: true })
  await fuzz(from, keys)
}
main().catch((e) => { console.error(e); process.exit(1) })
