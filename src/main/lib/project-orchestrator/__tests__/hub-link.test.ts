import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("../../db", () => ({ chats: {}, subChats: {}, projectTasks: {}, getDatabase: vi.fn() }))
vi.mock("../../db/kv", () => ({ getJson: vi.fn(() => null), setJson: vi.fn() }))

import * as kv from "../../db/kv"
import { buildDelegationText, buildNoticePrompt, HubNotices, relayDelegationAnswer, rememberDelegation, HUB_DELEGATION_PREFIX, HUB_NOTICE_PREFIX, type HubNotice, type HubTurn } from "../hub-link"
import { detectAgentMessage } from "../../../../shared/agent-origin"

function setup(outcomes: Array<"started" | "busy" | Error> = ["started"]) {
  let stored: HubNotice[] = []
  const turns: HubTurn[] = []
  let i = 0
  const notices = new HubNotices({
    load: () => stored, save: (list) => { stored = list },
    start: async (turn) => {
      turns.push(turn)
      const outcome = outcomes[Math.min(i++, outcomes.length - 1)]!
      if (outcome instanceof Error) throw outcome
      return outcome
    },
    now: () => Date.now(), coalesceMs: 1000, retryMs: 5000,
  })
  return { notices, turns, stored: () => stored, setStored: (list: HubNotice[]) => { stored = list } }
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-12-03T20:50:00Z")) })
afterEach(() => { vi.useRealTimers() })

describe("what the Hub is told when work it handed out changes", () => {
  it("gathers updates arriving together into one Hub turn on the sub-chat that asked", async () => {
    const { notices, turns, stored } = setup()
    notices.notify({ text: "[Task update] \"A\" (t1) is failed.\nError: Модель не ответила", from: "A", status: "failed", subChatId: "hub-sub", dedupeKey: "task:t1:failed" })
    notices.notify({ text: "[Task update] \"B\" (t2) is done.", from: "B", status: "done", subChatId: "hub-sub", dedupeKey: "task:t2:done" })
    await vi.advanceTimersByTimeAsync(1100)
    expect(turns).toHaveLength(1)
    expect(turns[0]).toMatchObject({ subChatId: "hub-sub", status: "failed", from: "Gora" })
    expect(turns[0]!.prompt.startsWith(HUB_NOTICE_PREFIX)).toBe(true)
    expect(turns[0]!.prompt).toContain("Модель не ответила")
    expect(turns[0]!.prompt).not.toContain("[Task update]")
    expect(stored()).toEqual([])
  })

  it("keeps the update while the Hub is in a turn and delivers it when the Hub is idle, once", async () => {
    const { notices, turns, stored } = setup(["busy", "busy", "started"])
    notices.notify({ text: "A failed", from: "A", status: "failed" })
    await vi.advanceTimersByTimeAsync(1100)
    expect(stored()).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(5100)
    expect(stored()).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(5100)
    expect(turns).toHaveLength(3)
    expect(stored()).toEqual([])
    await vi.advanceTimersByTimeAsync(60_000)
    expect(turns).toHaveLength(3)
  })

  it("a start that throws is retried, not dropped", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const { notices, turns, stored } = setup([new Error("provider unavailable"), "started"])
    notices.notify({ text: "A failed", from: "A", status: "failed" })
    await vi.advanceTimersByTimeAsync(1100)
    expect(stored()).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(5100)
    expect(turns).toHaveLength(2)
    expect(stored()).toEqual([])
    warn.mockRestore()
  })

  it("an update raised while the Hub takes the previous ones is not overwritten", async () => {
    let stored: HubNotice[] = []
    const prompts: string[] = []
    const notices: HubNotices = new HubNotices({
      load: () => stored, save: (list) => { stored = list },
      start: async (turn) => {
        prompts.push(turn.prompt)
        if (prompts.length === 1) notices.notify({ text: "B failed", from: "B", status: "failed" })
        return "started"
      },
      now: () => Date.now(), coalesceMs: 1000, retryMs: 5000,
    })
    notices.notify({ text: "A done", from: "A", status: "done" })
    await vi.advanceTimersByTimeAsync(5000)
    expect(prompts).toHaveLength(2)
    expect(prompts[1]).toContain("B failed")
    expect(stored).toEqual([])
  })

  it("a newer update about the same task replaces the waiting one", () => {
    const { notices } = setup()
    notices.notify({ text: "failed", from: "A", status: "failed", dedupeKey: "task:t1:failed" })
    notices.notify({ text: "failed again", from: "A", status: "failed", dedupeKey: "task:t1:failed" })
    expect(notices.pending().map(item => item.text)).toEqual(["failed again"])
  })

  it("resumes after a restart and drops what has waited for hours", async () => {
    const { notices, turns, setStored, stored } = setup()
    const now = Date.now()
    setStored([
      { id: "old", text: "old", from: "X", status: "info", subChatId: null, dedupeKey: null, createdAt: now - 7 * 3_600_000 },
      { id: "new", text: "new", from: "Y", status: "done", subChatId: null, dedupeKey: null, createdAt: now - 60_000 },
    ])
    notices.resume()
    await vi.advanceTimersByTimeAsync(1100)
    expect(turns).toHaveLength(1)
    expect(turns[0]!.prompt).toContain("new")
    expect(turns[0]!.prompt).not.toContain("- old")
    expect(stored()).toEqual([])
  })

  it("separate Hub sub-chats get separate turns", async () => {
    const { notices, turns } = setup()
    notices.notify({ text: "one", from: "A", status: "done", subChatId: "s1" })
    notices.notify({ text: "two", from: "B", status: "done", subChatId: "s2" })
    await vi.advanceTimersByTimeAsync(1100)
    expect(turns.map(turn => turn.subChatId).sort()).toEqual(["s1", "s2"])
  })
})

describe("the texts of the link", () => {
  it("a delegation is marked as the Hub's on the owner's behalf and carries the files", () => {
    const text = buildDelegationText({ message: "Проработать админку", files: ["/srv/shots/a.png"], projectName: "Contour" })
    expect(text.startsWith(HUB_DELEGATION_PREFIX)).toBe(true)
    expect(text).toContain("Проработать админку")
    expect(text).toContain("- /srv/shots/a.png")
    expect(text).toContain("closing answer of this turn goes back to the Hub")
    expect(detectAgentMessage(text)).toMatchObject({ kind: "relay", origin: { kind: "agent", from: "Hub" }, summary: "Проработать админку" })
    expect(buildDelegationText({ message: "x" })).not.toContain("Files from the owner")
  })

  it("the Hub's notice tells it to answer the owner once and what to offer after a failure", () => {
    const prompt = buildNoticePrompt([{ text: "[Task update] \"A\" (t1) is failed." }])
    expect(prompt).toContain("one to three plain sentences")
    expect(prompt).toContain("action=delegate")
    expect(detectAgentMessage(prompt)).toMatchObject({ kind: "notice" })
  })
})

describe("closing answer of a turn with merged delegations", () => {
  it("reaches the Hub once, not once per delegation", () => {
    const store: Record<string, unknown> = {}
    vi.mocked(kv.getJson).mockImplementation(((key: string) => store[key] ?? null) as never)
    vi.mocked(kv.setJson).mockImplementation(((key: string, value: unknown) => { store[key] = value }) as never)
    rememberDelegation("i1", { subChatId: "s1", project: "P" })
    rememberDelegation("i2", { subChatId: "s1", project: "P" })
    rememberDelegation("i3", { subChatId: "s2", project: "P" })
    const notify = vi.fn()
    relayDelegationAnswer(["i1", "i2", "i3"], { failed: false, errorText: null }, "done", { notify } as never)
    expect(notify).toHaveBeenCalledTimes(2)
    expect(notify.mock.calls.map(c => c[0].subChatId).sort()).toEqual(["s1", "s2"])
  })
})

describe("a notice stays until the Hub has it", () => {
  function world() {
    let stored: HubNotice[] = []
    const turns: HubTurn[] = []
    const heard: Array<(value: boolean) => void> = []
    let inTheWay: (() => void) | null = null
    const state = { busy: false }
    const notices = new HubNotices({
      load: () => stored, save: (list) => { stored = list },
      start: async (turn) => {
        if (state.busy) return { busyUntil: new Promise<void>((resolve) => { inTheWay = resolve }) }
        turns.push(turn)
        return { runId: `run-${turns.length}` }
      },
      heard: () => new Promise<boolean>((resolve) => heard.push(resolve)),
      now: () => Date.now(), coalesceMs: 1000, retryMs: 60_000,
    })
    return { notices, turns, heard, state, free: () => { state.busy = false; inTheWay!() }, stored: () => stored }
  }

  it("goes as soon as the turn in the way ends, not a whole retry later", async () => {
    const w = world()
    w.state.busy = true
    w.notices.notify({ text: "A done", from: "A", status: "done" })
    await vi.advanceTimersByTimeAsync(1100)
    expect(w.turns).toHaveLength(0)
    w.free()
    await vi.advanceTimersByTimeAsync(1100)
    expect(w.turns).toHaveLength(1)
  })

  it("is not sent again while its turn goes on, and leaves the queue when that turn is over", async () => {
    const w = world()
    w.notices.notify({ text: "A done", from: "A", status: "done" })
    await vi.advanceTimersByTimeAsync(1100)
    w.notices.notify({ text: "B done", from: "B", status: "done" })
    await vi.advanceTimersByTimeAsync(1100)
    expect(w.turns.map((turn) => turn.prompt.includes("A done"))).toEqual([true, false])
    w.heard[0]!(true)
    w.heard[1]!(true)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(w.turns).toHaveLength(2)
    expect(w.stored()).toEqual([])
  })

  it("is told again when its turn was cut before the Hub spoke, a few times at most", async () => {
    const w = world()
    w.notices.notify({ text: "A done", from: "A", status: "done" })
    for (let turn = 0; turn < 3; turn += 1) {
      await vi.advanceTimersByTimeAsync(1100)
      w.heard[turn]!(false)
      await vi.advanceTimersByTimeAsync(0)
    }
    await vi.advanceTimersByTimeAsync(120_000)
    expect(w.turns).toHaveLength(3)
    expect(new Set(w.turns.map((turn) => turn.clientMessageId)).size).toBe(3)
    expect(w.stored()).toEqual([])
  })

  it("after a restart the turn of the last process is asked about, not repeated blindly", async () => {
    const w = world()
    w.notices.notify({ text: "A done", from: "A", status: "done" })
    await vi.advanceTimersByTimeAsync(1100)
    w.notices.resume()
    await vi.advanceTimersByTimeAsync(5000)
    expect(w.turns).toHaveLength(1)
    w.heard.at(-1)!(true)
    await vi.advanceTimersByTimeAsync(5000)
    expect(w.turns).toHaveLength(1)
    expect(w.stored()).toEqual([])
  })

  it("a turn that reports work asked in Telegram names the asking chat in its id, and two chats never share one", async () => {
    const w = world()
    w.notices.notify({ text: "A done", from: "A", status: "done", telegram: "-100500:7" })
    w.notices.notify({ text: "B done", from: "B", status: "done" })
    await vi.advanceTimersByTimeAsync(1100)
    expect(w.turns).toHaveLength(2)
    expect(w.turns[0]!.clientMessageId.startsWith("hub-notice:tg:-100500:7/")).toBe(true)
    expect(w.turns[0]!.prompt).not.toContain("B done")
    expect(w.turns[1]!.clientMessageId.startsWith("hub-notice:tg:")).toBe(false)
  })
})

describe("a report whose turn failed", () => {
  function world() {
    let stored: HubNotice[] = []
    const turns: Array<HubTurn & { at: number }> = []
    const heard: Array<(value: boolean | "failed") => void> = []
    const deps = {
      load: () => stored, save: (list: HubNotice[]) => { stored = list },
      start: async (turn: HubTurn) => { turns.push({ ...turn, at: Date.now() }); return { runId: `run-${turns.length}` } },
      heard: () => new Promise<boolean | "failed">((resolve) => heard.push(resolve)),
      now: () => Date.now(), coalesceMs: 1000, retryMs: 5000,
    }
    const fail = async () => { heard.at(-1)!("failed"); await vi.advanceTimersByTimeAsync(0) }
    return { notices: new HubNotices(deps as never), again: () => new HubNotices(deps as never), turns, heard, fail, stored: () => stored }
  }
  const HOUR = 3_600_000

  it("stays pending and is retried with a growing, capped pause, past the hours a limit lasts", async () => {
    const w = world()
    w.notices.notify({ text: "A done", from: "A", status: "done" })
    await vi.advanceTimersByTimeAsync(1100)
    for (let turn = 0; turn < 10; turn += 1) {
      await w.fail()
      expect(w.stored()).toHaveLength(1)
      const before = w.turns.length
      await vi.advanceTimersByTimeAsync(30_000)
      expect(w.turns).toHaveLength(before)
      await vi.advanceTimersByTimeAsync(HOUR)
      expect(w.turns).toHaveLength(before + 1)
    }
    expect(new Set(w.turns.map((turn) => turn.clientMessageId)).size).toBe(w.turns.length)
    w.heard.at(-1)!(true)
    await vi.advanceTimersByTimeAsync(10 * HOUR)
    expect(w.turns).toHaveLength(11)
    expect(w.stored()).toEqual([])
  })

  it("goes right after a turn that succeeded, and only once", async () => {
    const w = world()
    w.notices.notify({ text: "A done", from: "A", status: "done" })
    await vi.advanceTimersByTimeAsync(1100)
    await w.fail()
    w.notices.nudge()
    await vi.advanceTimersByTimeAsync(1100)
    expect(w.turns).toHaveLength(2)
    w.notices.nudge()
    await vi.advanceTimersByTimeAsync(1100)
    w.heard.at(-1)!(true)
    await vi.advanceTimersByTimeAsync(10 * HOUR)
    expect(w.turns).toHaveLength(2)
  })

  it("survives a restart: the turn of the last process failed, the report is still owed", async () => {
    const w = world()
    w.notices.notify({ text: "A done", from: "A", status: "done" })
    await vi.advanceTimersByTimeAsync(1100)
    const next = w.again()
    next.resume()
    await w.fail()
    await vi.advanceTimersByTimeAsync(HOUR)
    expect(w.turns).toHaveLength(2)
    expect(w.turns[1]!.prompt).toContain("A done")
  })
})
