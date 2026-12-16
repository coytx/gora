import { describe, expect, it } from "vitest"
import type { KvSqlite } from "../../db/kv"
import { readSidebarOrder, writeSidebarOrder, SIDEBAR_ORDER_KEY } from "../sidebar-order"

function memoryKv(): KvSqlite & { rows: Map<string, string | null> } {
  const rows = new Map<string, string | null>()
  return { rows, prepare: (sql: string) => ({ get: (key: unknown) => (rows.has(key as string) ? { value: rows.get(key as string) } : undefined), all: () => [], run: (key: unknown, value: unknown) => { if (sql.startsWith("INSERT")) rows.set(key as string, value as string | null); return undefined } }) }
}

describe("sidebar order", () => {
  it("defaults to activity with no dragged order and survives a corrupt value", () => {
    const sqlite = memoryKv()
    expect(readSidebarOrder(sqlite)).toEqual({ sort: "activity", ids: [] })
    sqlite.rows.set(SIDEBAR_ORDER_KEY, "{nope")
    expect(readSidebarOrder(sqlite)).toEqual({ sort: "activity", ids: [] })
    sqlite.rows.set(SIDEBAR_ORDER_KEY, JSON.stringify({ sort: "weird", ids: ["a", 3, "a", ""] }))
    expect(readSidebarOrder(sqlite)).toEqual({ sort: "activity", ids: ["a"] })
  })
  it("a change keeps what it does not name and drops projects that are gone", () => {
    const sqlite = memoryKv()
    expect(writeSidebarOrder({ sort: "manual", ids: ["a", "gone", "b", "a"] }, { sqlite, existing: new Set(["a", "b"]) })).toEqual({ sort: "manual", ids: ["a", "b"] })
    expect(writeSidebarOrder({ sort: "recent" }, { sqlite })).toEqual({ sort: "recent", ids: ["a", "b"] })
    expect(readSidebarOrder(sqlite)).toEqual({ sort: "recent", ids: ["a", "b"] })
  })
})
