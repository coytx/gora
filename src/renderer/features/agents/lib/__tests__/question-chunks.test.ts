import { beforeEach, describe, expect, it, vi } from "vitest"

// A question of an ACP agent (Kimi's AskUserQuestion, plan approval) reaches the
// renderer as the same stream parts Claude's question does. The ACP transports
// used to pass them through untouched, so the dialog never opened.
const store = vi.hoisted(() => new Map<string, unknown>())
vi.mock("../../../../lib/trpc", () => ({ trpcClient: { runs: { cancel: { mutate: vi.fn() } }, codex: { models: { query: async () => ({ models: [], defaultModelId: "" }) } } } }))
vi.mock("../../../../lib/atoms", () => Object.fromEntries(["claudeLoginModalConfigAtom", "agentsLoginModalOpenAtom", "enableTasksAtom", "extendedThinkingEnabledAtom", "historyEnabledAtom", "sessionInfoAtom", "codexLoginModalOpenAtom", "cursorModelAtom"].map((key) => [key, key])))
vi.mock("../../atoms", () => ({ askUserQuestionResultsAtom: "results", compactingSubChatsAtom: "compacting", expiredUserQuestionsAtom: "expired", pendingAuthRetryMessageAtom: "retry", pendingUserQuestionsAtom: "pending", subChatModelIdAtomFamily: () => "mainClaude", subChatCodexModelIdAtomFamily: () => "mainCodex", subChatCodexThinkingAtomFamily: () => "mainThinking" }))
vi.mock("../../../../lib/jotai-store", () => ({ appStore: { get: (key: string) => store.get(key) ?? new Map(), set: (key: string, value: unknown) => { store.set(key, value) } } }))
vi.mock("../sub-chat-state", () => ({ readSubChatMode: () => undefined }))
vi.mock("../provider-status-cache", () => ({ getProviderStatusCached: async () => ({ providers: {}, customModel: null }) }))
vi.mock("../sub-chat-provider-overrides", () => ({ pinSubChatProvider: vi.fn() }))
vi.mock("../legacy-subagent-selection", () => ({ captureLegacySubagentSelection: () => ({ profileKey: "local" }), prepareLegacySubagentSelection: async () => null, assertLegacySubagentProfile: () => {} }))
vi.mock("../run-replay", () => ({ startRun: vi.fn(), attachRun: vi.fn(), reconnectToRun: vi.fn() }))

import { createTransport } from "../transports/create-transport"

const base = { chatId: "chat", subChatId: "sub", cwd: "/tmp/project", mode: "agent" as const }
const questions = [{ question: "Влить T11?", header: "Интеграция", options: [{ label: "Влить", description: "" }, { label: "Пока не вливать", description: "" }], multiSelect: false }]
const ask = { type: "ask-user-question", toolUseId: "0:tool_a", questions }
const pending = () => store.get("pending") as Map<string, any> | undefined

beforeEach(() => store.clear())

describe.each(["kimi", "codex", "claude-code", "acp:my-agent"] as const)("a question to the owner on %s", (provider) => {
  const transform = (chunk: unknown) => (createTransport({ ...base, provider }) as any).transformChunk(chunk, { fail: vi.fn(), close: vi.fn() }, { prompt: "", images: [], mode: "agent" })

  it("opens the dialog for this sub-chat and closes it when the answer arrives", () => {
    transform(ask)
    expect(pending()?.get("sub")).toEqual({ subChatId: "sub", parentChatId: "chat", toolUseId: "0:tool_a", questions })
    transform({ type: "ask-user-question-result", toolUseId: "0:tool_a", result: { answers: { "Влить T11?": "Пока не вливать" } } })
    expect(pending()?.has("sub")).toBe(false)
    expect((store.get("results") as Map<string, unknown>).get("0:tool_a")).toEqual({ answers: { "Влить T11?": "Пока не вливать" } })
  })

  it("shows no card for a question the broker holds for the main agent (routed)", () => {
    transform({ ...ask, routed: true })
    expect(pending()?.has("sub") ?? false).toBe(false)
  })

  it("keeps a timed-out question answerable as an expired one", () => {
    transform(ask)
    transform({ type: "ask-user-question-timeout", toolUseId: "0:tool_a" })
    expect(pending()?.has("sub")).toBe(false)
    expect((store.get("expired") as Map<string, any>).get("sub")).toMatchObject({ toolUseId: "0:tool_a" })
  })
})

describe("ACP transports", () => {
  it.each(["kimi", "codex"] as const)("%s: the question parts are not message chunks", (provider) => {
    const transport = createTransport({ ...base, provider }) as any
    const viewer = { fail: vi.fn(), close: vi.fn() }
    expect(transport.transformChunk(ask, viewer, { prompt: "", images: [], mode: "agent" })).toBeNull()
    expect(transport.transformChunk({ type: "text-delta", id: "t", delta: "hi" }, viewer, { prompt: "", images: [], mode: "agent" })).toMatchObject({ type: "text-delta" })
  })
})
