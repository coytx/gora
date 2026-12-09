import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { createWorkspaceTools, workspaceAccess, workspaceGuide } from "../../openai-compatible/workspace-tools"

const call = (tools: Record<string, any>, name: string, input: any) => tools[name].execute(input, { toolCallId: "t", messages: [] })

describe("the kit's file tools", () => {
  let root: string
  let outside: string
  let tools: Record<string, any>
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "gora-kit-fs-"))
    outside = mkdtempSync(join(tmpdir(), "gora-kit-out-"))
    mkdirSync(join(root, "src", "deep"), { recursive: true })
    writeFileSync(join(root, "src", "a.ts"), "export const alpha = 1\nexport function Beta() {\n  return alpha\n}\n")
    writeFileSync(join(root, "src", "deep", "b.ts"), "// beta\nconst Beta = 2\n")
    writeFileSync(join(root, "notes.md"), "# Notes\nbeta is here\n")
    writeFileSync(join(root, "bin.dat"), Buffer.from([1, 2, 0, 3, 98, 101, 116, 97]))
    writeFileSync(join(outside, "secret.txt"), "beta secret")
    symlinkSync(outside, join(root, "link"))
    mkdirSync(join(root, "node_modules", "pkg"), { recursive: true })
    writeFileSync(join(root, "node_modules", "pkg", "i.js"), "beta")
    tools = createWorkspaceTools({ cwd: root, access: "full", kit: true })
  })
  afterAll(() => { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }) })

  it("offers Claude's names: Grep, MultiEdit and TodoWrite beside the old five; plan mode gets no Bash", () => {
    // The network tools: WebFetch always (private addresses refused), WebSearch only with a configured SearXNG; a private project has none.
    expect(Object.keys(tools).sort()).toEqual(["Bash", "Edit", "Glob", "Grep", "MultiEdit", "Read", "TodoWrite", "WebFetch", "Write"])
    expect(Object.keys(createWorkspaceTools({ cwd: root, access: "full", kit: true, shellOwner: "chat", web: { searchUrl: "http://searxng:8080" } })).sort()).toEqual(["Bash", "BashOutput", "Edit", "Glob", "Grep", "KillShell", "MultiEdit", "Read", "TodoWrite", "WebFetch", "WebSearch", "Write"])
    expect(Object.keys(createWorkspaceTools({ cwd: root, access: "plan", kit: true })).sort()).toEqual(["Edit", "Glob", "Grep", "MultiEdit", "Read", "TodoWrite", "WebFetch", "Write"])
    expect(Object.keys(createWorkspaceTools({ cwd: root, access: "files", kit: true })).sort()).toEqual(["Edit", "Glob", "Grep", "MultiEdit", "Read", "TodoWrite", "Write"])
    expect(Object.keys(createWorkspaceTools({ cwd: root, access: "full" })).sort()).toEqual(["Bash", "Edit", "Glob", "Read", "Write"])
    const base = { cwd: root, mode: "plan" as const, noProject: false, privateProject: false }
    expect(workspaceAccess(base)).toBe("read")
    expect(workspaceAccess({ ...base, kit: true })).toBe("plan")
    expect(workspaceGuide("plan", root)).toMatch(/ExitPlanMode/)
  })

  it("Grep finds files, content lines with numbers and context, and counts", async () => {
    const files = await call(tools, "Grep", { pattern: "beta", "-i": true })
    expect(files.mode).toBe("files_with_matches")
    expect(files.filenames).toEqual(["notes.md", "src/a.ts", "src/deep/b.ts"])
    expect(files.numFiles).toBe(3)
    const content = await call(tools, "Grep", { pattern: "Beta", output_mode: "content", path: "src", "-C": 1 })
    expect(content.content).toContain("src/a.ts:2:export function Beta() {")
    expect(content.content).toContain("src/a.ts-3-  return alpha")
    const count = await call(tools, "Grep", { pattern: "Beta", output_mode: "count" })
    expect(count.content).toBe("src/a.ts:1\nsrc/deep/b.ts:1")
  })

  it("Grep filters by glob and type, skips node_modules and binary files, and reports a bad regex", async () => {
    expect((await call(tools, "Grep", { pattern: "beta", "-i": true, glob: "*.md" })).filenames).toEqual(["notes.md"])
    expect((await call(tools, "Grep", { pattern: "beta", "-i": true, type: "ts" })).filenames).toEqual(["src/a.ts", "src/deep/b.ts"])
    const all = await call(tools, "Grep", { pattern: "beta", "-i": true })
    expect(all.filenames.join()).not.toMatch(/node_modules|bin\.dat/)
    await expect(call(tools, "Grep", { pattern: "(" })).rejects.toThrow(/Invalid regular expression/)
    await expect(call(tools, "Grep", { pattern: "x", type: "cobolx" })).rejects.toThrow(/Unknown type/)
    expect((await call(tools, "Grep", { pattern: "nothing-like-this" })).filenames).toEqual([])
  })

  it("Grep keeps inside the folder, links included, and honours head_limit", async () => {
    await expect(call(tools, "Grep", { pattern: "beta", path: "link" })).rejects.toThrow(/outside the working folder/)
    await expect(call(tools, "Grep", { pattern: "beta", path: ".." })).rejects.toThrow(/outside the working folder/)
    const limited = await call(tools, "Grep", { pattern: "e", output_mode: "content", head_limit: 2 })
    expect(limited.content.split("\n")).toHaveLength(2)
    expect(limited.truncated).toBe(true)
  })

  it("Grep multiline spans lines", async () => {
    const hit = await call(tools, "Grep", { pattern: "alpha = 1\\nexport", multiline: true })
    expect(hit.filenames).toEqual(["src/a.ts"])
  })

  it("Edit and Write refuse an existing file that was not read, and one that changed after the read", async () => {
    const file = "src/a.ts"
    await expect(call(tools, "Edit", { file_path: file, old_string: "alpha = 1", new_string: "alpha = 5" })).rejects.toThrow(/Read it first/)
    await expect(call(tools, "Write", { file_path: file, content: "x" })).rejects.toThrow(/Read it first/)
    await call(tools, "Read", { file_path: file })
    const edited = await call(tools, "Edit", { file_path: file, old_string: "alpha = 1", new_string: "alpha = 5" })
    expect(edited.ok).toBe(true)
    expect(edited.structuredPatch[0].lines).toContain("+export const alpha = 5")
    // Our own write is remembered: a second edit needs no new Read.
    await call(tools, "Edit", { file_path: file, old_string: "alpha = 5", new_string: "alpha = 6" })
    // Somebody else writes: the next edit is refused until it is read again.
    writeFileSync(join(root, file), "export const alpha = 7\n")
    const later = new Date(Date.now() + 5000)
    utimesSync(join(root, file), later, later)
    await expect(call(tools, "Edit", { file_path: file, old_string: "alpha = 7", new_string: "alpha = 8" })).rejects.toThrow(/changed after you read it/)
    await call(tools, "Read", { file_path: file })
    await call(tools, "Edit", { file_path: file, old_string: "alpha = 7", new_string: "alpha = 8" })
    expect(readFileSync(join(root, file), "utf8")).toBe("export const alpha = 8\n")
  })

  it("Write creates a new file with no read, and reports create vs update", async () => {
    const created = await call(tools, "Write", { file_path: "new/dir/f.txt", content: "hello\n" })
    expect(created.type).toBe("create")
    expect(readFileSync(join(root, "new/dir/f.txt"), "utf8")).toBe("hello\n")
    const updated = await call(tools, "Write", { file_path: "new/dir/f.txt", content: "hello\nworld\n" })
    expect(updated.type).toBe("update")
    await expect(call(tools, "Write", { file_path: "../escape.txt", content: "x" })).rejects.toThrow(/outside the working folder/)
  })

  it("Edit tolerates whitespace slips and says which rung matched", async () => {
    writeFileSync(join(root, "ws.ts"), "function f() {\n    return 1\n}\n")
    await call(tools, "Read", { file_path: "ws.ts" })
    const out = await call(tools, "Edit", { file_path: "ws.ts", old_string: "function f() {\nreturn 1\n}", new_string: "function f() {\nreturn 2\n}" })
    expect(out.matched).toBe("line-trimmed")
    expect(readFileSync(join(root, "ws.ts"), "utf8")).toBe("function f() {\n    return 2\n}\n")
  })

  it("MultiEdit applies every edit in order, or none", async () => {
    writeFileSync(join(root, "m.txt"), "one\ntwo\nthree\n")
    await call(tools, "Read", { file_path: "m.txt" })
    const ok = await call(tools, "MultiEdit", { file_path: "m.txt", edits: [{ old_string: "one", new_string: "1" }, { old_string: "1\ntwo", new_string: "1\n2" }] })
    expect(ok.edits).toBe(2)
    expect(readFileSync(join(root, "m.txt"), "utf8")).toBe("1\n2\nthree\n")
    await expect(call(tools, "MultiEdit", { file_path: "m.txt", edits: [{ old_string: "three", new_string: "3" }, { old_string: "missing", new_string: "x" }] })).rejects.toThrow(/Edit 2 of 2 failed[\s\S]*No change was made/)
    expect(readFileSync(join(root, "m.txt"), "utf8")).toBe("1\n2\nthree\n")
  })

  it("TodoWrite accepts the list Claude's does", async () => {
    const result = await call(tools, "TodoWrite", { todos: [{ content: "Do a", status: "completed", activeForm: "Doing a" }, { content: "Do b", status: "in_progress" }] })
    expect(result).toMatch(/1 of 2 done/)
    expect(tools.TodoWrite.inputSchema.safeParse({ todos: [{ content: "x", status: "weird" }] }).success).toBe(false)
  })

  it("Grep never reads .env files, with or without a path or a glob, and honours the read filter", async () => {
    writeFileSync(join(root, ".env"), "API_KEY=sk-live-abc\n")
    mkdirSync(join(root, "app"), { recursive: true })
    writeFileSync(join(root, "app", ".env.local"), "TOKEN=sk-live-def\n")
    writeFileSync(join(root, "app", "ok.txt"), "TOKEN=public\n")
    const hit = await call(tools, "Grep", { pattern: "=", output_mode: "content" })
    expect(hit.content).not.toMatch(/sk-live/)
    expect(hit.filenames).not.toContain(".env")
    expect(hit.filenames).toContain("app/ok.txt")
    expect((await call(tools, "Grep", { pattern: "=", path: ".env" })).filenames).toEqual([])
    const filtered = createWorkspaceTools({ cwd: root, access: "full", kit: true, readFilter: () => (file) => !file.includes(`${"app"}`) })
    expect((await call(filtered, "Grep", { pattern: "=", output_mode: "files_with_matches" })).filenames).not.toContain("app/ok.txt")
  })

  it("Grep multiline on a large file is fast, and a backtracking pattern is stopped", async () => {
    writeFileSync(join(root, "big.txt"), "e line\n".repeat(150_000))
    const started = Date.now()
    const result = await call(tools, "Grep", { pattern: "e", multiline: true, glob: "big.txt", output_mode: "count" })
    expect(result.filenames).toEqual(["big.txt"])
    expect(Date.now() - started).toBeLessThan(5000)
    writeFileSync(join(root, "bad.txt"), `${"a".repeat(40)}b\n`)
    await expect(call(tools, "Grep", { pattern: "(a+)+$", glob: "bad.txt" })).rejects.toThrow(/too long|backtrack/)
  })
})
