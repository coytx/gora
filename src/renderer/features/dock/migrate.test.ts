import { describe, expect, it } from "vitest"
import { defaultDockLayout, sanitizeDockStore } from "./dock-model"
import {
  DOCK_LEGACY_DROPPED,
  DOCK_LEGACY_MOVED,
  type DockMigrationIO,
  type LegacyKey,
  layoutFromLegacy,
  migrateDockStorage,
} from "./migrate"

/** In-memory IO: window keys and plain keys live in separate maps. */
class MemoryIO implements DockMigrationIO {
  target: string | null = null
  window = new Map<string, string>()
  plain = new Map<string, string>()
  failWrite = false
  /** Throw on the n-th removal (simulates a run cut short). */
  failRemovalAt = -1
  removals = 0

  readTarget() {
    return this.target
  }
  writeTarget(value: string) {
    if (this.failWrite) throw new Error("QuotaExceededError")
    this.target = value
  }
  readLegacy(key: LegacyKey) {
    return (key.scope === "window" ? this.window : this.plain).get(key.key) ?? null
  }
  removeLegacy(key: LegacyKey) {
    if (this.removals++ === this.failRemovalAt) throw new Error("interrupted")
    ;(key.scope === "window" ? this.window : this.plain).delete(key.key)
  }
}

function legacyIO(): MemoryIO {
  const io = new MemoryIO()
  io.window.set("overview:sidebarOpen", "true")
  io.window.set("overview:sidebarTab", JSON.stringify("files"))
  io.window.set("backgroundTasks:open", "true")
  io.window.set("terminal-sidebar-open-by-chat", JSON.stringify({ c1: true, c2: false }))
  io.window.set("agents:selectedChatId", JSON.stringify("c1"))
  io.plain.set("overview:sidebarWidth", "612")
  io.plain.set("terminal-bottom-height", "300")
  io.plain.set("agents:diffViewDisplayMode", JSON.stringify("center-peek"))
  io.plain.set("agents:fileViewerDisplayMode", JSON.stringify("full-page"))
  io.plain.set("terminal-display-mode", JSON.stringify("bottom"))
  io.plain.set("overview:widgetVisibility", "{}")
  io.plain.set("overview:widgetOrder", "{}")
  io.plain.set("unrelated", "keep")
  return io
}

function storedSeed(io: MemoryIO) {
  return sanitizeDockStore(JSON.parse(io.target!)).seed
}

describe("layoutFromLegacy", () => {
  it("maps the old keys onto the dock layout", () => {
    const layout = layoutFromLegacy(legacyIO())!
    expect(layout.right).toMatchObject({ open: true, activeUpper: "files", width: 612 })
    // The old bottom terminal lands in the «Терминал» section of the right dock, at its height
    expect(layout.sections).toEqual({ tasks: { open: true, height: 240 }, terminal: { open: true, height: 300 } })
  })

  it("returns null without old keys, so a fresh profile gets the default", () => {
    expect(layoutFromLegacy(new MemoryIO())).toBeNull()
  })

  it("ignores broken values", () => {
    const io = new MemoryIO()
    io.window.set("overview:sidebarOpen", "{not json")
    io.window.set("overview:sidebarTab", JSON.stringify("widgets"))
    io.plain.set("overview:sidebarWidth", JSON.stringify(5000))
    const layout = layoutFromLegacy(io)!
    expect(layout.right.open).toBe(true) // the default: the session panel opens by itself
    expect(layout.right.activeUpper).toBe("details")
    expect(layout.right.width).toBe(900)
  })

  it("the terminal section follows the chat that was selected", () => {
    const io = legacyIO()
    io.window.set("agents:selectedChatId", JSON.stringify("c2"))
    expect(layoutFromLegacy(io)!.sections.terminal.open).toBe(false)
  })
})

describe("migrateDockStorage", () => {
  it("writes the new key, then removes the old ones; unrelated keys stay", () => {
    const io = legacyIO()
    const result = migrateDockStorage(io)
    expect(result.carried).toBe(true)
    expect(storedSeed(io)?.right.width).toBe(612)
    for (const key of [...DOCK_LEGACY_MOVED, ...DOCK_LEGACY_DROPPED]) expect(io.readLegacy(key)).toBeNull()
    expect(io.plain.get("unrelated")).toBe("keep")
    // The selected chat is read, never removed.
    expect(io.window.get("agents:selectedChatId")).toBe(JSON.stringify("c1"))
  })

  it("is idempotent: a second run changes nothing", () => {
    const io = legacyIO()
    migrateDockStorage(io)
    const target = io.target
    // A stale old key reappearing (another window still running old code) does not overwrite the new layout.
    io.window.set("overview:sidebarOpen", "false")
    const again = migrateDockStorage(io)
    expect(again.carried).toBe(false)
    expect(io.target).toBe(target)
    expect(io.window.has("overview:sidebarOpen")).toBe(false)
    expect(migrateDockStorage(io)).toEqual({ carried: false, removed: [] })
  })

  it("keeps the new layout once written, even if the user changed it before the next run", () => {
    const io = legacyIO()
    migrateDockStorage(io)
    io.target = JSON.stringify({ v: 1, projects: { p: defaultDockLayout() } })
    migrateDockStorage(io)
    expect(sanitizeDockStore(JSON.parse(io.target!)).projects.p).toEqual(defaultDockLayout())
  })

  it("an interrupted cleanup is finished by the next run", () => {
    const io = legacyIO()
    io.failRemovalAt = 2
    const first = migrateDockStorage(io)
    expect(first.carried).toBe(true)
    const left = [...DOCK_LEGACY_MOVED, ...DOCK_LEGACY_DROPPED].filter((k) => io.readLegacy(k) !== null)
    expect(left.length).toBe(1)
    io.failRemovalAt = -1
    const second = migrateDockStorage(io)
    expect(second.carried).toBe(false)
    expect(second.removed).toEqual(left.map((k) => k.key))
    expect(storedSeed(io)?.right.width).toBe(612)
  })

  it("a failed write removes nothing and the next run carries the values over", () => {
    const io = legacyIO()
    io.failWrite = true
    const first = migrateDockStorage(io)
    expect(first.carried).toBe(false)
    expect(first.error).toMatch(/Quota/)
    expect(io.target).toBeNull()
    expect(io.window.get("overview:sidebarOpen")).toBe("true")
    io.failWrite = false
    expect(migrateDockStorage(io).carried).toBe(true)
    expect(storedSeed(io)?.right.open).toBe(true)
  })

  it("removeLegacy: false only carries the values over", () => {
    const io = legacyIO()
    const result = migrateDockStorage(io, { removeLegacy: false })
    expect(result).toEqual({ carried: true, seeded: true, removed: [] })
    expect(io.window.get("overview:sidebarOpen")).toBe("true")
    // A later full run removes them without carrying again.
    expect(migrateDockStorage(io).removed).toContain("overview:sidebarOpen")
  })

  it("a fresh profile gets an empty store without a seed", () => {
    const io = new MemoryIO()
    expect(migrateDockStorage(io)).toEqual({ carried: true, removed: [] })
    expect(JSON.parse(io.target!)).toEqual({ v: 1, projects: {} })
  })

  it("says the old panels were in use only on the run that carried them", () => {
    const io = legacyIO()
    expect(migrateDockStorage(io).seeded).toBe(true)
    expect(migrateDockStorage(io).seeded).toBeUndefined()
  })

  it("drops the old open states and widths of the removed panels", () => {
    const io = legacyIO()
    io.window.set("agents:diffSidebarOpen", JSON.stringify({ c1: true }))
    io.window.set("agents:planSidebarOpen", JSON.stringify({ s1: true }))
    io.plain.set("agents-diff-sidebar-width", "800")
    io.plain.set("overview:expandedSections", "{}")
    const { removed } = migrateDockStorage(io)
    expect(removed).toEqual(
      expect.arrayContaining(["agents:diffSidebarOpen", "agents:planSidebarOpen", "agents-diff-sidebar-width", "overview:expandedSections"]),
    )
    expect(io.window.has("agents:diffSidebarOpen")).toBe(false)
    expect(io.plain.has("agents-diff-sidebar-width")).toBe(false)
  })
})
