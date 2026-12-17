/** The canvas skill reaches the agent (once per chat, or on demand), the critic holds the same rules, and the project's fonts reach the page. */
import { describe, expect, it, vi } from "vitest"
import type { Box } from "../../../../shared/design-canvas/geometry"
import type { Board } from "../../../../shared/design-canvas/model"
import { CANVAS_CRAFT_RULES, CANVAS_SKILL } from "../../../../shared/design-canvas/skill"
import { buildDesignGuide } from "../../../../shared/design-craft"
import { CRITIC_RUBRIC } from "../canvas-critic"
import { CANVAS_TOOL_DESCRIPTION } from "../canvas-tool-definitions"
import { runCanvasTool } from "../canvas-tool-run"
import { cleanupRoots, tempRoot, toolDeps } from "./helpers"

vi.mock("../figma-fonts", async (orig) => ({ ...(await orig<object>()), projectFonts: async () => ({ css: "@font-face{font-family:'Inter'}", families: ["Inter"] }) }))

cleanupRoots()
type R = Record<string, any>
const SCREEN = `frame #a Один 390x844 col pad=16 gap=8\n  text "Заголовок" t=title`

describe("the canvas skill", () => {
  it("comes with the first answer of a chat, once; get format:skill returns it on demand", async () => {
    const root = tempRoot()
    const deps = toolDeps(root, { browser: null } as never)
    const call = (chatId: string, args: Record<string, unknown>) => runCanvasTool(args, { chatId }, "orchestrator", deps) as Promise<R>
    const first = await call("skill-chat", { action: "draw", scene: SCREEN })
    expect(first.ok, JSON.stringify(first)).toBe(true)
    expect(first.skill).toBe(CANVAS_SKILL)
    const second = await call("skill-chat", { action: "get" })
    expect(second.skill).toBeUndefined()
    const other = await call("skill-chat-2", { action: "get", format: "skill" })
    expect(other.skill).toBe(CANVAS_SKILL)
    expect((await call("skill-chat-2", { action: "get" })).skill).toBeUndefined()
  })
  it("the tool description, the design guide and the critic point at the same skill and rules", () => {
    expect(CANVAS_TOOL_DESCRIPTION).toMatch(/get \{format:skill\}/)
    for (const role of ["orchestrator", "executor"] as const) expect(buildDesignGuide(role)).toMatch(/canvas get \{format:skill\}[\s\S]*users, jobs and flows[\s\S]*ONE key screen[\s\S]*critic, status=review/)
    for (const rule of CANVAS_CRAFT_RULES) expect(CRITIC_RUBRIC).toContain(rule)
  })
  it("the downloaded fonts of the project go to every measurement and shot", async () => {
    const root = tempRoot()
    const seen: Array<{ fonts?: readonly string[]; extraFontCss?: string }> = []
    const measure = async (board: Board, options: { fonts?: readonly string[]; extraFontCss?: string }) => {
      seen.push(options)
      const boxes: Record<string, Box> = {}
      board.nodes.forEach((n, i) => { boxes[n.id] = i === 0 ? { x: 0, y: 0, w: 390, h: 844 } : { x: 16, y: 20 + i * 50, w: 358, h: 44 } })
      return { png: Buffer.from("PNG"), boxes, text: {}, width: 390, height: 844 }
    }
    const deps = toolDeps(root, { browser: null, measure, skill: false } as never)
    const call = (args: Record<string, unknown>) => runCanvasTool(args, { chatId: "fonts-chat" }, "orchestrator", deps) as Promise<R>
    expect((await call({ action: "draw", scene: SCREEN })).ok).toBe(true)
    expect((await call({ action: "check", board: "a" })).ok).toBe(true)
    expect(seen.length).toBeGreaterThan(0)
    for (const o of seen) expect(o).toMatchObject({ fonts: ["Inter"], extraFontCss: "@font-face{font-family:'Inter'}" })
  })
})
