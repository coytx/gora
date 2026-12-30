/**
 * Gora's MCP policy: scope (global / selected projects), auth (shared /
 * per-project, a missing project credential), the Codex overrides and the
 * stores. Engines get exactly what the policy allows; nothing else changes.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { MCP_GLOBAL_ORIGIN, mcpPolicyKey, type McpServerPolicy } from "../../../../shared/mcp-policy"
import { applyCodexMcpPolicy, mergeCodexConfigEnv } from "../codex"
import { redactMcpConfigForUi } from "../definitions"
import { applyProjectCredential, decideMcpServer, type McpCredentialFile, type McpPolicyFile } from "../policy"
import { importedMcpServers, selectMcpServersForRun } from "../select"
import { McpCredentialStore, McpPolicyStore } from "../store"

const rt = "/work/orders"
const helpdesk = "/work/Helpdesk"
const contour = "/work/contour"

const policies = (entries: Record<string, McpServerPolicy>): McpPolicyFile => ({ version: 1, servers: entries })
const key = (engine: "claude" | "codex", origin: string, name: string) => mcpPolicyKey({ engine, origin, name })
const http = (name: string, extra: Record<string, unknown> = {}) => ({ type: "http", url: `https://${name}.invalid/mcp`, ...extra })

describe("scope", () => {
  const candidates = [
    { name: "everywhere", origin: MCP_GLOBAL_ORIGIN, config: http("everywhere") },
    { name: "only-orders", origin: MCP_GLOBAL_ORIGIN, config: http("only-orders") },
    { name: "orders-own", origin: rt, config: http("orders-own") },
  ]
  const file = policies({ [key("claude", MCP_GLOBAL_ORIGIN, "only-orders")]: { scope: "projects", projects: [rt], auth: "shared" } })
  const names = (projectPath: string | null, list = candidates) =>
    Object.keys(selectMcpServersForRun({ engine: "claude", projectPath, candidates: list, policies: file, credentials: null }).servers).sort()

  it("a global server runs in every project and without one", () => {
    expect(names(rt)).toContain("everywhere")
    expect(names(helpdesk)).toContain("everywhere")
    expect(names(null)).toEqual(["everywhere"])
  })

  it("a server restricted to selected projects runs in a selected one only", () => {
    expect(names(rt)).toEqual(["everywhere", "only-orders", "orders-own"])
    expect(names(helpdesk)).toEqual(["everywhere"])
  })

  it("without a stored policy a project's own server keeps its project (today's scope)", () => {
    const own = [{ name: "helpdesk-own", origin: helpdesk, config: http("helpdesk-own") }]
    expect(names(helpdesk, own)).toEqual(["helpdesk-own"])
    expect(names(rt, own)).toEqual([])
  })

  it("an out-of-scope server does not hide a lower-priority one of the same name", () => {
    const list = [
      { name: "memory", origin: MCP_GLOBAL_ORIGIN, config: http("global-memory") },
      { name: "memory", origin: contour, config: http("contour-memory") },
    ]
    const selection = selectMcpServersForRun({ engine: "claude", projectPath: rt, candidates: list, policies: null, credentials: null })
    expect(selection.servers.memory).toEqual(http("global-memory"))
  })

  it("another project's server is imported only where its policy opens it", () => {
    const file = policies({
      [key("claude", contour, "initin")]: { scope: "global", projects: [], auth: "shared" },
      [key("claude", rt, "acme")]: { scope: "projects", projects: [rt, helpdesk], auth: "shared" },
      [key("codex", rt, "codex-only")]: { scope: "global", projects: [], auth: "shared" },
    })
    expect(importedMcpServers(file, "claude", helpdesk).map((ref) => ref.name).sort()).toEqual(["acme", "initin"])
    expect(importedMcpServers(file, "claude", contour)).toEqual([])
    expect(importedMcpServers(file, "claude", rt).map((ref) => ref.name)).toEqual(["initin"])
    expect(importedMcpServers(file, "codex", helpdesk).map((ref) => ref.name)).toEqual(["codex-only"])
  })
})

describe("auth", () => {
  const ref = { engine: "claude" as const, origin: MCP_GLOBAL_ORIGIN, name: "linear" }
  const shared = http("linear", { headers: { Authorization: "Bearer shared-token", "X-Team": "core" }, _oauth: { accessToken: "shared-token" } })
  const perProject = policies({ [mcpPolicyKey(ref)]: { scope: "global", projects: [], auth: "per-project" } })
  const credentials: McpCredentialFile = {
    version: 1,
    servers: { [mcpPolicyKey(ref)]: { [rt]: { oauth: { accessToken: "orders-token" }, updatedAt: 1 } } },
  }

  it("shared auth keeps the engine config as it is (today's behaviour)", () => {
    const decision = decideMcpServer({ ref, config: shared, projectPath: helpdesk, policies: null, credentials })
    expect(decision).toMatchObject({ include: true, config: shared })
  })

  it("per-project auth uses the project's own token and never the shared one", () => {
    const decision = decideMcpServer({ ref, config: shared, projectPath: rt, policies: perProject, credentials })
    expect(decision.include).toBe(true)
    if (!decision.include) return
    expect((decision.config as Record<string, unknown>).headers).toEqual({ Authorization: "Bearer orders-token", "X-Team": "core" })
    expect(decision.config).not.toHaveProperty("_oauth")
  })

  it("a project without its own credential does not get the server", () => {
    expect(decideMcpServer({ ref, config: shared, projectPath: helpdesk, policies: perProject, credentials })).toEqual({ include: false, reason: "no-credential" })
    expect(decideMcpServer({ ref, config: shared, projectPath: null, policies: perProject, credentials })).toEqual({ include: false, reason: "no-credential" })
  })

  it("a server switched off in settings does not run anywhere", () => {
    expect(decideMcpServer({ ref, config: { ...shared, disabled: true }, projectPath: rt, policies: null, credentials })).toEqual({ include: false, reason: "off" })
    expect(decideMcpServer({ ref, config: { ...shared, disabled: false }, projectPath: rt, policies: null, credentials })).toMatchObject({ include: true })
  })

  it("env keys of a stdio server are replaced per project", () => {
    const config = { command: "node", args: ["s.mjs"], env: { API_KEY: "shared", LOG: "1" } }
    expect(applyProjectCredential(config, { env: { API_KEY: "orders-key" }, updatedAt: 1 })).toEqual({ command: "node", args: ["s.mjs"], env: { API_KEY: "orders-key", LOG: "1" } })
  })
})

describe("Codex", () => {
  type Server = { name: string; type: "http"; url: string; headers: Array<{ name: string; value: string }> }
  const server = (name: string, headers: Server["headers"] = []): Server => ({ name, type: "http", url: `https://${name}.invalid`, headers })
  const entry = (name: string) => ({ name, enabled: true, transport: { type: "streamable_http" } })

  it("keeps an out-of-scope native server out with an override, not by editing config.toml", () => {
    const file = policies({ [key("codex", MCP_GLOBAL_ORIGIN, "github")]: { scope: "projects", projects: [rt], auth: "shared" } })
    const run = (projectPath: string) => applyCodexMcpPolicy({
      projectPath, sessionServers: [server("github"), server("docs")], nativeEntries: [entry("github"), entry("docs")],
      globalNames: new Set(["github", "docs"]), imported: [], policies: file, credentials: null,
    })
    expect(run(rt)).toMatchObject({ configOverrides: {}, sessionServers: [{ name: "github" }, { name: "docs" }] })
    expect(run(helpdesk)).toMatchObject({ configOverrides: { "mcp_servers.github.enabled": false }, sessionServers: [{ name: "docs" }] })
  })

  it("a project's own native server is keyed by its project, a user-level one globally", () => {
    const file = policies({ [key("codex", rt, "local")]: { scope: "projects", projects: [helpdesk], auth: "shared" } })
    const run = (globalNames: Set<string>) => applyCodexMcpPolicy({
      projectPath: rt, sessionServers: [server("local")], nativeEntries: [entry("local")], globalNames, imported: [], policies: file, credentials: null,
    }).configOverrides
    // Defined by orders's own .codex/config.toml: the stored policy (not rt) applies.
    expect(run(new Set())).toEqual({ "mcp_servers.local.enabled": false })
    // Defined in ~/.codex/config.toml: another server, default scope everywhere.
    expect(run(new Set(["local"]))).toEqual({})
  })

  it("per-project credentials become header overrides; a missing one disables the server", () => {
    const ref = { engine: "codex" as const, origin: MCP_GLOBAL_ORIGIN, name: "linear" }
    const file = policies({ [mcpPolicyKey(ref)]: { scope: "global", projects: [], auth: "per-project" } })
    const credentials: McpCredentialFile = { version: 1, servers: { [mcpPolicyKey(ref)]: { [rt]: { headers: { "X-Api-Key": "orders-key" }, oauth: { accessToken: "orders-token" }, updatedAt: 1 } } } }
    const run = (projectPath: string) => applyCodexMcpPolicy({
      projectPath, sessionServers: [server("linear", [{ name: "Authorization", value: "Bearer shared" }])], nativeEntries: [entry("linear")],
      globalNames: new Set(["linear"]), imported: [], policies: file, credentials,
    })
    expect(run(rt).configOverrides).toEqual({
      "mcp_servers.linear.http_headers.X-Api-Key": "orders-key",
      "mcp_servers.linear.http_headers.Authorization": "Bearer orders-token",
    })
    expect(run(rt).sessionServers[0].headers).toEqual([{ name: "X-Api-Key", value: "orders-key" }, { name: "Authorization", value: "Bearer orders-token" }])
    expect(run(helpdesk)).toMatchObject({ configOverrides: { "mcp_servers.linear.enabled": false }, sessionServers: [], skipped: ["linear"] })
  })

  it("adds another project's server opened here, unless this project defines the name", () => {
    const file = policies({ [key("codex", contour, "initin")]: { scope: "global", projects: [], auth: "shared" } })
    const run = (native: string[]) => applyCodexMcpPolicy({
      projectPath: helpdesk, sessionServers: native.map((name) => server(name)), nativeEntries: native.map(entry), globalNames: new Set(native),
      imported: [{ origin: contour, server: server("initin") }], policies: file, credentials: null,
    }).sessionServers.map((item) => item.name)
    expect(run([])).toEqual(["initin"])
    expect(run(["initin"])).toEqual(["initin"])
  })

  it("merges overrides into an existing CODEX_CONFIG without dropping its keys", () => {
    expect(JSON.parse(mergeCodexConfigEnv(JSON.stringify({ model: "o3", hooks: { a: 1 } }), { "mcp_servers.x.enabled": false })!))
      .toEqual({ model: "o3", hooks: { a: 1 }, "mcp_servers.x.enabled": false })
    expect(mergeCodexConfigEnv("{\"model\":\"o3\"}", {})).toBe("{\"model\":\"o3\"}")
    expect(mergeCodexConfigEnv(undefined, {})).toBeUndefined()
  })
})

describe("stores", () => {
  const dir = mkdtempSync(join(tmpdir(), "gora-mcp-policy-"))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  const fakeSafeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(`enc:${Buffer.from(value).toString("base64")}`),
    decryptString: (value: Buffer) => Buffer.from(value.toString().slice(4), "base64").toString(),
  }

  it("a policy update keeps every other server's entry and unknown files stay untouched", async () => {
    const path = join(dir, "mcp-policy.json")
    writeFileSync(path, JSON.stringify({ version: 1, servers: { "claude::__global__::other": { scope: "projects", projects: [rt], auth: "per-project" } } }))
    const store = new McpPolicyStore(path)
    await store.update((file) => { file.servers["claude::__global__::linear"] = { scope: "global", projects: [], auth: "shared" } })
    expect(JSON.parse(readFileSync(path, "utf-8")).servers).toEqual({
      "claude::__global__::other": { scope: "projects", projects: [rt], auth: "per-project" },
      "claude::__global__::linear": { scope: "global", projects: [], auth: "shared" },
    })
  })

  it("project credentials are encrypted at rest, per project, and cleared one project at a time", async () => {
    const path = join(dir, "mcp-credentials.bin")
    const store = new McpCredentialStore({ filePath: path, safeStorage: fakeSafeStorage })
    await store.set("claude::__global__::linear", rt, { headers: { "X-Api-Key": "orders-secret-value" } })
    await store.set("claude::__global__::linear", helpdesk, { oauth: { accessToken: "helpdesk-token" } })
    expect(readFileSync(path, "utf-8")).not.toContain("orders-secret-value")
    expect((await store.get("claude::__global__::linear", rt))?.headers).toEqual({ "X-Api-Key": "orders-secret-value" })
    await store.clear("claude::__global__::linear", rt)
    expect(await store.get("claude::__global__::linear", rt)).toBeUndefined()
    expect((await store.get("claude::__global__::linear", helpdesk))?.oauth?.accessToken).toBe("helpdesk-token")
  })
})

describe("settings screen", () => {
  it("never receives tokens or header / env values", () => {
    const redacted = redactMcpConfigForUi({ url: "https://x.invalid", headers: { Authorization: "Bearer 0123456789abcdef-secret" }, env: { KEY: "v" }, _oauth: { accessToken: "t" } })
    expect(JSON.stringify(redacted)).not.toMatch(/secret|"t"|"v"/)
    expect(redacted).toMatchObject({ url: "https://x.invalid", oauthSignedIn: true, headers: { Authorization: "••••cret" }, env: { KEY: "••••" } })
  })
})
