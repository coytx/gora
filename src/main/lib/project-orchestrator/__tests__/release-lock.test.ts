import Database from "better-sqlite3"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { evaluateWake, hasWorkWake, waitingFromReport } from "../waiting"
import { normalizeWake } from "../report-input"
import {
  LOCK_DEFAULT_TTL_MS, LOCK_QUEUE_GRACE_MS, acquireLock, describeLocks, heartbeatLock, listProjectLocks, lockIsFreeFor,
  holdsLockWhileWaiting, normalizeLockTarget, queuedLockTarget, releaseLock, releaseTaskLocks, sweepLocks, type LockContext,
} from "../release-lock"

describe("release locks", () => {
  let sqlite: Database.Database
  const statuses = new Map<string, string>()
  const T0 = 1_000_000_000
  const ctx = (now = T0): LockContext => ({ now, taskStatus: (id) => statuses.get(id) ?? null, sqlite })
  const P = "proj"
  const take = (taskId: string, now = T0, target = "crm-prod") => acquireLock({ projectId: P, target, taskId }, ctx(now))

  beforeEach(() => {
    sqlite = new Database(":memory:")
    sqlite.exec("CREATE TABLE hub_runtime (key text PRIMARY KEY, value text)")
    statuses.clear()
    for (const id of ["a", "b", "c"]) statuses.set(id, "running")
  })
  afterEach(() => sqlite.close())

  it("takes a free lock, and a second task for the same target is queued instead of deploying in parallel", () => {
    expect(take("a")).toMatchObject({ acquired: true, reentrant: false })
    const second = take("b")
    expect(second).toMatchObject({ acquired: false, position: 1, holder: { taskId: "a" } })
    // asking again does not queue twice
    expect(take("b")).toMatchObject({ acquired: false, position: 1 })
    expect(take("c")).toMatchObject({ acquired: false, position: 2 })
    expect(listProjectLocks(P, ctx())[0]).toMatchObject({ target: "crm-prod", holder: { taskId: "a" }, queue: [{ taskId: "b" }, { taskId: "c" }] })
  })

  it("locks are per project and per target", () => {
    take("a")
    expect(take("b", T0, "other-target")).toMatchObject({ acquired: true })
    expect(acquireLock({ projectId: "other", target: "crm-prod", taskId: "c" }, ctx())).toMatchObject({ acquired: true })
  })

  it("the holder asking again keeps it (reentrant) and a release hands the next in line the revision left live", () => {
    take("a")
    expect(take("a", T0 + 1000)).toMatchObject({ acquired: true, reentrant: true })
    take("b")
    expect(releaseLock({ projectId: P, target: "crm-prod", taskId: "a", revision: "abc123", note: "crm v2" }, ctx(T0 + 5000))).toBe(true)
    // the queue head is woken, a task that was not in line is not
    expect(lockIsFreeFor(P, "crm-prod", "b", ctx(T0 + 6000))).toBe(true)
    expect(lockIsFreeFor(P, "crm-prod", "c", ctx(T0 + 6000))).toBe(false)
    const got = take("b", T0 + 6000)
    expect(got).toMatchObject({ acquired: true, last: { taskId: "a", revision: "abc123" } })
    expect(take("c", T0 + 7000)).toMatchObject({ acquired: false, holder: { taskId: "b" } })
  })

  it("only the holder can release or heartbeat", () => {
    take("a")
    expect(releaseLock({ projectId: P, target: "crm-prod", taskId: "b" }, ctx())).toBe(false)
    expect(heartbeatLock({ projectId: P, target: "crm-prod", taskId: "b" }, ctx())).toBe(false)
    expect(heartbeatLock({ projectId: P, target: "crm-prod", taskId: "a" }, ctx(T0 + 60_000))).toBe(true)
  })

  it("is freed when the holder finishes, fails or is cancelled, and the waiter can then take it", () => {
    for (const end of ["done", "failed", "cancelled"]) {
      sqlite.exec("DELETE FROM hub_runtime")
      statuses.set("a", "running")
      take("a")
      take("b")
      statuses.set("a", end)
      expect(lockIsFreeFor(P, "crm-prod", "b", ctx(T0 + 1000))).toBe(true)
      expect(take("b", T0 + 1000)).toMatchObject({ acquired: true })
      expect(describeLocks(listProjectLocks(P, ctx(T0 + 1000)), (id) => id, T0 + 1000)[0]).toContain("held by b")
    }
  })

  it("releaseTaskLocks frees every lock of a task and drops it from queues", () => {
    take("a"); take("a", T0, "db-prod"); take("b", T0, "db-prod")
    expect(releaseTaskLocks("a", ctx(T0 + 1))).toEqual(["crm-prod", "db-prod"])
    expect(listProjectLocks(P, ctx(T0 + 1)).find((lock) => lock.target === "db-prod")).toMatchObject({ holder: null })
    releaseTaskLocks("b", ctx(T0 + 2))
    expect(queuedLockTarget(P, "b", sqlite)).toBeNull()
  })

  it("expires after its TTL without a heartbeat, but a heartbeat keeps it", () => {
    take("a"); take("b")
    expect(lockIsFreeFor(P, "crm-prod", "b", ctx(T0 + LOCK_DEFAULT_TTL_MS - 1))).toBe(false)
    expect(heartbeatLock({ projectId: P, target: "crm-prod", taskId: "a" }, ctx(T0 + LOCK_DEFAULT_TTL_MS - 1))).toBe(true)
    expect(lockIsFreeFor(P, "crm-prod", "b", ctx(T0 + LOCK_DEFAULT_TTL_MS + 1000))).toBe(false)
    expect(lockIsFreeFor(P, "crm-prod", "b", ctx(T0 + 2 * LOCK_DEFAULT_TTL_MS))).toBe(true)
  })

  it("the sweep keeps the lock of a holder that works or waits on purpose and frees a silent one", () => {
    take("a"); take("b", T0, "db-prod")
    const later = T0 + 3 * LOCK_DEFAULT_TTL_MS
    const freed = sweepLocks(ctx(later), (id) => id === "a")
    expect(freed).toEqual(["db-prod"])
    expect(listProjectLocks(P, ctx(later)).map((lock) => lock.target)).toEqual(["crm-prod"])
  })

  it("only a wait for something that ends keeps the lock alive, not an owner wait or a bare timer", () => {
    expect(holdsLockWhileWaiting({ wake: { backgroundJob: true } })).toBe(true)
    expect(holdsLockWhileWaiting({ wake: { tasks: ["x"] } })).toBe(true)
    expect(holdsLockWhileWaiting({ wake: { owner: true } })).toBe(false)
    expect(holdsLockWhileWaiting({ wake: { backgroundJob: true, owner: true } })).toBe(false)
    expect(holdsLockWhileWaiting({ wake: { afterMinutes: 600 } })).toBe(false)
    expect(holdsLockWhileWaiting(null)).toBe(false)
  })

  it("a queue head that never comes back loses its place after the grace period", () => {
    take("a"); take("b"); take("c")
    releaseLock({ projectId: P, target: "crm-prod", taskId: "a" }, ctx(T0 + 100))
    expect(take("c", T0 + 200)).toMatchObject({ acquired: false })
    expect(take("c", T0 + 100 + LOCK_QUEUE_GRACE_MS + 1)).toMatchObject({ acquired: true })
  })

  it("a dead waiter leaves the queue", () => {
    take("a"); take("b"); take("c")
    statuses.set("b", "cancelled")
    releaseLock({ projectId: P, target: "crm-prod", taskId: "a" }, ctx(T0 + 10))
    expect(take("c", T0 + 20)).toMatchObject({ acquired: true })
  })

  it("target names are normalised and bad ones refused", () => {
    expect(normalizeLockTarget("  CRM Prod ")).toBe("crm-prod")
    expect(normalizeLockTarget("")).toBeNull()
    expect(normalizeLockTarget("rm -rf;")).toBeNull()
    expect(normalizeLockTarget(7)).toBeNull()
  })
})

describe("a wait on a release lock", () => {
  it("is a work wake that the report keeps and the sweep ends when the lock is free", () => {
    expect(normalizeWake({ releaseLock: "CRM-Prod" })).toEqual({ releaseLock: "crm-prod" })
    expect(hasWorkWake({ releaseLock: "crm-prod" })).toBe(true)
    const waiting = waitingFromReport({ summary: "queued for crm-prod", wake: { releaseLock: "crm-prod" } }, 1000)
    expect(waiting).toMatchObject({ durable: true, wake: { releaseLock: "crm-prod" } })
    const probe = (free: boolean) => ({ taskStatus: () => "running", fileExists: () => false, pidAlive: () => true, lockFree: () => free })
    expect(evaluateWake(waiting, 2000, probe(false))).toEqual({ due: false })
    expect(evaluateWake(waiting, 2000, probe(true))).toMatchObject({ due: true, why: expect.stringContaining("crm-prod") })
  })
})
