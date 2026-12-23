/**
 * A replayed or doubled run stream merges into the run's one assistant message.
 *
 * Bug: while a run was live, the main chat showed «Готовлю команду» followed by
 * the same Bash rows again and again. The run's events on the server had every
 * tool call once; the copies came from two viewer streams of that run feeding
 * one AI SDK Chat (the SDK pushes a new message whenever the streamed message's
 * id differs from the Chat's last one, so two streams interleave copies on every
 * chunk), and from a replay from seq 0 continuing a half-built copy.
 *
 * These tests drive the real AI SDK `Chat` through the real transport and
 * run-replay code against a scripted `runs.*` / `chats.getSubChat` client.
 */
import { Chat } from "@ai-sdk/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const server = vi.hoisted(() => ({
  attaches: [] as Array<{ input: { runId: string; afterSeq: number }; handlers: any; unsubscribed: boolean }>,
  listActive: [] as any[],
  transcript: [] as unknown[] | Error,
  nextRunId: "run-1",
  cancels: [] as string[],
}))

vi.mock("../../../../lib/trpc", () => ({
  trpcClient: {
    runs: {
      start: { mutate: async () => ({ runId: server.nextRunId, status: "accepted", lastSeq: 0, deduplicated: false }) },
      attach: {
        subscribe: (input: { runId: string; afterSeq: number }, handlers: any) => {
          const entry = { input, handlers, unsubscribed: false }
          server.attaches.push(entry)
          return { unsubscribe: () => void (entry.unsubscribed = true) }
        },
      },
      cancel: {
        mutate: async (input: { runId: string }) => {
          server.cancels.push(input.runId)
          return { cancelled: true }
        },
      },
      listActive: { query: async () => server.listActive },
      latestForSubChat: { query: async () => null },
    },
    chats: {
      getSubChat: {
        query: async () => {
          if (server.transcript instanceof Error) throw server.transcript
          return { messages: JSON.stringify(server.transcript) }
        },
      },
    },
  },
}))
vi.mock("../sub-chat-provider-overrides", () => ({ pinSubChatProvider: vi.fn() }))
vi.mock("../../../limits/limit-error", () => ({ handleLimitErrorChunk: () => null }))

import { agentChatStore } from "../../stores/agent-chat-store"
import { isSubChatStreaming, waitForSubChatIdle } from "../../stores/sub-chat-status"
import { runMessageId } from "../run-replay"
import { bindChatStop } from "../transports/chat-stop"
import { RunChatTransport, type PreparedTurn, type RunChatTransportConfig } from "../transports/run-chat-transport"

class TestTransport extends RunChatTransport {
  readonly provider = "claude-code"
  protected readonly tag = "test"
  protected async prepareTurn(): Promise<PreparedTurn> {
    return { input: {} }
  }
}

const SUB = "sub-merge"
const user = { id: "user-1", role: "user", parts: [{ type: "text", text: "скачай все примеры" }] }

function bash(id: string, command: string): any[] {
  const json = JSON.stringify({ command })
  return [
    { type: "tool-input-start", toolCallId: id, toolName: "Bash" },
    { type: "tool-input-delta", toolCallId: id, inputTextDelta: json.slice(0, 9) },
    { type: "tool-input-delta", toolCallId: id, inputTextDelta: json.slice(9) },
    { type: "tool-input-available", toolCallId: id, toolName: "Bash", input: { command } },
    { type: "tool-output-available", toolCallId: id, output: { stdout: `${id} ok`, exitCode: 0 } },
  ]
}

/** The shape of run 22208a01: Bash rows, a sentence, more Bash, the answer. */
const EVENTS: any[] = [
  { type: "start" },
  { type: "start-step" },
  ...bash("t1", "grep -oE '<a[^>]+href=' page.html | grep -v static"),
  ...bash("t2", "curl -sS -o p2.html https://example.com/practice/"),
  { type: "text-start", id: "x1" },
  { type: "text-delta", id: "x1", delta: "Проверяю разделы." },
  { type: "text-end", id: "x1" },
  ...bash("t3", "sleep 2; curl -sS -o p4.html https://example.com/practice/po/"),
  ...bash("t4", "grep -oiE 'page' p4.html | sort -u"),
  { type: "text-start", id: "x2" },
  { type: "text-delta", id: "x2", delta: "Готово." },
  { type: "text-end", id: "x2" },
  { type: "finish-step" },
  { type: "finish" },
]
/** Inside t4's input: after its first tool-input-delta. */
const MID_TOOL_INPUT = EVENTS.findIndex((e) => e.type === "tool-input-delta" && e.toolCallId === "t4") + 1

function runRecord(lastSeq: number) {
  return {
    id: "run-1", clientMessageId: "user-1", requestHash: "h", subChatId: SUB, chatId: "chat-1", target: "workspace",
    provider: "claude-code", status: "running", ownerEpoch: 1, lastSeq, providerSessionId: null, errorText: null,
    uncertainty: null, acceptedAt: 1, startedAt: 1, finishedAt: null, createdAt: 1, updatedAt: 1, parentRunId: null,
  }
}

/** The server delivers events [from, to) of the run (seq = index + 1) to one subscription. */
function deliver(attach: (typeof server.attaches)[number], from: number, to: number, events = EVENTS): void {
  if (from === 0) attach.handlers.onData({ type: "snapshot", run: runRecord(to), messageRevision: 1 })
  for (let i = from; i < to; i++) attach.handlers.onData({ type: "event", seq: i + 1, event: events[i] })
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 10))

function assistantMessages(chat: Chat<any>) {
  return chat.messages.filter((m: any) => m.role === "assistant")
}
function toolIds(message: any): string[] {
  return message.parts.filter((p: any) => typeof p.toolCallId === "string").map((p: any) => p.toolCallId)
}
function texts(message: any): string[] {
  return message.parts.filter((p: any) => p.type === "text").map((p: any) => p.text)
}

function makeChat(config: Partial<RunChatTransportConfig> = {}) {
  let chat!: Chat<any>
  const transport = new TestTransport({ chatId: "chat-1", subChatId: SUB, cwd: "/p", mode: "agent", ...config })
  chat = new Chat<any>({ id: SUB, messages: [structuredClone(user)], transport })
  return { chat, transport }
}

beforeEach(() => {
  server.attaches.length = 0
  server.listActive = [runRecord(0)]
  server.transcript = [user]
  server.nextRunId = "run-1"
  server.cancels.length = 0
  agentChatStore.clear()
})
afterEach(() => {
  agentChatStore.clear()
})

describe("live run stream into one Chat", () => {
  it("a reconnect mid-tool-input does not add a second copy of the run's message", async () => {
    // The Chat the view renders is not the one in agentChatStore (profile reset,
    // prune): the reconnect cannot see that it is already streaming.
    const { chat } = makeChat()
    void chat.resumeStream()
    await flush()
    expect(server.attaches).toHaveLength(1)
    deliver(server.attaches[0], 0, MID_TOOL_INPUT)
    await flush()

    // Server reconnected / events resync while t4's input is streaming.
    void chat.resumeStream()
    await flush()
    // tRPC re-sends the open subscription after the reconnect: the server replays it from 0.
    deliver(server.attaches[0], 0, MID_TOOL_INPUT)
    // The live run goes on to every subscription the server holds.
    for (const attach of server.attaches) deliver(attach, MID_TOOL_INPUT, EVENTS.length)
    await flush()

    const assistants = assistantMessages(chat)
    expect(assistants).toHaveLength(1)
    expect(toolIds(assistants[0])).toEqual(["t1", "t2", "t3", "t4"])
    expect(assistants[0].parts.filter((p: any) => p.toolCallId === "t4")[0].state).toBe("output-available")
    expect(texts(assistants[0])).toEqual(["Проверяю разделы.", "Готово."])
    expect(assistants[0].id).toBe(runMessageId("run-1"))
    expect(server.attaches).toHaveLength(1)
    expect(chat.status).toBe("ready")
  })

  it("a replay from seq 0 after a partial stream merges into the run's message instead of appending", async () => {
    const { chat } = makeChat({ getChat: () => chat })
    void chat.resumeStream()
    await flush()
    deliver(server.attaches[0], 0, MID_TOOL_INPUT)
    await flush()
    // The subscription ended without `finish` (connection dropped): the Chat goes idle on a half-built message.
    server.attaches[0].handlers.onComplete()
    await flush()
    expect(chat.status).toBe("ready")
    expect(assistantMessages(chat)).toHaveLength(1)

    // Look again with no transcript to hydrate from: the run is replayed from the first event.
    server.transcript = new Error("The Gora server is unreachable")
    void chat.resumeStream()
    await flush()
    expect(server.attaches).toHaveLength(2)
    expect(server.attaches[1].input).toEqual({ runId: "run-1", afterSeq: 0 })
    deliver(server.attaches[1], 0, EVENTS.length)
    await flush()

    const assistants = assistantMessages(chat)
    expect(assistants).toHaveLength(1)
    expect(toolIds(assistants[0])).toEqual(["t1", "t2", "t3", "t4"])
    expect(texts(assistants[0])).toEqual(["Проверяю разделы.", "Готово."])
    expect(assistants[0].parts.filter((p: any) => p.type === "step-start")).toHaveLength(1)
    expect(assistants[0].id).toBe(runMessageId("run-1"))
  })

  it("two viewers of the same run that both reach the Chat converge on one message", async () => {
    // Whatever opens a second viewer, the run's message id makes both write the same message.
    const { chat } = makeChat({ getChat: () => chat })
    void chat.resumeStream()
    await flush()
    deliver(server.attaches[0], 0, MID_TOOL_INPUT)
    await flush()
    const second = new TestTransport({ chatId: "chat-1", subChatId: SUB, cwd: "/p", mode: "agent", getChat: () => chat })
    ;(chat as any).transport = second
    ;(chat as any).setStatus({ status: "ready" })
    void chat.resumeStream()
    await flush()
    expect(server.attaches).toHaveLength(2)
    deliver(server.attaches[1], 0, MID_TOOL_INPUT)
    await flush()
    for (const attach of server.attaches) deliver(attach, MID_TOOL_INPUT, EVENTS.length)
    await flush()

    const assistants = assistantMessages(chat)
    expect(assistants).toHaveLength(1)
    expect(toolIds(assistants[0])).toEqual(["t1", "t2", "t3", "t4"])
    expect(texts(assistants[0])).toEqual(["Проверяю разделы.", "Готово."])
  })

  it("a new turn stops a resumed viewer that Stop could not reach from writing into the Chat", async () => {
    const { chat } = makeChat({ getChat: () => chat })
    void chat.resumeStream()
    await flush()
    deliver(server.attaches[0], 0, MID_TOOL_INPUT)
    await flush()

    server.nextRunId = "run-2"
    void chat.sendMessage({ role: "user", parts: [{ type: "text", text: "ещё" }] } as any)
    await flush()
    expect(server.attaches[0].unsubscribed).toBe(true)
    expect(server.attaches).toHaveLength(2)
    // A late event of the old run is not written anywhere.
    deliver(server.attaches[0], MID_TOOL_INPUT, EVENTS.length)
    deliver(server.attaches[1], 0, EVENTS.length)
    await flush()

    expect(chat.messages.map((m: any) => m.role)).toEqual(["user", "assistant", "user", "assistant"])
    expect(chat.messages[1].id).toBe(runMessageId("run-1"))
    expect(chat.messages[3].id).toBe(runMessageId("run-2"))
    expect(toolIds(chat.messages[3])).toEqual(["t1", "t2", "t3", "t4"])
  })
})

/**
 * Stop and send on a resumed run stream.
 *
 * Bug: after an app reload or reinstall mid-run the desktop resumed the live
 * run, but the AI SDK hands `reconnectToStream` no abort signal, so «Стоп» did
 * nothing (the run went on) and a send, which stops first and waits for ready,
 * hung for the 30 s ready timeout before going out.
 */
describe("Stop and send on a resumed run stream", () => {
  function resumedChat() {
    const made = makeChat({ getChat: () => made.chat })
    bindChatStop(made.chat, () => made.transport)
    return made
  }

  it("Stop cancels the run on the server and makes the Chat ready at once", async () => {
    const { chat } = resumedChat()
    void chat.resumeStream()
    await flush()
    deliver(server.attaches[0], 0, MID_TOOL_INPUT)
    await flush()
    expect(chat.status).toBe("streaming")

    await chat.stop()
    await flush()

    expect(server.cancels).toEqual(["run-1"])
    expect(server.attaches[0].unsubscribed).toBe(true)
    expect(chat.status).toBe("ready")
    // The cancelled run's late events are not written into the Chat.
    deliver(server.attaches[0], MID_TOOL_INPUT, EVENTS.length)
    await flush()
    const assistants = assistantMessages(chat)
    expect(assistants).toHaveLength(1)
    expect(texts(assistants[0])).toEqual(["Проверяю разделы."])
  })

  it("a send during a resumed stream goes out at once, not after the 30 s ready wait", async () => {
    const { chat } = resumedChat()
    agentChatStore.set(SUB, chat, "chat-1")
    void chat.resumeStream()
    await flush()
    deliver(server.attaches[0], 0, MID_TOOL_INPUT)
    await flush()
    expect(isSubChatStreaming(SUB)).toBe(true)

    // What a send does while the sub-chat streams (chat-view-inner): Stop, then wait for ready.
    await chat.stop()
    const waited = await Promise.race([
      waitForSubChatIdle(SUB, 30_000).then(() => "ready"),
      new Promise((resolve) => setTimeout(() => resolve("still waiting"), 200)),
    ])
    expect(waited).toBe("ready")
    expect(server.cancels).toEqual(["run-1"])

    server.nextRunId = "run-2"
    void chat.sendMessage({ role: "user", parts: [{ type: "text", text: "ещё" }] } as any)
    await flush()
    expect(server.attaches).toHaveLength(2)
    deliver(server.attaches[1], 0, EVENTS.length)
    await flush()

    expect(chat.messages.map((m: any) => m.role)).toEqual(["user", "assistant", "user", "assistant"])
    expect(chat.messages[3].id).toBe(runMessageId("run-2"))
    expect(toolIds(chat.messages[3])).toEqual(["t1", "t2", "t3", "t4"])
    expect(chat.status).toBe("ready")
  })

  it("Stop on a sent turn still cancels its run once, through the SDK's signal", async () => {
    const { chat } = resumedChat()
    void chat.sendMessage({ role: "user", parts: [{ type: "text", text: "ещё" }] } as any)
    await flush()
    deliver(server.attaches[0], 0, MID_TOOL_INPUT)
    await flush()
    expect(chat.status).toBe("streaming")

    await chat.stop()
    await flush()

    expect(server.cancels).toEqual(["run-1"])
    expect(chat.status).toBe("ready")
  })
})
