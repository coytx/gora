import { describe, expect, it } from "vitest"
import {
  attributeContainer, DAY_MS, decideContainer, hasReapingInit, HOUR_MS, isForbiddenTarget, isKeepLabelled, isProtectedContainer, isSafeArtifactPath, isSafeWorktreePath, isStrictlyInside,
  overCap, porcelainCountsAsWork, selectArtifacts, selectWorktrees, zombiesByParent, type JContainer, type TaskScope, type WorktreeRow,
} from "../policy"
import { DEFAULT_JANITOR_SETTINGS, normalizeJanitorSettings } from "../settings"

const NOW = Date.UTC(2026, 11, 15, 3, 0, 0)
const S = DEFAULT_JANITOR_SETTINGS
const WT = "/srv/gora/profile/home/.gora/worktrees"

const container = (patch: Partial<JContainer> = {}): JContainer => ({
  id: "c1", name: "qa-stand", image: "node:22", status: "running", startedAt: NOW - 30 * HOUR_MS, finishedAt: null, createdAt: NOW - 30 * HOUR_MS, labels: {}, paths: [], ...patch,
})
const scope = (patch: Partial<TaskScope> = {}): TaskScope => ({ taskId: "t1", chatId: "ch1", projectId: "p1", worktreePath: `${WT}/p1/calm-owl`, ended: false, active: false, lastActivityAt: NOW - 30 * 60_000, keep: false, ...patch })

describe("container rules", () => {
  it("stops a running container when its task ended", () => {
    expect(decideContainer(container(), scope({ ended: true }), S, NOW)).toEqual({ action: "stop", reason: "task ended" })
  })
  it("stops it when the task sat idle past the setting (default 2 h), not before", () => {
    expect(decideContainer(container(), scope({ lastActivityAt: NOW - 3 * HOUR_MS }), S, NOW).action).toBe("stop")
    expect(decideContainer(container(), scope({ lastActivityAt: NOW - 90 * 60_000 }), S, NOW).action).toBe("keep")
  })
  it("a task idle setting of 0 stops only at the end", () => {
    expect(decideContainer(container(), scope({ lastActivityAt: NOW - 90 * HOUR_MS }), { ...S, taskIdleHours: 0 }, NOW).action).toBe("keep")
    expect(decideContainer(container(), scope({ ended: true }), { ...S, taskIdleHours: 0 }, NOW).action).toBe("stop")
  })
  it("never touches a task that works, or whose folder has keep-running", () => {
    expect(decideContainer(container(), scope({ ended: true, active: true }), S, NOW).action).toBe("keep")
    expect(decideContainer(container(), scope({ ended: true, keep: true }), S, NOW).action).toBe("keep")
  })
  it("removes a stopped container after 24 h, not before", () => {
    expect(decideContainer(container({ status: "exited", finishedAt: NOW - 25 * HOUR_MS }), scope({ ended: true }), S, NOW).action).toBe("remove")
    expect(decideContainer(container({ status: "exited", finishedAt: NOW - 23 * HOUR_MS }), scope({ ended: true }), S, NOW).action).toBe("keep")
  })
  it("a container nobody owns is only ever asked about", () => {
    expect(decideContainer(container({ status: "exited", finishedAt: NOW - 900 * HOUR_MS }), null, S, NOW).action).toBe("ask")
    expect(decideContainer(container(), null, S, NOW).action).toBe("ask")
  })
})

describe("keep list", () => {
  const protectedOnes: Array<Partial<JContainer>> = [
    { labels: { "gora.keep": "true" } }, { labels: { "gora.pinned": "true" } }, { labels: { "gora.pin": "1" } },
    { name: "gora-server" }, { name: "gora-web-ip" }, { name: "gora-searxng" }, { name: "demo-memory-hub" }, { name: "demo-memory-core" },
    { name: "x", image: "agentmemory/memory-hub:1.0.1-beta.2" }, { name: "x", image: "ghcr.io/coytx/gora-server:0.0.115" },
    { name: "site-blog", paths: ["/srv/sites/blog/data"] }, { name: "x", labels: { "gora.service": "yes" } }, { name: "x", labels: { "gora.local-model": "q" } },
    { name: "gora-omnivoice" }, { name: "gora-speech" }, { name: "gora-phoneme" }, { name: "x", labels: { "gora.studio-engine": "e" } },
  ]
  for (const patch of protectedOnes) {
    it(`keeps ${patch.name ?? JSON.stringify(patch.labels)}`, () => {
      const c = container(patch)
      expect(isProtectedContainer(c)).toBe(true)
      // Even when its task ended, it idled for a week and it is stopped for months.
      expect(decideContainer(c, scope({ ended: true, lastActivityAt: NOW - 200 * HOUR_MS }), S, NOW).action).toBe("keep")
      expect(decideContainer({ ...c, status: "exited", finishedAt: NOW - 9000 * HOUR_MS }, scope({ ended: true }), S, NOW).action).toBe("keep")
      expect(decideContainer(c, null, S, NOW).action).toBe("keep")
    })
  }
  it("keep label values", () => {
    expect(isKeepLabelled({ "gora.keep": "false" })).toBe(false)
    expect(isKeepLabelled({ "gora.keep": "TRUE" })).toBe(true)
  })
  it("an ordinary QA container is not protected", () => {
    expect(isProtectedContainer(container({ name: "playwright-run-7", image: "mcr.microsoft.com/playwright:v1" }))).toBe(false)
  })
})

describe("attribution", () => {
  it("a gora.task label wins and carries run and project", () => {
    const a = attributeContainer({ labels: { "gora.task": "t1", "gora.run": "r9", "gora.project": "px" }, paths: [] }, [scope()])
    expect(a).toMatchObject({ taskId: "t1", chatId: "ch1", runId: "r9", projectId: "p1", by: "label" })
  })
  it("a mount inside exactly one worktree attributes by path, the longest one", () => {
    const a = scope(); const b = scope({ taskId: "t2", chatId: "ch2", worktreePath: `${WT}/p1/calm-owl-2` })
    expect(attributeContainer({ labels: {}, paths: [`${WT}/p1/calm-owl-2/app`] }, [a, b])?.taskId).toBe("t2")
    expect(attributeContainer({ labels: {}, paths: [`${WT}/p1/calm-owl/app`] }, [a, b])?.taskId).toBe("t1")
  })
  it("a project's main folder or a prefix of a worktree name does not attribute", () => {
    expect(attributeContainer({ labels: {}, paths: ["/srv/gora/files/workspaces/coytx"] }, [scope()])).toBeNull()
    expect(attributeContainer({ labels: {}, paths: [`${WT}/p1/calm-owlet`] }, [scope()])).toBeNull()
  })
  it("a scope without a worktree never matches a path", () => {
    expect(attributeContainer({ labels: {}, paths: ["/"] }, [scope({ worktreePath: null })])).toBeNull()
  })
})

describe("path safety", () => {
  it("strictly inside", () => {
    expect(isStrictlyInside("/a/b", "/a/b/c")).toBe(true)
    expect(isStrictlyInside("/a/b", "/a/b")).toBe(false)
    expect(isStrictlyInside("/a/b", "/a/bc")).toBe(false)
    expect(isStrictlyInside("/a/b", "/a/b/../c")).toBe(false)
    expect(isStrictlyInside("/a/b", "relative/path")).toBe(false)
    expect(isStrictlyInside("/a/b", "/a/b/c\0")).toBe(false)
  })
  it("forbidden targets", () => {
    for (const p of ["/", "/srv", "/srv/sites", "/srv/sites/blog", "/srv/gora", "/root", "/etc", "relative", ""]) expect(isForbiddenTarget(p)).toBe(true)
    expect(isForbiddenTarget("/srv/gora/profile/home/.gora/worktrees/p/x")).toBe(false)
    expect(isForbiddenTarget(WT, [WT])).toBe(true)
  })
  it("a worktree path is exactly <root>/<project>/<name>", () => {
    const projects = ["/srv/gora/files/workspaces/coytx"]
    expect(isSafeWorktreePath(`${WT}/coytx/calm-owl`, WT, projects)).toBe(true)
    expect(isSafeWorktreePath(`${WT}/coytx`, WT, projects)).toBe(false)
    expect(isSafeWorktreePath(`${WT}/coytx/calm-owl/sub`, WT, projects)).toBe(false)
    expect(isSafeWorktreePath(WT, WT, projects)).toBe(false)
    expect(isSafeWorktreePath(`${WT}/../../x/y`, WT, projects)).toBe(false)
    expect(isSafeWorktreePath("/srv/gora/files/workspaces/coytx", WT, projects)).toBe(false)
    expect(isSafeWorktreePath("/srv/sites/blog/x", WT, projects)).toBe(false)
  })
  it("a worktree path equal to, or containing, a project folder is refused; inside one (the Hub's home) is fine", () => {
    expect(isSafeWorktreePath(`${WT}/coytx/calm-owl`, WT, [`${WT}/coytx/calm-owl`])).toBe(false)
    expect(isSafeWorktreePath(`${WT}/coytx/calm-owl`, WT, [`${WT}/coytx/calm-owl/inner`])).toBe(false)
    expect(isSafeWorktreePath(`${WT}/coytx/calm-owl`, WT, ["/srv/gora/profile/home"])).toBe(true)
  })
  it("an artifact path is exactly <root>/<project>/<chat>", () => {
    const root = "/srv/gora/profile/task-artifacts"
    expect(isSafeArtifactPath(`${root}/p1/c1`, root)).toBe(true)
    expect(isSafeArtifactPath(`${root}/p1`, root)).toBe(false)
    expect(isSafeArtifactPath(`${root}/p1/c1/shot.png`, root)).toBe(false)
    expect(isSafeArtifactPath(`${root}/../data/c1`, root)).toBe(false)
    expect(isSafeArtifactPath(root, root)).toBe(false)
  })
  it("status lines: .gora is not work", () => {
    expect(porcelainCountsAsWork("?? .gora/")).toBe(false)
    expect(porcelainCountsAsWork("?? .gora/notes.md")).toBe(false)
    expect(porcelainCountsAsWork(" M src/a.ts")).toBe(true)
    expect(porcelainCountsAsWork("?? new-file.ts")).toBe(true)
    expect(porcelainCountsAsWork("?? .gorazz/x")).toBe(true)
  })
})

describe("worktree selection", () => {
  const row = (patch: Partial<WorktreeRow> = {}): WorktreeRow => ({
    chatId: "c1", projectId: "p1", projectPath: "/srv/gora/files/workspaces/coytx", path: `${WT}/coytx/calm-owl`, branch: "b", taskStatus: "done", archived: false, isMain: false, pinned: false, active: false,
    lastActivityAt: NOW - 4 * DAY_MS, ...patch,
  })
  const pick = (rows: WorktreeRow[], extra: Partial<Parameters<typeof selectWorktrees>[1]> = {}) => selectWorktrees(rows, { now: NOW, idleDays: 3, worktreesRoot: WT, ...extra })
  it("takes a finished task idle more than 3 days", () => expect(pick([row()]).due).toHaveLength(1))
  it("done, failed and cancelled all count as finished", () => {
    for (const taskStatus of ["done", "failed", "cancelled"]) expect(pick([row({ taskStatus })]).due).toHaveLength(1)
  })
  it("leaves open tasks, running chats, pinned, main chats and fresh ones", () => {
    for (const patch of [{ taskStatus: "running" }, { taskStatus: "needs_input" }, { active: true }, { pinned: true }, { isMain: true }, { lastActivityAt: NOW - 2 * DAY_MS }, { taskStatus: null, archived: false }]) {
      expect(pick([row(patch as Partial<WorktreeRow>)]).due).toHaveLength(0)
    }
  })
  it("an archived chat without a task is finished", () => expect(pick([row({ taskStatus: null, archived: true })]).due).toHaveLength(1))
  it("keep-running leaves it", () => expect(pick([row()], { keep: () => true }).due).toHaveLength(0))
  it("a path that is not a worktree path is never due", () => {
    expect(pick([row({ path: "/srv/gora/files/workspaces/coytx" })]).due).toHaveLength(0)
    expect(pick([row({ path: `${WT}/coytx` })]).due).toHaveLength(0)
  })
  it("a worktree shared with a live chat stays", () => {
    expect(pick([row(), row({ chatId: "c2", taskStatus: "running" })]).due).toHaveLength(0)
    expect(pick([row(), row({ chatId: "c2" })]).due).toHaveLength(1)
  })
})

describe("artifact selection", () => {
  const root = "/srv/gora/profile/task-artifacts"
  const entry = (chatId: string, ageDays: number) => ({ path: `${root}/p1/${chatId}`, chatId, newestAt: NOW - ageDays * DAY_MS, bytes: 10 })
  it("takes folders older than 14 days, keeps newer and linked ones", () => {
    const sel = selectArtifacts([entry("old", 20), entry("new", 5), entry("linked", 40)], { now: NOW, days: 14, artifactsRoot: root, linkedChatIds: new Set(["linked"]) })
    expect(sel.due.map((e) => e.chatId)).toEqual(["old"])
    expect(sel.skipped.map((s) => s.entry.chatId).sort()).toEqual(["linked", "new"])
  })
  it("refuses an entry outside the root", () => {
    const sel = selectArtifacts([{ path: "/srv/sites/blog", chatId: "x", newestAt: 0, bytes: 1 }], { now: NOW, days: 14, artifactsRoot: root, linkedChatIds: new Set() })
    expect(sel.due).toHaveLength(0)
  })
})

describe("caches, processes, settings", () => {
  it("cap", () => { expect(overCap(11 * 1024 ** 3, 10)).toBe(true); expect(overCap(9 * 1024 ** 3, 10)).toBe(false) })
  it("zombies are grouped by parent", () => {
    const m = zombiesByParent([{ pid: 5, ppid: 2, state: "Z" }, { pid: 6, ppid: 2, state: "Z" }, { pid: 7, ppid: 3, state: "S" }])
    expect([...m.entries()]).toEqual([[2, [5, 6]]])
  })
  it("pid 1 must reap", () => {
    expect(hasReapingInit("/sbin/docker-init -- sleep infinity")).toBe(true)
    expect(hasReapingInit("sleep infinity")).toBe(false)
    expect(hasReapingInit("node server.cjs")).toBe(false)
  })
  it("settings are clamped, defaults match the brief", () => {
    expect(DEFAULT_JANITOR_SETTINGS).toMatchObject({ taskIdleHours: 2, stoppedRemoveHours: 24, localModelIdleMinutes: 30, worktreeIdleDays: 3, artifactDays: 14 })
    const bad = normalizeJanitorSettings({ worktreeIdleDays: 0, artifactDays: -5, cacheCapGb: "x", taskIdleHours: 9999, nightlyHour: 40, worktrees: "yes" })
    expect(bad.worktreeIdleDays).toBe(1)
    expect(bad.artifactDays).toBe(1)
    expect(bad.cacheCapGb).toBe(10)
    expect(bad.taskIdleHours).toBe(168)
    expect(bad.nightlyHour).toBe(23)
    expect(bad.worktrees).toBe(true)
    expect(normalizeJanitorSettings(null)).toEqual(DEFAULT_JANITOR_SETTINGS)
  })
})
