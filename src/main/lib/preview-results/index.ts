/**
 * «Результаты»: the result cards of the chats that finished a task, kept on the server (the records in the key/value
 * store, so they are in the backup; the pictures as files in the data folder) and the feed of them per project.
 *
 * The desktop takes the pictures (it has the browser): the server only says which chats need them (`pendingJobs`),
 * stores what comes back (`saveCapture`) and works out each card's state from the chat's own copy (`listCards`).
 * No sentences here: states, numbers and the agent's own words; the screens word the rest.
 */
import { and, desc, eq, isNull } from "drizzle-orm"
import { randomUUID } from "node:crypto"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  firstSentence,
  RESULT_MAX_PNG_BYTES,
  SHOT_SIZES,
  sharesFiles,
  type ResultCardView,
  type ResultJob,
  type ResultLiveRow,
  type ResultState,
  type ShotRegions,
  type ShotSize,
} from "../../../shared/preview-results"
import { getRuntime } from "../../runtime"
import { chats, getDatabase, subChats } from "../db"
import { getJson, setJson } from "../db/kv"
import { getRunRegistry } from "../runs/registry"
import { chatVersionTarget, commitInMain, containedVersions, forgetMainFacts, gitRootOf, inspectVersion, kvVersionStore, mainSiteHas, projectHeadShared, versionAddedText } from "../preview-version"
import { listQuestions, madeUpForCard } from "../passport"
import { appliedFor, applyErrorFor, autoApplyOn } from "./apply-state"
import { notifyWaitingChanged, waitingEvents } from "../waiting/events"
import { RUN_STATUS_CHANGED_CHANNEL } from "../../../shared/run-status-events"
import { beginOperation } from "../active-ops"
import { CoalescedCache } from "../coalesced"
import { cropPngRows, pngSize, screenWindow } from "./crop"
import { isPlausibleScan, scanMadeUp, type MadeUpItem, type PassportQuestionView } from "../../../shared/passport"
import { transcripts } from "../transcripts/store"

const KEY = "preview.results"
/** Only chats that moved lately get a card by themselves: an old chat's leftovers are not «new results». */
const RECENT_MS = 72 * 3_600_000
const MAX_JOBS_SCANNED = 25
const MAX_CARDS_PER_PROJECT = 60
/** An answer of `pendingJobs` / `listCards` is reused this long (a finished run, a saved card or a decision drops it at once). */
export const PENDING_TTL_MS = 15_000
export const CARDS_TTL_MS = 3_000
/** The longest a caller waits for a slow scan: it gets what was known last, the scan goes on and fills the cache. */
export const PENDING_BUDGET_MS = 3_000
const PENDING_CHATS_AT_ONCE = 3

const pendingCache = new CoalescedCache<ResultJob[]>({ ttlMs: PENDING_TTL_MS, budgetMs: PENDING_BUDGET_MS })
const cardsCache = new CoalescedCache<CardsView>({ ttlMs: CARDS_TTL_MS })
let runEventsWatched = false

/** Drop the remembered answers of the result feed: something it depends on changed. */
export function invalidateResultCaches(): void {
  pendingCache.invalidate()
  cardsCache.invalidate()
  forgetMainFacts()
}

/** The feed changed here: forget what the polls remember at once and tell the waiting list (which refreshes a moment later). */
function changedNow(): void {
  invalidateResultCaches()
  notifyWaitingChanged()
}

// A decision, a card, a question: whatever tells the lists to refresh also drops what they remember
waitingEvents.on("changed", invalidateResultCaches)

/** A run starting or ending moves who is «working» and what its copy holds. Watched once, when the first poll comes. */
function watchRunEvents(): void {
  if (runEventsWatched) return
  runEventsWatched = true
  try {
    getRuntime().events.subscribe((event) => {
      if (event.channel === RUN_STATUS_CHANGED_CHANNEL) invalidateResultCaches()
    })
  } catch {
    runEventsWatched = false
  }
}

export interface CardRecord {
  id: string
  chatId: string
  projectId: string
  createdAt: number
  fingerprint: string
  mainHead: string | null
  summary: string
  fileList: string[]
  added: number
  removed: number
  sizes: ShotSize[]
  regions: Partial<Record<ShotSize, ShotRegions>>
  shotsAt: number
  shotsFailed: boolean
  final?: "accepted" | "rejected"
  /** «Отменить» took the added work back (final is then "rejected"). */
  undoneAt?: number
  reworkAt?: number
  /** What the plain scan of the version's added lines found that the main site did not already have. */
  scanned?: MadeUpItem[]
}

/** The real-world facts in what the chat added that the main site does not already hold. No model call. */
async function scanVersion(target: { projectPath: string; repoRoot?: string; worktreePath: string | null; chatId: string }): Promise<MadeUpItem[]> {
  try {
    const found = scanMadeUp(await versionAddedText(target))
    const kept: MadeUpItem[] = []
    for (const item of found) {
      if (!(await mainSiteHas(gitRootOf(target), item.value))) kept.push(item)
    }
    return kept
  } catch {
    return []
  }
}

/** What the scan found in a card's version. */
const scannedOf = (card: CardRecord): MadeUpItem[] => (card.scanned ?? []).filter((item) => item.source !== "scan" || isPlausibleScan(item))

type Store = Record<string, CardRecord>

const load = (): Store => getJson<Store>(KEY) ?? {}
const save = (store: Store): void => setJson(KEY, store)

function resultsDir(): string {
  return join(getRuntime().host.paths.data, "results")
}

const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/

function shotPath(cardId: string, kind: "before" | "after", size: ShotSize): string | null {
  return SAFE_ID.test(cardId) ? join(resultsDir(), cardId, `${kind}-${size}.png`) : null
}

export function agentIsWorking(chatId: string): boolean {
  try {
    return getRunRegistry().listActive().some((run) => run.chatId === chatId)
  } catch {
    return false
  }
}

/** The text of an agent's last message in the chat (its most recently used sub-chat), or "". */
export async function lastAgentText(chatId: string): Promise<string> {
  try {
    const sub = getDatabase().select({ id: subChats.id }).from(subChats).where(eq(subChats.chatId, chatId)).orderBy(desc(subChats.updatedAt)).limit(1).get()
    if (!sub) return ""
    const found = await transcripts().findLast(sub.id, (message: { role?: string; content?: unknown; parts?: Array<{ type?: string; text?: string }> }) => {
      if (message.role !== "assistant") return undefined
      const texts = (message.parts ?? []).filter((part) => part.type === "text" && typeof part.text === "string" && part.text.trim()).map((part) => part.text!)
      const text = texts.length > 0 ? texts[texts.length - 1]! : typeof message.content === "string" ? message.content : ""
      return text.trim() ? text : undefined
    })
    return found ?? ""
  } catch {
    /* no readable messages */
  }
  return ""
}

function latestPerChat(store: Store): Map<string, CardRecord> {
  const latest = new Map<string, CardRecord>()
  for (const card of Object.values(store)) {
    const current = latest.get(card.chatId)
    if (!current || card.createdAt > current.createdAt) latest.set(card.chatId, card)
  }
  return latest
}

/**
 * The chats that need pictures now: a finished task with changes and no card for them, or a card whose «Было» is out of date.
 * Polled by every desktop: overlapping calls share one scan, an answer is reused for PENDING_TTL_MS, and a call never waits
 * longer than PENDING_BUDGET_MS (it gets the last known list while the scan finishes in the background). A call with an
 * explicit `now` always scans.
 */
export async function pendingJobs(now?: number): Promise<ResultJob[]> {
  if (now !== undefined) return scanPendingJobs(now)
  watchRunEvents()
  return pendingCache.get("all", () => scanPendingJobs(Date.now()), [])
}

async function scanPendingJobs(now: number): Promise<ResultJob[]> {
  const end = beginOperation("results.pending scan")
  try {
    const rows = getDatabase()
      .select({ id: chats.id, projectId: chats.projectId, worktreePath: chats.worktreePath, updatedAt: chats.updatedAt })
      .from(chats)
      .where(and(isNull(chats.deletedAt), isNull(chats.archivedAt), eq(chats.kind, "workspace")))
      .all()
      .filter((row) => row.worktreePath && (row.updatedAt?.getTime() ?? 0) >= now - RECENT_MS)
      .sort((a, b) => (b.updatedAt?.getTime() ?? 0) - (a.updatedAt?.getTime() ?? 0))
      .slice(0, MAX_JOBS_SCANNED)
    const store = load()
    const latest = latestPerChat(store)
    const found: Array<ResultJob | null> = new Array(rows.length).fill(null)
    let next = 0
    const worker = async (): Promise<void> => {
      while (next < rows.length) {
        const index = next++
        const row = rows[index]!
        if (agentIsWorking(row.id)) continue
        const target = chatVersionTarget(row.id)
        if (!target?.worktreePath) continue
        const info = await inspectVersion(target, kvVersionStore(), { shared: true })
        if (info.state !== "version") continue
        const card = latest.get(row.id)
        const mainHead = await projectHeadShared(gitRootOf(target))
        if (!card || card.fingerprint !== info.fingerprint) found[index] = { chatId: row.id, projectId: row.projectId, fingerprint: info.fingerprint, mainHead, cardId: null }
        else if (!card.final && !card.shotsFailed && card.mainHead !== mainHead) found[index] = { chatId: row.id, projectId: row.projectId, fingerprint: info.fingerprint, mainHead, cardId: card.id }
      }
    }
    await Promise.all(Array.from({ length: Math.min(PENDING_CHATS_AT_ONCE, rows.length) }, worker))
    return found.filter((job): job is ResultJob => job !== null)
  } finally {
    end()
  }
}

export interface CaptureInput {
  chatId: string
  fingerprint: string
  mainHead: string | null
  cardId: string | null
  /** PNG bytes by `before-desktop`, `after-phone`, ... */
  shots: Partial<Record<`${"before" | "after"}-${ShotSize}`, Buffer>>
  regions: Partial<Record<ShotSize, ShotRegions>>
  failed: boolean
  now?: number
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47])

/** Store the pictures of a chat's finished task as its card. A save for a state the chat has left is dropped. */
export async function saveCapture(input: CaptureInput): Promise<{ ok: true; cardId: string } | { ok: false; reason: "stale" | "not-found" }> {
  const target = chatVersionTarget(input.chatId)
  if (!target?.worktreePath) return { ok: false, reason: "not-found" }
  const info = await inspectVersion(target, kvVersionStore())
  if (info.fingerprint !== input.fingerprint) return { ok: false, reason: "stale" }
  const store = load()
  const existing = input.cardId ? store[input.cardId] : undefined
  if (input.failed && existing && existing.chatId === input.chatId && existing.sizes.length > 0) {
    // A retake that did not work leaves the pictures there are, and stops asking for them until the main site moves again
    store[existing.id] = { ...existing, mainHead: input.mainHead }
    save(store)
    invalidateResultCaches()
    return { ok: true, cardId: existing.id }
  }
  const id = existing && existing.chatId === input.chatId ? existing.id : randomUUID().replace(/-/g, "").slice(0, 20)
  const now = input.now ?? Date.now()
  // A newer card replaces the chat's older ones that were never decided on
  for (const card of Object.values(store)) {
    if (card.chatId === input.chatId && card.id !== id && !card.final) {
      delete store[card.id]
      await rm(join(resultsDir(), card.id), { recursive: true, force: true }).catch(() => undefined)
    }
  }
  const sizes: ShotSize[] = []
  if (!input.failed) {
    await mkdir(join(resultsDir(), id), { recursive: true })
    for (const size of SHOT_SIZES) {
      const before = input.shots[`before-${size}`]
      const after = input.shots[`after-${size}`]
      if (!before || !after) continue
      if (before.length > RESULT_MAX_PNG_BYTES || after.length > RESULT_MAX_PNG_BYTES) continue
      if (!before.subarray(0, 4).equals(PNG_MAGIC) || !after.subarray(0, 4).equals(PNG_MAGIC)) continue
      await writeFile(shotPath(id, "before", size)!, before)
      await writeFile(shotPath(id, "after", size)!, after)
      sizes.push(size)
    }
  }
  const summary = existing?.summary ?? firstSentence(await lastAgentText(input.chatId))
  const scanned = await scanVersion(target)
  store[id] = {
    id,
    chatId: input.chatId,
    projectId: target.projectId,
    createdAt: existing?.createdAt ?? now,
    fingerprint: input.fingerprint,
    mainHead: input.mainHead,
    summary,
    fileList: info.fileList,
    added: info.added,
    removed: info.removed,
    sizes,
    regions: Object.fromEntries(sizes.map((size) => [size, input.regions[size]]).filter(([, value]) => value)) as Partial<Record<ShotSize, ShotRegions>>,
    shotsAt: now,
    shotsFailed: input.failed || sizes.length === 0,
    ...(existing?.final ? { final: existing.final } : {}),
    ...(existing?.reworkAt ? { reworkAt: existing.reworkAt } : {}),
    scanned,
  }
  // The oldest cards of a project go when there are too many
  const ofProject = Object.values(store).filter((card) => card.projectId === target.projectId).sort((a, b) => b.createdAt - a.createdAt)
  for (const old of ofProject.slice(MAX_CARDS_PER_PROJECT)) {
    delete store[old.id]
    await rm(join(resultsDir(), old.id), { recursive: true, force: true }).catch(() => undefined)
  }
  save(store)
  changedNow()
  return { ok: true, cardId: id }
}

/**
 * The open card can lag the chat's work (its pictures were not retaken): look through the current work again, so
 * nothing made up since then goes in unseen.
 */
export async function rescanCard(chatId: string): Promise<void> {
  const target = chatVersionTarget(chatId)
  if (!target?.worktreePath) return
  const scanned = await scanVersion(target)
  const store = load()
  const card = latestPerChat(store).get(chatId)
  if (!card || card.final || JSON.stringify(card.scanned ?? []) === JSON.stringify(scanned)) return
  store[card.id] = { ...card, scanned }
  save(store)
  changedNow()
}

/** The chat's open card is decided: «Принять» or «Отклонить» (from the preview, the feed or anywhere else). */
export function markFinal(chatId: string, status: "accepted" | "rejected"): void {
  const store = load()
  const card = latestPerChat(store).get(chatId)
  if (!card || card.final) return
  store[card.id] = { ...card, final: status }
  save(store)
  changedNow()
}

/** How many made-up items of the chat's open card still wait for the owner (0: nothing blocks «Принять»). */
export function pendingMadeUpForChat(chatId: string): number {
  const card = latestPerChat(load()).get(chatId)
  if (!card || card.final) return 0
  return madeUpForCard(card.chatId, card.projectId, scannedOf(card)).filter((item) => !item.resolution).length
}

/** «Вернуть версию»: a rejected card waits for a decision again. */
export function clearRejected(chatId: string): void {
  const store = load()
  const card = latestPerChat(store).get(chatId)
  if (!card || card.final !== "rejected") return
  const { final: _final, ...rest } = card
  store[card.id] = rest
  save(store)
  changedNow()
}

/** «Доработать…» was sent to the chat's agent. */
export function markRework(cardId: string, now = Date.now()): boolean {
  const store = load()
  const card = store[cardId]
  if (!card) return false
  store[cardId] = { ...card, reworkAt: now }
  save(store)
  changedNow()
  return true
}

export async function readPicture(cardId: string, kind: "before" | "after", size: ShotSize): Promise<string | null> {
  const path = shotPath(cardId, kind, size)
  if (!path) return null
  try {
    return `data:image/png;base64,${(await readFile(path)).toString("base64")}`
  } catch {
    return null
  }
}

/**
 * One phone screen of a card's picture: the whole page is up to 2400 px tall and would shrink to a strip on a phone, so the
 * phone gets a window around the changed place (the top of the page when it is not known), the same rows of «Было» and «Стало».
 */
export async function readPictureScreen(cardId: string, kind: "before" | "after", size: ShotSize): Promise<string | null> {
  const path = shotPath(cardId, kind, size)
  if (!path) return null
  try {
    const whole = await readFile(path)
    const regions = load()[cardId]?.regions[size]
    const boxes = regions && regions.after.length > 0 ? regions.after : (regions?.before ?? [])
    const dims = pngSize(whole)
    const window = dims ? screenWindow(dims, boxes) : null
    const cut = window ? cropPngRows(whole, window.top, window.height) : null
    return `data:image/png;base64,${(cut ?? whole).toString("base64")}`
  } catch {
    return null
  }
}

function chatNames(ids: string[]): Map<string, string> {
  const names = new Map<string, string>()
  if (ids.length === 0) return names
  for (const row of getDatabase().select({ id: chats.id, name: chats.name, deletedAt: chats.deletedAt }).from(chats).all()) {
    if (!row.deletedAt && ids.includes(row.id)) names.set(row.id, row.name ?? "")
  }
  return names
}

type CardsView = { cards: ResultCardView[]; live: ResultLiveRow[]; questions: PassportQuestionView[]; folded?: ResultCardView[]; autoApply?: boolean }

/** The project's cards, newest first, with each one's state worked out (shared by overlapping callers for a few seconds), and the chats whose agent is still working. */
export async function listCards(projectId: string): Promise<CardsView> {
  watchRunEvents()
  return cardsCache.get(projectId, () => computeCards(projectId))
}

async function computeCards(projectId: string): Promise<CardsView> {
  const end = beginOperation("results.cards")
  try {
    return await computeCardsNow(projectId)
  } finally {
    end()
  }
}

async function computeCardsNow(projectId: string): Promise<CardsView> {
  const store = load()
  const records = Object.values(store).filter((card) => card.projectId === projectId).sort((a, b) => b.createdAt - a.createdAt)
  const names = chatNames([...new Set(records.map((card) => card.chatId))])
  const latest = latestPerChat(store)
  const mainHeads = new Map<string, string | null>()
  const states = new Map<string, { state: ResultState; fingerprint: string; head: string | null; clean: boolean }>()
  const views: ResultCardView[] = []
  let projectPath: string | null = null
  for (const card of records) {
    if (!names.has(card.chatId)) continue
    let state: ResultState
    if (card.final) state = card.final
    else {
      const target = chatVersionTarget(card.chatId)
      if (!target?.worktreePath) continue
      projectPath ??= gitRootOf(target)
      let seen = states.get(card.chatId)
      if (!seen) {
        const info = await inspectVersion(target, kvVersionStore(), { shared: true })
        // Nothing of its own left and its commits are in the main site: the work went in (merged by the agent)
        const merged = info.state === "unchanged" && info.head ? await commitInMain(gitRootOf(target), info.head, await projectHeadShared(gitRootOf(target))) : false
        const base: ResultState = agentIsWorking(card.chatId) ? "working" : info.state === "accepted" || merged ? "accepted" : info.state === "rejected" ? "rejected" : "waiting"
        seen = { state: base, fingerprint: info.fingerprint, head: info.head ?? null, clean: info.clean === true }
        states.set(card.chatId, seen)
      }
      // An older card of a chat that has a newer one was settled by it
      if (latest.get(card.chatId)?.id !== card.id) continue
      state = seen.state === "waiting" && card.reworkAt && seen.fingerprint === card.fingerprint ? "rework" : seen.state
      if (!mainHeads.has(card.chatId)) mainHeads.set(card.chatId, await projectHeadShared(gitRootOf(chatVersionTarget(card.chatId)!)))
    }
    const open = state === "waiting" || state === "rework"
    const madeUp = open || card.final ? madeUpForCard(card.chatId, card.projectId, scannedOf(card)) : []
    views.push({
      id: card.id,
      chatId: card.chatId,
      chatName: names.get(card.chatId) ?? "",
      projectId: card.projectId,
      createdAt: card.createdAt,
      summary: card.summary,
      files: card.fileList.length,
      added: card.added,
      removed: card.removed,
      state,
      sizes: card.sizes,
      regions: card.regions,
      overlaps: [],
      shotsAt: card.shotsAt,
      shotsFailed: card.shotsFailed,
      retaking: open && !card.shotsFailed && mainHeads.has(card.chatId) && mainHeads.get(card.chatId) !== card.mainHead,
      madeUp,
      madeUpPending: open ? madeUp.filter((item) => !item.resolution).length : 0,
      ...appliedView(card, open, madeUp.some((item) => !item.resolution)),
    })
  }
  // The earlier tasks of a chain are inside its last one: one card for the chain, the others listed in it
  const folded: ResultCardView[] = []
  const openViews = views.filter((view) => view.state === "waiting" || view.state === "rework")
  if (projectPath && openViews.length > 1) {
    const items = openViews.flatMap((view) => {
      const facts = states.get(view.chatId)
      return facts?.head ? [{ chatId: view.chatId, head: facts.head, clean: facts.clean, createdAt: view.createdAt }] : []
    })
    const into = await containedVersions(projectPath, items)
    const byChat = new Map(openViews.map((view) => [view.chatId, view]))
    for (const [chatId, outer] of into) {
      const view = byChat.get(chatId)
      const holder = byChat.get(outer)
      if (!view || !holder) continue
      view.insideChatId = outer
      holder.includes = [...(holder.includes ?? []), { chatId, chatName: view.chatName }]
      folded.push(view)
    }
  }
  const shown = folded.length ? views.filter((view) => !view.insideChatId) : views
  const byId = new Map(records.map((card) => [card.id, card]))
  for (const view of shown) {
    if (view.state !== "waiting" && view.state !== "rework") continue
    const mine = byId.get(view.id)!.fileList
    view.overlaps = shown
      .filter((other) => other.id !== view.id && (other.state === "waiting" || other.state === "rework") && sharesFiles(mine, byId.get(other.id)!.fileList))
      .map((other) => ({ cardId: other.id, chatId: other.chatId, chatName: other.chatName }))
  }
  // Chats working now with changes of their own, that have no card yet to show
  const live: ResultLiveRow[] = []
  const rows = getDatabase()
    .select({ id: chats.id, name: chats.name })
    .from(chats)
    .where(and(eq(chats.projectId, projectId), isNull(chats.deletedAt), isNull(chats.archivedAt), eq(chats.kind, "workspace")))
    .all()
  for (const row of rows) {
    if (!agentIsWorking(row.id)) continue
    const target = chatVersionTarget(row.id)
    if (!target?.worktreePath) continue
    if (views.some((view) => view.chatId === row.id && view.state === "working")) continue
    const info = await inspectVersion(target, kvVersionStore(), { shared: true })
    if (info.hasCopy && info.files > 0) live.push({ chatId: row.id, chatName: row.name ?? "" })
  }
  const allNames = chatNames(rows.map((row) => row.id))
  return { cards: shown, live, questions: listQuestions(projectId, allNames), ...(folded.length ? { folded } : {}), autoApply: autoApplyOn(projectId) }
}

/** What the card says about the main site: in it (and can be taken back), taken back, or not added and why. */
function appliedView(card: CardRecord, open: boolean, undecided: boolean): Pick<ResultCardView, "applied" | "undoneAt" | "applyError"> {
  const error = open ? applyErrorFor(card.chatId) : null
  // Once everything made up is decided the line would only mislead until the next look (another chat's items stay said)
  const settled = error?.code === "made-up" && !error.message && !undecided
  const record = card.final === "accepted" ? appliedFor(card.chatId) : null
  return {
    applied: record && !record.undoneAt ? { at: record.at, auto: record.auto } : null,
    undoneAt: card.undoneAt ?? null,
    applyError: settled ? null : error,
  }
}

/** The chat's newest card record (decided or not). */
export function latestCardFor(chatId: string): CardRecord | null {
  return latestPerChat(load()).get(chatId) ?? null
}

/** «Отменить» took the chat's added work back: its card reads taken back. */
export function markUndone(chatId: string, at: number): void {
  const store = load()
  const card = latestPerChat(store).get(chatId)
  if (!card) return
  store[card.id] = { ...card, final: "rejected", undoneAt: at }
  save(store)
  changedNow()
}

/** The chat's newest card for the preview tab (with the same state rules as the feed). */
export async function cardForChat(chatId: string): Promise<ResultCardView | null> {
  const target = chatVersionTarget(chatId)
  if (!target) return null
  const { cards, folded } = await listCards(target.projectId)
  return cards.find((card) => card.chatId === chatId) ?? folded?.find((card) => card.chatId === chatId) ?? null
}

/** The chats whose versions are inside this chat's version: accepting it settles them too. */
export async function includedChats(chatId: string): Promise<string[]> {
  const target = chatVersionTarget(chatId)
  if (!target) return []
  const { folded } = await listCards(target.projectId)
  return (folded ?? []).filter((card) => card.insideChatId === chatId).map((card) => card.chatId)
}

/** Does the chat's version hold changes the owner has not accepted or rejected yet? */
export async function chatHasOpenVersion(chatId: string): Promise<boolean> {
  const target = chatVersionTarget(chatId)
  if (!target?.worktreePath) return false
  const info = await inspectVersion(target, kvVersionStore())
  return info.state === "version"
}

/** Where each chat's newest result stands, from the stored cards only (cheap, for the chat list): accepted, rejected, or waiting for the owner. */
export function chatResultStates(): Array<{ chatId: string; projectId: string; state: "waiting" | "accepted" | "rejected" }> {
  const out: Array<{ chatId: string; projectId: string; state: "waiting" | "accepted" | "rejected" }> = []
  for (const card of latestPerChat(load()).values()) out.push({ chatId: card.chatId, projectId: card.projectId, state: card.final ?? "waiting" })
  return out
}
