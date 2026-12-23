import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readFileSync } from "node:fs"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
// @ts-expect-error Node 24 SQLite fixture
import { DatabaseSync } from "node:sqlite"
import { drizzle } from "drizzle-orm/better-sqlite3"
import * as schema from "../../db/schema"

const fixture = vi.hoisted(() => ({ db: null as any, role: "orchestrator" as string | null, roots: [] as string[] }))
vi.mock("../../db", async () => ({ ...(await import("../../db/schema")), getDatabase: () => fixture.db }))
vi.mock("../../project-orchestrator/tools", () => ({
  chatRoots: () => fixture.roots,
  getProjectToolRole: () => fixture.role,
  safely: async (run: () => Promise<Record<string, unknown>>) => {
    try { return await run() } catch (e) { return { ok: false, error: e instanceof Error ? e.message : String(e) } }
  },
  toMcpContent: (r: Record<string, unknown>) => ({ content: [{ type: "text", text: JSON.stringify(r) }], ...(r.ok === false ? { isError: true } : {}) }),
}))

import { installRuntime } from "../../../runtime"
import { createTestRuntime } from "../../../runtime/testing"
import { createServerAcpTools, createServerMcpTools, runServerTool } from "../agent-tools"
import { registerServersBackend } from "../index"
import * as registry from "../registry"
import { SERVER_REFUSALS, type ServersBackend } from "../types"

const SECRET = "TOPSECRETKEYMATERIAL"
let sqlite: DatabaseSync
let exec: ReturnType<typeof vi.fn>
let pool: any
let backend: ServersBackend
let local: string

beforeEach(() => {
  installRuntime(createTestRuntime())
  fixture.role = "orchestrator"
  local = realpathSync(mkdtempSync(join(tmpdir(), "gora-srv-")))
  fixture.roots = [local]
  sqlite = new DatabaseSync(":memory:")
  sqlite.exec("PRAGMA foreign_keys = ON")
  sqlite.exec("CREATE TABLE projects(id text primary key, name text, path text)")
  sqlite.exec("CREATE TABLE chats(id text primary key, project_id text)")
  sqlite.exec("INSERT INTO projects VALUES('p1','P1','/a'),('p2','P2','/b'),('p3','P3','/c')")
  sqlite.exec("INSERT INTO chats VALUES('c1','p1'),('c2','p2'),('c3','p3')")
  sqlite.exec(readFileSync(join(__dirname, "../../../../../drizzle/0045_connected_servers.sql"), "utf8").replaceAll("--> statement-breakpoint", ""))
  const adapter = {
    prepare: (query: string) => {
      const st = sqlite.prepare(query)
      return {
        run: (...a: any[]) => st.run(...a), get: (...a: any[]) => st.get(...a), all: (...a: any[]) => st.all(...a),
        raw: () => ({
          get: (...a: any[]) => { st.setReturnArrays(true); return st.get(...a) },
          all: (...a: any[]) => { st.setReturnArrays(true); return st.all(...a) },
        }),
      }
    },
    transaction: (cb: (...a: unknown[]) => unknown) => {
      const run = (...a: unknown[]) => { sqlite.exec("BEGIN"); try { const r = cb(...a); sqlite.exec("COMMIT"); return r } catch (e) { sqlite.exec("ROLLBACK"); throw e } }
      return { deferred: run, immediate: run, exclusive: run }
    },
  }
  fixture.db = drizzle(adapter as any, { schema })
  exec = vi.fn(async () => ({ exitCode: 0, signal: null, stdout: "hi\n", stderr: "", stdoutTruncated: false, stderrTruncated: false, timedOut: false, durationMs: 5 }))
  pool = {
    exec, status: vi.fn(() => "unknown"),
    readFile: vi.fn(async () => Buffer.from("abc")), writeFile: vi.fn(async () => {}),
    upload: vi.fn(async () => {}), download: vi.fn(async () => {}),
  }
  backend = { pool } as any
  registerServersBackend(backend)
})
afterEach(() => { registerServersBackend(null); sqlite.close() })

const mk = (name: string, extra: object = {}) =>
  registry.createServer({ name, host: "10.0.0.1", username: "gora-ops", ...extra })
const attach = (projectId: string, id: string) => registry.attachServer(projectId, id)

describe("server tool scope and refusals", () => {
  it("no project", async () => {
    expect(await runServerTool({ action: "list" }, { chatId: "ghost" })).toEqual({ ok: false, error: SERVER_REFUSALS.noProject })
  })
  it("none attached", async () => {
    expect(await runServerTool({ action: "list" }, { chatId: "c1" })).toEqual({ ok: false, error: SERVER_REFUSALS.noneAttached })
  })
  it("list shows only attached servers, no key material", async () => {
    const a = mk("alpha"); const b = mk("beta")
    registry.storePrivateKey(a.id, { privateKey: SECRET, publicKey: "ssh-ed25519 AAAA pub", keyFingerprint: "SHA256:x" })
    attach("p1", a.id); attach("p2", b.id)
    const res: any = await runServerTool({ action: "list" }, { chatId: "c1" })
    expect(res.ok).toBe(true)
    expect(res.servers.map((s: any) => s.name)).toEqual(["alpha"])
    expect(Object.keys(res.servers[0]).sort()).toEqual(["host", "id", "name", "status", "user", "viaServer"])
    const text = JSON.stringify(res)
    expect(text).not.toContain(SECRET)
    expect(text).not.toContain("ssh-ed25519")
  })
  it("a server of another project answers exactly like an unknown one", async () => {
    const a = mk("alpha"); mk("beta")
    attach("p1", a.id)
    expect(await runServerTool({ action: "exec", server: "nope", command: "ls" }, { chatId: "c1" }))
      .toEqual({ ok: false, error: SERVER_REFUSALS.unknown("nope") })
    expect(await runServerTool({ action: "exec", server: "beta", command: "ls" }, { chatId: "c1" }))
      .toEqual({ ok: false, error: SERVER_REFUSALS.unknown("beta") })
    expect(exec).not.toHaveBeenCalled()
  })
  it("not reachable (verbatim)", async () => {
    const a = mk("alpha")
    attach("p1", a.id)
    registry.setServerStatus(a.id, "auth-failed", "Permission denied")
    const res = await runServerTool({ action: "exec", server: "alpha", command: "ls" }, { chatId: "c1" })
    expect(res).toEqual({ ok: false, error: `Server "alpha" is auth-failed: Permission denied. The owner can test and fix it in Settings → Серверы.` })
  })
  it("verbatim constants", () => {
    expect(SERVER_REFUSALS.noProject).toBe("This chat has no project; server tools are unavailable.")
  })
})

describe("server tool actions", () => {
  beforeEach(() => { attach("p1", mk("alpha").id) })
  it("exec maps result and request", async () => {
    const res: any = await runServerTool({ action: "exec", server: "alpha", command: "echo hi", cwd: "/srv", timeoutSec: 5 }, { chatId: "c1" })
    expect(res).toMatchObject({ ok: true, exitCode: 0, stdout: "hi\n" })
    expect(exec.mock.calls[0][0]).toMatchObject({ command: "echo hi", cwd: "/srv", timeoutMs: 5000 })
    exec.mockResolvedValueOnce({ exitCode: 2, signal: null, stdout: "", stderr: "x", stdoutTruncated: false, stderrTruncated: false, timedOut: false, durationMs: 1 })
    expect(((await runServerTool({ action: "exec", server: "alpha", command: "false" }, { chatId: "c1" })) as any).ok).toBe(false)
  })
  it("read/write file", async () => {
    expect(await runServerTool({ action: "read_file", server: "alpha", path: "/etc/x", encoding: "base64" }, { chatId: "c1" }))
      .toEqual({ ok: true, content: Buffer.from("abc").toString("base64"), encoding: "base64", bytes: 3, truncated: false })
    expect(await runServerTool({ action: "write_file", server: "alpha", path: "/tmp/x", content: "hello" }, { chatId: "c1" })).toEqual({ ok: true, bytes: 5 })
    expect(pool.writeFile.mock.calls[0][3]).toMatchObject({ mode: "0644", mkdirp: true })
  })
  it("logs quotes and picks the source", async () => {
    await runServerTool({ action: "logs", server: "alpha", unit: "nginx.service", lines: 10, since: "-1h" }, { chatId: "c1" })
    expect(exec.mock.calls[0][0].command).toBe("journalctl -u 'nginx.service' -n 10 --no-pager --since '-1h'")
    await runServerTool({ action: "logs", server: "alpha", path: "/var/log/a b" }, { chatId: "c1" })
    expect(exec.mock.calls[1][0].command).toBe("tail -n 200 -- '/var/log/a b'")
  })
  it("upload/download are confined to project roots", async () => {
    mkdirSync(join(local, "out"))
    writeFileSync(join(local, "f.txt"), "x")
    const ok = await runServerTool({ action: "upload", server: "alpha", localPath: join(local, "f.txt"), remotePath: "/tmp/f" }, { chatId: "c1" })
    expect(ok).toMatchObject({ ok: true, remotePath: "/tmp/f" })
    const dl = await runServerTool({ action: "download", server: "alpha", remotePath: "/tmp/f", localPath: join(local, "out", "new.txt") }, { chatId: "c1" })
    expect(dl).toMatchObject({ ok: true })
    for (const bad of ["/etc/passwd", join(local, "..", "evil"), "relative.txt"]) {
      const r: any = await runServerTool({ action: "upload", server: "alpha", localPath: bad, remotePath: "/tmp/x" }, { chatId: "c1" })
      expect(r.ok).toBe(false)
    }
    const r2: any = await runServerTool({ action: "download", server: "alpha", remotePath: "/tmp/x", localPath: "/tmp/outside-gora.txt" }, { chatId: "c1" })
    expect(r2.ok).toBe(false)
    expect(pool.upload).toHaveBeenCalledTimes(1)
    expect(pool.download).toHaveBeenCalledTimes(1)
  })
  it("pool errors surface as refusals without leaking", async () => {
    pool.exec.mockRejectedValueOnce(new Error("ssh could not be started: ENOENT"))
    const out = await createServerAcpTools({ chatId: "c1" }).server.execute({ action: "exec", server: "alpha", command: "ls" })
    expect(out.isError).toBe(true)
    expect(out.content[0].text).not.toContain(SECRET)
  })
})

describe("tool wiring", () => {
  it("exposes only the server tool, whatever the chat role", () => {
    const names = (role: string | null) => { fixture.role = role; return createServerMcpTools((n) => ({ name: n }), { chatId: "c1" }).map((t) => t.name) }
    expect(names("orchestrator")).toEqual(["server"])
    expect(names("task")).toEqual(["server"])
    expect(Object.keys(createServerAcpTools({ chatId: "c1" }))).toEqual(["server"])
  })
})
