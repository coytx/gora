/**
 * The QA loop of the `canvas` tool (HARNESS-DIAG П4/П5): check records its result on the board, shot takes both themes (and a sheet),
 * `status=review` is refused without a clean check and pictures taken after the last edit, an edit sends a reviewed board back to draft,
 * the critic is recorded by the server, and the pictures reach the transports that can carry them.
 */
import { existsSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import type { Box } from "../../../../shared/design-canvas/geometry"
import type { Board } from "../../../../shared/design-canvas/model"
import { readCanvas } from "../canvas-store"
import { canvasContent } from "../canvas-tool-registration"
import { runCanvasTool } from "../canvas-tool-run"
import { cleanupRoots, tempRoot, toolDeps } from "./helpers"

cleanupRoots()
const ctx = { chatId: "chat-1" }
type R = Record<string, any>

/** A fake browser: every node gets a 358x44 box one under the other at x=16, so a board drawn properly is clean. */
const fakeMeasure = (over: (board: Board, boxes: Record<string, Box>) => void = () => undefined) => async (board: Board, options: { theme?: string; scale?: number }) => {
  const boxes: Record<string, Box> = {}
  board.nodes.forEach((n, i) => { boxes[n.id] = i === 0 ? { x: 0, y: 0, w: board.nodes[0]!.w ?? 390, h: board.nodes[0]!.h ?? 844 } : { x: 16, y: 20 + i * 50, w: 358, h: 44 } })
  over(board, boxes)
  return { png: Buffer.from(`PNG ${options.theme ?? "light"} x${options.scale ?? 1}`), boxes, text: {}, width: board.nodes[0]!.w ?? 390, height: board.nodes[0]!.h ?? 844 }
}
const setup = (over: Record<string, unknown> = {}) => {
  const root = tempRoot()
  const deps = toolDeps(root, { browser: null, shotsDir: join(root, "shots"), measure: fakeMeasure(), sheet: async (items: unknown[], theme: string) => ({ png: Buffer.from(`SHEET ${theme} ${items.length}`), width: 800, height: 600 }), ...over } as never) as never
  const call = (args: Record<string, unknown>, role: "orchestrator" | "task" = "orchestrator"): Promise<R> => runCanvasTool(args, ctx, role, deps) as Promise<R>
  return { root, call }
}
const SCREEN = `frame #a Один 390x844 col pad=16 gap=8 screen=screen:app/a
  text "Заголовок" font="PT Sans"/700/20
  comp Button label="Дальше" w=fill go=screen:app/b`
const SCREEN_B = `frame #b Два 390x844 col pad=16 gap=8 screen=screen:app/b
  text "Второй" font="PT Sans"/700/20`

describe("the gate on status=review", () => {
  it("is refused with the reasons until check is clean and both themes were shot, then allowed; an edit voids it", async () => {
    const { root, call } = setup()
    expect((await call({ action: "draw", scene: SCREEN })).ok).toBe(true)
    const no = await call({ action: "set", board: "a", status: "review" })
    expect(no.ok).toBe(false)
    expect(JSON.stringify(no.errors)).toMatch(/no layout check/)
    expect(JSON.stringify(no.errors)).toMatch(/light theme/)
    expect(JSON.stringify(no.errors)).toMatch(/dark theme/)

    const checked = await call({ action: "check", board: "a" })
    expect(checked.checks[0].error, JSON.stringify(checked.checks[0])).toBe(0)
    expect(checked.checks[0].review).toMatch(/not yet.*light theme/)
    const onlyLight = await call({ action: "shot", board: "a", theme: "light" })
    expect(onlyLight.ok).toBe(true)
    expect((await call({ action: "set", board: "a", status: "review" })).ok).toBe(false)
    const both = await call({ action: "shot", board: "a" })
    expect(both.shots.map((s: R) => `${s.theme}@${s.scale}`)).toEqual(["light@2", "dark@2"])
    expect(existsSync(both.shots[0].path)).toBe(true)

    const ok = await call({ action: "set", board: "a", status: "review" })
    expect(ok.ok, JSON.stringify(ok)).toBe(true)
    expect((await readCanvas(root)).doc.boards.find((b) => b.header.id === "a")!.header.status).toBe("review")

    // an edit after the pictures: the record is stale, the board falls back to draft with a warning
    const edit = await call({ action: "set", id: "a", props: "gap=16" })
    expect(edit.ok).toBe(true)
    expect(JSON.stringify(edit.warnings)).toMatch(/went back from review to draft/)
    expect((await readCanvas(root)).doc.boards.find((b) => b.header.id === "a")!.header.status).toBe("draft")
    expect((await call({ action: "set", board: "a", status: "review" })).ok).toBe(false)
  })

  it("is refused with errors in the check, and approved is the owner's", async () => {
    const { call } = setup({ measure: fakeMeasure((_b, boxes) => { boxes["a"] = { x: 0, y: 0, w: 390, h: 300 }; for (const [id, b] of Object.entries(boxes)) if (id !== "a") boxes[id] = { ...b, w: 20, h: 20, x: 2 } }) })
    await call({ action: "draw", scene: SCREEN })
    const c = await call({ action: "check", board: "a" })
    expect(c.checks[0].error).toBeGreaterThan(0)
    await call({ action: "shot", board: "a" })
    const r = await call({ action: "set", board: "a", status: "review" })
    expect(r.ok).toBe(false)
    expect(JSON.stringify(r.errors)).toMatch(/error/)
    const ap = await call({ action: "set", board: "a", status: "approved" })
    expect(ap.ok).toBe(false)
    expect(JSON.stringify(ap.errors)).toMatch(/owner/)
  })

  it("a check without a browser does not count", async () => {
    const { call } = setup({ measure: undefined })
    await call({ action: "draw", scene: SCREEN })
    const c = await call({ action: "check", board: "a" })
    expect(c.checks[0].layout).toMatch(/not measured/)
    const r = await call({ action: "set", board: "a", status: "review" })
    expect(r.ok).toBe(false)
    expect(JSON.stringify(r.errors)).toMatch(/no browser|could not lay/)
  })

  it("a check or a shot does not change the rev an agent edits against", async () => {
    const { call } = setup()
    await call({ action: "draw", scene: SCREEN })
    const before = (await call({ action: "get" })).boards[0].rev
    await call({ action: "check", board: "a" })
    await call({ action: "shot", board: "a" })
    expect((await call({ action: "get" })).boards[0].rev).toBe(before)
  })
})

describe("shot", () => {
  it("with no board takes a contact sheet of all the boards in both themes", async () => {
    const { call } = setup()
    await call({ action: "draw", scene: SCREEN })
    await call({ action: "draw", scene: SCREEN_B })
    const r = await call({ action: "shot" })
    expect(r.ok, JSON.stringify(r)).toBe(true)
    expect(r.shots).toHaveLength(2)
    expect(r.shots.map((s: R) => [s.sheet, s.theme, [...s.boards].sort()])).toEqual([[true, "light", ["a", "b"]], [true, "dark", ["a", "b"]]])
    // a sheet is a look at every board: both are recorded
    await call({ action: "check", board: "a" })
    await call({ action: "shot" })
    expect((await call({ action: "check", board: "a" })).checks[0].review).toMatch(/ready/)
  })
})

describe("critic", () => {
  const verdict = (blockers: number) => JSON.stringify({ summary: "sheet read", findings: [...Array(blockers)].map(() => ({ board: "a", severity: "blocker", what: "the button is cut off", fix: "w=fill" })), })
  it("is recorded by the server on the content it saw; a blocker closes the gate, a new edit reopens the question", async () => {
    let seen: R | null = null
    const { call } = setup({ critic: async (input: R) => { seen = input; return verdict(1) } })
    await call({ action: "draw", scene: SCREEN })
    await call({ action: "check", board: "a" })
    await call({ action: "shot", board: "a" })
    const c = await call({ action: "critic", board: "a", brief: "login" })
    expect(c.ok, JSON.stringify(c)).toBe(true)
    expect(seen!.images).toHaveLength(2)
    expect(seen!.user).toMatch(/Brief: login/)
    expect(c.critic.boards).toEqual([{ board: "a", name: "Один", blockers: 1, majors: 0, minors: 0 }])
    const r = await call({ action: "set", board: "a", status: "review" })
    expect(r.ok).toBe(false)
    expect(JSON.stringify(r.errors)).toMatch(/critic found 1 blocker/)
  })
  it("a reviewer that is not there is an error with a hint, and nothing is recorded", async () => {
    const { call } = setup({ critic: async () => { throw new Error("Claude is not connected") } })
    await call({ action: "draw", scene: SCREEN })
    const c = await call({ action: "critic", board: "a" })
    expect(c.ok).toBe(false)
    expect(JSON.stringify(c.errors)).toMatch(/not connected/)
  })
  it("an answer that is not JSON is shown, not recorded", async () => {
    const { call } = setup({ critic: async () => "looks fine to me" })
    await call({ action: "draw", scene: SCREEN })
    const c = await call({ action: "critic", board: "a" })
    expect(c.ok).toBe(true)
    expect(c.critic.raw).toBe("looks fine to me")
  })
})

describe("pictures in the tool result", () => {
  const result = async () => {
    const { call } = setup()
    await call({ action: "draw", scene: SCREEN })
    return call({ action: "shot", board: "a" })
  }
  it("ride along as image blocks for Claude and ACP agents, with the path in the text", async () => {
    const r = await result()
    const c = await canvasContent(r, true)
    expect(c.content.filter((b) => b.type === "image")).toHaveLength(2)
    expect((c.content[0] as { text: string }).text).toContain(r.shots[0].path)
    expect((c.content[0] as { text: string }).text).toMatch(/2 picture\(s\) attached/)
  })
  it("do not for an API agent: a note and the paths", async () => {
    const r = await result()
    const c = await canvasContent(r, false)
    expect(c.content.filter((b) => b.type === "image")).toHaveLength(0)
    expect((c.content[0] as { text: string }).text).toMatch(/cannot receive pictures/)
    expect((c.content[0] as { text: string }).text).toContain(r.shots[0].path)
  })
})
