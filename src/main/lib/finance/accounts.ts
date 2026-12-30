/**
 * Finance accounts and transactions (operations): CRUD with validation,
 * account ordering + archive, and soft delete with restore (undo toast).
 * An expense is paid from an account (`accountId`) or with a credit card
 * (`liabilityId`, a credit_card liability — a card purchase that adds to its
 * debt); never both. Money in minor units (cents/kopecks).
 * An account's `balance` is its live balance: income on the account adds to it,
 * an expense takes from it; edits, deletes and restores move it back and forth.
 */
import { and, asc, desc, eq, gte, inArray, isNull, lte, sql } from "drizzle-orm"
import { getDatabase } from "../db"
import { tm } from "../i18n"
import { financeAccounts, financeLiabilities, financeTransactions } from "../db/schema"
import { foldLookalikes } from "../../../shared/finance-liabilities"
import { getLiabilityService, LiabilityError, type LiabilityService } from "./liabilities"

type Db = ReturnType<typeof getDatabase>

export class FinanceError extends Error {
  constructor(readonly code: "BAD_REQUEST" | "NOT_FOUND", message: string) {
    super(message)
    this.name = "FinanceError"
  }
}

export const TRANSACTION_TYPES = ["income", "expense", "transfer"] as const
export type TransactionType = (typeof TRANSACTION_TYPES)[number]

function name(raw: string): string {
  const value = raw.trim()
  if (!value) throw new FinanceError("BAD_REQUEST", tm("srvMisc.accounts.needName"))
  if (value.length > 200) throw new FinanceError("BAD_REQUEST", tm("srvMisc.accounts.nameTooLong"))
  return value
}

function currency(raw: string | undefined): string {
  const value = (raw ?? "").trim().toUpperCase()
  if (!/^[A-Z]{3}$/.test(value)) throw new FinanceError("BAD_REQUEST", tm("srvMisc.accounts.currencyCode"))
  return value
}

function balance(raw: number): number {
  if (!Number.isFinite(raw) || !Number.isInteger(raw)) throw new FinanceError("BAD_REQUEST", tm("srvMisc.accounts.badBalance"))
  return raw
}

function amount(raw: number): number {
  if (!Number.isFinite(raw) || !Number.isInteger(raw) || raw <= 0) throw new FinanceError("BAD_REQUEST", tm("srvMisc.accounts.amountPositive"))
  return raw
}

function txType(raw: string): TransactionType {
  if (!(TRANSACTION_TYPES as readonly string[]).includes(raw)) throw new FinanceError("BAD_REQUEST", tm("srvMisc.accounts.unknownType"))
  return raw as TransactionType
}

function txDate(raw: number): Date {
  if (!Number.isFinite(raw)) throw new FinanceError("BAD_REQUEST", tm("srvMisc.accounts.badDate"))
  return new Date(raw)
}

/** Where money came from, by name: an account, a credit card, or nothing («без счёта»). */
export type PaymentSource = { kind: "account"; id: string; name: string } | { kind: "card"; id: string; name: string } | { kind: "none" }

const norm = (value: string) => foldLookalikes(value).replace(/[«»"'.,]/g, " ").replace(/\s+/g, " ").trim()
/** «сбера», «тинькоффа», «картой сбер» → comparable stems. */
// i18n-ignore: Russian stop words for matching user-spoken names
const stems = (value: string) => norm(value).split(" ").filter((w) => w && !["карта", "карты", "картой", "карту", "счет", "счета", "счетом", "с", "со", "по", "банк", "банка"].includes(w))
  .map((w) => (w.length > 4 ? w.slice(0, -1) : w))

export function createFinanceService(database: () => Db = getDatabase, now: () => number = Date.now, liabilities: () => LiabilityService = getLiabilityService) {
  const account = (id: string, opts: { includeDeleted?: boolean } = {}) => {
    const row = database().select().from(financeAccounts).where(eq(financeAccounts.id, id)).get()
    if (!row || (row.deletedAt && !opts.includeDeleted)) throw new FinanceError("NOT_FOUND", tm("srvMisc.accounts.accountNotFound"))
    return row
  }
  const transaction = (id: string, opts: { includeDeleted?: boolean } = {}) => {
    const row = database().select().from(financeTransactions).where(eq(financeTransactions.id, id)).get()
    if (!row || (row.deletedAt && !opts.includeDeleted)) throw new FinanceError("NOT_FOUND", tm("srvMisc.accounts.operationNotFound"))
    return row
  }
  const accountRef = (id: string | null | undefined) => {
    if (!id) return null
    return account(id).id
  }
  const cardRef = (id: string | null | undefined) => {
    if (!id) return null
    try {
      return liabilities().cardForPurchase(id).id
    } catch (error) {
      if (error instanceof LiabilityError) throw new FinanceError(error.code, error.message)
      throw error
    }
  }
  /** Account xor card; a card only pays for expenses. */
  const payer = (accountId: string | null, liabilityId: string | null, type: TransactionType) => {
    if (accountId && liabilityId) throw new FinanceError("BAD_REQUEST", tm("srvMisc.accounts.accountOrCard"))
    if (liabilityId && type !== "expense") throw new FinanceError("BAD_REQUEST", tm("srvMisc.accounts.cardExpenseOnly"))
  }

  /** Signed effect of an operation on its account's balance (transfers have no counterpart side, so none). */
  const effect = (row: { accountId: string | null; type: string; amount: number; deletedAt?: Date | null } | null | undefined) => {
    if (!row || !row.accountId || row.deletedAt) return null
    const sign = row.type === "income" ? 1 : row.type === "expense" ? -1 : 0
    return sign ? { accountId: row.accountId, delta: sign * row.amount } : null
  }
  const shift = (before: ReturnType<typeof effect>, after: ReturnType<typeof effect>) => {
    const deltas = new Map<string, number>()
    if (before) deltas.set(before.accountId, (deltas.get(before.accountId) ?? 0) - before.delta)
    if (after) deltas.set(after.accountId, (deltas.get(after.accountId) ?? 0) + after.delta)
    for (const [id, delta] of deltas) {
      if (!delta) continue
      database().update(financeAccounts).set({ balance: sql`${financeAccounts.balance} + ${delta}`, updatedAt: new Date(now()) })
        .where(eq(financeAccounts.id, id)).run()
    }
  }

  return {
    /** Live accounts in the owner's order; archived ones only when asked. */
    listAccounts(input: { includeArchived?: boolean } = {}) {
      const conditions = [isNull(financeAccounts.deletedAt)]
      if (!input.includeArchived) conditions.push(isNull(financeAccounts.archivedAt))
      return database().select().from(financeAccounts).where(and(...conditions))
        .orderBy(asc(financeAccounts.sortOrder), asc(financeAccounts.createdAt)).all()
    },

    createAccount(input: { name: string; currency?: string; balance?: number }) {
      const db = database()
      const last = db.select({ max: sql<number | null>`max(${financeAccounts.sortOrder})` }).from(financeAccounts).where(isNull(financeAccounts.deletedAt)).get()
      return db.insert(financeAccounts).values({
        name: name(input.name),
        currency: currency(input.currency ?? "USD"),
        balance: balance(input.balance ?? 0),
        sortOrder: (last?.max ?? -1) + 1,
      }).returning().get()
    },

    updateAccount(input: { id: string; name?: string; currency?: string; balance?: number }) {
      account(input.id)
      const patch: Partial<typeof financeAccounts.$inferInsert> = { updatedAt: new Date(now()) }
      if (input.name !== undefined) patch.name = name(input.name)
      if (input.currency !== undefined) patch.currency = currency(input.currency)
      if (input.balance !== undefined) patch.balance = balance(input.balance)
      return database().update(financeAccounts).set(patch).where(eq(financeAccounts.id, input.id)).returning().get()
    },

    archiveAccount(input: { id: string; archived: boolean }) {
      account(input.id)
      const at = new Date(now())
      return database().update(financeAccounts).set({ archivedAt: input.archived ? at : null, updatedAt: at })
        .where(eq(financeAccounts.id, input.id)).returning().get()
    },

    /** `ids` in the new order; accounts not listed keep their relative order after them. */
    reorderAccounts(ids: string[]) {
      if (new Set(ids).size !== ids.length) throw new FinanceError("BAD_REQUEST", tm("srvMisc.accounts.duplicateAccounts"))
      const db = database()
      const known = ids.length ? db.select({ id: financeAccounts.id }).from(financeAccounts)
        .where(and(inArray(financeAccounts.id, ids), isNull(financeAccounts.deletedAt))).all() : []
      if (known.length !== ids.length) throw new FinanceError("NOT_FOUND", tm("srvMisc.accounts.accountNotFound"))
      const rest = this.listAccounts({ includeArchived: true }).filter((a) => !ids.includes(a.id)).map((a) => a.id)
      db.transaction((tx) => {
        ;[...ids, ...rest].forEach((id, index) => {
          tx.update(financeAccounts).set({ sortOrder: index }).where(eq(financeAccounts.id, id)).run()
        })
      })
      return this.listAccounts({ includeArchived: true })
    },

    /** Soft delete: the account disappears (its operations stay) until `restoreAccount`. */
    deleteAccount(id: string) {
      account(id)
      database().update(financeAccounts).set({ deletedAt: new Date(now()) }).where(eq(financeAccounts.id, id)).run()
      return { success: true as const }
    },

    restoreAccount(id: string) {
      account(id, { includeDeleted: true })
      return database().update(financeAccounts).set({ deletedAt: null, updatedAt: new Date(now()) })
        .where(eq(financeAccounts.id, id)).returning().get()
    },

    /**
     * Resolve a payment source by name («сбер», «тинькофф», «наличные»):
     * accounts and open credit cards. «без счёта» / «none» → no source.
     * Several matches → BAD_REQUEST listing them.
     */
    resolveSource(name: string): PaymentSource {
      const query = norm(name)
      if (!query) throw new FinanceError("BAD_REQUEST", tm("srvMisc.accounts.needSourceName"))
      // i18n-ignore: user-spoken «no account» words
      if (["none", "без счета", "нет", "никакой"].includes(query)) return { kind: "none" }
      const q = stems(name)
      const candidates: PaymentSource[] = [
        ...this.listAccounts().map((a) => ({ kind: "account" as const, id: a.id, name: a.name })),
        ...database().select({ id: financeLiabilities.id, name: financeLiabilities.name }).from(financeLiabilities)
          .where(and(eq(financeLiabilities.kind, "credit_card"), isNull(financeLiabilities.closedAt))).all()
          .map((c) => ({ kind: "card" as const, id: c.id, name: c.name })),
      ]
      const exact = candidates.filter((c) => c.kind !== "none" && norm(c.name) === query)
      const matched = exact.length ? exact : candidates.filter((c) => c.kind !== "none" && q.length > 0 && q.every((w) => stems(c.name).some((n) => n.startsWith(w) || w.startsWith(n))))
      if (matched.length === 1) return matched[0]!
      const names = candidates.map((c) => (c.kind === "none" ? "" : `«${c.name}»`)).filter(Boolean).join(", ")
      if (!matched.length) throw new FinanceError("NOT_FOUND", tm("srvMisc.accounts.sourceNotFound", { name, names: names || tm("srvMisc.accounts.nothing") }))
      throw new FinanceError("BAD_REQUEST", tm("srvMisc.accounts.sourceAmbiguous", { name, names: matched.map((c) => (c.kind === "none" ? "" : `«${c.name}»`)).join(", ") }))
    },

    listTransactions(input: { accountId?: string; liabilityId?: string; from?: number; to?: number } = {}) {
      const conditions = [isNull(financeTransactions.deletedAt)]
      if (input.accountId) conditions.push(eq(financeTransactions.accountId, input.accountId))
      if (input.liabilityId) conditions.push(eq(financeTransactions.liabilityId, input.liabilityId))
      if (input.from !== undefined) conditions.push(gte(financeTransactions.date, new Date(input.from)))
      if (input.to !== undefined) conditions.push(lte(financeTransactions.date, new Date(input.to)))
      return database().select().from(financeTransactions).where(and(...conditions))
        .orderBy(desc(financeTransactions.date), desc(financeTransactions.createdAt)).all()
    },

    createTransaction(input: { accountId?: string | null; liabilityId?: string | null; type: string; amount: number; category?: string | null; note?: string | null; date: number }) {
      const type = txType(input.type)
      const accountId = accountRef(input.accountId)
      const liabilityId = cardRef(input.liabilityId)
      payer(accountId, liabilityId, type)
      const row = database().insert(financeTransactions).values({
        accountId, liabilityId, type,
        amount: amount(input.amount),
        category: input.category?.trim() || null,
        note: input.note?.trim() || null,
        date: txDate(input.date),
      }).returning().get()
      shift(null, effect(row))
      liabilities().refresh(row.liabilityId)
      return row
    },

    updateTransaction(input: { id: string; accountId?: string | null; liabilityId?: string | null; type?: string; amount?: number; category?: string | null; note?: string | null; date?: number }) {
      const current = transaction(input.id)
      const patch: Partial<typeof financeTransactions.$inferInsert> = { updatedAt: new Date(now()) }
      if (input.accountId !== undefined) patch.accountId = accountRef(input.accountId)
      if (input.liabilityId !== undefined) patch.liabilityId = input.liabilityId === current.liabilityId ? current.liabilityId : cardRef(input.liabilityId)
      // Choosing one payer clears the other.
      if (input.accountId && input.liabilityId === undefined) patch.liabilityId = null
      if (input.liabilityId && input.accountId === undefined) patch.accountId = null
      if (input.type !== undefined) patch.type = txType(input.type)
      if (input.amount !== undefined) patch.amount = amount(input.amount)
      if (input.category !== undefined) patch.category = input.category?.trim() || null
      if (input.note !== undefined) patch.note = input.note?.trim() || null
      if (input.date !== undefined) patch.date = txDate(input.date)
      payer(patch.accountId !== undefined ? patch.accountId ?? null : current.accountId, patch.liabilityId !== undefined ? patch.liabilityId ?? null : current.liabilityId, (patch.type ?? current.type) as TransactionType)
      const row = database().update(financeTransactions).set(patch).where(eq(financeTransactions.id, input.id)).returning().get()
      shift(effect(current), effect(row))
      liabilities().refresh(current.liabilityId)
      if (row.liabilityId !== current.liabilityId) liabilities().refresh(row.liabilityId)
      return row
    },

    deleteTransaction(id: string) {
      const row = transaction(id)
      database().update(financeTransactions).set({ deletedAt: new Date(now()) }).where(eq(financeTransactions.id, id)).run()
      shift(effect(row), null)
      liabilities().refresh(row.liabilityId)
      return { success: true as const }
    },

    restoreTransaction(id: string) {
      // A second «undo» (double press, another device) must not apply the amount to the balance again.
      const current = transaction(id, { includeDeleted: true })
      if (!current.deletedAt) return current
      const row = database().update(financeTransactions).set({ deletedAt: null, updatedAt: new Date(now()) })
        .where(eq(financeTransactions.id, id)).returning().get()
      shift(null, effect(row))
      liabilities().refresh(row.liabilityId)
      return row
    },
  }
}

export type FinanceService = ReturnType<typeof createFinanceService>
let shared: FinanceService | null = null
export const getFinanceService = () => (shared ??= createFinanceService())
