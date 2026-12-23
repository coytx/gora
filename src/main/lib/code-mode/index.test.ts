import { describe, expect, it } from "vitest"
import { tool } from "ai"
import { z } from "zod"
import { codeToolDescription, runCode, unwrapToolResult, withCodeTool } from "./index"

function fakeTools() {
  const seen: unknown[] = []
  const tools: Record<string, any> = {
    add: tool({ description: "Adds two numbers. Long tail.", inputSchema: z.object({ a: z.number(), b: z.number() }), execute: async ({ a, b }) => { seen.push([a, b]); return { sum: a + b } } }),
    mcp: tool({ description: "MCP style", inputSchema: z.object({ name: z.string() }), execute: async ({ name }) => ({ content: [{ type: "text", text: JSON.stringify({ hello: name }) }] }) }),
    boom: tool({ description: "Fails", inputSchema: z.object({}), execute: async () => ({ content: [{ type: "text", text: "no access" }], isError: true }) }),
    show_image: tool({ description: "UI only", inputSchema: z.object({}), execute: async () => "shown" }),
  }
  return { tools, seen }
}

describe("code mode", () => {
  it("runs a snippet that loops over tool calls and returns only the result", async () => {
    const { tools, seen } = fakeTools()
    const result = await runCode({ tools: () => tools, code: `
      let total = 0
      for (let i = 1; i <= 5; i++) total += (await tools.add({ a: i, b: 1 })).sum
      const [x] = await Promise.all([tools.mcp({ name: "gora" })])
      console.log("total", total)
      return { total, hello: x.hello }
    ` })
    expect(result.ok).toBe(true)
    expect(result.result).toEqual({ total: 20, hello: "gora" })
    expect(result.logs).toBe("total 20")
    expect(result.calls.length).toBe(6)
    expect(seen.length).toBe(5)
  }, 20_000)

  it("validates arguments, surfaces tool errors as throws and refuses unknown and UI tools", async () => {
    const { tools } = fakeTools()
    const result = await runCode({ tools: () => tools, code: `
      const out = []
      for (const f of [() => tools.add({ a: "x" }), () => tools.boom({}), () => tools.nope({}), () => tools.show_image({})])
        try { await f() } catch (e) { out.push(e.message) }
      return out
    ` })
    expect(result.ok).toBe(true)
    const [invalid, boom, unknown, ui] = result.result as string[]
    expect(invalid).toMatch(/invalid arguments/)
    expect(boom).toBe("no access")
    expect(unknown).toMatch(/no tool "nope".*available: add, mcp, boom$/)
    expect(ui).toMatch(/no tool "show_image"/)
  }, 20_000)

  it("reports a thrown error and has no require or process", async () => {
    const result = await runCode({ tools: () => ({}), code: `return [typeof require, typeof process]` })
    expect(result.result).toEqual(["undefined", "undefined"])
    const failed = await runCode({ tools: () => ({}), code: `throw new Error("bad")` })
    expect(failed.ok).toBe(false)
    expect(failed.error).toMatch(/bad/)
  }, 20_000)

  it("stops a snippet at its time limit", async () => {
    const result = await runCode({ tools: () => ({}), code: `await new Promise(() => {})`, timeoutMs: 1500 })
    expect(result.ok).toBe(false)
    expect(result.timedOut).toBe(true)
  }, 20_000)

  it("lists signatures and is added only where there is something to call", () => {
    const { tools } = fakeTools()
    const text = codeToolDescription(tools)
    expect(text).toContain("add({ a: number, b: number }) — Adds two numbers.")
    expect(text).not.toContain("show_image(")
    expect((withCodeTool({ show_image: tools.show_image }) as Record<string, any>).code).toBeUndefined()
    expect(withCodeTool({ ...tools }).code).toBeDefined()
  })

  it("unwraps MCP content", async () => {
    expect(await unwrapToolResult({ content: [{ type: "text", text: "plain" }] })).toBe("plain")
    await expect(unwrapToolResult({ content: [{ type: "text", text: "x" }], isError: true })).rejects.toThrow("x")
  })
})
