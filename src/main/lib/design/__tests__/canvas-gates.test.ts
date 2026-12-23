/** A screen is drawn for somebody and from the UI kit: the plan, the kit and the customer-critic stand between the agent and the owner. */
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import type { Board } from "../../../../shared/design-canvas/model"
import { readCanvas } from "../canvas-store"
import { runCanvasTool } from "../canvas-tool-run"
import { cleanupRoots, tempRoot, toolDeps } from "./helpers"

cleanupRoots()
type R = Record<string, any>
const person = (who: string) => ({ who, from: "поиск", question: "что тут нового", fear: "реклама и обман", back: "свежие новости" })
const plan = { kind: "page", promise: "Новости рынка за минуту в день", people: [person("новичок"), person("трейдер")], places: ["Главная", "Рынки"], screens: [{ screen: "screen:web/home", name: "Главная", seconds5: "главная новость дня с картинкой", action: "читать", blocks: [{ name: "Новость дня", why: "отвечает на вопрос, что случилось" }], cut: [] }] }
const CARD = `component #Card Карточка w=358 col pad=16 gap=8 r=12 fill=$surface\n  text #CardTitle "Заголовок" t=h\n  text "Подпись" t=body`

const setup = (over: Record<string, unknown> = {}) => {
  const root = tempRoot()
  const asked: Array<{ system: string; user: string; images: unknown[] }> = []
  const measure = async (board: Board, o: { theme?: string }) => ({ png: Buffer.from(`PNG ${o.theme}`), text: {}, width: board.nodes[0]!.w ?? 390, height: board.nodes[0]!.h ?? 844, boxes: Object.fromEntries(board.nodes.map((n, i) => [n.id, i === 0 ? { x: 0, y: 0, w: board.nodes[0]!.w ?? 390, h: 844 } : { x: 16, y: 20 + i * 50, w: 358, h: 44 }])) })
  const deps = toolDeps(root, { gates: true, skill: false, browser: null, shotsDir: join(root, "shots"), measure, sheet: async () => ({ png: Buffer.from("SHEET"), width: 800, height: 600 }), critic: async (i: never) => { asked.push(i); return '{"summary":"ok","findings":[]}' }, ...over } as never)
  return { root, asked, call: (args: Record<string, unknown>) => runCanvasTool(args, { chatId: "gates" }, "orchestrator", deps) as Promise<R> }
}
const text = (r: R): string => JSON.stringify(r)

describe("the plan gate", () => {
  it("a screen is refused without a plan, an overloaded plan is refused too, then the planned screen is drawn", async () => {
    const { call } = setup()
    const scene = `frame Главная 390x844 col pad=16 screen=screen:web/home\n  text "Привет" t=title`
    expect(text(await call({ action: "draw", scene }))).toMatch(/no plan of this product/)
    const crowded = await call({ action: "plan", plan: { ...plan, places: ["1", "2", "3", "4", "5", "6"] } })
    expect(crowded.ok).toBe(false)
    expect(text(crowded)).toMatch(/5 is the most/)
    expect((await call({ action: "plan", plan })).ok).toBe(true)
    expect(text(await call({ action: "draw", scene: scene.replace("web/home", "web/other").replace("Главная", "Другое") }))).toMatch(/plan says nothing about/)
    const r = await call({ action: "draw", scene })
    expect(r.ok, text(r)).toBe(true)
    // the same key once more, in the other size: allowed; in the same size: a redraw replaces
    expect((await call({ action: "draw", scene: scene.replace("390x844", "1200x844") })).ok).toBe(true)
    expect(text(await call({ action: "draw", scene }))).toMatch(/a redraw replaces it/)
  })
})

describe("the UI kit gate", () => {
  it("an element drawn by hand is refused; a component stands on a screen only after it was looked at, and again after a change", async () => {
    const { call, root } = setup()
    await call({ action: "plan", plan })
    const head = "frame #home Главная 390x844 col pad=16 screen=screen:web/home\n"
    const byHand = await call({ action: "draw", scene: `${head}  col pad=16 r=12 fill=$surface\n    text "Новость"\n    text "Подпись"` })
    expect(text(byHand)).toMatch(/drawn by hand/)
    expect((await call({ action: "draw", scene: CARD })).ok).toBe(true)
    const doc = (await readCanvas(root)).doc
    expect(doc.boards.find((b) => b.header.id === "Card")?.header.page).toBe("components")
    expect(doc.index.pages.find((p) => p.id === "components")?.name).toBe("UI-кит")
    const scene = `${head}  comp Карточка`
    expect(text(await call({ action: "draw", scene }))).toMatch(/nobody has looked at the component/)
    expect((await call({ action: "shot", board: "Card" })).ok).toBe(true)
    const ok = await call({ action: "draw", scene })
    expect(ok.ok, text(ok)).toBe(true)
    await call({ action: "set", id: "CardTitle", props: "t=title" })
    expect(text(await call({ action: "draw", board: "home", scene: "comp Карточка" }))).toMatch(/nobody has looked/)
  })
})

describe("the review gate and the critic", () => {
  it("a screen goes to the owner in both sizes, after the critic saw them together with the plan", async () => {
    const { call, asked } = setup()
    await call({ action: "plan", plan })
    const scene = (id: string, size: string) => `frame #${id} Главная ${size} col pad=16 screen=screen:web/home\n  text "Привет" t=title`
    await call({ action: "draw", scene: scene("m", "390x844") })
    await call({ action: "check", board: "m" })
    await call({ action: "shot", board: "m" })
    const early = text(await call({ action: "set", board: "m", status: "review" }))
    expect(early).toMatch(/drawn for a phone only/)
    expect(early).toMatch(/no customer has looked/)
    await call({ action: "draw", scene: scene("d", "1200x844") })
    expect((await call({ action: "critic", board: "m" })).ok).toBe(true)
    expect(asked[0]!.system).toMatch(/FIRST be the customers/)
    expect(asked[0]!.user).toMatch(/Promise: Новости рынка/)
    expect(asked[0]!.images).toHaveLength(4)
    const done = await call({ action: "set", board: "m", status: "review" })
    expect(done.ok, text(done)).toBe(true)
  })
})
