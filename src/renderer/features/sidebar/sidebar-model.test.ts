import { describe, expect, it } from "vitest"
import { buildSidebarModel, filterSidebarProjects, SIDEBAR_CHAT_LIMIT, type SidebarModelInput } from "./sidebar-model"
import { makeProjects, PROJECTS, type FixtureChat } from "../work-projects/__tests__/fixtures"

const base = { archivedProjectIds: new Set<string>(), selectedChatId: null, fallbackProjectId: null }
const build = (extra: Partial<Parameters<typeof buildSidebarModel>[0]> = {}, input = PROJECTS) => buildSidebarModel({ ...base, workProjects: makeProjects(input), ...extra })

describe("buildSidebarModel", () => {
  it("lists all the work projects: waiting for the owner first, then working, then by last activity", () => {
    const model = build()
    expect(model.projects.map((p) => p.id)).toEqual(["wait1", "work1", "idle2", "idle1"])
    expect(model.projects.map((p) => [p.waiting, p.working])).toEqual([[true, false], [false, true], [false, false], [false, false]])
  })

  it("puts the pinned projects first, in pin order, whatever their state; the others keep their order", () => {
    const model = build({ pinnedProjectIds: ["idle1", "work1", "gone"] })
    expect(model.projects.map((p) => p.id)).toEqual(["idle1", "work1", "wait1", "idle2"])
    expect(model.projects.map((p) => p.pinned)).toEqual([true, true, false, false])
    // An archived project is not listed even when it is pinned
    expect(build({ pinnedProjectIds: ["idle1"], archivedProjectIds: new Set(["idle1"]) }).projects.map((p) => p.id)).toEqual(["wait1", "work1", "idle2"])
  })

  it("leaves out archived projects, and private ones unless the owner pinned them", () => {
    const input = [...PROJECTS, { id: "priv", name: "Личное", visibility: "private" as const, chats: [] }]
    expect(build({ archivedProjectIds: new Set(["idle1"]) }, input).projects.map((p) => p.id)).toEqual(["wait1", "work1", "idle2"])
    const pinned = build({ pinnedProjectIds: ["priv"], privateAccess: true }, input)
    expect(pinned.projects.map((p) => p.id)).toEqual(["priv", "wait1", "work1", "idle2", "idle1"])
    expect(pinned.projects[0]).toMatchObject({ private: true, pinned: true })
    expect(pinned.projects[0]!.locked).toBeUndefined()
  })

  it("shows a pinned private project as a locked row while the code is closed, by name only", () => {
    const input = [...PROJECTS, { id: "priv", name: "Личное", visibility: "private" as const, chats: [] }]
    const closed = build({ pinnedProjectIds: ["idle2", "priv", "hidden"], privateAccess: false, lockedPinned: [{ id: "hidden", name: "Скрытый" }] }, input)
    expect(closed.projects.map((p) => [p.id, p.locked ?? false])).toEqual([["idle2", false], ["priv", true], ["hidden", true], ["wait1", false], ["work1", false], ["idle1", false]])
    expect(closed.projects.find((p) => p.id === "priv")!.chatNames).toEqual([])
    // not pinned: nothing of it at all
    expect(build({ privateAccess: false }, input).projects.map((p) => p.id)).not.toContain("priv")
  })

  it("orders by the last message, or by the order the owner dragged", () => {
    const ids = (order: SidebarModelInput["order"]) => build({ order }).projects.map((p) => p.id)
    // by activity: waiting first, then working
    expect(ids({ sort: "activity", ids: [] })).toEqual(["wait1", "work1", "idle2", "idle1"])
    // by the last message only: the state does not lift a project
    expect(ids({ sort: "recent", ids: [] })).toEqual(["work1", "wait1", "idle2", "idle1"])
    // by hand: the dragged order, new projects after it
    expect(ids({ sort: "manual", ids: ["idle2", "work1"] })).toEqual(["idle2", "work1", "wait1", "idle1"])
    // pinned projects stay first, and follow the dragged order among themselves
    expect(build({ order: { sort: "manual", ids: ["work1", "idle1"] }, pinnedProjectIds: ["idle1", "work1"] }).projects.map((p) => p.id)).toEqual(["work1", "idle1", "wait1", "idle2"])
  })

  it("lists archived projects apart (most recent first) and leaves private ones out", () => {
    const input = [...PROJECTS, { id: "priv", name: "Личное", visibility: "private" as const, chats: [] }]
    const model = build({ archivedProjectIds: new Set(["idle1", "idle2", "priv"]) }, input)
    // A private project that is in the archived set stays out, as on «Все проекты»
    expect(model.archivedProjects.map((p) => p.id)).toEqual(["idle2", "idle1"])
    expect(model.archivedProjects.map((p) => p.private ?? false)).toEqual([false, false])
    expect(build().archivedProjects).toEqual([])
  })

  it("takes the waiting state from the page's model: a project waits when any of its chats does", () => {
    const wp = makeProjects([{ id: "a", name: "A", chats: [{ id: "a1", name: "x", minutes: 5, state: "wait" }] }, { id: "b", name: "B", chats: [{ id: "b1", name: "y", minutes: 1 }] }])
    expect(buildSidebarModel({ ...base, workProjects: wp }).projects.map((p) => [p.id, p.waiting])).toEqual([["a", true], ["b", false]])
  })

  it("opens the project of the selected chat and shows its chats, waiting first, without the main chat", () => {
    const model = build({ selectedChatId: "c2" })
    expect(model.openProjectId).toBe("wait1")
    expect(model.chats[0]).toMatchObject({ id: "c1", waiting: true })
    expect(model.chats.map((c) => c.id).sort()).toEqual(["c1", "c2", "c3"])
    expect(model.moreCount).toBe(0)
  })

  it("owns the main chat too: its project opens when the main chat is selected, with no row for it", () => {
    const model = build({ selectedChatId: "wait1-main" })
    expect(model.openProjectId).toBe("wait1")
    expect(model.chats.map((c) => c.id).sort()).toEqual(["c1", "c2", "c3"])
  })

  it("a waiting main chat marks the project, not a row", () => {
    const wp = makeProjects([{ id: "a", name: "A", chats: [{ id: "a1", name: "x", minutes: 5 }] }])
    wp[0]!.chats[0]!.state = "wait"
    wp[0]!.state = "wait"
    const model = buildSidebarModel({ ...base, workProjects: wp, selectedChatId: "a-main" })
    expect(model.projects[0]!.waiting).toBe(true)
    expect(model.chats.map((c) => c.id)).toEqual(["a1"])
  })

  it("shows at most five chats, keeps the open chat among them, and counts the rest", () => {
    const chats: FixtureChat[] = Array.from({ length: 8 }, (_, i) => ({ id: `x${i}`, name: `chat ${i}`, minutes: i + 1 }))
    const model = build({ selectedChatId: "x7" }, [{ id: "a", name: "A", chats }])
    expect(model.chats).toHaveLength(SIDEBAR_CHAT_LIMIT)
    expect(model.chats.some((c) => c.id === "x7")).toBe(true)
    expect(model.moreCount).toBe(8 - SIDEBAR_CHAT_LIMIT)
  })

  it("has no open project at the workspace root, and falls back to the new-chat form's project", () => {
    expect(build().openProjectId).toBeNull()
    expect(build({ fallbackProjectId: "work1" }).openProjectId).toBe("work1")
    expect(build({ selectedChatId: "gone", fallbackProjectId: "work1" }).openProjectId).toBeNull()
  })
})

describe("filterSidebarProjects", () => {
  it("matches a project by its name or by any of its chat names, ignoring case", () => {
    const rows = build().projects
    expect(filterSidebarProjects(rows, "").map((p) => p.id)).toHaveLength(4)
    expect(filterSidebarProjects(rows, "  CATALOG ").map((p) => p.id)).toEqual(["wait1"])
    expect(filterSidebarProjects(rows, "договора").map((p) => p.id)).toEqual(["work1"])
    expect(filterSidebarProjects(rows, "тарифы").map((p) => p.id)).toEqual(["idle1"])
    expect(filterSidebarProjects(rows, "zzz")).toEqual([])
  })
})
