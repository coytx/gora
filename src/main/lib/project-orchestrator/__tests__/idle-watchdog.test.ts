import { describe, expect, it } from "vitest"
import { OWNER_REVIEW_REMIND_AT_MS, IDLE_AFTER_MS, IDLE_MAX_NUDGES, IDLE_NUDGE_GAP_MS, IDLE_RENOTIFY_MS, OWNER_ALERT_CAP_MS, OWNER_WAIT_ALERT_MS, ownerAlertGapMs, renotifyGapMs, watchIdleTasks, type IdleTask } from "../idle-watchdog"

const NOW = 1_800_000_000_000
const MIN = 60_000
const task = (over: Partial<IdleTask> = {}): IdleTask => ({
  id: "t1", title: "Home page", provider: "claude-code", status: "needs_input", idleSince: NOW - 20 * MIN, activeRun: false,
  durableWait: false, openQuestion: false, reportedBlocked: false, parkedByRestart: false, nudges: 0, ...over,
})
const watch = (tasks: IdleTask[], told: Array<[string, number]> = [], counts: Array<[string, number]> = []) =>
  watchIdleTasks({ now: NOW, tasks, told: new Map(told), toldCount: new Map(counts) })

describe("idle watchdog", () => {
  it("leaves a task alone before the idle window", () => {
    expect(watch([task({ idleSince: NOW - IDLE_AFTER_MS + MIN })])).toEqual([])
  })

  it("nudges a task idle for 15 minutes and puts a stalled row in the main agent's inbox", () => {
    const actions = watch([task()])
    expect(actions.map((a) => a.kind)).toEqual(["nudge", "inbox"])
    const nudge = actions[0] as { message: string }
    expect(nudge.message).toContain("20 minutes")
    expect(nudge.message).toContain("task_report")
    expect(actions[1]).toMatchObject({ key: "stalled:t1", taskId: "t1", decision: false })
    expect((actions[1] as { text: string }).text).toContain("[Stalled]")
  })

  it("also catches a task flagged running or stalled that has no turn", () => {
    for (const status of ["running", "stalled"] as const) expect(watch([task({ status })]).map((a) => a.kind)).toEqual(["nudge", "inbox"])
  })

  it("does not touch a task with a live turn, a durable wait or an open question", () => {
    expect(watch([task({ activeRun: true }), task({ id: "t2", durableWait: true }), task({ id: "t3", openQuestion: true })])).toEqual([])
  })

  it("does not nudge a task that reported it is blocked or was parked by a restart, and tells the main agent once an hour", () => {
    for (const over of [{ reportedBlocked: true }, { parkedByRestart: true }]) {
      const actions = watch([task(over)])
      expect(actions.map((a) => a.kind)).toEqual(["inbox"])
      expect(actions[0]).toMatchObject({ decision: true })
      expect(actions[0]).toMatchObject({ key: "stalled-again:t1", dedupeKey: "stalled:t1" })
      expect(watch([task(over)], [["stalled-again:t1", NOW - 10 * MIN]], [["stalled-again:t1", 1]])).toEqual([])
      expect(watch([task(over)], [["stalled-again:t1", NOW - IDLE_RENOTIFY_MS]], [["stalled-again:t1", 1]])).toEqual([])
    }
  })

  it("backs off a finding that stays true: the first repeat is a turn, later ones only join the next one, with growing gaps", () => {
    const over = { reportedBlocked: true }
    const gap1 = renotifyGapMs(0)
    expect(gap1).toBe(IDLE_RENOTIFY_MS)
    // told once already, an hour later: still quiet (the second gap is longer), six hours later: told again but costs no turn
    expect(watch([task(over)], [["stalled-again:t1", NOW - gap1]], [["stalled-again:t1", 1]])).toEqual([])
    const again = watch([task(over)], [["stalled-again:t1", NOW - renotifyGapMs(1)]], [["stalled-again:t1", 1]])
    expect(again).toHaveLength(1)
    expect(again[0]).toMatchObject({ kind: "inbox", decision: false })
    expect(renotifyGapMs(50)).toBe(24 * 3_600_000)
  })

  it("keeps a nudge gap and does not renotify right after a nudge", () => {
    const recent = { nudges: 1, lastNudgeAt: NOW - 5 * MIN }
    expect(watch([task(recent)])).toEqual([])
    expect(watch([task({ nudges: 1, lastNudgeAt: NOW - IDLE_NUDGE_GAP_MS })]).map((a) => a.kind)).toEqual(["nudge", "inbox"])
    expect(watch([task({ nudges: IDLE_MAX_NUDGES, lastNudgeAt: NOW - 5 * MIN })])).toEqual([])
  })

  it("repeats the owner alert with a growing gap, never more often than daily and never past a week", () => {
    const parked = task({ openQuestion: true, idleSince: NOW - 10 * 24 * 3_600_000 })
    expect(watch([parked], [["owner-wait:t1", NOW - OWNER_WAIT_ALERT_MS - MIN]], [["owner-wait:t1", 1]])).toEqual([])
    expect(watch([parked], [["owner-wait:t1", NOW - 2 * OWNER_WAIT_ALERT_MS]], [["owner-wait:t1", 1]])).toHaveLength(1)
    expect(ownerAlertGapMs(0)).toBe(OWNER_WAIT_ALERT_MS)
    expect(ownerAlertGapMs(30)).toBe(OWNER_ALERT_CAP_MS)
  })

  it("hands a task that did not answer its nudges to the main agent instead of nudging for ever", () => {
    const actions = watch([task({ nudges: IDLE_MAX_NUDGES })])
    expect(actions.map((a) => a.kind)).toEqual(["inbox"])
    expect(actions[0]).toMatchObject({ decision: true })
    expect((actions[0] as { text: string }).text).toContain("nudge(s) brought no result")
  })

  it("tells the owner about a task parked for input over a day, once a day", () => {
    const parked = task({ openQuestion: true, idleSince: NOW - OWNER_WAIT_ALERT_MS - 2 * 3_600_000 })
    const actions = watch([parked])
    expect(actions).toHaveLength(1)
    expect(actions[0]).toMatchObject({ kind: "owner", key: "owner-wait:t1" })
    expect((actions[0] as { text: string }).text).toContain("26 h")
    expect(watch([parked], [["owner-wait:t1", NOW - 3_600_000]])).toEqual([])
    expect(watch([parked], [["owner-wait:t1", NOW - OWNER_WAIT_ALERT_MS]])).toHaveLength(1)
  })

  it("does not alert the owner for a task that is not parked in needs_input, or one waiting on a durable wake", () => {
    const old = NOW - OWNER_WAIT_ALERT_MS - MIN
    expect(watch([task({ status: "stalled", openQuestion: true, idleSince: old })])).toEqual([])
    expect(watch([task({ durableWait: true, idleSince: old })])).toEqual([])
    expect(watch([task({ openQuestion: true, idleSince: NOW - 23 * 3_600_000 })])).toEqual([])
  })
})

describe("a result that waits for the owner's look", () => {
  const review = (over: Partial<IdleTask> = {}) => task({ durableWait: true, ownerReview: true, ...over })

  it("is told to the owner after 30 minutes although a durable timer is set", () => {
    expect(watch([review({ idleSince: NOW - 20 * MIN })])).toEqual([])
    const actions = watch([review({ idleSince: NOW - 31 * MIN })])
    expect(actions).toHaveLength(1)
    expect(actions[0]).toMatchObject({ kind: "owner", key: "owner-review:t1", taskId: "t1" })
    expect((actions[0] as { text: string }).text).toContain("ready for your look")
  })

  it("repeats after 2 h and 6 h, then once a day", () => {
    expect(OWNER_REVIEW_REMIND_AT_MS).toEqual([30 * MIN, 120 * MIN, 360 * MIN])
    expect(watch([review({ idleSince: NOW - 90 * MIN })], [["owner-review:t1", NOW - 60 * MIN]], [["owner-review:t1", 1]])).toEqual([])
    expect(watch([review({ idleSince: NOW - 125 * MIN })], [["owner-review:t1", NOW - 90 * MIN]], [["owner-review:t1", 1]]).map((a) => a.kind)).toEqual(["owner"])
    expect(watch([review({ idleSince: NOW - 361 * MIN })], [["owner-review:t1", NOW - 240 * MIN]], [["owner-review:t1", 2]]).map((a) => a.kind)).toEqual(["owner"])
    expect(watch([review({ idleSince: NOW - 400 * MIN })], [["owner-review:t1", NOW - 39 * MIN]], [["owner-review:t1", 3]])).toEqual([])
    expect(watch([review({ idleSince: NOW - 3000 * MIN })], [["owner-review:t1", NOW - OWNER_WAIT_ALERT_MS - MIN]], [["owner-review:t1", 3]]).map((a) => a.kind)).toEqual(["owner"])
  })

  it("never nudges it, and leaves a wait on a background job untouched", () => {
    expect(watch([review({ idleSince: NOW - 31 * MIN })]).some((a) => a.kind === "nudge")).toBe(false)
    expect(watch([task({ durableWait: true, idleSince: NOW - 600 * MIN })])).toEqual([])
  })
})
