import Database from "better-sqlite3"
import { drizzle } from "drizzle-orm/better-sqlite3"
import { migrateDatabase, REPO_MIGRATIONS_DIR } from "../../db/migrate"
import { eq } from "drizzle-orm"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as schema from "../../db/schema"
import { financeAccounts, financeTransactions, people, reminders } from "../../db/schema"
import { createLiabilityService, type LiabilityService } from "../liabilities"
import { createLiabilitiesToolHandler } from "../../life/hub-finance-tool"

let db: ReturnType<typeof drizzle<typeof schema>>
let service: LiabilityService
let clock = Date.parse("2026-10-24T09:00:00Z")

beforeEach(() => {
  clock = Date.parse("2026-10-24T09:00:00Z")
  db = drizzle(new Database(":memory:"), { schema })
  migrateDatabase(db, REPO_MIGRATIONS_DIR)
  service = createLiabilityService(() => db as never, () => clock)
  db.insert(people).values({ id: "p1", name: "Саша" }).run()
})

afterEach(() => { vi.useRealTimers() })

const plain = (text: string) => text.replace(/[\s\u00a0\u202f]/g, "")
const openReminders = (id: string) => db.select().from(reminders).where(eq(reminders.liabilityId, id)).all().filter((r) => r.status === "open").sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime())

describe("liabilities service", () => {
  it("debt to a Досье person: reminders 3 and 1 day before the due date, payment, auto-close", () => {
    const debt = service.create({ kind: "debt", personName: "саша", amount: 500_000, dueDate: "2026-11-01", timeZone: "Europe/Moscow" })
    expect(debt).toMatchObject({ personId: "p1", counterparty: "Саша", direction: "i_owe", name: "Долг Саша", currency: "RUB" })
    expect(debt.status.nextPayment).toEqual({ date: "2026-11-01", amount: 500_000 })
    const rs = openReminders(debt.id)
    expect(rs.map((r) => r.dueAt.toISOString())).toEqual(["2026-10-29T07:00:00.000Z", "2026-10-31T07:00:00.000Z"])
    expect(plain(rs[0]!.title)).toContain("ВернутьдолгСаша:5000₽")
    expect(rs[0]).toMatchObject({ source: "finance", personId: "p1", timeZone: "Europe/Moscow" })

    const partial = service.addPayment({ liabilityId: debt.id, amount: 200_000 })
    expect(partial.liability.status.remaining).toBe(300_000)
    expect(openReminders(debt.id).every((r) => plain(r.title).includes("3000"))).toBe(true)

    const done = service.addPayment({ liabilityId: debt.id })
    expect(done.payment.amount).toBe(300_000)
    expect(done.liability.closed).toBe(true)
    expect(openReminders(debt.id)).toHaveLength(0)
    expect(service.list()).toHaveLength(0)
    service.deletePayment(done.payment.id)
    expect(service.detail(debt.id).closed).toBe(false)
    expect(openReminders(debt.id)).toHaveLength(2)
  })

  it("reminder sync is idempotent and configurable", () => {
    const debt = service.create({ kind: "debt", direction: "owed_to_me", counterparty: "Петя", amount: 100_000, dueDate: "2026-11-10", remindDays: [7, 0] })
    const first = openReminders(debt.id).map((r) => r.id)
    expect(first).toHaveLength(2)
    expect(openReminders(debt.id)[0]!.title).toContain("Петя должен вернуть")
    service.syncAllReminders(true)
    expect(openReminders(debt.id).map((r) => r.id)).toEqual(first)
    service.update({ id: debt.id, remindDays: [] })
    expect(openReminders(debt.id)).toHaveLength(0)
  })

  it("loan with a linked account payment; overview totals and net worth", () => {
    db.insert(financeAccounts).values({ id: "a1", name: "Карта", currency: "RUB", balance: 20_000_000 }).run()
    const loan = service.create({ kind: "loan", name: "Машина", amount: 100_000_000, annualRate: 12, termMonths: 12, startDate: "2026-10-01" })
    expect(loan.status.nextPayment).toEqual({ date: "2026-11-01", amount: 8_884_879 })
    expect(loan.schedule).toHaveLength(12)
    expect(loan.schedule[0]!.state).toBe("next")
    const card = service.create({ kind: "credit_card", name: "Tinkoff", creditLimit: 30_000_000, balance: 5_000_000, statementDay: 10, paymentDueDay: 30, minPaymentPercent: 5, graceDays: 55 })
    expect(card.status.card).toMatchObject({ available: 25_000_000, graceEnd: "2026-12-04", minPayment: 250_000 })
    service.create({ kind: "debt", direction: "owed_to_me", counterparty: "Петя", amount: 1_000_000 })

    const { payment, liability } = service.addPayment({ liabilityId: loan.id, accountId: "a1", date: "2026-10-30" })
    expect(payment.transactionId).toBeTruthy()
    expect(db.select().from(financeTransactions).where(eq(financeTransactions.id, payment.transactionId!)).get()).toMatchObject({ type: "expense", amount: 8_884_879, category: "Кредит" })
    expect(liability.status.remaining).toBe(100_000_000 - 7_884_879)
    expect(liability.status.nextPayment?.date).toBe("2026-12-01")

    const o = service.overview()
    const rub = o.totals.find((t) => t.currency === "RUB")!
    expect(rub.totalDebt).toBe(100_000_000 - 7_884_879 + 5_000_000)
    expect(rub.owedToMe).toBe(1_000_000)
    expect(rub.monthlyObligations).toBe(8_884_879 + 250_000)
    // The payment left the account, so its balance went down by it.
    expect(db.select().from(financeAccounts).where(eq(financeAccounts.id, "a1")).get()!.balance).toBe(20_000_000 - 8_884_879)
    expect(rub.netWorth).toBe(20_000_000 - 8_884_879 + 1_000_000 - rub.totalDebt)
    expect(o.upcoming.map((u) => u.name)).toEqual(["Tinkoff"])
  })

  it("validates input", () => {
    expect(() => service.create({ kind: "loan", amount: 100 })).toThrow("срок")
    expect(() => service.create({ kind: "credit_card" })).toThrow("лимит")
    expect(() => service.create({ kind: "debt", amount: 100, dueDate: "2026-13-01" })).toThrow("ГГГГ-ММ-ДД")
  })
})

describe("liabilities hub tool", () => {
  it("«добавь долг Саше 5000» and «внёс платёж по кредиту»", async () => {
    // The tool dates a payment by the real clock; pin it to the service's.
    vi.useFakeTimers({ toFake: ["Date"], now: clock })
    const tool = createLiabilitiesToolHandler({ deviceContext: { timeZone: "Europe/Moscow" } as never }, () => service)
    const created = JSON.parse((await tool({ action: "create", kind: "debt", direction: "i_owe", personName: "Саша", amount: 5000 })).content[0]!.text)
    expect(created.liability.counterparty).toBe("Саша")
    expect(plain(created.liability.remaining)).toBe("5000₽")
    await tool({ action: "create", kind: "loan", name: "Кредит на машину", amount: 600000, annualRate: 10, termMonths: 24, startDate: "2026-10-05" })
    const paid = JSON.parse((await tool({ action: "payment", query: "кредиту" })).content[0]!.text)
    expect(paid.status).toBe("recorded")
    expect(paid.payment.date).toBe("2026-10-24")
    const ambiguous = JSON.parse((await tool({ action: "payment", query: "" })).content[0]!.text)
    expect(ambiguous.error).toBeTruthy()
    const toSasha = JSON.parse((await tool({ action: "payment", query: "Саше", amount: 1000 })).content[0]!.text)
    expect(plain(toSasha.liability.remaining)).toBe("4000₽")
    const overview = JSON.parse((await tool({ action: "overview" })).content[0]!.text)
    expect(overview.totals[0].currency).toBe("RUB")
  })
})
