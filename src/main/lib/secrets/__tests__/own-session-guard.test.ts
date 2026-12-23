import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { denyReason, GUARD_PREFIX, type GuardContext } from "../guard"

let base = ""
let sessions = ""
let own = ""
let ctx: GuardContext
let mem = ""
let results = ""

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "gora-own-session-")))
  sessions = join(base, "profile", "claude-sessions")
  own = join(sessions, "sub-own")
  mem = join(own, "projects", "-srv-proj", "memory")
  results = join(own, "projects", "-srv-proj", "11111111-2222", "tool-results")
  mkdirSync(mem, { recursive: true })
  mkdirSync(results, { recursive: true })
  mkdirSync(join(sessions, "sub-other", "projects", "-srv-proj", "memory"), { recursive: true })
  mkdirSync(join(sessions, "sub-other", "projects", "-srv-proj", "s1", "tool-results"), { recursive: true })
  mkdirSync(join(base, "profile", "data"), { recursive: true })
  mkdirSync(join(base, "proj"), { recursive: true })
  writeFileSync(join(mem, "MEMORY.md"), "m")
  writeFileSync(join(results, "toolu_1.txt"), "r")
  writeFileSync(join(own, ".claude.json"), "{}")
  writeFileSync(join(sessions, "sub-other", "projects", "-srv-proj", "memory", "x.md"), "o")
  writeFileSync(join(base, "profile", "data", "agents.db"), "d")
  symlinkSync(join(base, "profile", "data", "agents.db"), join(mem, "evil.md"))
  ctx = { cwd: join(base, "proj"), protectedDirs: [join(base, "profile", "data"), sessions], secretNames: [], home: base, ownSessionDir: own }
})
afterAll(() => rmSync(base, { recursive: true, force: true }))

const tool = (name: string, input: unknown, c: GuardContext = ctx) => denyReason(name, input, c)

describe("guard: the session's own memory and tool results", () => {
  it("allows reading and writing own memory", () => {
    expect(tool("Read", { file_path: join(mem, "MEMORY.md") })).toBeNull()
    expect(tool("Write", { file_path: join(mem, "new.md") })).toBeNull()
    expect(tool("Edit", { file_path: join(mem, "MEMORY.md") })).toBeNull()
    expect(tool("Bash", { command: `cat ${join(mem, "MEMORY.md")}` })).toBeNull()
    expect(tool("Bash", { command: `echo hi > ${join(mem, "n.md")}` })).toBeNull()
  })
  it("allows reading own saved tool results but not writing them", () => {
    expect(tool("Read", { file_path: join(results, "toolu_1.txt") })).toBeNull()
    expect(tool("Bash", { command: `head -c 500 ${join(results, "toolu_1.txt")}` })).toBeNull()
    expect(tool("Grep", { pattern: "x", path: results })).toBeNull()
    expect(tool("Write", { file_path: join(results, "toolu_2.txt") })).toContain(GUARD_PREFIX)
  })
  it("allows the session's own plan files, before the plans folder exists too, and nothing else through them", () => {
    const plan = join(own, "plans", "toasty-watching-wand.md")
    for (const name of ["Write", "Read", "Edit"]) expect(tool(name, { file_path: plan })).toBeNull()
    expect(tool("Bash", { command: `cat ${plan}` })).toBeNull()
    expect(tool("Write", { file_path: join(own, "plans", "x.json") })).toContain(GUARD_PREFIX)
    expect(tool("Write", { file_path: join(own, "plans", "a", "x.md") })).toContain(GUARD_PREFIX)
    expect(tool("Read", { file_path: join(own, "plans", "..", ".claude.json") })).toContain(GUARD_PREFIX)
    expect(tool("Write", { file_path: join(sessions, "sub-other", "plans", "x.md") })).toContain(GUARD_PREFIX)
    expect(tool("Bash", { command: `cat ${plan} ${join(own, ".claude.json")}` })).toContain(GUARD_PREFIX)
  })
  it("keeps everything else in the session dir closed", () => {
    expect(tool("Read", { file_path: join(own, ".claude.json") })).toContain(GUARD_PREFIX)
    expect(tool("Write", { file_path: join(own, "settings.json") })).toContain(GUARD_PREFIX)
    expect(tool("Read", { file_path: join(own, "projects", "-srv-proj", "s.jsonl") })).toContain(GUARD_PREFIX)
    expect(tool("Bash", { command: `cat ${join(own, ".claude.json")}` })).toContain(GUARD_PREFIX)
  })
  it("denies other sessions, traversal and symlinks out of memory", () => {
    expect(tool("Read", { file_path: join(sessions, "sub-other", "projects", "-srv-proj", "memory", "x.md") })).toContain(GUARD_PREFIX)
    expect(tool("Read", { file_path: join(sessions, "sub-other", "projects", "-srv-proj", "s1", "tool-results", "a") })).toContain(GUARD_PREFIX)
    expect(tool("Read", { file_path: join(mem, "..", "..", "..", ".claude.json") })).toContain(GUARD_PREFIX)
    expect(tool("Read", { file_path: join(mem, "evil.md") })).toContain(GUARD_PREFIX)
    expect(tool("Bash", { command: `cat ${join(mem, "MEMORY.md")} ${join(base, "profile", "data", "agents.db")}` })).toContain(GUARD_PREFIX)
  })
  it("without the allowance (no session dir) memory stays closed", () => {
    const none = { ...ctx, ownSessionDir: undefined }
    expect(tool("Read", { file_path: join(mem, "MEMORY.md") }, none)).toContain(GUARD_PREFIX)
    expect(tool("Write", { file_path: join(mem, "new.md") }, none)).toContain(GUARD_PREFIX)
  })
})
