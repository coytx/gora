import { readFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
// @ts-expect-error Node 24 SQLite fixture
import { DatabaseSync } from "node:sqlite"
import { drizzle } from "drizzle-orm/better-sqlite3"
import * as schema from "../../db/schema"

const fixture = vi.hoisted(() => ({ db: null as any }))
vi.mock("../../db", async () => ({ ...(await import("../../db/schema")), getDatabase: () => fixture.db }))

import { installRuntime } from "../../../runtime"
import { createTestRuntime } from "../../../runtime/testing"
import * as registry from "../registry"
import { serverSecretStore } from "../secrets"
import { SERVER_REFUSALS, SERVERS_CHANGED_CHANNEL } from "../types"
import { getAppRouteManifest } from "../../trpc/route-manifest"

const SECRET = "-----BEGIN OPENSSH PRIVATE KEY-----\nTOPSECRETKEYMATERIAL\n-----END OPENSSH PRIVATE KEY-----"
const published: Array<{ channel: string; payload: any }> = []
let sqlite: DatabaseSync

beforeEach(() => {
  published.length = 0
  const rt = createTestRuntime()
  rt.events.subscribe(e => published.push({ channel: e.channel, payload: e.payload }))
  installRuntime(rt)
  sqlite = new DatabaseSync(":memory:")
  sqlite.exec("PRAGMA foreign_keys = ON")
  sqlite.exec("CREATE TABLE projects(id text primary key, name text, path text)")
  sqlite.exec("INSERT INTO projects VALUES('p1','P1','/a'),('p2','P2','/b')")
  // The real migration, so schema and SQL cannot drift apart.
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
})
afterEach(() => sqlite.close())

const mk = (name: string, extra: object = {}) => registry.createServer({ name, host: "10.0.0.1", username: "gora-ops", ...extra })

describe("registry CRUD", () => {
  it("creates, lists, gets, updates, removes", () => {
    const a = mk("alpha")
    expect(a).toMatchObject({ name: "alpha", sshPort: 22, status: "unknown", hasPrivateKey: false })
    mk("beta")
    expect(registry.listServers().map(s => s.name)).toEqual(["alpha", "beta"])
    const u = registry.updateServer(a.id, { sshPort: 2222 })
    expect(u).toMatchObject({ sshPort: 2222 })
    registry.removeServer(a.id)
    expect(registry.getServer(a.id)).toBeNull()
    expect(published.map(p => p.channel)).toContain(SERVERS_CHANGED_CHANNEL)
  })

  it("rejects duplicate names and argv-unsafe hosts/users", () => {
    mk("alpha")
    expect(() => mk("alpha")).toThrow(/already exists/)
    expect(() => mk("x", { host: "-oProxyCommand=evil" })).toThrow(/Invalid host/)
    expect(() => mk("y", { username: "a b" })).toThrow(/Invalid username/)
  })

  it("resets status when connection details change and tracks status", () => {
    const a = mk("alpha")
    registry.setServerStatus(a.id, "reachable")
    expect(registry.requireServer(a.id).status).toBe("reachable")
    expect(registry.updateServer(a.id, { host: "10.0.0.2" }).status).toBe("unknown")
  })

  it("validates jump host chains", () => {
    const a = mk("a"); const b = mk("b", { viaServerId: a.id })
    expect(() => registry.updateServer(a.id, { viaServerId: b.id })).toThrow(/cycle/)
    expect(() => registry.updateServer(a.id, { viaServerId: a.id })).toThrow(/itself/)
    registry.removeServer(a.id)
    expect(registry.requireServer(b.id).viaServerId).toBeNull()
  })

  it("pins host keys", () => {
    const a = mk("a")
    const p = registry.pinHostKeys(a.id, ["h ssh-ed25519 AAAA"], ["SHA256:abc"])
    expect(p.hostKeys).toBe("h ssh-ed25519 AAAA")
    expect(p.hostKeyFingerprints).toEqual(["SHA256:abc"])
    expect(() => registry.pinHostKeys(a.id, [], [])).toThrow()
  })
})

describe("attach / detach / scope", () => {
  it("attaches idempotently, lists per project, cascades on remove", () => {
    const a = mk("alpha")
    registry.attachServer("p1", a.id); registry.attachServer("p1", a.id)
    expect(registry.attachedServers("p1").map(s => s.id)).toEqual([a.id])
    expect(registry.attachedServers("p2")).toEqual([])
    expect(registry.projectIdsForServer(a.id)).toEqual(["p1"])
    registry.detachServer("p1", a.id)
    expect(registry.attachedServers("p1")).toEqual([])
    registry.attachServer("p1", a.id)
    registry.removeServer(a.id)
    expect(sqlite.prepare("SELECT count(*) c FROM project_servers").get()).toEqual({ c: 0 })
    expect(() => registry.attachServer("nope", mk("z").id)).toThrow(/Project not found/)
  })

  it("resolveAttached returns the verbatim refusals", () => {
    const a = mk("alpha"); const b = mk("beta")
    expect(registry.resolveAttached(null, "alpha")).toEqual({ error: SERVER_REFUSALS.noProject })
    expect(registry.resolveAttached("p1", "alpha")).toEqual({ error: SERVER_REFUSALS.noneAttached })
    registry.attachServer("p1", a.id)
    expect(registry.resolveAttached("p1", "alpha")).toMatchObject({ server: { id: a.id } })
    expect(registry.resolveAttached("p1", a.id)).toMatchObject({ server: { name: "alpha" } })
    expect(registry.resolveAttached("p1", "beta")).toEqual({ error: SERVER_REFUSALS.unknown("beta") })
    expect(registry.resolveAttached("p1", "ghost")).toEqual({ error: SERVER_REFUSALS.unknown("ghost") })
    expect(b.id).toBeTruthy()
  })
})

describe("secrets", () => {
  it("round-trips through runtime.secrets and never appears in records", () => {
    const a = mk("alpha")
    const rec = registry.storePrivateKey(a.id, { privateKey: SECRET, publicKey: "ssh-ed25519 AAAA gora", keyFingerprint: "SHA256:x" })
    expect(rec.hasPrivateKey).toBe(true)
    expect(serverSecretStore.get(a.id, "ssh-private-key")).toEqual({ ok: true, value: SECRET })
    const stored = sqlite.prepare("SELECT backend FROM server_secrets").get()
    expect(stored).toEqual({ backend: "test-plaintext" })
    for (const out of [JSON.stringify(registry.listServers()), JSON.stringify(registry.getServer(a.id)), JSON.stringify(registry.attachedServers("p1"))])
      expect(out).not.toContain("TOPSECRETKEYMATERIAL")
    expect(JSON.stringify(published)).not.toContain("TOPSECRETKEYMATERIAL")
    registry.clearSecret(a.id, "ssh-private-key")
    expect(serverSecretStore.get(a.id, "ssh-private-key")).toEqual({ ok: false, reason: "missing" })
  })

  it("reports backend mismatch instead of crashing, and cascades on server removal", () => {
    const a = mk("alpha")
    registry.storePrivateKey(a.id, { privateKey: "pw", publicKey: "ssh-ed25519 AAAA pub", keyFingerprint: "SHA256:x" })
    sqlite.prepare("UPDATE server_secrets SET backend='electron-safe-storage'").run()
    expect(serverSecretStore.get(a.id, "ssh-private-key")).toEqual({ ok: false, reason: "backend-mismatch" })
    registry.removeServer(a.id)
    expect(sqlite.prepare("SELECT count(*) c FROM server_secrets").get()).toEqual({ c: 0 })
  })

  it("fingerprintOfPublicKey matches the OpenSSH SHA256 format", () => {
    const fp = registry.fingerprintOfPublicKey("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq0 comment")
    expect(fp).toMatch(/^SHA256:[A-Za-z0-9+/]+$/)
    expect(registry.fingerprintOfPublicKey("garbage")).toBeNull()
  })
})

describe("route manifest", () => {
  it("classifies every servers.* procedure as server", () => {
    const manifest = getAppRouteManifest()
    const paths = Object.keys(manifest).filter(p => p.startsWith("servers."))
    expect(paths.length).toBeGreaterThanOrEqual(13)
    for (const p of paths) expect(manifest[p]).toBe("server")
  })
})
