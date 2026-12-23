/**
 * The `canvas` agent tool: scene in, nodes out, atomic calls, diff answers, roles, both transports, and the acceptance run in a real
 * browser (a scripted agent-like sequence draws a 390 login and a 1200 catalog; skipped where there is no headless Chromium).
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { parseBoard } from "../../../../shared/design-canvas/format"
import { findBrowser } from "../../chat-files/screenshot-tool"
import { readCanvas } from "../canvas-store"
import { canvasAcpTools, canvasMcpTools } from "../canvas-tool-registration"
import { CANVAS_TOOL_DESCRIPTION, CANVAS_TOOL_DESCRIPTION_LITE, CANVAS_TOOL_NAME, canvasToolShape, canvasToolShapeLite } from "../canvas-tool-definitions"
import { runCanvasTool } from "../canvas-tool-run"
import { claimOn } from "../profile-store"
import { cleanupRoots, tempRoot, toolDeps } from "./helpers"

cleanupRoots()
const ctx = { chatId: "chat-1" }
const browser = findBrowser()
const noBrowser = (root: string, over: Record<string, unknown> = {}) => toolDeps(root, { browser: null, ...over } as never) as never
type R = Record<string, any>
const call = (root: string, args: Record<string, unknown>, role: "orchestrator" | "task" = "orchestrator", over: Record<string, unknown> = {}): Promise<R> => runCanvasTool(args, ctx, role, noBrowser(root, over)) as Promise<R>

const LOGIN = `frame #login Вход 390x844 col pad=56,16,24 gap=16 screen=screen:web/login
  text #h1 "Добро пожаловать" font="PT Sans"/700/28
  text "Войдите, чтобы заказать" c=$muted
  comp Input label="Email" placeholder="you@mail.ru"
  comp Button label="Войти" w=fill go=screen:web/catalog`

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64")
describe("canvas tool: pictures", () => {
  const files = (root: string) => ({ locateImage: (p: string) => { const real = p.startsWith("/") ? p : join(root, p); return existsSync(real) ? { ok: true, real } : { ok: false, message: "no such file" } } })
  it("stores a picture named by path and the grain, and the scene keeps the stored reference", async () => {
    const root = tempRoot()
    mkdirSync(join(root, "art"))
    writeFileSync(join(root, "art/hero.png"), PNG)
    const scene = `frame #p Афиша 1200x800\n  rect #h abs 0,0 1200x800 fill=img:art/hero.png/cover\n  rect #g abs 0,0 1200x800 fill=img:gora:grain/tile blend=overlay op=.12`
    const r = await call(root, { action: "draw", scene }, "orchestrator", files(root))
    expect(r.ok, JSON.stringify(r)).toBe(true)
    expect(r.images.map((i: R) => i.from)).toEqual(["art/hero.png", "gora:grain"])
    const b = (await readCanvas(root)).doc.boards.find((x) => x.header.id === "p")!
    for (const id of ["h", "g"]) {
      const ref = String((b.nodes.find((n) => n.id === id)!.fills![0] as { imageRef?: string }).imageRef)
      expect(ref).toMatch(/^media\/[0-9a-f]+\.(png|webp)$/)
      expect(existsSync(join(root, ".gora/design/canvas", ref))).toBe(true)
    }
  })
  it("a missing file and an address are errors with words, and nothing is written", async () => {
    const root = tempRoot()
    const r = await call(root, { action: "draw", scene: `frame #p Афиша 1200x800\n  rect abs 0,0 10x10 fill=img:art/none.png/cover\n  rect abs 0,0 10x10 fill=img:https://x.example/a.png/cover` }, "orchestrator", files(root))
    expect(r.ok).toBe(false)
    expect(JSON.stringify(r.errors)).toMatch(/no such file/)
    expect(existsSync(join(root, ".gora/design/canvas/pages"))).toBe(false)
  })
})

describe("canvas tool: draw", () => {
  it("draws a screen into a new board, writes it, and answers with the scene, ids and a rev", async () => {
    const root = tempRoot()
    const r = await call(root, { action: "draw", scene: LOGIN })
    expect(r.ok, JSON.stringify(r)).toBe(true)
    expect(r.applied).toBe(true)
    expect(r.boards).toMatchObject([{ id: "login", name: "Вход", screen: "screen:web/login", size: "390x844", created: true }])
    expect(r.added).toContain("frame #login")
    expect(r.added).toContain("comp Button")
    expect(r.warnings.some((w: R) => /not drawn yet/.test(w.message))).toBe(true)
    const loaded = await readCanvas(root)
    const ids = loaded.doc.boards.map((b) => b.header.id).sort()
    expect(ids).toContain("login")
    expect(ids).not.toContain("kit:Button") // the kit's elements are frames now: nothing is written to the kit page
    expect(loaded.gaps).toEqual([])
    const login = loaded.doc.boards.find((b) => b.header.id === "login")!
    expect(login.header).toMatchObject({ dev: "m390", page: "screens", screen: "screen:web/login" })
    expect(login.nodes[0]).toMatchObject({ clipsContent: true, fills: [{ type: "SOLID", color: "$bg" }] })
    expect(loaded.doc.index.pages.map((p) => p.id).sort()).toEqual(["screens"])
    const btn = login.nodes.find((n) => n.name === "Button")!
    expect(btn).toMatchObject({ layoutSizingHorizontal: "FILL", gora: { role: "button", go: "screen:web/catalog", kit: expect.stringContaining("comp Button") } })
    expect(login.nodes.find((n) => n.p === btn.id && n.type === "TEXT")).toMatchObject({ characters: "Войти" })
    const file = readdirSync(join(root, ".gora/design/canvas/pages/screens")).find((f) => f.includes("login"))!
    expect(parseBoard(readFileSync(join(root, ".gora/design/canvas/pages/screens", file), "utf8")).errors).toEqual([])
  })

  it("is atomic: every error of the call comes back at once and nothing is written", async () => {
    const root = tempRoot()
    const r = await call(root, { action: "draw", scene: `frame #a Экран 390x844 col\n  rext 10x10\n  text\n  rect 5x5 fill=#zzz\n  comp Nonexistent` })
    expect(r.ok).toBe(false)
    expect(r.errors.map((e: R) => e.line)).toEqual([2, 3, 4, 5])
    expect(r.errors[0].hint).toMatch(/rect/)
    expect(existsSync(join(root, ".gora/design/canvas"))).toBe(false)
  })

  it("dry-run shows the diff and writes nothing", async () => {
    const root = tempRoot()
    const r = await call(root, { action: "draw", scene: LOGIN, dry: true })
    expect(r).toMatchObject({ ok: true, dry: true })
    expect(r.added).toContain("frame #login")
    expect(existsSync(join(root, ".gora/design/canvas"))).toBe(false)
  })

  it("draws into an existing node; an id the document has is renamed and reported", async () => {
    const root = tempRoot()
    await call(root, { action: "draw", scene: LOGIN })
    const r = await call(root, { action: "draw", board: "login", scene: `text #h1 "Ещё"` })
    expect(r.ok, JSON.stringify(r)).toBe(true)
    expect(r.renamedIds).toEqual({ h1: "h1-2" })
    const r2 = await call(root, { action: "draw", into: "login", scene: `row #rr gap=8\n  comp Chip label="Все" on\n  comp Chip label="Хлеб"` })
    expect(r2.ok, JSON.stringify(r2)).toBe(true)
    expect(r2.added).toMatch(/comp Chip #\S+ label=Все on/)
  })

  it("resolves a pending link when the target screen appears", async () => {
    const root = tempRoot()
    await call(root, { action: "draw", scene: LOGIN })
    const r = await call(root, { action: "draw", scene: `frame #catalog Каталог 390x844 col screen=screen:web/catalog\n  text "Хлеб"` })
    expect(r.ok, JSON.stringify(r)).toBe(true)
    const loaded = await readCanvas(root)
    const btn = loaded.doc.boards.find((b) => b.header.id === "login")!.nodes.find((n) => n.name === "Button")!
    expect(btn.interactions).toEqual([{ trigger: { type: "ON_CLICK" }, actions: [{ type: "NODE", destinationId: "catalog", navigation: "NAVIGATE" }] }])
  })
})

describe("canvas tool: edits", () => {
  it("set (by id, selector, instance props), move, delete, dup, align, fit, var, bind, link, and get in three formats", async () => {
    const root = tempRoot()
    await call(root, { action: "draw", scene: `frame #s Экран 390x844 screen=screen:web/s\n  text #a "Один" 10,20\n  text #b "Два" 10,60\n  rect #r1 100x40 200,20 fill=$surface\n  comp Button #btn label="Ok" 0,0` })
    let r = await call(root, { action: "set", items: [{ id: "a", fill: "$accent", text: "Первый" }, { id: "b", font: "PT Sans/700/20" }] })
    expect(r.ok, JSON.stringify(r)).toBe(true)
    expect(r.changed.join("\n")).toContain("~ a")
    r = await call(root, { action: "set", id: "btn", props: "label=\"Заказать\" kind=secondary w=hug" })
    expect(r.ok, JSON.stringify(r)).toBe(true)
    let loaded = await readCanvas(root)
    const s = () => loaded.doc.boards.find((b) => b.header.id === "s")!
    const btn = s().nodes.find((n) => n.id === "btn")!
    expect(btn).toMatchObject({ layoutSizingHorizontal: "HUG", strokes: [{ type: "SOLID", color: "$border" }], gora: { kit: expect.stringContaining("kind=secondary") } })
    expect(s().nodes.find((n) => n.p === "btn" && n.type === "TEXT")).toMatchObject({ characters: "Заказать" })
    expect(s().nodes.find((n) => n.id === "a")).toMatchObject({ characters: "Первый", fills: [{ type: "SOLID", color: "$accent" }] })
    r = await call(root, { action: "set", id: "a", props: "fil=#fff r=abc" })
    expect(r.ok).toBe(false)
    expect(r.errors[0].message).toMatch(/r=abc/)
    r = await call(root, { action: "move", items: [{ id: "a", x: 30, y: 40 }, { id: "r1", order: "back" }] })
    expect(r.ok, JSON.stringify(r)).toBe(true)
    loaded = await readCanvas(root)
    expect(s().nodes.find((n) => n.id === "a")).toMatchObject({ x: 30, y: 40 })
    expect(s().nodes[1]!.id).toBe("r1")
    r = await call(root, { action: "align", ids: ["a", "b"], to: "left" })
    expect(r.ok, JSON.stringify(r)).toBe(true)
    r = await call(root, { action: "dup", id: "r1" })
    expect(r.ok, JSON.stringify(r)).toBe(true)
    loaded = await readCanvas(root)
    expect(s().nodes.filter((n) => n.type === "RECTANGLE")).toHaveLength(2)
    r = await call(root, { action: "delete", sel: "type:RECTANGLE" })
    expect(r.ok, JSON.stringify(r)).toBe(true)
    loaded = await readCanvas(root)
    expect(s().nodes.filter((n) => n.type === "RECTANGLE")).toHaveLength(0)
    r = await call(root, { action: "var", items: [{ name: "brand", light: "#ff5500", dark: "#ff8844" }] })
    expect(r.ok, JSON.stringify(r)).toBe(true)
    r = await call(root, { action: "set", id: "b", props: "c=$brand" })
    expect(r.ok, JSON.stringify(r)).toBe(true)
    expect((r.warnings ?? []).filter((w: R) => /unknown token/.test(w.message))).toEqual([])
    r = await call(root, { action: "bind", id: "btn", props: "bind=\"POST /api/orders\"" })
    expect(r.ok, JSON.stringify(r)).toBe(true)
    r = await call(root, { action: "link", from: "btn", to: "back" })
    expect(r.ok, JSON.stringify(r)).toBe(true)
    loaded = await readCanvas(root)
    expect(s().nodes.find((n) => n.id === "btn")).toMatchObject({ gora: { bind: "POST /api/orders" }, interactions: [{ actions: [{ type: "BACK" }] }] })
    r = await call(root, { action: "fit", board: "s", w: 430, h: 900 })
    expect(r.ok, JSON.stringify(r)).toBe(true)
    const list = await call(root, { action: "get" })
    expect(list.boards).toHaveLength(1)
    expect(list.tokens).toContain("$brand")
    const scene = await call(root, { action: "get", board: "s" })
    expect(scene.board.scene).toContain("comp Button")
    expect(scene.board.scene).toMatch(/bind="POST \/api\/orders"/)
    const raw = await call(root, { action: "get", board: "s", format: "raw" })
    expect(raw.board.raw.split("\n")[0]).toContain("\"id\":\"s\"")
    const map = await call(root, { action: "get", board: "s", id: "a", format: "map" })
    expect(map.board.map).toMatch(/^a text "Первый"/)
  })

  it("a stale base is refused", async () => {
    const root = tempRoot()
    const r0 = await call(root, { action: "draw", scene: LOGIN })
    const r = await call(root, { action: "draw", board: "login", base: "deadbeef", scene: `text "x"` })
    expect(r.ok).toBe(false)
    expect(r.errors[0].message).toMatch(/changed since rev deadbeef/)
    const ok = await call(root, { action: "draw", board: "login", base: r0.boards[0].rev, scene: `text "x"` })
    expect(ok.ok, JSON.stringify(ok)).toBe(true)
  })

  it("batch: ops run in order, all or nothing, errors labelled by op", async () => {
    const root = tempRoot()
    const good = await call(root, { action: "batch", ops: [{ action: "draw", scene: LOGIN }, { action: "set", id: "h1", props: "fill=$accent" }, { action: "var", items: [{ name: "x1", light: "#111111" }] }] })
    expect(good.ok, JSON.stringify(good)).toBe(true)
    const bad = await call(root, { action: "batch", ops: [{ action: "set", id: "h1", props: "fill=$muted" }, { action: "set", id: "nope", props: "fill=#fff" }, { action: "var", items: [{ name: "!!", light: "#fff" }] }] })
    expect(bad.ok).toBe(false)
    expect(bad.errors.map((e: R) => e.op)).toEqual([1, 2])
    const loaded = await readCanvas(root)
    expect(loaded.doc.boards.find((b) => b.header.id === "login")!.nodes.find((n) => n.id === "h1")!.fills).toEqual([{ type: "SOLID", color: "$accent" }])
  })
})

describe("canvas tool: roles and claims", () => {
  it("a task agent needs a working copy of its own, claims what it draws, and cannot touch a board another agent holds", async () => {
    const root = tempRoot()
    const noCopy = await call(root, { action: "draw", scene: LOGIN }, "task", { projectPath: root })
    expect(noCopy.ok).toBe(false)
    expect(noCopy.errors[0].message).toMatch(/working copy of its own/)
    const deps = toolDeps(root, { browser: null } as never) as never
    const a = (await runCanvasTool({ action: "draw", scene: LOGIN }, { chatId: "task-a" }, "task", deps)) as R
    expect(a.ok, JSON.stringify(a)).toBe(true)
    expect(claimOn("p1", "screen:canvas/login", 1_000_000, (deps as { sqlite: never }).sqlite)?.by).toBe("task-a")
    const b = (await runCanvasTool({ action: "set", id: "h1", props: "fill=$accent" }, { chatId: "task-b" }, "task", deps)) as R
    expect(b.ok).toBe(false)
    expect(b.errors[0].message).toMatch(/claimed by another agent/)
    const orch = (await runCanvasTool({ action: "set", id: "h1", props: "fill=$accent" }, { chatId: "orch" }, "orchestrator", deps)) as R
    expect(orch.ok).toBe(false)
    const mine = (await runCanvasTool({ action: "set", id: "h1", props: "fill=$accent" }, { chatId: "task-a" }, "task", deps)) as R
    expect(mine.ok, JSON.stringify(mine)).toBe(true)
    const v = (await runCanvasTool({ action: "var", items: [{ name: "q", light: "#111" }] }, { chatId: "task-a" }, "task", deps)) as R
    expect(v.ok).toBe(false)
    expect(v.errors[0].message).toMatch(/not available to a task agent/)
  })

  it("a turn the owner stopped changes nothing: not from the queue, and not from the middle of a batch", async () => {
    const root = tempRoot()
    const queued = await call(root, { action: "draw", scene: LOGIN }, "orchestrator", { stopped: () => true })
    expect(queued.ok).toBe(false)
    expect(queued.error).toMatch(/stopped this turn/)
    let asked = 0
    const midway = await call(root, { action: "batch", ops: [{ action: "draw", scene: LOGIN }, { action: "tokens" }] }, "orchestrator", { stopped: () => ++asked > 2 })
    expect(midway.error).toMatch(/stopped this turn/)
    expect((await readCanvas(root)).doc.boards.length).toBe(0)
  })

  it("lite: only the short action set", async () => {
    const root = tempRoot()
    const deps = toolDeps(root, { browser: null, short: true } as never) as never
    const r = (await runCanvasTool({ action: "draw", scene: LOGIN }, ctx, "orchestrator", deps)) as R
    expect(r.ok, JSON.stringify(r)).toBe(true)
    const bad = (await runCanvasTool({ action: "align", ids: ["a", "b"] }, ctx, "orchestrator", deps)) as R
    expect(bad.ok).toBe(false)
  })
})

describe("canvas tool: kit, tokens, check without a browser", () => {
  it("the kit components are written once, as boards of the kit page", async () => {
    const root = tempRoot()
    await call(root, { action: "draw", scene: LOGIN })
    const r = await call(root, { action: "draw", scene: `frame #two Два 390x844 col screen=screen:web/two\n  comp Icon icon=home\n  comp Button label="Ещё"\n  comp ListRow title="Багет" sub="от 90" meta="90 ₽"\n  comp Card\n    text "В карточке"\n  comp AppBar title="Заказы" back actions=search\n  comp TabBar items=home:Главная,receipt:Заказы,user:Профиль active=1` })
    expect(r.ok, JSON.stringify(r)).toBe(true)
    const loaded = await readCanvas(root)
    const kit = loaded.doc.boards.filter((b) => b.header.page === "kit").map((b) => b.header.id).sort()
    expect(kit).toEqual(["kit:Icon"])
    const two = loaded.doc.boards.find((b) => b.header.id === "two")!
    expect(two.nodes.filter((n) => /^Tab-/.test(n.name))).toHaveLength(3)
    expect(two.nodes.find((n) => n.name === "Card")).toMatchObject({ type: "FRAME", layoutMode: "VERTICAL" })
  })

  it("check without a browser still finds tokens and contrast, says layout was not measured, and fix:safe repairs both", async () => {
    const root = tempRoot()
    await call(root, { action: "draw", scene: `frame #s Экран 390x844 col\n  text #t1 "Бледный" c=#eeeeee\n  text #t2 "Токен" c=$acent` })
    const r = await call(root, { action: "check" })
    expect(r.ok, JSON.stringify(r)).toBe(true)
    const issues = r.checks[0].issues as R[]
    expect(issues.some((i) => i.rule === "contrast" && i.id === "t1")).toBe(true)
    expect(issues.some((i) => i.rule === "unknown-token" && i.id === "t2" && /\$accent/.test(i.message))).toBe(true)
    expect(r.checks[0].layout).toMatch(/not measured/)
    const fixed = await call(root, { action: "check", fix: "safe" })
    expect(fixed.checks[0].fixed).toHaveLength(2)
    const after = await call(root, { action: "check" })
    expect((after.checks[0].issues as R[]).filter((i) => i.severity !== "hint")).toEqual([])
  })
})

describe("canvas tool: both transports", () => {
  for (const role of ["orchestrator", "task"] as const) {
    it(`${role}: MCP and ACP expose the same single tool from the same definitions, with the same behaviour`, async () => {
      const root = tempRoot()
      const deps = toolDeps(root, { browser: null } as never) as never
      const seen: Array<{ name: string; description: string; shape: unknown; handler: (a: unknown) => Promise<{ content: Array<{ text: string }> }> }> = []
      const mcp = canvasMcpTools(((name: string, description: string, shape: unknown, handler: never) => { const t = { name, description, shape, handler }; seen.push(t); return t }) as never, ctx, role, deps)
      const acp = canvasAcpTools(ctx, role, deps) as Record<string, { description: string; inputSchema: { shape: Record<string, unknown> }; execute: (a: unknown) => Promise<{ content: Array<{ text: string }> }> }>
      expect(CANVAS_TOOL_NAME).toBe("canvas")
      expect(mcp).toHaveLength(1)
      expect(seen[0]!.name).toBe("canvas")
      expect(Object.keys(acp)).toEqual(["canvas"])
      expect(seen[0]!.description).toBe(CANVAS_TOOL_DESCRIPTION)
      expect(acp.canvas!.description).toBe(CANVAS_TOOL_DESCRIPTION)
      expect(seen[0]!.shape).toBe(canvasToolShape)
      expect(Object.keys(acp.canvas!.inputSchema.shape)).toEqual(Object.keys(canvasToolShape))
      const viaMcp = JSON.parse((await seen[0]!.handler({ action: "get" })).content[0]!.text)
      const viaAcp = JSON.parse((await acp.canvas!.execute({ action: "get" })).content[0]!.text)
      expect(viaAcp).toEqual(viaMcp)
      const drawn = JSON.parse((await seen[0]!.handler({ action: "draw", scene: LOGIN })).content[0]!.text)
      expect(drawn.ok, JSON.stringify(drawn)).toBe(true)
    })
  }
  it("off when there is no role or the project toggle is off; the lite variant has the short shape and description", () => {
    const root = tempRoot()
    expect(canvasMcpTools((() => ({})) as never, ctx, null, toolDeps(root) as never)).toEqual([])
    expect(canvasAcpTools(ctx, "orchestrator", toolDeps(root, { enabled: false }) as never)).toEqual({})
    const lite = canvasAcpTools(ctx, "orchestrator", toolDeps(root, { short: true } as never) as never) as Record<string, { description: string; inputSchema: { shape: Record<string, unknown> } }>
    expect(lite.canvas!.description).toBe(CANVAS_TOOL_DESCRIPTION_LITE)
    expect(Object.keys(lite.canvas!.inputSchema.shape)).toEqual(Object.keys(canvasToolShapeLite))
  })
  it("the description is short: about 500 tokens, the lite one about 250", () => {
    expect(CANVAS_TOOL_DESCRIPTION.length).toBeLessThan(4900)
    expect(CANVAS_TOOL_DESCRIPTION_LITE.length).toBeLessThan(1200)
  })
})

// ---------------------------------------------------------------------------------------------------------------------------------
describe.skipIf(!browser)("canvas tool in a real browser: a scripted agent draws a login and a catalog", () => {
  const out = process.env.CANVAS_AI_SHOTS
  const productCards = ["Багет", "Круассан", "Чиабатта", "Булка с маком", "Бородинский", "Эклер"].map((t, i) => `        comp Card w=352
          rect #img${i} 320x150 r=12 fill=lin(135,#ffd9a8,#e58f4a)
          text "${t}" font="PT Sans"/700/18
          text "от ${90 + i * 15} ₽" c=$muted
          comp Button label="В корзину" w=fill go=screen:web/cart`).join("\n")
  const CATALOG = `frame #catalog Каталог 1200x900 col screen=screen:web/catalog h=hug
  row #nav w=fill h=72 pad=0,48 ai=center jc=between fill=$surface
    text "Свежий хлеб" font="PT Sans"/700/24
    row gap=12 ai=center
      comp Chip label="Каталог" on
      comp Chip label="Акции"
      comp Button label="Корзина" kind=secondary go=screen:web/cart
  col #body w=fill pad=40,48 gap=24
    text #h1 "Каталог" font="PT Sans"/700/36
    row gap=8
      comp Chip label="Все" on
      comp Chip label="Хлеб"
      comp Chip label="Выпечка"
      comp Chip label="Десерты"
    row #grid w=fill wrap gap=24
${productCards}`

  it("calls: draw, draw, map, check, shot (marks, dark), fix, shot", async () => {
    const root = tempRoot()
    if (out) mkdirSync(out, { recursive: true })
    const deps = toolDeps(root, { shotsDir: out ?? join(root, "shots") } as never) as never
    const run = async (args: Record<string, unknown>): Promise<R> => ((await runCanvasTool(args, ctx, "orchestrator", deps)) as R)
    const login = await run({ action: "draw", scene: `frame #login Вход 390x844 col pad=64,16,24 gap=16 screen=screen:web/login
  row w=fill jc=center
    row #logo 72x72 jc=center ai=center r=24 fill=$accent
      frame 36x36 icon=bookmark stroke=#ffffff
  text #h1 "Добро пожаловать" font="PT Sans"/700/28 ta=center
  text "Войдите, чтобы заказать свежий хлеб с доставкой" c=$muted ta=center
  comp Input label="Email" placeholder="you@mail.ru"
  comp Input label="Пароль" value="••••••••" error="Неверный пароль"
  comp Button #go label="Войти" w=fill go=screen:web/catalog anim=push-left ms=300
  comp Button label="Создать аккаунт" kind=ghost w=fill` })
    expect(login.ok, JSON.stringify(login)).toBe(true)
    const catalog = await run({ action: "draw", scene: CATALOG })
    expect(catalog.ok, JSON.stringify(catalog)).toBe(true)
    const map = await run({ action: "get", board: "login", format: "map" })
    expect(map.board.boxes).toBe("measured")
    expect(map.board.map).toMatch(/Войти/)
    const check1 = await run({ action: "check" })
    expect(check1.ok, JSON.stringify(check1)).toBe(true)
    const shot1 = await run({ action: "shot", board: "login", marks: true })
    expect(shot1.ok, JSON.stringify(shot1)).toBe(true)
    expect(existsSync(shot1.shots[0].path)).toBe(true)
    expect(shot1.shots[0].marks.length).toBeGreaterThan(4)
    const shotDark = await run({ action: "shot", board: "login", theme: "dark" })
    expect(shotDark.ok, JSON.stringify(shotDark)).toBe(true)
    const fixed = await run({ action: "check", fix: "safe" })
    expect(fixed.ok, JSON.stringify(fixed)).toBe(true)
    const cart = await run({ action: "draw", scene: `frame #cart Корзина 390x844 col screen=screen:web/cart gap=12 pad=0,16,0
  comp AppBar title="Корзина" back actions=search
  comp ListRow title="Багет" sub="2 шт." meta="180 ₽"
  comp ListRow title="Круассан" sub="1 шт." meta="105 ₽"
  comp Divider
  row w=fill jc=between
    text "Итого" font="PT Sans"/700/18
    text "285 ₽" font="PT Sans"/700/18
  comp Button label="Оформить заказ" w=fill go=screen:web/catalog
  frame #fill1 w=fill grow
  comp TabBar items=home:Главная,receipt:Заказы,user:Профиль active=1` })
    expect(cart.ok, JSON.stringify(cart)).toBe(true)
    const shotCart = await run({ action: "shot", board: "cart" })
    expect(shotCart.ok, JSON.stringify(shotCart)).toBe(true)
    const shot2 = await run({ action: "shot", board: "catalog" })
    expect(shot2.ok, JSON.stringify(shot2)).toBe(true)
    const shot3 = await run({ action: "shot", board: "catalog", theme: "dark" })
    expect(shot3.ok, JSON.stringify(shot3)).toBe(true)
    const loaded = await readCanvas(root)
    const go = loaded.doc.boards.find((b) => b.header.id === "login")!.nodes.find((n) => n.id === "go")!
    expect(go.interactions?.[0]?.actions?.[0]).toMatchObject({ type: "NODE", destinationId: "catalog", navigation: "NAVIGATE" })
    console.log(JSON.stringify({ check1: check1.checks, fixed: fixed.checks, shots: [shot1.shots, shotDark.shots, shotCart.shots, shot2.shots, shot3.shots], cart: cart.issues }, null, 1))
  }, 240_000)

  it("check finds a screen cut off, a text box too short, a small touch target, and fixes what is safe", async () => {
    const root = tempRoot()
    const deps = toolDeps(root, { shotsDir: join(root, "shots") } as never) as never
    const run = async (args: Record<string, unknown>): Promise<R> => ((await runCanvasTool(args, ctx, "orchestrator", deps)) as R)
    const d = await run({ action: "draw", scene: `frame #bad Плохой 390x300 col pad=16 gap=8 screen=screen:web/bad
  text #long "Очень длинный текст который не помещается в свою коробку по высоте и обрезается" 358x20 auto=none
  row #small 30x30 role=button fill=$accent
  frame #blob 200x120 fill=$surface
  rect #r 100x100 fill=$surface
  rect #r2 100x100 fill=$surface` })
    expect(d.ok, JSON.stringify(d)).toBe(true)
    const c1 = await run({ action: "check", board: "bad" })
    const rules = (c1.checks[0].issues as R[]).map((i) => `${i.rule}:${i.id}`)
    expect(rules).toContain("text-overflow:long")
    expect(rules).toContain("touch:small")
    expect(rules.some((r) => r.startsWith("overflow:"))).toBe(true)
    const c2 = await run({ action: "check", board: "bad", fix: "safe" })
    expect(c2.checks[0].fixed.length).toBeGreaterThanOrEqual(2)
    const rules2 = (c2.checks[0].issues as R[]).map((i) => `${i.rule}:${i.id}`)
    expect(rules2).not.toContain("text-overflow:long")
    expect(rules2).not.toContain("touch:small")
  }, 120_000)
})

describe("canvas tool: review fixes", () => {
  it("base guards every editing action, not only draw", async () => {
    const root = tempRoot()
    await call(root, { action: "draw", scene: LOGIN })
    const r = await call(root, { action: "set", id: "h1", props: "op=0.5", base: "deadbeef" })
    expect(r.ok).toBe(false)
    expect(JSON.stringify(r.errors)).toMatch(/changed since rev/)
  })
  it("raw with __proto__ is an unknown field", async () => {
    const root = tempRoot()
    const r = await call(root, { action: "draw", scene: `frame #z Z 10x10 raw={"__proto__":{"polluted":1}}` })
    expect(r.ok).toBe(false)
    expect(JSON.stringify(r.errors)).toMatch(/unknown field/)
    expect(JSON.stringify(r.errors)).not.toMatch(/safeParse/)
  })
  it("go=url: allows only safe schemes", async () => {
    const root = tempRoot()
    for (const u of ["javascript:alert(1)", "file:///etc/passwd"]) {
      const r = await call(root, { action: "draw", scene: `frame #z Z 10x10\n  rect 5x5 go=url:${u}`, dry: true })
      expect(r.ok, u).toBe(false)
    }
    const ok = await call(root, { action: "draw", scene: `frame #z Z 390x100\n  rect 5x5 go=url:https://gora.app`, dry: true })
    expect(ok.ok, JSON.stringify(ok)).toBe(true)
  })
  it("refuses nonsense numbers", async () => {
    const root = tempRoot()
    await call(root, { action: "draw", scene: LOGIN })
    const a = await call(root, { action: "set", id: "h1", props: "op=7" })
    expect(a.ok).toBe(false)
    const b = await call(root, { action: "set", id: "h1", props: "w=999999999" })
    expect(b.ok).toBe(false)
    const m = await call(root, { action: "move", id: "h1", x: "NaN", y: 1 })
    expect(m.ok, JSON.stringify(m)).toBe(false)
  })
  it("fontsize is accepted as a key", async () => {
    const root = tempRoot()
    await call(root, { action: "draw", scene: LOGIN })
    const r = await call(root, { action: "set", id: "h1", props: "fontsize=20" })
    expect(r.ok, JSON.stringify(r)).toBe(true)
    expect(JSON.stringify(r.warnings ?? [])).not.toMatch(/unknown key/)
  })
})
