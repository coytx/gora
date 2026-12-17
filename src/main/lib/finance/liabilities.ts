/**
 * Debts, credit cards and loans: CRUD, payments history, card purchases
 * (expense transactions paid with the card), computed status (remaining,
 * next payment, card limit/grace, loan schedule), the finance
 * overview (total debt, monthly obligations, net worth) and payment reminders
 * kept in the reminders table, so they reach every device like any reminder.
 */
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm"
import { getDatabase } from "../db"
import { currentIntlLocale, tm } from "../i18n"
import {
  financeAccounts,
  financeLiabilities,
  financeLiabilityPayments,
  financeTransactions,
  people,
  reminders,
  type FinanceLiability,
  type FinanceLiabilityPayment,
} from "../db/schema"
import type { CardPurchaseFields } from "../../../shared/finance-liabilities"
import {
  addDays,
  daysBetween,
  foldLookalikes,
  isDate,
  isOwnLiability,
  liabilityStatus,
  loanScheduleFor,
  todayIn,
  zonedTime,
  type DebtDirection,
  type LiabilityFields,
  type LiabilityKind,
  type LoanPaymentType,
} from "../../../shared/finance-liabilities"

type Db = ReturnType<typeof getDatabase>

export class LiabilityError extends Error {
  constructor(readonly code: "NOT_FOUND" | "BAD_REQUEST", message: string) { super(message); this.name = "LiabilityError" }
}

export interface LiabilityInput {
  kind: LiabilityKind
  name?: string | null
  currency?: string | null
  direction?: DebtDirection | null
  personId?: string | null
  /** Resolved to a Досье person by name when it matches one; otherwise kept as the counterparty. */
  personName?: string | null
  counterparty?: string | null
  note?: string | null
  amount?: number | null
  /** Current balance (debt left / card debt / loan remaining). Defaults to `amount` (or 0 for cards). */
  balance?: number | null
  /**
   * Credit card, instead of `balance`: what the bank app shows as available
   * («доступно», often labelled «баланс») — the unused limit, not own money.
   * The debt is `creditLimit − available`.
   */
  available?: number | null
  /** The date the balance is known for (default today; a loan with no balance → its start date). */
  balanceDate?: string | null
  dueDate?: string | null
  creditLimit?: number | null
  graceDays?: number | null
  statementDay?: number | null
  paymentDueDay?: number | null
  minPaymentPercent?: number | null
  annualRate?: number | null
  termMonths?: number | null
  startDate?: string | null
  paymentType?: LoanPaymentType | null
  monthlyPayment?: number | null
  remindDays?: number[] | null
  remindTime?: string | null
  timeZone?: string | null
}

export type LiabilityPatch = { id: string; closed?: boolean } & Partial<Omit<LiabilityInput, "kind">>

const DEFAULT_ZONE = () => process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
const kindLabel = (kind: LiabilityKind): string => tm(`srvMisc.liabilities.kind.${kind}`)

export function formatAmount(minor: number, currency: string): string {
  const value = minor / 100
  try {
    return new Intl.NumberFormat(currentIntlLocale(), { style: "currency", currency, maximumFractionDigits: Number.isInteger(value) ? 0 : 2, minimumFractionDigits: Number.isInteger(value) ? 0 : 2 }).format(value)
  } catch {
    return `${value.toLocaleString(currentIntlLocale())} ${currency}`
  }
}

const shortDate = (date: string) => {
  const [y, m, d] = date.split("-").map(Number)
  return new Date(Date.UTC(y!, m! - 1, d!)).toLocaleDateString(currentIntlLocale(), { day: "numeric", month: "long", timeZone: "UTC" })
}

function parseRemindDays(raw: string | null | undefined): number[] {
  try {
    const value = JSON.parse(raw ?? "[]")
    return Array.isArray(value) ? [...new Set(value.filter((n) => Number.isInteger(n) && n >= 0 && n <= 60))].sort((a, b) => b - a) : []
  } catch {
    return []
  }
}

const fieldsOf = (row: FinanceLiability): LiabilityFields => ({
  kind: row.kind as LiabilityKind,
  direction: row.direction as DebtDirection | null,
  amount: row.amount, openingBalance: row.openingBalance, openingDate: row.openingDate, dueDate: row.dueDate,
  creditLimit: row.creditLimit, graceDays: row.graceDays, statementDay: row.statementDay, paymentDueDay: row.paymentDueDay,
  minPaymentPercent: row.minPaymentPercent, annualRate: row.annualRate, termMonths: row.termMonths, startDate: row.startDate,
  paymentType: row.paymentType as LoanPaymentType | null, monthlyPayment: row.monthlyPayment, closedAt: row.closedAt,
})

const day = (value: number | null | undefined, field: string) => {
  if (value === null || value === undefined) return null
  if (!Number.isInteger(value) || value < 1 || value > 31) throw new LiabilityError("BAD_REQUEST", tm("srvMisc.liabilities.dayRange", { field }))
  return value
}
const money = (value: number | null | undefined, field: string) => {
  if (value === null || value === undefined) return null
  if (!Number.isFinite(value) || value < 0) throw new LiabilityError("BAD_REQUEST", tm("srvMisc.liabilities.amountNegative", { field }))
  return Math.round(value)
}
const date = (value: string | null | undefined, field: string) => {
  if (value === null || value === undefined || value === "") return null
  if (!isDate(value)) throw new LiabilityError("BAD_REQUEST", tm("srvMisc.liabilities.dateFormat", { field }))
  return value
}
/** Credit card: the debt behind an available amount (limit − available). */
const debtFromAvailable = (input: { available?: number | null; balance?: number | null }, kind: LiabilityKind, limit: number | null | undefined, currency: string) => {
  if (kind !== "credit_card") throw new LiabilityError("BAD_REQUEST", tm("srvMisc.liabilities.availableOnlyCard"))
  if (input.balance !== undefined && input.balance !== null) throw new LiabilityError("BAD_REQUEST", tm("srvMisc.liabilities.balanceOrAvailable"))
  if (limit === null || limit === undefined) throw new LiabilityError("BAD_REQUEST", tm("srvMisc.liabilities.limitForAvailable"))
  const available = money(input.available, tm("srvMisc.liabilities.field.available"))!
  if (available > limit) throw new LiabilityError("BAD_REQUEST", tm("srvMisc.liabilities.availableOverLimit", { available: formatAmount(available, currency), limit: formatAmount(limit, currency) }))
  return limit - available
}
const zone = (value: string | null | undefined) => {
  if (!value) return null
  try { new Intl.DateTimeFormat("en-US", { timeZone: value }); return value } catch { throw new LiabilityError("BAD_REQUEST", tm("srvMisc.liabilities.unknownZone", { zone: value })) }
}

export function createLiabilityService(database: () => Db = getDatabase, now: () => number = Date.now) {
  const get = (id: string): FinanceLiability => {
    const row = database().select().from(financeLiabilities).where(eq(financeLiabilities.id, id)).get()
    if (!row) throw new LiabilityError("NOT_FOUND", tm("srvMisc.liabilities.notFound"))
    return row
  }
  const paymentsOf = (ids: string[]): Map<string, FinanceLiabilityPayment[]> => {
    const map = new Map<string, FinanceLiabilityPayment[]>()
    if (!ids.length) return map
    for (const p of database().select().from(financeLiabilityPayments).where(inArray(financeLiabilityPayments.liabilityId, ids)).orderBy(desc(financeLiabilityPayments.date), desc(financeLiabilityPayments.createdAt)).all()) {
      const list = map.get(p.liabilityId) ?? []
      list.push(p)
      map.set(p.liabilityId, list)
    }
    return map
  }
  const todayFor = (row: { timeZone: string | null }) => todayIn(row.timeZone ?? DEFAULT_ZONE(), now())

  type CardPurchase = CardPurchaseFields & { id: string; at: number; category: string | null; note: string | null }
  /** Card purchases (live expense transactions linked to the card), newest first, dated in the card's zone. */
  const purchasesOf = (rows: Array<{ id: string; kind: string; timeZone: string | null }>): Map<string, CardPurchase[]> => {
    const map = new Map<string, CardPurchase[]>()
    const cards = rows.filter((r) => r.kind === "credit_card")
    if (!cards.length) return map
    const zones = new Map(cards.map((r) => [r.id, r.timeZone ?? DEFAULT_ZONE()]))
    const txs = database().select().from(financeTransactions)
      .where(and(inArray(financeTransactions.liabilityId, cards.map((r) => r.id)), isNull(financeTransactions.deletedAt), eq(financeTransactions.type, "expense")))
      .orderBy(desc(financeTransactions.date), desc(financeTransactions.createdAt)).all()
    for (const t of txs) {
      const at = t.date.getTime()
      const list = map.get(t.liabilityId!) ?? []
      list.push({ id: t.id, date: todayIn(zones.get(t.liabilityId!)!, at), amount: t.amount, at, category: t.category, note: t.note })
      map.set(t.liabilityId!, list)
    }
    return map
  }
  const statusOf = (row: FinanceLiability, payments?: FinanceLiabilityPayment[], purchases?: CardPurchase[]) =>
    liabilityStatus(fieldsOf(row), payments ?? paymentsOf([row.id]).get(row.id) ?? [], todayFor(row), purchases ?? purchasesOf([row]).get(row.id) ?? [])

  const resolvePerson = (input: { personId?: string | null; personName?: string | null }) => {
    if (input.personId) {
      const person = database().select({ id: people.id, name: people.name }).from(people).where(eq(people.id, input.personId)).get()
      if (!person) throw new LiabilityError("NOT_FOUND", tm("srvMisc.liabilities.personNotFound"))
      return person
    }
    const name = input.personName?.trim()
    if (!name) return null
    const lower = name.toLocaleLowerCase("ru")
    const all = database().select({ id: people.id, name: people.name }).from(people).all()
    return all.find((p) => p.name.toLocaleLowerCase("ru") === lower)
      ?? all.filter((p) => p.name.toLocaleLowerCase("ru").split(/\s+/)[0] === lower).at(0)
      ?? null
  }

  const view = (row: FinanceLiability, payments: FinanceLiabilityPayment[], personNames: Map<string, string>, purchases: CardPurchase[] = []) => {
    const status = statusOf(row, payments, purchases)
    return {
      ...row,
      closed: Boolean(row.closedAt),
      remindDays: parseRemindDays(row.remindDays),
      personName: row.personId ? personNames.get(row.personId) ?? null : null,
      counterpartyLabel: (row.personId ? personNames.get(row.personId) : null) ?? row.counterparty ?? null,
      status,
      lastPayment: payments[0] ?? null,
      paymentsCount: payments.length,
      purchasesCount: purchases.length,
    }
  }
  const personNamesFor = (rows: FinanceLiability[]) => {
    const ids = [...new Set(rows.map((r) => r.personId).filter((id): id is string => Boolean(id)))]
    if (!ids.length) return new Map<string, string>()
    return new Map(database().select({ id: people.id, name: people.name }).from(people).where(inArray(people.id, ids)).all().map((p) => [p.id, p.name]))
  }

  // ── reminders ────────────────────────────────────────────────────────

  const reminderTitle = (row: FinanceLiability, amount: number, due: string, daysBefore: number) => {
    const when = daysBefore === 0 ? tm("srvMisc.liabilities.when.today") : daysBefore === 1 ? tm("srvMisc.liabilities.when.tomorrow") : tm("srvMisc.liabilities.when.inDays", { count: daysBefore, date: shortDate(due) })
    const sum = formatAmount(amount, row.currency)
    const who = row.counterparty ?? row.name
    if (row.kind === "debt" && row.direction === "owed_to_me") return tm("srvMisc.liabilities.reminder.owedToMe", { who, sum, when })
    if (row.kind === "debt") return tm("srvMisc.liabilities.reminder.debt", { who, sum, when })
    if (row.kind === "credit_card") return tm("srvMisc.liabilities.reminder.card", { name: row.name, sum, when })
    return tm("srvMisc.liabilities.reminder.loan", { name: row.name, sum, when })
  }

  /** Make the liability's open reminders match its next payment (idempotent). */
  const syncReminders = (row: FinanceLiability, payments?: FinanceLiabilityPayment[], purchases?: CardPurchase[]) => {
    const db = database()
    const status = statusOf(row, payments, purchases)
    const zoneName = row.timeZone ?? DEFAULT_ZONE()
    const [hour, minute] = (/^\d{1,2}:\d{2}$/.test(row.remindTime) ? row.remindTime : "10:00").split(":").map(Number) as [number, number]
    const desired = new Map<string, { title: string; dueAt: number }>()
    const next = status.nextPayment
    if (next && !row.closedAt && next.amount > 0) {
      for (const before of parseRemindDays(row.remindDays)) {
        const dueAt = zonedTime(addDays(next.date, -before), hour, minute, zoneName)
        const title = reminderTitle(row, next.amount, next.date, before)
        desired.set(`${dueAt}\0${title}`, { title, dueAt })
      }
    }
    const existing = db.select().from(reminders).where(and(eq(reminders.liabilityId, row.id), eq(reminders.status, "open"))).all()
    for (const r of existing) {
      const key = `${r.dueAt.getTime()}\0${r.title}`
      if (desired.has(key)) desired.delete(key)
      else db.delete(reminders).where(eq(reminders.id, r.id)).run()
    }
    const t = now()
    for (const { title, dueAt } of desired.values()) {
      if (dueAt <= t) continue
      db.insert(reminders).values({
        title, notes: tm("srvMisc.liabilities.reminder.notes", { kind: kindLabel(row.kind as LiabilityKind) }), dueAt: new Date(dueAt), timeZone: zoneName,
        personId: row.personId, source: "finance", liabilityId: row.id,
      }).run()
    }
  }

  let lastSyncAll = 0
  /** Roll every open liability's reminders forward (cheap; throttled unless forced). */
  const syncAllReminders = (force = false) => {
    if (!force && now() - lastSyncAll < 60 * 60_000) return
    lastSyncAll = now()
    const rows = database().select().from(financeLiabilities).where(isNull(financeLiabilities.closedAt)).all()
    const payments = paymentsOf(rows.map((r) => r.id))
    const purchases = purchasesOf(rows)
    for (const row of rows) syncReminders(row, payments.get(row.id) ?? [], purchases.get(row.id) ?? [])
  }

  const values = (input: Partial<LiabilityInput>, kind: LiabilityKind, current?: FinanceLiability) => {
    const patch: Partial<typeof financeLiabilities.$inferInsert> = {}
    if (input.name !== undefined && input.name !== null) { const name = input.name.trim(); if (!name) throw new LiabilityError("BAD_REQUEST", tm("srvMisc.liabilities.needName")); patch.name = name.slice(0, 200) }
    if (input.currency) { const c = input.currency.trim().toUpperCase(); if (!/^[A-Z]{3}$/.test(c)) throw new LiabilityError("BAD_REQUEST", tm("srvMisc.liabilities.currencyCode")); patch.currency = c }
    if (input.direction !== undefined) patch.direction = kind === "debt" ? input.direction ?? "i_owe" : null
    if (input.personId !== undefined || input.personName !== undefined) {
      const person = resolvePerson(input)
      patch.personId = person?.id ?? null
      if (input.counterparty === undefined) patch.counterparty = person?.name ?? input.personName?.trim() ?? null
    }
    if (input.counterparty !== undefined) patch.counterparty = input.counterparty?.trim() || null
    if (input.note !== undefined) patch.note = input.note?.trim() || null
    if (input.amount !== undefined) patch.amount = money(input.amount, tm("srvMisc.liabilities.field.amount"))
    if (input.dueDate !== undefined) patch.dueDate = date(input.dueDate, tm("srvMisc.liabilities.field.dueDate"))
    if (input.creditLimit !== undefined) patch.creditLimit = money(input.creditLimit, tm("srvMisc.liabilities.field.limit"))
    if (input.graceDays !== undefined) { const g = input.graceDays; if (g !== null && (!Number.isInteger(g) || g < 0 || g > 400)) throw new LiabilityError("BAD_REQUEST", tm("srvMisc.liabilities.graceRange")); patch.graceDays = g }
    if (input.statementDay !== undefined) patch.statementDay = day(input.statementDay, tm("srvMisc.liabilities.field.statementDay"))
    if (input.paymentDueDay !== undefined) patch.paymentDueDay = day(input.paymentDueDay, tm("srvMisc.liabilities.field.paymentDay"))
    if (input.minPaymentPercent !== undefined) { const p = input.minPaymentPercent; if (p !== null && (!(p >= 0) || p > 100)) throw new LiabilityError("BAD_REQUEST", tm("srvMisc.liabilities.minPaymentRange")); patch.minPaymentPercent = p }
    if (input.annualRate !== undefined) { const r = input.annualRate; if (r !== null && (!(r >= 0) || r > 1000)) throw new LiabilityError("BAD_REQUEST", tm("srvMisc.liabilities.rateRange")); patch.annualRate = r }
    if (input.termMonths !== undefined) { const n = input.termMonths; if (n !== null && (!Number.isInteger(n) || n < 1 || n > 600)) throw new LiabilityError("BAD_REQUEST", tm("srvMisc.liabilities.termRange")); patch.termMonths = n }
    if (input.startDate !== undefined) patch.startDate = date(input.startDate, tm("srvMisc.liabilities.field.startDate"))
    if (input.paymentType !== undefined) patch.paymentType = kind === "loan" ? input.paymentType ?? "annuity" : null
    if (input.monthlyPayment !== undefined) patch.monthlyPayment = money(input.monthlyPayment, tm("srvMisc.liabilities.field.monthlyPayment"))
    if (input.remindDays !== undefined) patch.remindDays = JSON.stringify(input.remindDays === null ? [] : parseRemindDays(JSON.stringify(input.remindDays)))
    if (input.remindTime) { if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(input.remindTime)) throw new LiabilityError("BAD_REQUEST", tm("srvMisc.liabilities.remindTime")); patch.remindTime = input.remindTime }
    if (input.timeZone !== undefined) patch.timeZone = zone(input.timeZone)
    const balance = input.available !== undefined && input.available !== null
      ? debtFromAvailable(input, kind, patch.creditLimit !== undefined ? patch.creditLimit : current?.creditLimit, patch.currency ?? current?.currency ?? "RUB")
      : input.balance
    if (balance !== undefined || input.balanceDate !== undefined) {
      const zoneName = (patch.timeZone ?? current?.timeZone) ?? DEFAULT_ZONE()
      patch.openingBalance = money(balance, tm("srvMisc.liabilities.field.balance")) ?? current?.openingBalance ?? 0
      patch.openingDate = date(input.balanceDate, tm("srvMisc.liabilities.field.balanceDate")) ?? todayIn(zoneName, now())
    }
    return patch
  }

  return {
    get,
    syncAllReminders,

    /** A card a purchase can be paid with (an open credit card); throws otherwise. */
    cardForPurchase(id: string): FinanceLiability {
      const row = get(id)
      if (row.kind !== "credit_card") throw new LiabilityError("BAD_REQUEST", tm("srvMisc.liabilities.purchaseCardOnly"))
      if (row.closedAt) throw new LiabilityError("BAD_REQUEST", tm("srvMisc.liabilities.cardClosed", { name: row.name }))
      return row
    },

    /** Re-sync a card's reminders after its purchases changed. */
    refresh(id: string | null | undefined) {
      if (!id) return
      const row = database().select().from(financeLiabilities).where(eq(financeLiabilities.id, id)).get()
      if (row) syncReminders(row)
    },

    list(input: { kind?: LiabilityKind; includeClosed?: boolean } = {}) {
      syncAllReminders()
      const conditions = []
      if (input.kind) conditions.push(eq(financeLiabilities.kind, input.kind))
      if (!input.includeClosed) conditions.push(isNull(financeLiabilities.closedAt))
      const rows = database().select().from(financeLiabilities).where(conditions.length ? and(...conditions) : undefined).orderBy(asc(financeLiabilities.closedAt), desc(financeLiabilities.createdAt)).all()
      const payments = paymentsOf(rows.map((r) => r.id))
      const purchases = purchasesOf(rows)
      const names = personNamesFor(rows)
      return rows.map((row) => view(row, payments.get(row.id) ?? [], names, purchases.get(row.id) ?? []))
    },

    /** One liability with its payments and (for a loan) the amortization schedule marked paid/next. */
    detail(id: string) {
      const row = get(id)
      const payments = paymentsOf([id]).get(id) ?? []
      const purchases = purchasesOf([row]).get(id) ?? []
      const item = view(row, payments, personNamesFor([row]), purchases)
      const schedule = loanScheduleFor(fieldsOf(row))
      const nextDate = item.status.nextPayment?.date ?? null
      return {
        ...item,
        payments,
        /** Credit card: the latest purchases (expenses paid with it). */
        purchases: purchases.slice(0, 50).map(({ id: transactionId, date: day, amount, category, note, at }) => ({ transactionId, date: day, amount, category, note, at })),
        schedule: schedule.map((r) => ({
          ...r,
          state: nextDate && r.date === nextDate ? "next" as const : !nextDate || r.date < nextDate ? "past" as const : "future" as const,
        })),
      }
    },

    create(input: LiabilityInput) {
      const kind = input.kind
      if (!["debt", "credit_card", "loan"].includes(kind)) throw new LiabilityError("BAD_REQUEST", tm("srvMisc.liabilities.kindOneOf"))
      const patch = values({ ...input, direction: input.direction ?? (kind === "debt" ? "i_owe" : null), paymentType: input.paymentType ?? (kind === "loan" ? "annuity" : null) }, kind)
      const zoneName = patch.timeZone ?? DEFAULT_ZONE()
      const today = todayIn(zoneName, now())
      if (kind === "loan") {
        if (!patch.amount) throw new LiabilityError("BAD_REQUEST", tm("srvMisc.liabilities.needLoanAmount"))
        if (!patch.termMonths) throw new LiabilityError("BAD_REQUEST", tm("srvMisc.liabilities.needLoanTerm"))
        patch.startDate ??= today
        patch.annualRate ??= 0
        if (input.balance === undefined || input.balance === null) { patch.openingBalance = patch.amount; patch.openingDate = patch.startDate }
      } else if (kind === "debt") {
        if (input.balance === undefined || input.balance === null) {
          if (!patch.amount) throw new LiabilityError("BAD_REQUEST", tm("srvMisc.liabilities.needDebtAmount"))
          patch.openingBalance = patch.amount
        }
        patch.amount ??= patch.openingBalance
      } else {
        if (patch.creditLimit === undefined || patch.creditLimit === null) throw new LiabilityError("BAD_REQUEST", tm("srvMisc.liabilities.needCardLimit"))
      }
      patch.openingDate ??= today
      patch.timeZone = zoneName
      const name = patch.name ?? (kind === "debt" ? (patch.direction === "owed_to_me" ? tm("srvMisc.liabilities.defaultName.owedToMe", { who: patch.counterparty ?? tm("srvMisc.liabilities.defaultName.me") }) : tm("srvMisc.liabilities.defaultName.debt", { who: patch.counterparty ?? "" }).trim()) : kindLabel(kind))
      const row = database().insert(financeLiabilities).values({ ...patch, kind, name, openingDate: patch.openingDate, openingBalance: patch.openingBalance ?? 0 }).returning().get()
      syncReminders(row, [])
      return this.detail(row.id)
    },

    update(input: LiabilityPatch) {
      const current = get(input.id)
      const patch = values(input, current.kind as LiabilityKind, current)
      // A balance stated without a date is the balance right now: the purchases and payments
      // already recorded for today are part of it and must not be counted on top of it again.
      if (patch.openingBalance !== undefined && !input.balanceDate && current.kind !== "loan") {
        const recorded = statusOf({ ...current, ...patch } as FinanceLiability)
        patch.openingBalance = patch.openingBalance - recorded.purchased + recorded.paid
      }
      if (input.closed !== undefined) patch.closedAt = input.closed ? new Date(now()) : null
      patch.updatedAt = new Date(now())
      const row = database().update(financeLiabilities).set(patch).where(eq(financeLiabilities.id, input.id)).returning().get()
      syncReminders(row)
      return this.detail(row.id)
    },

    delete(id: string) {
      const db = database()
      db.delete(reminders).where(and(eq(reminders.liabilityId, id), eq(reminders.status, "open"))).run()
      const result = db.delete(financeLiabilities).where(eq(financeLiabilities.id, id)).run()
      return { deleted: result.changes > 0 }
    },

    /** Find open liabilities by a name / counterparty fragment (assistant: «по кредиту», «Саше»). */
    find(query: string, kind?: LiabilityKind) {
      const q = foldLookalikes(query.trim())
      const items = this.list({ kind })
      if (!q) return items
      // Drop a case ending: «Саше» → «саш» matches «Саша», «ипотеке» → «ипотек».
      const stem = q.length > 3 ? q.slice(0, -1) : q
      return items.filter((item) => [item.name, item.counterpartyLabel, item.note].some((v) => v && foldLookalikes(v).includes(stem)))
    },

    payments(liabilityId: string) {
      get(liabilityId)
      return paymentsOf([liabilityId]).get(liabilityId) ?? []
    },

    /**
     * Record a payment. Amount defaults to the next scheduled payment. With
     * `accountId` an expense (or income, for money returned to me) is also
     * added to that account and linked; `transactionId` links an existing one.
     */
    addPayment(input: { liabilityId: string; amount?: number | null; date?: string | null; note?: string | null; accountId?: string | null; transactionId?: string | null }) {
      const row = get(input.liabilityId)
      const today = todayFor(row)
      const paymentDate = date(input.date, tm("srvMisc.liabilities.field.paymentDate")) ?? today
      let amount = money(input.amount, tm("srvMisc.liabilities.field.paymentAmount"))
      if (amount === null) {
        amount = statusOf(row).nextPayment?.amount ?? 0
      }
      if (!amount) throw new LiabilityError("BAD_REQUEST", tm("srvMisc.liabilities.needPaymentAmount"))
      const db = database()
      let transactionId = input.transactionId ?? null
      if (transactionId && !db.select({ id: financeTransactions.id }).from(financeTransactions).where(and(eq(financeTransactions.id, transactionId), isNull(financeTransactions.deletedAt))).get()) {
        throw new LiabilityError("NOT_FOUND", tm("srvMisc.liabilities.transactionNotFound"))
      }
      if (!transactionId && input.accountId) {
        const account = db.select().from(financeAccounts).where(and(eq(financeAccounts.id, input.accountId), isNull(financeAccounts.deletedAt))).get()
        if (!account) throw new LiabilityError("NOT_FOUND", tm("srvMisc.liabilities.accountNotFound"))
        const incoming = row.kind === "debt" && row.direction === "owed_to_me"
        const [y, m, d] = paymentDate.split("-").map(Number)
        transactionId = db.insert(financeTransactions).values({
          accountId: account.id, type: incoming ? "income" : "expense", amount,
          category: row.kind === "debt" ? tm("srvMisc.liabilities.category.debt") : kindLabel(row.kind as LiabilityKind),
          note: input.note?.trim() || row.name, date: new Date(y!, m! - 1, d!, 12),
        }).returning({ id: financeTransactions.id }).get().id
        // The payment left (or reached) the account: its balance follows, as for any operation.
        db.update(financeAccounts).set({ balance: sql`${financeAccounts.balance} + ${incoming ? amount : -amount}`, updatedAt: new Date(now()) })
          .where(eq(financeAccounts.id, account.id)).run()
      }
      const payment = db.insert(financeLiabilityPayments).values({ liabilityId: row.id, date: paymentDate, amount, note: input.note?.trim() || null, transactionId }).returning().get()
      const all = paymentsOf([row.id]).get(row.id) ?? []
      const status = statusOf(row, all)
      // Paid off → close automatically (reopen by editing the balance).
      if (status.remaining === 0 && row.kind !== "credit_card" && !row.closedAt) {
        db.update(financeLiabilities).set({ closedAt: new Date(now()), updatedAt: new Date(now()) }).where(eq(financeLiabilities.id, row.id)).run()
      }
      syncReminders(get(row.id), all)
      return { payment, liability: this.detail(row.id) }
    },

    deletePayment(id: string) {
      const db = database()
      const payment = db.select().from(financeLiabilityPayments).where(eq(financeLiabilityPayments.id, id)).get()
      if (!payment) return { deleted: false }
      db.delete(financeLiabilityPayments).where(eq(financeLiabilityPayments.id, id)).run()
      const row = get(payment.liabilityId)
      const status = statusOf(row)
      if (row.closedAt && status.remaining > 0) db.update(financeLiabilities).set({ closedAt: null, updatedAt: new Date(now()) }).where(eq(financeLiabilities.id, row.id)).run()
      syncReminders(get(row.id))
      return { deleted: true }
    },

    /**
     * Per currency: what I owe (debts I owe + cards + loans), what I'm owed,
     * monthly obligations (loan payments + card minimums), accounts, and net
     * worth = accounts + owed to me − what I owe. Plus payments due in 30 days.
     */
    overview(input: { days?: number } = {}) {
      const items = this.list()
      const horizon = input.days ?? 30
      const accounts = database().select({ currency: financeAccounts.currency, balance: sql<number>`sum(${financeAccounts.balance})` }).from(financeAccounts).where(isNull(financeAccounts.deletedAt)).groupBy(financeAccounts.currency).all()
      const totals = new Map<string, { currency: string; assets: number; owedToMe: number; totalDebt: number; monthlyObligations: number; netWorth: number; count: number }>()
      const bucket = (currency: string) => {
        let t = totals.get(currency)
        if (!t) { t = { currency, assets: 0, owedToMe: 0, totalDebt: 0, monthlyObligations: 0, netWorth: 0, count: 0 }; totals.set(currency, t) }
        return t
      }
      for (const a of accounts) bucket(a.currency || "USD").assets += Number(a.balance ?? 0)
      const upcoming: Array<{ id: string; kind: string; name: string; counterparty: string | null; direction: string | null; currency: string; date: string; amount: number; daysLeft: number; overdue: boolean }> = []
      for (const item of items) {
        const t = bucket(item.currency)
        t.count += 1
        if (isOwnLiability({ kind: item.kind as LiabilityKind, direction: item.direction as DebtDirection | null })) {
          t.totalDebt += item.status.remaining
          t.monthlyObligations += item.status.monthlyObligation
        } else {
          t.owedToMe += item.status.remaining
        }
        const next = item.status.nextPayment
        if (next) {
          const daysLeft = daysBetween(todayFor(item), next.date)
          if (daysLeft <= horizon) upcoming.push({ id: item.id, kind: item.kind, name: item.name, counterparty: item.counterpartyLabel, direction: item.direction, currency: item.currency, date: next.date, amount: next.amount, daysLeft, overdue: item.status.overdue || daysLeft < 0 })
        }
      }
      for (const t of totals.values()) t.netWorth = t.assets + t.owedToMe - t.totalDebt
      return {
        totals: [...totals.values()].sort((a, b) => b.count - a.count || a.currency.localeCompare(b.currency)),
        upcoming: upcoming.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)),
        counts: { debt: items.filter((i) => i.kind === "debt").length, credit_card: items.filter((i) => i.kind === "credit_card").length, loan: items.filter((i) => i.kind === "loan").length },
      }
    },
  }
}

export type LiabilityService = ReturnType<typeof createLiabilityService>
let shared: LiabilityService | null = null
export const getLiabilityService = () => (shared ??= createLiabilityService())
