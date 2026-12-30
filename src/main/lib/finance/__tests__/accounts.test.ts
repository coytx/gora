import Database from "better-sqlite3"
import { drizzle } from "drizzle-orm/better-sqlite3"
import { migrateDatabase, REPO_MIGRATIONS_DIR } from "../../db/migrate"
import { beforeEach, describe, expect, it, vi } from "vitest"
import * as schema from "../../db/schema"

let db: ReturnType<typeof drizzle<typeof schema>>
vi.mock("../../db", async (orig) => ({ ...(await orig<object>()), getDatabase: () => db, isDatabaseOpen: () => true }))

const { financeRouter } = await import("../../trpc/routers/finance")
const caller = () => financeRouter.createCaller({ getWindow: () => null, identity: { kind: "internal", source: "test" } } as never)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-10-24T12:00:00Z") })
  db = drizzle(new Database(":memory:"), { schema })
  migrateDatabase(db, REPO_MIGRATIONS_DIR)
})

describe("finance accounts", () => {
  it("creates with validation (Russian errors), updates, archives and reorders", async () => {
    const api = caller()
    await expect(api.accountsCreate({ name: "  ", currency: "RUB" })).rejects.toThrow("Нужно название счёта")
    await expect(api.accountsCreate({ name: "Карта", currency: "рубли" })).rejects.toThrow()
    await expect(api.accountsCreate({ name: "Карта", currency: "R1" })).rejects.toThrow("Валюта")
    const a = await api.accountsCreate({ name: "Карта", currency: "rub", balance: 1000 })
    const b = await api.accountsCreate({ name: "Наличные", currency: "RUB" })
    const c = await api.accountsCreate({ name: "Вклад", currency: "USD", balance: -50 })
    expect(a.currency).toBe("RUB")
    expect((await api.accountsList()).map((x) => x.name)).toEqual(["Карта", "Наличные", "Вклад"])

    const updated = await api.accountsUpdate({ id: a.id, name: " Карта Т ", balance: 2500 })
    expect(updated).toMatchObject({ name: "Карта Т", balance: 2500 })
    await expect(api.accountsUpdate({ id: "missing", name: "x" })).rejects.toThrow("Счёт не найден")

    await api.accountsArchive({ id: b.id, archived: true })
    expect((await api.accountsList()).map((x) => x.name)).toEqual(["Карта Т", "Вклад"])
    expect((await api.accountsList({ includeArchived: true })).find((x) => x.id === b.id)?.archivedAt).toBeInstanceOf(Date)
    await api.accountsArchive({ id: b.id, archived: false })

    await api.accountsReorder({ ids: [c.id, a.id] })
    expect((await api.accountsList()).map((x) => x.name)).toEqual(["Вклад", "Карта Т", "Наличные"])
    await expect(api.accountsReorder({ ids: [c.id, c.id] })).rejects.toThrow("повторяются")
    await expect(api.accountsReorder({ ids: ["nope"] })).rejects.toThrow("Счёт не найден")
  })

  it("soft-deletes an account (hidden from list and net worth) and restores it", async () => {
    const api = caller()
    const a = await api.accountsCreate({ name: "Карта", currency: "RUB", balance: 10_000 })
    expect((await api.liabilities.overview({})).totals.find((t) => t.currency === "RUB")?.assets).toBe(10_000)
    await api.accountsDelete({ id: a.id })
    expect(await api.accountsList({ includeArchived: true })).toEqual([])
    expect((await api.liabilities.overview({})).totals.find((t) => t.currency === "RUB")?.assets ?? 0).toBe(0)
    await expect(api.accountsUpdate({ id: a.id, name: "x" })).rejects.toThrow("Счёт не найден")
    await expect(api.transactionsCreate({ accountId: a.id, type: "expense", amount: 100, date: Date.now() })).rejects.toThrow("Счёт не найден")
    await api.accountsRestore({ id: a.id })
    expect((await api.accountsList()).map((x) => x.id)).toEqual([a.id])
    await expect(api.accountsRestore({ id: "missing" })).rejects.toThrow("Счёт не найден")
  })
})

describe("finance transactions", () => {
  it("validates, edits, soft-deletes and restores operations", async () => {
    const api = caller()
    const acc = await api.accountsCreate({ name: "Карта", currency: "RUB" })
    await expect(api.transactionsCreate({ type: "gift", amount: 100, date: Date.now() })).rejects.toThrow("Неизвестный тип операции")
    await expect(api.transactionsCreate({ type: "expense", amount: 0, date: Date.now() })).rejects.toThrow("больше нуля")
    const tx = await api.transactionsCreate({ accountId: acc.id, type: "expense", amount: 1500, category: " Еда ", date: Date.parse("2026-10-20T10:00:00Z") })
    expect(tx).toMatchObject({ category: "Еда", accountId: acc.id })

    const edited = await api.transactionsUpdate({ id: tx.id, type: "income", amount: 2000, note: "Возврат", accountId: null })
    expect(edited).toMatchObject({ type: "income", amount: 2000, note: "Возврат", accountId: null })
    await expect(api.transactionsUpdate({ id: tx.id, amount: -1 })).rejects.toThrow("больше нуля")
    await expect(api.transactionsUpdate({ id: "missing", amount: 1 })).rejects.toThrow("Операция не найдена")

    await api.transactionsDelete({ id: tx.id })
    expect(await api.transactionsList({})).toEqual([])
    await expect(api.transactionsUpdate({ id: tx.id, amount: 5 })).rejects.toThrow("Операция не найдена")
    await api.transactionsRestore({ id: tx.id })
    expect((await api.transactionsList({})).map((t) => t.id)).toEqual([tx.id])
  })
})

describe("account balance follows operations", () => {
  it("income adds, expense takes, edit/delete/restore move it back", async () => {
    const api = caller()
    const a = await api.accountsCreate({ name: "1Pay", currency: "USD", balance: 41000 })
    const b = await api.accountsCreate({ name: "Нал", currency: "USD", balance: 0 })
    const bal = async (id: string) => (await api.accountsList()).find((x) => x.id === id)!.balance
    const tx = await api.transactionsCreate({ accountId: a.id, type: "expense", amount: 41000, date: Date.now() })
    expect(await bal(a.id)).toBe(0)
    await api.transactionsCreate({ accountId: a.id, type: "income", amount: 500, date: Date.now() })
    expect(await bal(a.id)).toBe(500)
    await api.transactionsUpdate({ id: tx.id, amount: 1000 })
    expect(await bal(a.id)).toBe(40500)
    await api.transactionsUpdate({ id: tx.id, accountId: b.id })
    expect(await bal(a.id)).toBe(41500)
    expect(await bal(b.id)).toBe(-1000)
    await api.transactionsDelete({ id: tx.id })
    expect(await bal(b.id)).toBe(0)
    await api.transactionsRestore({ id: tx.id })
    expect(await bal(b.id)).toBe(-1000)
    await api.transactionsRestore({ id: tx.id })
    expect(await bal(b.id)).toBe(-1000)
  })
})
