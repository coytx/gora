import { beforeEach, describe, expect, it, vi } from "vitest"
import { createAgentsDb } from "./fixture"

const fixture = vi.hoisted(() => ({ db: null as any, sqlite: null as any, mode: "auto" as "off" | "auto" | "manual" }))
vi.mock("../../db", async () => ({ ...(await import("../../db/schema")), getDatabase: () => fixture.db, getSqlite: () => fixture.sqlite, isDatabaseOpen: () => true }))
vi.mock("../../i18n", async () => {
  const { catalogs } = await import("../../../../shared/i18n/catalogs")
  const { createTranslator } = await import("../../../../shared/i18n")
  const translate = createTranslator(catalogs)
  return { tm: (key: string, params?: any) => translate("en", key, params), tmIn: (l: any, key: string, params?: any) => translate(l, key, params) }
})
vi.mock("../project-mode", () => ({ getProjectAgentMode: () => fixture.mode, setProjectAgentMode: vi.fn() }))

import { neutralizeEngineMentions, prepareMentionedPrompt, systemAgentMentions } from "../../mentions"
import { archiveAgent, getAgent } from "../store"

beforeEach(() => {
  const made = createAgentsDb()
  fixture.db = made.db
  fixture.sqlite = made.sqlite
  fixture.mode = "auto"
  made.sqlite.exec(`INSERT INTO projects(id,name,path) VALUES('p','P','/tmp/p'),('home','Agents','/tmp/agents-home');
    INSERT INTO chats(id,project_id,kind) VALUES('main','p','project'),('hub','home','hub'),('task','p','workspace'),('agentchat','home','agent')`)
})

describe("parsing", () => {
  it("finds system agent mentions in order without repeats and ignores other tokens", () => {
    expect(systemAgentMentions("a @[sysagent:architect] b @[sysagent:tester] c @[sysagent:architect] @[agent:explore] @[sysagent:Bad Slug]")).toEqual(["architect", "tester"])
    expect(systemAgentMentions("no mentions")).toEqual([])
  })
})

describe("selected text", () => {
  it("is decoded into a quoted block for every engine, a bracketed path included", () => {
    const encode = (text: string) => Buffer.from(text).toString("base64")
    const prompt = `@[quote:привет:${encode("привет\nмир @[skill:x]")}] @[diff:app/[id]/page.tsx:3:const a:${encode("const a = 1")}] fix this`
    for (const adapterId of ["claude", "openai-compatible"]) {
      const text = prepareMentionedPrompt(prompt, { adapterId, chatId: "task", chatKind: "workspace" })
      expect(text).toContain("> привет\n> мир @[skill:x]")
      expect(text).toContain("Selected in the diff of app/[id]/page.tsx, line 3]\n> const a = 1")
      expect(text.endsWith("fix this")).toBe(true)
    }
  })
})

describe("engines other than Claude no longer see raw tokens", () => {
  it("turns skill, agent, tool, file and folder tokens into text and hints", () => {
    const text = neutralizeEngineMentions("Check @[file:local:src/a.ts] and @[folder:external:/tmp/x] @[skill:unslop] @[agent:explore] @[tool:blender] go")
    expect(text).not.toContain("@[")
    expect(text).toContain("src/a.ts")
    expect(text).toContain("/tmp/x")
    expect(text).toContain("Use the skill: unslop.")
    expect(text).toContain("subagent type explore")
    expect(text).toContain("blender MCP server")
  })

  it("prepareMentionedPrompt cleans them for acp and leaves them to Claude", () => {
    const prompt = "Look at @[file:local:a.ts] with @[skill:unslop]"
    expect(prepareMentionedPrompt(prompt, { adapterId: "acp", chatId: "main", chatKind: "project" })).not.toContain("@[")
    expect(prepareMentionedPrompt(prompt, { adapterId: "claude", chatId: "main", chatKind: "project" })).toBe(prompt)
    expect(prepareMentionedPrompt("plain text", { adapterId: "acp", chatId: "main", chatKind: "project" })).toBe("plain text")
  })
})

describe("system agent mentions", () => {
  const ask = (chatId: string, chatKind: string, adapterId = "acp", prompt = "Please @[sysagent:architect] plan the migration") =>
    prepareMentionedPrompt(prompt, { adapterId, chatId, chatKind })

  it("in a project chat becomes @Name plus a directive to delegate to that agent, for Claude and others alike", () => {
    for (const adapterId of ["claude", "acp"]) {
      const text = ask("main", "project", adapterId)
      expect(text).not.toContain("@[")
      expect(text).toContain("Please @Architect plan the migration")
      expect(text).toContain("use the system agent(s) Architect (architect)")
      expect(text).toContain("project_tasks create")
    }
  })

  it("in the Home chat the directive names project_manager", () => {
    expect(ask("hub", "hub")).toContain("project_manager")
  })

  it("in a project that has agents off the directive says so instead of delegating", () => {
    fixture.mode = "off"
    const text = ask("main", "project")
    expect(text).toContain("switched off")
    expect(text).not.toContain("Delegate the relevant work")
  })

  it("in a task chat or an agent's own chat there is no delegation directive", () => {
    for (const [chatId, kind] of [["task", "workspace"], ["agentchat", "agent"]]) {
      const text = ask(chatId!, kind!)
      expect(text).toContain("@Architect")
      expect(text).not.toContain("project_tasks")
      expect(text).not.toContain("project_manager")
    }
  })

  it("a removed or unknown agent is just its handle, with no directive", () => {
    archiveAgent(getAgent("architect")!.id)
    const text = ask("main", "project")
    expect(text).toBe("Please @architect plan the migration")
    expect(ask("main", "project", "acp", "x @[sysagent:nobody]")).toBe("x @nobody")
  })

  it("several agents are named together", () => {
    const text = ask("main", "project", "acp", "@[sysagent:architect] then @[sysagent:tester]")
    expect(text).toContain("Architect (architect), Tester (tester)")
  })
})
