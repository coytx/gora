import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { effortValue, hostedEffortHost, hostedEffortOptions, modelTakesEffort } from "../../../../shared/hosted-effort"
import { localModels, resolveModelChoice } from "../../../../shared/model-config"
import { childReasoningSelection } from "../../openai-compatible/child"
import { compatibleReasoningOptions } from "../../openai-compatible/runtime"
import { createWorkspaceTools } from "../../openai-compatible/workspace-tools"
import type { GoraMcpServer } from "../../gora-plugins/mcp-registry"
import { createMcpToolset } from "../../gora-plugins/mcp-client"
import { isIgnored, parseIgnore, ancestorLayers } from "../gitignore"
import { closeMcpPool, mcpPoolSize, pooledConnect } from "../mcp-pool"
import { limitToolsToAgent } from "../toolbox"

describe(".gitignore", () => {
  it("matches what real files use", () => {
    const rules = [{ base: "/p", rules: parseIgnore("# c\nnode_modules/\n*.log\n/dist\nbuild/\n!keep.log\ndocs/**/tmp\n*.tsbuildinfo\n") }]
    const ignored = (rel: string, dir = false) => isIgnored(rules, `/p/${rel}`, dir)
    expect(ignored("node_modules", true)).toBe(true)
    expect(ignored("node_modules")).toBe(false) // a FILE named node_modules is not the folder rule
    expect(ignored("a/b/debug.log")).toBe(true)
    expect(ignored("keep.log")).toBe(false)
    expect(ignored("dist", true)).toBe(true)
    expect(ignored("src/dist", true)).toBe(false) // anchored with a leading slash
    expect(ignored("packages/x/build", true)).toBe(true)
    expect(ignored("docs/a/b/tmp")).toBe(true)
    expect(ignored("tsconfig.tsbuildinfo")).toBe(true)
    expect(ignored("src/index.ts")).toBe(false)
  })
})

describe("Grep honours .gitignore", () => {
  let root: string
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "gora-gi-"))
    for (const dir of ["src", "dist", "src/gen", "docs"]) mkdirSync(join(root, dir), { recursive: true })
    writeFileSync(join(root, ".gitignore"), "dist/\n*.log\n")
    writeFileSync(join(root, "src", ".gitignore"), "gen/\n")
    for (const file of ["src/a.ts", "dist/bundle.js", "src/gen/g.ts", "app.log", "docs/n.md"]) writeFileSync(join(root, file), "NEEDLE here\n")
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))
  const grep = (input: Record<string, unknown>) => (createWorkspaceTools({ cwd: root, access: "full", kit: true, web: false }).Grep.execute as any)({ pattern: "NEEDLE", ...input }, { toolCallId: "t", messages: [] })

  it("skips build output, logs and a nested ignore file's folders", async () => {
    const found = await grep({})
    expect(found.filenames.sort()).toEqual(["docs/n.md", "src/a.ts"])
  })
  it("a path named explicitly is searched even when git would ignore it", async () => {
    expect((await grep({ path: "dist" })).filenames).toEqual(["dist/bundle.js"])
    expect((await grep({ path: "app.log" })).filenames).toEqual(["app.log"])
    expect((await grep({ path: "src" })).filenames).toEqual(["src/a.ts"])
  })
  it("the ancestors' rules reach a search that starts inside", async () => {
    const layers = await ancestorLayers(root, join(root, "src"))
    expect(layers.map((layer) => layer.base)).toEqual([root, join(root, "src")])
  })
})

describe("effort on hosted endpoints", () => {
  it("only OpenRouter and OpenAI's reasoning models take a level; it goes in each one's own parameter", () => {
    expect(hostedEffortHost("https://openrouter.ai/api/v1")).toBe("openrouter")
    expect(hostedEffortHost("https://api.openai.com/v1")).toBe("openai")
    expect(hostedEffortHost("https://api.deepseek.com/v1")).toBeNull()
    expect(hostedEffortHost("http://127.0.0.1:8080/v1")).toBeNull()
    expect(modelTakesEffort("openai", "gpt-4o")).toBe(false)
    expect(modelTakesEffort("openai", "o3-mini")).toBe(true)
    expect(modelTakesEffort("openai", "gpt-5.1")).toBe(true)
    expect(modelTakesEffort("openrouter", "anthropic/claude-sonnet-4.5")).toBe(true)
    expect(hostedEffortOptions("openai:x", "https://openrouter.ai/api/v1", "m", "high")).toEqual({ "openai:x": { reasoning: { effort: "high" } } })
    expect(hostedEffortOptions("openai:x", "https://api.openai.com/v1", "o3", "low")).toEqual({ "openai:x": { reasoning_effort: "low" } })
    expect(hostedEffortOptions("openai:x", "https://api.openai.com/v1", "gpt-4o", "high")).toBeUndefined()
    expect(hostedEffortOptions("openai:x", "https://api.deepseek.com/v1", "m", "high")).toBeUndefined()
    expect(effortValue("xhigh")).toBe("high")
    expect(effortValue("minimal")).toBe("low")
    expect(effortValue(null)).toBeNull()
  })
  it("the request carries it; a local server keeps its thinking switch", () => {
    expect(compatibleReasoningOptions("openai:or", { level: "medium", ultra: false }, { baseUrl: "https://openrouter.ai/api/v1", model: "m" }).providerOptions).toEqual({ "openai:or": { reasoning: { effort: "medium" } } })
    expect(compatibleReasoningOptions("openai:loc", { level: "off", ultra: false }, { baseUrl: "http://10.0.0.2:8080/v1", model: "qwen" }).providerOptions).toEqual({ "openai:loc": { chat_template_kwargs: { enable_thinking: false } } })
    expect(compatibleReasoningOptions("openai:or", null, { baseUrl: "https://openrouter.ai/api/v1", model: "m" })).toEqual({})
  })
  it("the catalog offers the three levels where they work, and a chat's choice is clamped to them", () => {
    const models = localModels(["a", "b"], undefined, { effort: (id) => id === "a" })
    expect(models[0]!.reasoning?.levels).toEqual(["low", "medium", "high"])
    expect(models[1]!.reasoning).toBeUndefined()
    const catalog = { providers: [{ id: "openai:or", label: "OR", available: true, reason: null, reasonCode: null, models, purposes: [], defaultModel: "a", kind: "local" }] } as any
    expect(resolveModelChoice({ provider: "openai:or", model: "a", effort: "normal", level: "xhigh" } as any, catalog).reasoning).toEqual({ level: "high", ultra: false })
  })
  it("a Task's effort reaches its child", () => {
    expect(childReasoningSelection("high")).toEqual({ level: "high", ultra: false })
    expect(childReasoningSelection("ultra:medium")).toEqual({ level: "medium", ultra: false })
    expect(childReasoningSelection("ultra")).toBeNull()
    expect(childReasoningSelection(undefined)).toBeNull()
  })
})

describe("the tools of a configured agent type are enforced", () => {
  const set = () => Object.fromEntries(["Read", "Glob", "Grep", "Write", "Edit", "Bash", "BashOutput", "ask_main", "Skill", "mcp__interix__open", "mcp__blender__run_python", "preview_open", "WebFetch"].map((name) => [name, {}]))
  it("tools is an allow-list; ask_main and skills stay", () => {
    const tools = set()
    limitToolsToAgent(tools, { tools: ["Read", "Grep", "Bash(git:*)"] })
    expect(Object.keys(tools).sort()).toEqual(["Bash", "BashOutput", "Grep", "Read", "Skill", "ask_main"])
  })
  it("disallowedTools removes a tool, an MCP server by prefix", () => {
    const tools = set()
    limitToolsToAgent(tools, { disallowedTools: ["Write", "mcp__blender"] })
    expect(Object.keys(tools)).not.toContain("Write")
    expect(Object.keys(tools)).not.toContain("mcp__blender__run_python")
    expect(Object.keys(tools)).toContain("mcp__interix__open")
  })
  it("readonly takes every tool that changes things", () => {
    const tools = set()
    expect(limitToolsToAgent(tools, { readonly: true }).sort()).toEqual(["Bash", "BashOutput", "Edit", "Write", "mcp__blender__run_python", "mcp__interix__open", "preview_open"])
    expect(Object.keys(tools)).toContain("Read")
  })
})

describe("the MCP pool", () => {
  const server: GoraMcpServer = { name: "browser", owner: "builtin", transport: "stdio", command: "x", args: [] }
  const makeConnect = () => {
    const state = { connects: 0, closed: 0, fail: null as null | Error }
    const connect = async () => {
      state.connects += 1
      return {
        listTools: async () => ({ tools: [{ name: "open", description: "open a page", inputSchema: { type: "object", properties: {} } }] }),
        callTool: async () => { if (state.fail) throw state.fail; return { content: [{ type: "text", text: "ok" }] } },
        close: async () => { state.closed += 1 },
      } as any
    }
    return { state, connect }
  }
  afterEach(async () => { await closeMcpPool(); delete process.env.GORA_MCP_POOL_IDLE_MS })

  it("the second turn of a chat reuses the server the first one started; another chat starts its own", async () => {
    const { state, connect } = makeConnect()
    for (let turn = 0; turn < 3; turn++) {
      const set = await createMcpToolset([server], { connect: pooledConnect("chat-1", connect) })
      expect(Object.keys(set.tools)).toEqual(["mcp__browser__open"])
      await set.close()
    }
    expect(state.connects).toBe(1)
    expect(state.closed).toBe(0)
    const other = await createMcpToolset([server], { connect: pooledConnect("chat-2", connect) })
    await other.close()
    expect(state.connects).toBe(2)
    expect(mcpPoolSize()).toBe(2)
  })

  it("an idle connection is closed after the last turn let it go", async () => {
    process.env.GORA_MCP_POOL_IDLE_MS = "30"
    const { state, connect } = makeConnect()
    const set = await createMcpToolset([server], { connect: pooledConnect("chat-3", connect) })
    await set.close()
    await new Promise((r) => setTimeout(r, 120))
    expect(state.closed).toBe(1)
    expect(mcpPoolSize()).toBe(0)
  })

  it("a server that died is dropped, so the next turn starts a fresh one", async () => {
    const { state, connect } = makeConnect()
    const first = await createMcpToolset([server], { connect: pooledConnect("chat-4", connect) })
    state.fail = new Error("Connection closed")
    await (first.tools.mcp__browser__open.execute as any)({}, { toolCallId: "t", messages: [] }).catch(() => undefined)
    await first.close()
    state.fail = null
    const second = await createMcpToolset([server], { connect: pooledConnect("chat-4", connect) })
    expect(state.connects).toBe(2)
    await second.close()
  })

  it("a server that does not start is reported, not hidden", async () => {
    const set = await createMcpToolset([server], { connect: pooledConnect("chat-5", async () => { throw new Error("spawn ENOENT") }) })
    expect(set.failed).toEqual(["browser"])
    expect(Object.keys(set.tools)).toEqual([])
    await set.close()
  })
})
