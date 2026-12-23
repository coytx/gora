/**
 * Every hub turn runs on the owner's model settings, decided on the server:
 * this chat's own choice → the purpose's override (voice for spoken and
 * lock-screen turns) → the default → built-in → the client's request. A
 * provider that can't serve the turn keeps the client's request (logged).
 *
 *   ELECTRON_RUN_AS_NODE=1 node_modules/.bin/electron node_modules/vitest/vitest.mjs run src/server/__tests__/model-routing.test.ts
 */
import Database from "better-sqlite3"
import { migrateDatabase, REPO_MIGRATIONS_DIR } from "../../main/lib/db/migrate"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ModelCatalog } from "../../shared/model-config"

let catalog: ModelCatalog
vi.mock("../../main/lib/models/config", async (orig) => ({ ...(await orig<object>()), getModelCatalog: async () => catalog }))
const routingState = { forbid: [] as Array<{ provider: string }> }
vi.mock("../../main/lib/subagents/routing-store", async (orig) => {
  const actual = await orig<typeof import("../../main/lib/subagents/routing-store")>()
  const { emptyRoutingPolicy } = await import("../../shared/subagent-routing")
  return {
    ...actual,
    getEffectiveRoutingPolicy: () => {
      const { version: _version, ...base } = emptyRoutingPolicy()
      return { ...base, forbid: routingState.forbid, revisionKey: "t" }
    },
  }
})
const { writeModelsConfig } = await import("../../main/lib/models/config")
const { routeHubTurn, routeLimitedChatTurn, writeChatOverride, readChatOverride, routeNoteFor, pickLimitFallback } = await import("../../main/lib/models/turn-routing")

const provider = (id: string, available = true, models: Array<{ id: string; variants?: Record<string, string> }> = [], purposes = ["hub", "tasks", "voice"]) => ({
  id, label: id, available, reason: available ? null : "Не подключён — подключите в «Подключения»",
  models: models.map((m) => ({ id: m.id, name: m.id, blurb: "", variants: m.variants ?? { fast: m.id, normal: m.id, deep: m.id } })), purposes,
}) as ModelCatalog["providers"][number]

let sqlite: Database.Database
const lines: string[] = []
const turn = (over: Record<string, unknown> = {}) => ({
  provider: "claude-code", clientMessageId: "m1",
  input: { subChatId: "hubsub01", chatId: "hub", prompt: "привет", cwd: "/home", mode: "agent", model: "opus", sessionId: "claude-session", maxThinkingTokens: 32000, ...over },
})
const route = (start = turn()) => routeHubTurn(start, { sqlite, log: (l) => lines.push(l) })

beforeEach(() => {
  sqlite = new Database(":memory:")
  migrateDatabase(sqlite, REPO_MIGRATIONS_DIR)
  lines.length = 0
  catalog = { providers: [
    provider("claude-code", true, [{ id: "opus" }, { id: "haiku" }], ["hub", "tasks", "voice", "oneshot"]),
    provider("codex", true, [{ id: "gpt-6-luna", variants: { fast: "gpt-6-luna[low]", normal: "gpt-6-luna[medium]", deep: "gpt-6-luna[xhigh]" } }]),
    provider("kimi", true),
  ] }
})

describe("hub turn routing", () => {
  it("carries the choice's level and «Ультракод» to the engine, replacing the client's", async () => {
    writeChatOverride("hubsub01", { provider: "claude-code", model: "opus", effort: "normal", level: "max", ultra: true }, sqlite)
    const own = await route(turn({ reasoning: { level: "low", ultra: false } }))
    expect(own.start.input.reasoning).toEqual({ level: "max", ultra: true })
    expect(lines.some((l) => l.includes("opus · max+ultra"))).toBe(true)
    writeChatOverride("hubsub01", { provider: "claude-code", model: "opus", effort: "normal" }, sqlite)
    expect((await route(turn({ reasoning: { level: "low", ultra: false } }))).start.input.reasoning).toBeUndefined()
    // A stored choice from before levels existed still parses and routes.
    writeModelsConfig({ default: { provider: "kimi", model: null, effort: "deep" } }, sqlite)
    writeChatOverride("hubsub01", null, sqlite)
    expect((await route()).start.provider).toBe("kimi")
  })

  it("the owner's default (kimi, provider model, fast) runs every hub turn — text, voice and lock screen", async () => {
    writeModelsConfig({ default: { provider: "kimi", model: null, effort: "fast" } }, sqlite)
    const text = await route()
    expect(text.route).toMatchObject({ source: "default", applied: true, purpose: "hub" })
    expect(text.start.provider).toBe("kimi")
    expect(text.start.input).toMatchObject({ subChatId: "hubsub01", prompt: "привет", cwd: "/home" })
    expect(text.start.input.model).toBeUndefined() // the provider's own model
    expect(text.start.input.sessionId).toBeUndefined() // never another engine's session
    expect(text.start.input.maxThinkingTokens).toBeUndefined()
    expect(typeof text.start.input.runId).toBe("string")
    const voice = await route(turn({ deviceContext: { voiceMode: true } }))
    expect(voice.route).toMatchObject({ purpose: "voice", source: "default", applied: true })
    expect(voice.start.provider).toBe("kimi")
    // A locked phone can only run engines restricted to the lock-screen tools: Claude stays.
    const locked = await route(turn({ deviceContext: { locked: true, voiceMode: true } }))
    expect(locked.route).toMatchObject({ applied: false })
    expect(locked.start.provider).toBe("claude-code")
    expect(lines.some((l) => l.includes("source=default → kimi/default"))).toBe(true)
  })

  it("precedence: this chat → purpose → default → built-in", async () => {
    // Nothing set: voice gets the built-in fast model, text keeps the client's request.
    expect((await route(turn({ deviceContext: { voiceMode: true } }))).start.input.model).toBe("haiku")
    expect((await route()).route).toMatchObject({ source: "legacy", applied: false })
    writeModelsConfig({ default: { provider: "codex", model: "gpt-6-luna", effort: "deep" }, purposes: { voice: { provider: "claude-code", model: "haiku", effort: "fast" } } }, sqlite)
    expect((await route()).start).toMatchObject({ provider: "codex", input: { model: "gpt-6-luna[xhigh]" } })
    const voice = await route(turn({ deviceContext: { voiceMode: true } }))
    expect(voice.route.source).toBe("purpose")
    expect(voice.start).toMatchObject({ provider: "claude-code", input: { model: "haiku", sessionId: "claude-session" } })
    expect(voice.start.input.maxThinkingTokens).toBeUndefined()
    writeChatOverride("hubsub01", { provider: "claude-code", model: "opus", effort: "deep" }, sqlite)
    expect(readChatOverride("hubsub01", sqlite)).toMatchObject({ model: "opus" })
    const own = await route()
    expect(own.route.source).toBe("chat")
    expect(own.start.input).toMatchObject({ model: "opus", maxThinkingTokens: 32000 })
    // A set voice model is ahead of the chat's pick on a spoken turn.
    const spoken = await route(turn({ deviceContext: { voiceMode: true } }))
    expect(spoken.route.source).toBe("purpose")
    expect(spoken.start.input.model).toBe("haiku")
    writeChatOverride("hubsub01", null, sqlite)
    expect((await route()).route.source).toBe("default")
  })

  it("provider \"auto\": an explicit purpose picks the voice or locked choice without a device context", async () => {
    writeModelsConfig({ default: { provider: "codex", model: "gpt-6-luna", effort: "normal" }, purposes: { voice: { provider: "claude-code", model: "haiku", effort: "fast" } } }, sqlite)
    const start = { provider: "claude-code", clientMessageId: "m2", input: { subChatId: "hubsub01", chatId: "hub", prompt: "привет", cwd: "/home", mode: "agent" } }
    expect((await routeHubTurn(start, { sqlite, log: () => {}, purpose: "voice" })).start.input.model).toBe("haiku")
    expect((await routeHubTurn(start, { sqlite, log: () => {}, purpose: "hub" })).start.provider).toBe("codex")
    const locked = await routeHubTurn(start, { sqlite, log: () => {}, purpose: "locked" })
    expect(locked.route.purpose).toBe("voice")
    expect(locked.start).toMatchObject({ provider: "claude-code", input: { model: "haiku" } })
  })

  it("the owner's layout: the assistant on a local model, everything else on Kimi", async () => {
    catalog.providers.push({
      id: "openai:lfm", label: "Мой сервер", available: true, reason: null, kind: "local", defaultModel: "lfm2-8b",
      models: [{ id: "lfm2-8b", name: "lfm2-8b", blurb: "", variants: { fast: "lfm2-8b", normal: "lfm2-8b", deep: "lfm2-8b" } }],
      purposes: ["hub", "voice", "oneshot"],
    })
    writeModelsConfig({ default: { provider: "kimi", model: null, effort: "normal" }, purposes: { hub: { provider: "openai:lfm", model: null, effort: "normal" } } }, sqlite)
    const text = await route()
    expect(text.route).toMatchObject({ purpose: "hub", source: "purpose", applied: true })
    expect(text.start.provider).toBe("openai:lfm")
    // No model in the choice: the connection's default model, exactly.
    expect(text.start.input.model).toBe("lfm2-8b")
    expect(text.start.input).toMatchObject({ subChatId: "hubsub01", chatId: "hub", prompt: "привет", cwd: "/home", mode: "agent" })
    expect(text.start.input.sessionId).toBeUndefined()
    expect(text.start.input.maxThinkingTokens).toBeUndefined()
    expect(typeof text.start.input.runId).toBe("string")
    // Voice is not set: the default (Kimi).
    const voice = await route(turn({ deviceContext: { voiceMode: true } }))
    expect(voice.start.provider).toBe("kimi")
    // Lock screen on Kimi can't be restricted: the client's Claude request is kept.
    const locked = await route(turn({ deviceContext: { locked: true, voiceMode: true } }))
    expect(locked.start.provider).toBe("claude-code")
    expect(lines.some((l) => l.includes("→ openai:lfm/lfm2-8b"))).toBe(true)
  })

  it("a local model is never routed for a purpose it can't serve, and needs a model", async () => {
    catalog.providers.push({
      id: "openai:empty", label: "Пустой", available: true, reason: null, kind: "local", defaultModel: null, models: [], purposes: ["hub", "voice", "oneshot"],
    })
    writeModelsConfig({ purposes: { hub: { provider: "openai:empty", model: null, effort: "normal" } } }, sqlite)
    const out = await route()
    expect(out.route).toMatchObject({ applied: false })
    expect(out.route.reason).toContain("needs a model")
    expect(out.start.provider).toBe("claude-code")
  })

  it("a choice that can't run is reported, and the client's request is kept", async () => {
    catalog.providers[2] = provider("kimi", false)
    writeModelsConfig({ default: { provider: "kimi", model: null, effort: "fast" } }, sqlite)
    const out = await route()
    expect(out.route).toMatchObject({ applied: false, source: "default" })
    expect(out.route.reason).toContain("Не подключён")
    expect(out.start.provider).toBe("claude-code")
    writeModelsConfig({ default: { provider: "gemini", model: null, effort: "fast" } }, sqlite)
    expect((await route()).route.reason).toContain("not installed")
  })

  it("a provider stopped on its usage limit hands the turn to the next one that can serve it, and the route says so", async () => {
    writeModelsConfig({ default: { provider: "claude-code", model: "opus", effort: "normal" } }, sqlite)
    const limit = (id: string) => (id === "claude-code" ? { until: 5, text: "limited until 20:00: usage limit reached" } : null)
    const moved = await routeHubTurn(turn(), { sqlite, log: (l) => lines.push(l), limit })
    expect(moved.route).toMatchObject({ applied: true, movedFrom: "claude-code" })
    expect(moved.route.note).toMatch(/limited until 20:00.*runs on kimi/)
    // Kimi is first in the engines' order; the turn left Claude, so nothing of its session carries over.
    expect(moved.start.provider).toBe("kimi")
    expect(moved.start.input.sessionId).toBeUndefined()
    // Only a window reading (no run failed on it) is no reason to move.
    const advisory = await routeHubTurn(turn(), { sqlite, log: (l) => lines.push(l), limit: (id) => (id === "claude-code" ? { advisory: true, until: 5, text: "x" } : null) })
    expect(advisory.route.movedFrom).toBeUndefined()
    expect(advisory.start.provider).toBe("claude-code")
    // Nothing else can serve it: the choice stays (the run reports the provider's own limit message).
    const alone = await routeHubTurn(turn(), { sqlite, log: (l) => lines.push(l), limit: () => ({ until: 5, text: "limited" }) })
    expect(alone.start.provider).toBe("claude-code")
    expect(alone.route.movedFrom).toBeUndefined()
  })

  it("a hub turn at its limit never moves to an engine the owner's routing policy forbids", async () => {
    writeModelsConfig({ default: { provider: "claude-code", model: "opus", effort: "normal" } }, sqlite)
    const limit = (id: string) => (id === "claude-code" ? { until: 5, text: "limited until 20:00: usage limit reached" } : null)
    routingState.forbid = [{ provider: "kimi" }]
    try {
      const moved = await routeHubTurn(turn(), { sqlite, log: (l) => lines.push(l), limit })
      expect(moved.start.provider).not.toBe("kimi")
    } finally {
      routingState.forbid = []
    }
  })

  it("a project main chat on an engine at its limit moves to the next usable one; an unlimited one is left alone", async () => {
    const entry = (id: string, extra: Record<string, unknown> = {}) => ({ id, label: id, codingSubagentSupported: true, configured: true, available: true, detail: null, modelSource: "runtime", models: [], supportsProviderDefault: true, defaultModelId: null, allowsCustomModel: false, stale: false, ...extra })
    const subagents = async () => ({ providers: [entry("claude-code", { limited: { until: 5, text: "limited until 20:00" } }), entry("kimi"), entry("codex")] }) as never
    const main = { provider: "claude-code", clientMessageId: "m2", input: { subChatId: "s1", chatId: "main", prompt: "go", cwd: "/p", mode: "agent", model: "opus", sessionId: "claude-session" } }
    const limit = (id: string) => (id === "claude-code" ? { until: 5, text: "limited until 20:00" } : null)
    const moved = await routeLimitedChatTurn(main, { limit, catalog: subagents })
    expect(moved.movedFrom).toBe("claude-code")
    expect(moved.start.provider).toBe("kimi")
    expect(moved.start.input.sessionId).toBeUndefined()
    expect(moved.start.input.model).toBeUndefined()
    expect(moved.note).toMatch(/limited until 20:00/)
    expect((await routeLimitedChatTurn(main, { limit: () => null, catalog: subagents })).start).toBe(main)
    expect((await routeLimitedChatTurn({ ...main, provider: "openai:abc" }, { limit, catalog: subagents })).movedFrom).toBeUndefined()
  })
})

describe("an explicit pick, the stored choice and route notes", () => {
  const pick = (provider: string, model?: string) => ({ provider, clientMessageId: "m9", input: { subChatId: "hubsub01", chatId: "hub", prompt: "привет", cwd: "/home", mode: "agent", ...(model ? { model } : {}) } })
  const explicit = (start: ReturnType<typeof pick>, limit?: (id: string) => { until: number | null; text: string } | null) => routeHubTurn(start, { sqlite, log: (l) => lines.push(l), explicit: true, ...(limit ? { limit } : {}) })

  it("the owner's own pick beats a stale stored override and becomes the chat's choice", async () => {
    writeChatOverride("hubsub01", { provider: "claude-code", model: "opus", effort: "deep" }, sqlite)
    const out = await explicit(pick("kimi"))
    expect(out.start.provider).toBe("kimi")
    expect(out.route).toMatchObject({ source: "client", applied: true })
    expect(readChatOverride("hubsub01", sqlite)).toEqual({ provider: "kimi", model: null, effort: "normal" })
    // The next turn that names no provider (the phone, Telegram) follows the same choice.
    const phone = await routeHubTurn({ ...pick("claude-code"), input: { ...pick("claude-code").input, model: undefined } }, { sqlite, log: () => {}, auto: true })
    expect(phone.start.provider).toBe("kimi")
    expect(routeNoteFor(phone.route)).toBeNull()
  })

  it("an explicit pick that matches the stored choice keeps its level; another model of the same provider keeps the effort", async () => {
    writeChatOverride("hubsub01", { provider: "claude-code", model: "opus", effort: "deep", level: "max", ultra: true }, sqlite)
    const same = await explicit(pick("claude-code", "opus"))
    expect(same.route.source).toBe("chat")
    expect(same.start.input.reasoning).toEqual({ level: "max", ultra: true })
    const other = await explicit(pick("claude-code", "haiku"))
    expect(other.start.input.model).toBe("haiku")
    expect(readChatOverride("hubsub01", sqlite)).toEqual({ provider: "claude-code", model: "haiku", effort: "deep", ultra: true })
  })

  it("a late {provider, model: null} write never beats the model the turn carries", async () => {
    writeChatOverride("hubsub01", { provider: "claude-code", model: null, effort: "normal" }, sqlite)
    const out = await explicit(pick("claude-code", "haiku"))
    expect(out.start.input.model).toBe("haiku")
    expect(readChatOverride("hubsub01", sqlite)?.model).toBe("haiku")
  })

  it("without an explicit pick the stored override still wins, and the chat gets a route note", async () => {
    writeChatOverride("hubsub01", { provider: "kimi", model: null, effort: "normal" }, sqlite)
    const out = await route(turn())
    expect(out.start.provider).toBe("kimi")
    expect(routeNoteFor(out.route)).toMatchObject({ kind: "chat", asked: { provider: "claude-code", model: "opus" }, ran: { provider: "kimi", label: "kimi" } })
  })

  it("an explicit pick the provider cannot serve is kept as asked and nothing is stored", async () => {
    catalog.providers = catalog.providers.map((p) => (p.id === "kimi" ? { ...p, available: false } : p))
    writeChatOverride("hubsub01", { provider: "codex", model: null, effort: "normal" }, sqlite)
    const out = await explicit(pick("kimi"))
    expect(out.route.applied).toBe(false)
    expect(out.start.provider).toBe("kimi")
    expect(readChatOverride("hubsub01", sqlite)?.provider).toBe("codex")
  })

  it("a turn that names no provider has no route note unless a limit moved it", async () => {
    writeModelsConfig({ default: { provider: "kimi", model: null, effort: "normal" } }, sqlite)
    const auto = { provider: "claude-code", clientMessageId: "m3", input: { subChatId: "hubsub01", chatId: "hub", prompt: "привет", cwd: "/home", mode: "agent" } }
    expect(routeNoteFor((await routeHubTurn(auto, { sqlite, log: () => {}, auto: true })).route)).toBeNull()
    writeModelsConfig({ default: { provider: "claude-code", model: "opus", effort: "normal" } }, sqlite)
    const limit = (id: string) => (id === "claude-code" ? { until: 5, text: "limited until 20:00" } : null)
    const moved = await routeHubTurn(auto, { sqlite, log: () => {}, auto: true, limit })
    expect(routeNoteFor(moved.route)).toMatchObject({ kind: "limit", asked: { provider: "claude-code", label: "claude-code" }, ran: { provider: "kimi" } })
  })

  it("no note when the turn ran exactly where the client asked", async () => {
    writeChatOverride("hubsub01", { provider: "claude-code", model: "opus", effort: "normal" }, sqlite)
    expect(routeNoteFor((await route(turn())).route)).toBeNull()
    expect(routeNoteFor(null)).toBeNull()
  })

  it("an effort variant, a missing model or the default sentinel is not a reroute; another provider or base model is", () => {
    const mk = (asked: string | null, ran: string | null, extra: Record<string, unknown> = {}, ap = "codex", rp = "codex") => ({
      purpose: "hub", source: "chat", applied: true, choice: null, asked: { provider: ap, model: asked }, ran: { provider: rp, model: ran }, ...extra,
    }) as never
    expect(routeNoteFor(mk("gpt-6-luna", "gpt-6-luna[xhigh]"))).toBeNull()
    expect(routeNoteFor(mk("gpt-6-luna[high]", "gpt-6-luna[xhigh]"))).toBeNull()
    expect(routeNoteFor(mk(null, "gpt-6-luna"))).toBeNull()
    expect(routeNoteFor(mk("gpt-6-luna", null))).toBeNull()
    expect(routeNoteFor(mk("default", "gpt-6-luna"))).toBeNull()
    expect(routeNoteFor(mk("gpt-6-luna", "gpt-6-terra"))).toMatchObject({ kind: "chat" })
    expect(routeNoteFor(mk("opus", "opus", {}, "claude-code", "kimi"))).toMatchObject({ kind: "chat" })
    // An adopted explicit pick never gets a note, whatever the id string; a limit move still does.
    expect(routeNoteFor(mk("gpt-6-luna", "other-id", { source: "client" }))).toBeNull()
    expect(routeNoteFor(mk("gpt-6-luna", "gpt-6-luna", { source: "client", movedFrom: "codex" }, "codex", "kimi"))).toMatchObject({ kind: "limit" })
  })
})

describe("the usage-limit fallback only picks an engine that can run", () => {
  const limit = (...ids: string[]) => (id: string) => (ids.includes(id) ? { until: 5, text: "limited until 20:00" } : null)
  const moveTo = async (limited: string[]) => (await routeHubTurn(turn(), { sqlite, log: () => {}, limit: limit("claude-code", ...limited) })).start.provider

  it("skips an engine that is not connected and one that is itself at its limit", async () => {
    writeModelsConfig({ default: { provider: "claude-code", model: "opus", effort: "normal" } }, sqlite)
    expect(await moveTo([])).toBe("kimi")
    catalog.providers = catalog.providers.map((p) => (p.id === "kimi" ? { ...p, available: false, reason: "Не подключён" } : p))
    expect(await moveTo([])).toBe("codex")
    catalog.providers = catalog.providers.map((p) => (p.id === "kimi" ? { ...p, available: true } : p))
    expect(await moveTo(["kimi"])).toBe("codex")
  })

  it("keeps the choice when no other engine is connected and unlimited", async () => {
    writeModelsConfig({ default: { provider: "claude-code", model: "opus", effort: "normal" } }, sqlite)
    catalog.providers = catalog.providers.map((p) => (p.id === "claude-code" ? p : { ...p, available: false }))
    const out = await routeHubTurn(turn(), { sqlite, log: () => {}, limit: limit("claude-code") })
    expect(out.start.provider).toBe("claude-code")
    expect(out.route.movedFrom).toBeUndefined()
  })

  it("pickLimitFallback never returns the limited engine, a disconnected one or one that cannot serve the purpose", () => {
    const providers = [
      { id: "claude-code", label: "C", available: true, reason: null, models: [], purposes: ["hub"] },
      { id: "kimi", label: "K", available: false, reason: "x", models: [], purposes: ["hub"] },
      { id: "codex", label: "X", available: true, reason: null, models: [], purposes: ["tasks"] },
      { id: "cursor", label: "U", available: true, reason: null, models: [], purposes: ["hub"] },
    ] as unknown as ModelCatalog["providers"]
    expect(pickLimitFallback({ providers }, "hub", "claude-code", () => false)?.id).toBe("cursor")
    expect(pickLimitFallback({ providers }, "hub", "claude-code", (id) => id === "cursor")).toBeNull()
  })
})
