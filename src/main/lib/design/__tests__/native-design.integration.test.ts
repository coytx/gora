/** `design.*` of the real `gora-core` (`GORA_CORE_BIN`) against the TypeScript: the same answers, files and records. */
import { execFileSync } from "node:child_process"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { memoryKv, type MemoryKv } from "../../structure/__tests__/memory-kv"
import { resetNativeHealth } from "../../native/health"
import { setNativeCoreForTests } from "../../native/index"
import { NativeSupervisor } from "../../native/supervisor"
import { setStructureEnabled } from "../../structure/kv-store"
import { refreshStructure } from "../../structure/refresh"
import { buildMapFor, buildStructureView } from "../../structure/view"
import { approveStage } from "../approval"
import { designClosingBlock } from "../closing"
import { buildLinks } from "../links"
import { callDesign, type DesignCtx } from "../native"
import { registerDesignHost, type DesignHostSeams } from "../native-host"
import { claimScreens, loadClaims, loadScan } from "../profile-store"
import { revAnswer } from "../read-cache"
import { refreshScan } from "../scan/service"
import { snapshotOf } from "../snapshot"
import { readDesignModel, writeDesignFile } from "../store"
import { runDesignTool, type DesignToolDeps } from "../tool-run"
import type { ExistingTask } from "../pipeline/build"
import { brandFixture, canon, completeBrandFixture, componentFixture, journeyFixture, screenFixture } from "./helpers"

// a stand-in browser: the "picture" of a page is a PNG followed by the hash of the page, so both sides write the same file
// only when they ask for the same page
const captured: Array<{ width: number; height: number; html: string }> = []
/** Set by a test: runs inside the next browser capture. */
let onCapture: (() => void) | null = null
vi.mock("../../chat-files/screenshot-tool", async (real) => ({
  ...(await real<typeof import("../../chat-files/screenshot-tool")>()),
  findBrowser: () => ({ path: "/no/browser", name: "fake" }),
  captureDetailed: async (request: { target: { html: string }; width: number; height: number }) => {
    const { createHash } = await import("node:crypto")
    captured.push({ width: request.width, height: request.height, html: request.target.html })
    onCapture?.()
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64")
    return { png: Buffer.concat([png, createHash("sha256").update(request.target.html).digest()]), title: "", evaluated: { boxes: {}, ran: false } }
  },
}))

const binary = process.env.GORA_CORE_BIN
const DATA = join(process.cwd(), ".scratch-data/design")
const NOW = 1_800_000_000_000
const CHAT = "chat-1"

const dirs: string[] = []
const temp = () => { const d = mkdtempSync(join(tmpdir(), "nd-")); dirs.push(d); return d }
const timings: string[] = []
const timed = async <T>(label: string, work: () => Promise<T> | T): Promise<T> => {
  const from = performance.now()
  try { return await work() } finally { timings.push(`${label}: ${Math.round(performance.now() - from)} ms`) }
}

interface Side {
  root: string
  kv: MemoryKv
  made: string[]
  seams: DesignHostSeams
  assets: Map<string, Buffer>
}

function side(root: string): Side {
  const kv = memoryKv()
  setStructureEnabled("p1", true, kv)
  const made: string[] = []
  const tasks = new Map<string, ExistingTask>()
  const assets = new Map<string, Buffer>()
  const store = {
    createFromBufferSync: (input: { data: Buffer }) => { const id = `asset-${assets.size + 1}`; assets.set(id, input.data); return { id, size: input.data.length, sha256: null } },
    resolveFile: (id: string) => (assets.has(id) ? { id } : null),
    remove: (id: string) => assets.delete(id),
  }
  const make = (key: string, title: string) => {
    const have = tasks.get(key)
    if (have) return { id: have.id, taskChatId: have.taskChatId, created: false }
    const id = `task-${tasks.size + 1}`
    tasks.set(key, { id, taskChatId: `chat-of-${id}`, title, status: "queued" })
    made.push(key)
    return { id, taskChatId: `chat-of-${id}`, created: true }
  }
  const seams: DesignHostSeams = {
    sqlite: kv,
    assets: () => store,
    orchestratorChat: () => "main-chat",
    taskByKey: (_chat, key) => tasks.get(key) ?? null,
    createTask: async (_project, spec) => { const t = make(spec.idempotencyKey, spec.title); return { taskId: t.id, taskChatId: t.taskChatId, created: t.created, status: "queued" } },
    server: async () => ({
      createTask: async (spec) => { const t = make(spec.idempotencyKey, spec.title); return { taskId: t.id, created: t.created } },
      start: () => {},
    }),
  }
  return { root, kv, made, seams, assets }
}

/** One preview folder for both sides: a picture must come from the calling chat's own. */
const previews = (): string => (previewDir ??= temp())
let previewDir: string | null = null
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64")
const shot = (name: string, bytes: Buffer = PNG): string => {
  mkdirSync(join(previews(), CHAT), { recursive: true })
  writeFileSync(join(previews(), CHAT, name), bytes)
  return join(previews(), CHAT, name)
}

const ctxOf = (s: Side, over: Partial<DesignCtx> = {}): DesignCtx =>
  ({ info: { projectId: "p1", root: s.root, projectPath: s.root }, enabled: true, previewRoots: [], browser: false, now: NOW, ...over })

const tsDeps = (s: Side): DesignToolDeps => ({
  sqlite: s.kv, enabled: true, now: () => NOW,
  resolveRoot: () => ({ projectId: "p1", root: s.root, projectPath: s.root }),
  shots: { sqlite: s.kv, assets: s.seams.assets!, previewRoots: () => [previews()] },
  build: {
    sqlite: s.kv, now: () => NOW,
    view: () => buildStructureView("p1", NOW, { sqlite: s.kv }),
    orchestratorChat: () => "main-chat",
    taskByKey: (chat, key) => s.seams.taskByKey!(chat, key),
    createTask: (spec) => s.seams.createTask!("p1", spec),
    server: { createTask: async (spec) => (await s.seams.server!("p1"))!.createTask(spec), start: () => {} },
  },
})

/** Without the folder names, the fence nonces and the times two runs cannot share. */
/** `fingerprints` off: they hold file times, which two copies of a project do not share. */
const same = (value: unknown, root: string, fingerprints = true): unknown => {
  const text = JSON.stringify(value, (key, v) => (["durationMs", "scannedAt", "extractedAt", "reused", "generatedAt", ...(fingerprints ? [] : ["fingerprint"])].includes(key) ? undefined : v))
  if (text === undefined) return undefined
  return JSON.parse(text.split(root).join("ROOT").replace(/(untrusted[a-z_-]*[-_ :])[0-9a-f]{8,32}/gi, "$1N"))
}

const tree = (root: string, dir = root, out: Record<string, string> = {}) => {
  for (const name of readdirSync(dir).sort()) {
    if (name === ".git") continue
    const path = join(dir, name)
    if (statSync(path).isDirectory()) tree(root, path, out)
    else out[relative(root, path)] = readFileSync(path).toString("base64")
  }
  return out
}
const records = (s: Side) => same(Object.fromEntries([...s.kv.data].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, v && JSON.parse(v)])), s.root, false)

const git = (root: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: root, stdio: "pipe" }).toString()

describe.skipIf(!binary || !existsSync(binary))("design in gora-core", () => {
  beforeAll(() => {
    resetNativeHealth()
    setNativeCoreForTests(new NativeSupervisor({ log: () => {} }))
    registerDesignHost()
  })
  afterAll(async () => {
    setNativeCoreForTests(null)
    for (const d of dirs) rmSync(d, { recursive: true, force: true })
    console.log(timings.join("\n"))
  })

  /** The same tool call on both sides; the answers, then the files and records, must be equal. */
  async function both(ts: Side, native: Side, args: Record<string, unknown>, role: "orchestrator" | "task" = "orchestrator", label = String(args.action), over: Partial<DesignCtx> = {}) {
    const expected = await timed(`ts ${label}`, () => runDesignTool(args, { chatId: CHAT } as never, role, tsDeps(ts)))
    registerDesignHost(native.seams)
    const actual = await timed(`native ${label}`, () => callDesign<Record<string, unknown>>("tool", ctxOf(native, { previewRoots: [previews()], ...over }), { args, chatId: CHAT, role, short: false }))
    expect(same(actual, native.root), `${label} ${JSON.stringify(args).slice(0, 200)}`).toStrictEqual(same(expected, ts.root))
    return expected
  }

  it("runs a whole project through every tool action like TypeScript", async () => {
    const [ts, native] = [temp(), temp()].map((root) => {
      cpSync(join(process.cwd(), "src/main/lib/design/scan/__fixtures__/next-app"), root, { recursive: true })
      git(root, "init", "-q")
      git(root, "add", "-A")
      git(root, "commit", "-qm", "code", "--allow-empty")
      return side(root)
    }) as [Side, Side]
    for (const s of [ts, native]) {
      await refreshStructure({ projectId: "p1", root: s.root, projectPath: s.root, branch: "main", now: () => NOW }, { sqlite: s.kv })
    }
    const run = (args: Record<string, unknown>, role?: "orchestrator" | "task", label?: string) => both(ts, native, args, role, label)
    await run({ action: "get" })
    await run({ action: "set_brand", data: completeBrandFixture(), replace: true })
    await run({ action: "set_component", key: "component:button", data: componentFixture() })
    await run({ action: "set_screen", key: "screen:web/orders.list", data: screenFixture() })
    await run({ action: "set_screen", key: "screen:web/orders.detail", data: screenFixture("orders.detail", { route: "/orders/:id", source: { file: "src/orders/detail.tsx" } }) })
    await run({ action: "set_screen", key: "screen:web/broken", data: { key: "screen:web/broken" } }, "orchestrator", "set_screen refused")
    const added = await run({ action: "set_screen", key: "screen:shop-web/warehouse.stock", data: screenFixture("warehouse.stock", { key: "screen:shop-web/warehouse.stock", route: "/warehouse/stock", data: [], actions: [{ id: "back", kind: "local", localReason: "just closes the panel" }], source: { file: "src/warehouse/stock.tsx" } }) }, "orchestrator", "set_screen new")
    timings.push(`added: ${JSON.stringify(added).slice(0, 600)}`)
    await run({ action: "set_journey", key: "journey:cancel", data: journeyFixture() })
    await run({ action: "bind", key: "screen:web/orders.list", data: { data: "orders", reads: "GET /api/orders" } })
    await run({ action: "get" })
    await run({ action: "get", key: "screen:web/orders.list" })
    await run({ action: "check" })
    await run({ action: "impact", key: "component:button" })
    await run({ action: "extract" })
    await run({ action: "extract", adopt: true })
    await run({ action: "claim", keys: ["screen:web/orders.list"] }, "task")
    const attach = { action: "attach_shot", key: "screen:web/orders.list", state: "ready", viewport: "desktop", theme: "light" }
    await run({ ...attach, path: shot("a.png") }, "task", "attach_shot")
    await run({ ...attach, path: shot("b.png") }, "task", "attach_shot again")
    await run({ ...attach, state: "loading", path: shot("c.png") }, "task", "attach_shot loading")
    await run({ ...attach, path: shot("d.png", Buffer.from("plain text")) }, "task", "attach_shot not a picture")
    await run({ ...attach, path: "/etc/hostname" }, "task", "attach_shot outside")
    await run({ action: "get", key: "screen:web/orders.list" }, "task", "get with shots")
    expect([...native.assets.keys()]).toStrictEqual([...ts.assets.keys()])
    await run({ action: "claim", keys: ["screen:web/orders.list", "screen:web/nope"] }, "orchestrator", "claim held")
    await run({ action: "release" }, "task")
    await run({ action: "plan_build" }, "orchestrator", "plan_build before approval")
    for (const side of [ts, native]) {
      git(side.root, "add", ".gora/design")
      git(side.root, "commit", "-qm", "design", "--allow-empty")
    }
    for (const stage of ["brand", "ux"] as const) {
      const expected = approveStage("p1", stage, await readDesignModel(ts.root), NOW, ts.kv)
      registerDesignHost(native.seams)
      expect(await callDesign("approve", ctxOf(native), { stage })).toStrictEqual(JSON.parse(JSON.stringify(expected)))
    }
    const dry = await run({ action: "plan_build" }, "orchestrator", "plan_build dry")
    timings.push(`fixture plan: ${JSON.stringify((dry as { skipped?: Array<{ screen: string }> }).skipped?.filter((x) => (x as { code?: string }).code !== "already-built"))} counts=${JSON.stringify(dry.counts)} notes=${JSON.stringify(dry.notes)}`)
    await run({ action: "plan_build", create: true }, "orchestrator", "plan_build create")
    await run({ action: "plan_build", create: true }, "orchestrator", "plan_build again")
    await run({ action: "remove", key: "journey:cancel" })
    await run({ action: "get", filter: { kind: "everything" } }, "orchestrator", "bad filter")
    await run({ action: "nothing" })
    expect(native.made).toStrictEqual(ts.made)
    expect(ts.made.length).toBeGreaterThan(0)
    expect(tree(native.root)).toStrictEqual(tree(ts.root))
    expect(records(native)).toStrictEqual(records(ts))
    expect(git(native.root, "log", "--format=%s", "--name-only")).toBe(git(ts.root, "log", "--format=%s", "--name-only"))

    // the routes' reads over the same project
    const loaded = await readDesignModel(ts.root)
    registerDesignHost(ts.seams)
    for (const revOnly of [false, true]) {
      const view = buildStructureView("p1", NOW, { sqlite: ts.kv })
      const map = view.enabled ? buildMapFor("p1", { sqlite: ts.kv }, NOW) : null
      const expected = revAnswer(buildLinks(loaded, { view, map, scan: loadScan("p1", ts.kv) }), revOnly)
      expect(await callDesign("links", ctxOf(ts), { revOnly })).toStrictEqual(JSON.parse(JSON.stringify(expected)))
    }
    // the rescan button over the same files: the same scan, its fingerprint included
    const scanned = (await refreshScan({ projectId: "p1", root: ts.root, projectPath: ts.root }, await readDesignModel(ts.root), { sqlite: ts.kv, now: () => NOW })).scan
    expect(same(await callDesign("rescan", ctxOf(ts)), ts.root)).toStrictEqual(same(scanned, ts.root))
  }, 180_000)

  /** A project whose design is the real one (a copy; `/data/sample-design` on the server). */
  const real = () => {
    const root = temp()
    cpSync(DATA, join(root, ".gora/design"), { recursive: true })
    return root
  }
  const approveBoards = (root: string, screens: string[]) => {
    const pages = join(root, ".gora/design/canvas/pages")
    let approved = 0
    for (const page of readdirSync(pages)) {
      for (const name of readdirSync(join(pages, page))) {
        const file = join(pages, page, name)
        const text = readFileSync(file, "utf8")
        const end = text.indexOf("\n")
        const head = text.slice(0, end)
        if (!screens.some((s) => head.includes(`"screen": "${s}"`))) continue
        writeFileSync(file, head.replace('"status": "draft"', '"status": "approved"') + text.slice(end))
        approved++
      }
    }
    return approved
  }

  it.skipIf(!existsSync(DATA))("answers the tab, the links, the checks and the reads over a real design byte for byte", async () => {
    const root = real()
    const s = side(root)
    registerDesignHost(s.seams)
    const loaded = await timed("ts read model", () => readDesignModel(root))
    const expected = await timed("ts snapshot", () => JSON.stringify(revAnswer(snapshotOf(loaded, "p1", NOW, s.kv), false)))
    const actual = await timed("native get", () => callDesign("get", ctxOf(s), { revOnly: false }))
    timings.push(`snapshot bytes: ${Buffer.byteLength(expected)}`)
    expect(JSON.stringify(actual) === expected, "tab snapshot").toBe(true)
    const rev = await timed("native get revOnly", () => callDesign("get", ctxOf(s), { revOnly: true }))
    expect(rev).toStrictEqual(JSON.parse(JSON.stringify(revAnswer(snapshotOf(loaded, "p1", NOW, s.kv), true))))
    const view = buildStructureView("p1", NOW, { sqlite: s.kv })
    const links = await timed("ts links", () => JSON.stringify(revAnswer(buildLinks(loaded, { view, map: buildMapFor("p1", { sqlite: s.kv }, NOW), scan: null }), false)))
    expect(JSON.stringify(await timed("native links", () => callDesign("links", ctxOf(s), { revOnly: false }))) === links, "links").toBe(true)
    const model = await callDesign<Record<string, unknown>>("model", ctxOf(s))
    const { files: _files, ...mine } = loaded
    expect(model).toStrictEqual(JSON.parse(JSON.stringify(mine)))
    const other = side(real())
    for (const args of [{ action: "get" }, { action: "check" }, { action: "impact", key: loaded.screens[0]!.key }]) await both(s, other, args, "orchestrator", `real ${args.action}`)
  }, 600_000)

  it.skipIf(!existsSync(DATA))("plans a build from approved frames of a real design and holds the gate on a red acceptance", async () => {
    const ts = side(real())
    const native = side(real())
    const screens = (await readDesignModel(ts.root)).screens.map((s) => s.key).filter((k) => k.startsWith("screen:web/")).slice(0, 3)
    for (const s of [ts, native]) {
      expect(approveBoards(s.root, screens)).toBeGreaterThan(0)
      git(s.root, "init", "-q")
      writeFileSync(join(s.root, "README.md"), "x\n")
      git(s.root, "add", "README.md")
      git(s.root, "commit", "-qm", "start")
    }
    // files the format refuses keep the owner from approving: the copies are planned without them
    for (const s of [ts, native]) for (const gap of (await readDesignModel(s.root)).gaps.filter((g) => g.path.endsWith(".json"))) rmSync(join(s.root, ".gora/design", gap.path.replace(/^\.gora\/design\//, "")), { force: true })
    for (const s of [ts, native]) { git(s.root, "add", ".gora/design"); git(s.root, "commit", "-qm", "design") }
    for (const stage of ["brand", "ux"] as const) {
      const expected = approveStage("p1", stage, await readDesignModel(ts.root), NOW, ts.kv)
      timings.push(`real approve ${stage}: ${JSON.stringify(expected).slice(0, 300)}`)
      registerDesignHost(native.seams)
      expect(await callDesign("approve", ctxOf(native), { stage })).toStrictEqual(JSON.parse(JSON.stringify(expected)))
    }
    captured.length = 0
    for (const args of [{ action: "plan_build", keys: screens }, { action: "plan_build", keys: screens, create: true }]) {
      const plan = await both(ts, native, args, "orchestrator", `real plan_build ${args.create ? "create" : "dry"}`, { browser: true })
      timings.push(`plan: ok=${plan.ok} blocked=${JSON.stringify((plan as { blocked?: unknown }).blocked ?? "").slice(0, 900)} tasks=${(plan as { tasks?: unknown[] }).tasks?.length}`)
    }
    expect(native.made).toStrictEqual(ts.made)
    // the TypeScript renders first for each call: the same pages in the same order
    const pages = captured.map((c) => `${c.width}x${c.height} ${c.html.length}`)
    timings.push(`frame pages captured: ${pages.length}: ${pages.join(", ")}`)
    expect(pages.length).toBeGreaterThan(0)
    expect(pages.slice(pages.length / 2)).toStrictEqual(pages.slice(0, pages.length / 2))
    // everything in both projects: the generated screens, tokens, pictures and the manifest
    const [a, b] = [tree(ts.root), tree(native.root)]
    const generated = Object.keys(a).filter((f) => !f.startsWith(".gora/design/") || f.startsWith(".gora/design/codegen/"))
    timings.push(`generated files: ${generated.length} ${generated.slice(0, 40).join(" ")}`)
    expect(generated.length).toBeGreaterThan(2)
    expect(Object.keys(b)).toStrictEqual(Object.keys(a))
    expect(Object.keys(a).filter((f) => a[f] !== b[f])).toStrictEqual([])
    expect(git(native.root, "log", "--format=%s", "--name-only")).toBe(git(ts.root, "log", "--format=%s", "--name-only"))
    expect(git(native.root, "status", "--porcelain", "--untracked-files=all", "--", "src", "public")).toBe(git(ts.root, "status", "--porcelain", "--untracked-files=all", "--", "src", "public"))

    // the gate: a claimed screen whose last acceptance run is red
    const manifest = JSON.parse(readFileSync(join(ts.root, ".gora/design/codegen/manifest.json"), "utf8")) as { screens: Array<{ key: string; hash: string }> }
    const red = manifest.screens[0]!
    const report = { generator: "x", at: "2026-01-01T00:00:00.000Z", pass: false, screens: [{ key: red.key, hash: red.hash, pass: false, frames: [{ screen: red.key, board: "b", dev: "m390", width: 390, height: 844, pixelRatio: 0.12345, boxMax: 7.5, boxesCompared: 3, boxesOver: [{ id: "n1", px: 7.5, frame: [0, 0, 1, 1], build: [0, 0, 2, 2] }], boxesMissing: 0, pass: false, thresholds: { pixelRatio: 0.02, boxPx: 2 } }] }] }
    for (const s of [ts, native]) {
      writeFileSync(join(s.root, ".gora/design/codegen/acceptance.json"), JSON.stringify(report))
      expect(claimScreens("p1", CHAT, [red.key], undefined, NOW, s.kv).rejected).toEqual([])
    }
    const expected = await timed("ts closing", () => designClosingBlock(CHAT, { sqlite: ts.kv, now: () => NOW, enabled: true, resolveRoot: () => ({ projectId: "p1", root: ts.root, projectPath: ts.root }), shots: tsDeps(ts).shots! }))
    registerDesignHost(native.seams)
    const actual = await timed("native closing", () => callDesign("closing", ctxOf(native), { chatId: CHAT }))
    timings.push(`closing: ${JSON.stringify(expected).slice(0, 900)}`)
    expect(expected?.violations.some((v) => v.rule === "codegen.acceptance")).toBe(true)
    expect(same(actual, native.root)).toStrictEqual(same(expected, ts.root))
  }, 600_000)

  it("keeps what Node wrote into a record between the sidecar's read and its write", async () => {
    const s = side(temp())
    for (const slug of ["a", "b"]) await writeDesignFile(s.root, `screens/web/${slug}.json`, canon("screen", screenFixture(slug)))
    let raced = false
    const sqlite: MemoryKv = {
      data: s.kv.data,
      prepare: (sql) => {
        const statement = s.kv.prepare(sql)
        return {
          ...statement,
          get: (...values: unknown[]) => {
            const read = (statement.get as (...v: unknown[]) => unknown)(...values)
            if (!raced && String(values[0]).startsWith("design.claims.")) {
              raced = true
              claimScreens("p1", "other-chat", ["screen:web/b"], undefined, NOW, s.kv)
            }
            return read
          },
        }
      },
    }
    registerDesignHost({ ...s.seams, sqlite })
    const answer = await callDesign<Record<string, unknown>>("tool", ctxOf(s), { args: { action: "claim", keys: ["screen:web/a"] }, chatId: CHAT, role: "task", short: false })
    expect(raced).toBe(true)
    expect(answer.ok).toBe(true)
    expect(loadClaims("p1", NOW, s.kv).map((c) => `${c.by} ${c.key}`).sort()).toEqual([`${CHAT} screen:web/a`, "other-chat screen:web/b"])
  })

  // ---- a sidecar that dies in the middle of a step ----
  const restart = () => {
    const supervisor = new NativeSupervisor({ log: () => {} })
    setNativeCoreForTests(supervisor)
    resetNativeHealth()
    return supervisor
  }

  it.skipIf(!existsSync(DATA))("loses and doubles nothing when gora-core is killed in the middle of plan_build", async () => {
    const prepare = async () => {
      const s = side(real())
      const screens = (await readDesignModel(s.root)).screens.map((x) => x.key).filter((k) => k.startsWith("screen:web/")).slice(0, 3)
      approveBoards(s.root, screens)
      for (const gap of (await readDesignModel(s.root)).gaps.filter((g) => g.path.endsWith(".json"))) rmSync(join(s.root, ".gora/design", gap.path.replace(/^\.gora\/design\//, "")), { force: true })
      git(s.root, "init", "-q")
      writeFileSync(join(s.root, "README.md"), "x\n")
      git(s.root, "add", "README.md", ".gora/design")
      git(s.root, "commit", "-qm", "start")
      for (const stage of ["brand", "ux"] as const) expect(approveStage("p1", stage, await readDesignModel(s.root), NOW, s.kv).ok).toBe(true)
      return { s, args: { action: "plan_build", keys: screens, create: true } }
    }
    const reference = await prepare()
    await runDesignTool(reference.args, { chatId: CHAT } as never, "orchestrator", tsDeps(reference.s))
    const want = { files: tree(reference.s.root), records: records(reference.s), made: reference.s.made, log: git(reference.s.root, "log", "--format=%s", "--name-only") }
    expect(want.made.length).toBeGreaterThan(1)

    for (const point of ["while a frame picture is taken", "after the first task was made", "before the task registry is written"] as const) {
      const { s, args } = await prepare()
      let supervisor = restart()
      let killed = false
      const kill = () => {
        if (killed) return
        killed = true
        process.kill(supervisor.state().pid!, "SIGKILL")
      }
      if (point === "while a frame picture is taken") onCapture = kill
      const create = s.seams.createTask!
      const sqlite: MemoryKv = {
        data: s.kv.data,
        prepare: (sql) => {
          const statement = s.kv.prepare(sql)
          return {
            ...statement,
            run: (...values: unknown[]) => {
              if (point === "before the task registry is written" && String(values[0]).startsWith("design.tasks.")) kill()
              return statement.run(...values)
            },
          }
        },
      }
      registerDesignHost({
        ...s.seams, sqlite,
        createTask: async (project, spec) => {
          const task = await create(project, spec)
          if (point === "after the first task was made") kill()
          return task
        },
      })
      const call = () => callDesign<Record<string, unknown>>("tool", ctxOf(s, { browser: true }), { args, chatId: CHAT, role: "orchestrator", short: false })
      const failure = await call().then((answer) => ({ answered: answer }), (error: { code?: string }) => ({ code: error.code }))
      expect(failure, point).toStrictEqual({ code: "CRASHED" })
      expect(killed, point).toBe(true)
      onCapture = null
      await new Promise((r) => setTimeout(r, 300))
      supervisor = restart()
      registerDesignHost(s.seams)
      expect((await call()).ok, point).toBe(true)
      expect(s.made, point).toStrictEqual(want.made)
      const files = tree(s.root)
      expect(Object.keys(files), point).toStrictEqual(Object.keys(want.files))
      expect(Object.keys(files).filter((f) => files[f] !== want.files[f]), point).toStrictEqual([])
      // Killed between writing and committing: a file that is written once (the developer's) exists on the second run, so that run
      // neither writes nor commits it. TypeScript does the same after a restart of the server at that moment.
      const once = point === "while a frame picture is taken" ? ["src/screens/web/article/Screen.tsx", "src/styles/globals.css"] : []
      expect(git(s.root, "log", "--format=%s", "--name-only"), point).toBe(want.log.split("\n").filter((line) => !once.includes(line)).join("\n"))
      // the stored code scan is derived: a second run scans the files the first one already generated
      const kept = (all: unknown) => Object.fromEntries(Object.entries(all as Record<string, unknown>).filter(([k]) => !k.startsWith("design.scan.")))
      expect(kept(records(s)), point).toStrictEqual(kept(want.records))
    }
  }, 600_000)
})
