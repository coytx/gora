/**
 * A helper started without waiting (`wait: false`) reports to the chat that started it.
 *
 * Its Task call was answered at once, so nothing brings the result back: a parent whose turn still runs reads it with
 * subagent_status, a parent whose turn is over would never hear of it, and the work would stand still until the owner
 * writes. So such a helper is written down when it starts (or when it is queued) and struck out once its chat knows how it
 * ended. A helper that ends unseen gives the chat one ordinary turn as soon as the chat is free; helpers that end close
 * together, or while a turn runs, share it. The notes are in the database, so a chat also hears of helpers that a restart
 * of the server cut, or that were queued and never started.
 *
 * The main chat (the Hub) is noted the same way, but its turn is its own notices' (hub-link.ts HubNotices): they wait
 * for it, take in what else there is to say and outlive a restart.
 *
 * Silent: a helper someone stopped (they know), a chat whose last turn the owner stopped, an archived or deleted chat.
 * Not handled here: a helper of a helper (its parent has to wait for it), a project task (its runner decides when it is
 * over) and a document chat (a turn there needs the document the owner has open).
 */
import type { AgentOrigin } from "../../../shared/agent-origin"
import { kv, type Kv } from "../db/kv"
import type { RunRecord, RunRegistry } from "../runs/registry"

export interface OpenChild {
  /** The run of the helper; for a queued one the id its run will be accepted under (the same key of another turn is another helper). */
  id: string
  chatId: string
  subChatId: string
  description?: string
  /** Waits for a free place: the idempotency key of its Task. */
  queued?: string
  /** A queued one that will not start any more, and why (null: the server restarted). */
  dropped?: { error: string | null }
  /** A line that goes with the report: why it ran on another engine. */
  note?: string
  /** Asked from Telegram: what the Hub says about it goes back there. */
  telegram?: string
  /** Its closing words, kept when it ends: the live record of them does not outlive a restart. */
  said?: string
  at: number
}

export interface EndedChild { child: OpenChild; status: "finished" | "failed" | "cut" | "never-started"; error?: string | null; lastText?: string }

export interface WakeTurn { chatId: string; subChatId: string; prompt: string; origin: AgentOrigin }

export interface ParentWakeDeps {
  store: Pick<Kv, "setJson" | "remove" | "listPrefix">
  registry(): Pick<RunRegistry, "get" | "whenFinished" | "activeForSubChat">
  /** Whether helpers of this chat report here: not a project task and not a document chat. */
  handles(chatId: string, subChatId: string): boolean
  /** The chat is there and the owner did not stop its last turn. */
  mayWake(chatId: string, subChatId: string): boolean
  lastText(runId: string): string
  /** The server prepares a restart (a deploy): nothing new starts, and helpers it stops now are cut, not stopped by someone. */
  draining(): boolean
  /** The process is going down: a run that ends as cancelled now was cut. */
  stopping(): boolean
  /** A chat that is told another way (the Hub): true when this took them over. */
  tell?(subChatId: string, ended: readonly EndedChild[]): boolean
  /** Its own gather time, for such a chat. */
  gatherFor?(subChatId: string): number | undefined
  /** Start the turn; "busy" when another turn took the chat meanwhile. */
  start(turn: WakeTurn): Promise<"started" | "busy">
  /** Helpers that end within this time share one turn. */
  gatherMs: number
  /** Asked again after this time when a drain or a failed start was in the way (the restart may not come, the engine may be back). */
  retryMs: number
  /** When this process started: a helper queued before it is gone. */
  startedAt: number
}

const PREFIX = "subagent_open:"
/** What ended longer ago than this is history: the chat is not woken for it after a restart. */
export const OPEN_CHILD_MAX_AGE_MS = 24 * 60 * 60_000
const LAST_TEXT_CHARS = 1_500
/** A turn that cannot be started is tried this many times; its note stays for the next helper that ends or the next start of the server. */
const MAX_START_FAILURES = 3

const chatPrefix = (subChatId: string): string => `${PREFIX}${subChatId}:`
const keyOf = (child: Pick<OpenChild, "subChatId" | "id" | "queued">): string => `${chatPrefix(child.subChatId)}${child.queued ? "queued:" : ""}${child.id}`
const chatOf = (child: OpenChild): Pick<OpenChild, "id" | "chatId" | "subChatId" | "description"> => ({ id: child.id, chatId: child.chatId, subChatId: child.subChatId, ...(child.description ? { description: child.description } : {}) })
const isLive = (run: Pick<RunRecord, "status">): boolean => run.status === "accepted" || run.status === "running"

/** The message the chat gets. */
export function parentWakePrompt(ended: readonly EndedChild[], stillOpen: number): string {
  // i18n-ignore: text for the parent model
  const lines = ["[Subagent update from Gora. This is not a message from the owner.]"]
  for (const { child, status, error, lastText } of ended) {
    const name = child.queued ? `"${child.description ?? child.queued}" (idempotencyKey ${child.queued})` : `"${child.description ?? "subagent"}" (${child.id})`
    if (status === "never-started") lines.push(`Subagent ${name} was waiting for a free place and never started: ${error?.trim().slice(0, 600) || "the server restarted"}. Start it again if it is still needed.`)
    else if (status === "cut") lines.push(`Subagent ${name} was cut by an update or a restart of the server. Look at what it left behind, then start it again for the rest if it is still needed.`)
    else if (status === "failed") lines.push(`Subagent ${name} FAILED: ${error?.trim().slice(0, 600) || "no reason was given"}.`)
    else lines.push(`Subagent ${name} finished.${lastText ? ` Its closing words: ${lastText}` : ""}`)
  }
  if (stillOpen > 0) lines.push(`${stillOpen} more subagent(s) of this chat still work or wait for a place. You are told when they end: do not wait for them in a loop.`)
  lines.push("Continue the work they were started for: check the results (subagent_status {runId} has more), start what comes next, and tell the owner only what matters to them.")
  return lines.join("\n\n")
}

export function createParentWake(deps: ParentWakeDeps) {
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  const flushing = new Set<string>()
  const startFailures = new Map<string, number>()
  /** Keys of the notes there are, so that reading a status does not write to the database for helpers nobody noted. */
  let noted: Set<string> | null = null

  const quietly = (what: () => void): void => {
    try { what() } catch (error) { console.warn("[parent-wake]", error instanceof Error ? error.message : error) }
  }
  const notedKeys = (): Set<string> => (noted ??= new Set(deps.store.listPrefix(PREFIX).map(({ key }) => key)))
  const write = (child: OpenChild): void => quietly(() => { deps.store.setJson(keyOf(child), child); notedKeys().add(keyOf(child)) })
  const strike = (child: Pick<OpenChild, "subChatId" | "id" | "queued">): void => quietly(() => {
    const key = keyOf(child)
    if (!notedKeys().has(key)) return
    deps.store.remove(key)
    notedKeys().delete(key)
  })

  function openChildren(prefix: string): OpenChild[] {
    const found: OpenChild[] = []
    for (const { key, value } of deps.store.listPrefix(prefix)) {
      try {
        const child = JSON.parse(value ?? "") as OpenChild
        if (child?.id && child.subChatId && child.chatId) { found.push(child); continue }
      } catch { /* not ours to keep */ }
      quietly(() => { deps.store.remove(key); notedKeys().delete(key) })
    }
    return found.sort((a, b) => a.at - b.at)
  }

  /** The helpers of the chat that ended and were not told yet, and how many go on. */
  function review(subChatId: string): { ended: EndedChild[]; open: number } {
    const ended: EndedChild[] = []
    let open = 0
    for (const child of openChildren(chatPrefix(subChatId))) {
      if (child.dropped) { ended.push({ child, status: "never-started", error: child.dropped.error }); continue }
      if (child.queued) { open += 1; continue }
      const run = deps.registry().get(child.id)
      if (!run) { strike(child); continue }
      if (isLive(run)) open += 1
      else if (run.status === "completed") ended.push({ child, status: "finished", lastText: deps.lastText(child.id).trim().slice(-LAST_TEXT_CHARS) || child.said })
      else if (run.status === "failed") ended.push({ child, status: "failed", error: run.errorText })
      // One that somebody stopped was struck out the moment it ended (`follow`): what is left was cut with the server.
      else ended.push({ child, status: "cut" })
    }
    return { ended, open }
  }

  function schedule(subChatId: string, delay = deps.gatherFor?.(subChatId) ?? deps.gatherMs): void {
    if (timers.has(subChatId) || flushing.has(subChatId)) return
    const timer = setTimeout(() => {
      timers.delete(subChatId)
      void flush(subChatId).catch((error) => console.warn("[parent-wake] the chat was not continued:", error instanceof Error ? error.message : error))
    }, delay)
    timer.unref?.()
    timers.set(subChatId, timer)
  }

  async function flush(subChatId: string): Promise<void> {
    if (flushing.has(subChatId)) return
    flushing.add(subChatId)
    let again: number | null = null
    try {
      for (let attempt = 0; attempt < 50; attempt += 1) {
        const registry = deps.registry()
        for (let active = registry.activeForSubChat(subChatId); active; active = registry.activeForSubChat(subChatId)) await registry.whenFinished(active.id)
        if (deps.stopping()) return
        if (deps.draining()) { again = deps.retryMs; return }
        // Read after the wait: the turn that just ended may have seen some of them.
        const { ended, open } = review(subChatId)
        const first = ended[0]
        if (!first) return
        const told = () => { startFailures.delete(subChatId); for (const { child } of ended) strike(child) }
        // The notice is stored before the note is struck: a restart between the two tells it again under the same key.
        if (deps.tell?.(subChatId, ended)) { told(); return }
        if (!deps.mayWake(first.child.chatId, subChatId)) { told(); return }
        const names = ended.map(({ child }) => child.description ?? child.queued ?? child.id)
        let outcome: "started" | "busy"
        try {
          outcome = await deps.start({
            chatId: first.child.chatId, subChatId, prompt: parentWakePrompt(ended, open),
            origin: { kind: "agent", from: names.join(", ").slice(0, 300), status: ended.some(({ status }) => status !== "finished") ? "failed" : "done" },
          })
        } catch (error) {
          const failures = (startFailures.get(subChatId) ?? 0) + 1
          startFailures.set(subChatId, failures)
          if (failures < MAX_START_FAILURES) again = deps.retryMs
          else startFailures.delete(subChatId)
          throw error
        }
        if (outcome === "busy") continue
        told()
        // One that ended while the turn was starting is not in it.
        if (review(subChatId).ended.length > 0) again = deps.gatherMs
        return
      }
    } finally {
      flushing.delete(subChatId)
      if (again !== null) schedule(subChatId, again)
    }
  }

  return {
    /** Whether helpers of this chat bring it back by themselves. */
    handles: (chatId: string, subChatId: string): boolean => {
      try { return deps.handles(chatId, subChatId) } catch { return false }
    },

    /** A helper started in the background: its chat hears how it ends. */
    follow(child: Omit<OpenChild, "at" | "queued" | "dropped" | "said">): void {
      if (!this.handles(child.chatId, child.subChatId)) return
      const at = Date.now()
      write({ ...child, at })
      void deps.registry().whenFinished(child.id).then((run) => {
        // Stopped by its parent or the owner: nobody has to be told. While the server goes down it was cut, and the note stays.
        if (run.status === "cancelled" && !deps.draining() && !deps.stopping()) return strike(child)
        const said = run.status === "completed" ? deps.lastText(child.id).trim().slice(-LAST_TEXT_CHARS) : ""
        // Not for one the chat has read already: its note is gone.
        if (said && notedKeys().has(keyOf(child))) write({ ...child, said, at })
        schedule(child.subChatId)
      }).catch((error) => console.warn("[parent-wake] a helper is not followed:", error instanceof Error ? error.message : error))
    },

    /** A helper waits for a free place (`key`: the idempotency key of its Task). */
    queued(child: Omit<OpenChild, "at" | "queued" | "dropped">, key: string): void {
      if (this.handles(child.chatId, child.subChatId)) write({ ...child, queued: key, at: Date.now() })
    },
    /** It got its place, or its parent was stopped with it. */
    unqueued: (subChatId: string, id: string): void => strike({ subChatId, id, queued: "-" }),
    /** Its turn came and it could not start: the chat was told that it starts by itself, so it hears that it did not. */
    notStarted(child: Omit<OpenChild, "at" | "queued" | "dropped">, key: string, error: string): void {
      if (!this.handles(child.chatId, child.subChatId)) return
      write({ ...child, queued: key, dropped: { error }, at: Date.now() })
      schedule(child.subChatId)
    },

    /** The chat has read how these helpers ended, or somebody stopped them on purpose. */
    seen(subChatId: string, runIds: readonly string[]): void {
      for (const id of runIds) strike({ subChatId, id })
    },

    /** At the start of the server: chats whose helpers a restart cut, or that were not told in time. Returns how many. */
    resume(now = Date.now()): number {
      const chats = new Set<string>()
      for (const child of openChildren(PREFIX)) {
        if (now - child.at > OPEN_CHILD_MAX_AGE_MS) { strike(child); continue }
        // Only the process that queued it could have started it.
        if (child.queued && !child.dropped && child.at < deps.startedAt) write({ ...chatOf(child), queued: child.queued, dropped: { error: null }, at: child.at })
        chats.add(child.subChatId)
      }
      for (const subChatId of chats) {
        void flush(subChatId).catch((error) => console.warn("[parent-wake] the chat was not continued after the restart:", error instanceof Error ? error.message : error))
      }
      return chats.size
    },
  }
}

/** What the Hub reads about one helper of its own. */
export function hubHelperNotice({ child, status, error, lastText }: EndedChild): { text: string; from: string; status: "done" | "failed"; subChatId: string; dedupeKey: string; telegram?: string } {
  const name = `"${child.description ?? "subagent"}" (${child.queued ? `idempotencyKey ${child.queued}` : child.id})`
  const details = `Details: subagent_status {runId: "${child.id}"}.`
  // i18n-ignore: text for the Hub model
  const how = status === "finished" ? `finished.${lastText ? ` Its closing words: ${lastText}` : ""} ${details}`
    : status === "failed" ? `FAILED: ${error?.trim().slice(0, 600) || "no reason was given"}. Tell the owner now and offer the next step.`
      : status === "cut" ? "was cut by an update or a restart of the server. Look at what it left behind, then start it again for the rest if it is still needed."
        : `was waiting for a free place and never started: ${error?.trim().slice(0, 600) || "the server restarted"}. Start it again if it is still needed.`
  return {
    text: `${child.note ? `${child.note} ` : ""}Subagent ${name} ${how}`,
    from: child.description ?? "subagent", status: status === "finished" ? "done" : "failed",
    subChatId: child.subChatId, dedupeKey: `subagent:${child.id}`,
    ...(child.telegram !== undefined ? { telegram: child.telegram } : {}),
  }
}

/** The Hub's helpers that end within this time are noted together; its notices wait a little longer on top. */
const HUB_GATHER_MS = 1_000

/** The reasons of a run that the owner stopped (`runs.cancel`, /stop in Telegram). */
const OWNER_STOP = /^Cancelled (by user|from Telegram)/

/** Production wiring. The modules it needs import this one's callers, so they are loaded on first use. */
let instance: Promise<ReturnType<typeof createParentWake>> | null = null

export function parentWake(): Promise<ReturnType<typeof createParentWake>> {
  instance ??= wire()
  return instance
}

async function wire(): Promise<ReturnType<typeof createParentWake>> {
  const [{ getRunRegistry }, { subagentActivityRegistry }, { getSqlite }, { isTaskChat }, { hubChatOfSubChat, hubNotices }, { isDraining, isServerStopping }, { isDemoMode }, { isDocumentChat }] = await Promise.all([
    import("../runs/registry"), import("./activity-registry"), import("../db"), import("../runs/sub-chat-engine"),
    import("../project-orchestrator/hub-link"), import("../project-orchestrator/drain"), import("../demo"), import("../life/document-chat"),
  ])
  interface Turn { id: string; provider: string; status: string; errorText: string | null }
  const lastTurn = (subChatId: string): Turn | undefined => getSqlite()
    .prepare("SELECT id, provider, status, error_text AS errorText FROM runs WHERE sub_chat_id = ? AND parent_run_id IS NULL AND target <> 'subagent' ORDER BY created_at DESC LIMIT 1")
    .get(subChatId) as Turn | undefined

  return createParentWake({
    store: kv,
    registry: getRunRegistry,
    handles: (chatId) => !isDemoMode() && !isTaskChat(chatId) && !isDocumentChat(chatId),
    tell: (subChatId, ended) => {
      if (!hubChatOfSubChat(subChatId)) return false
      for (const child of ended) hubNotices.notify(hubHelperNotice(child))
      return true
    },
    gatherFor: (subChatId) => (hubChatOfSubChat(subChatId) ? HUB_GATHER_MS : undefined),
    mayWake: (chatId, subChatId) => {
      const chat = getSqlite().prepare("SELECT archived_at AS archivedAt, deleted_at AS deletedAt FROM chats WHERE id = ?").get(chatId) as { archivedAt: number | null; deletedAt: number | null } | undefined
      if (!chat || chat.archivedAt !== null || chat.deletedAt !== null) return false
      const last = lastTurn(subChatId)
      // Other cancels are the server's own: a drain, a shutdown.
      return !(last?.status === "cancelled" && OWNER_STOP.test(last.errorText ?? ""))
    },
    lastText: (runId) => subagentActivityRegistry.get(runId)?.events.findLast((event) => event.type === "text-delta")?.text ?? "",
    draining: isDraining,
    stopping: isServerStopping,
    start: async (turn) => {
      const [{ startEngineTurn, projectTaskRunner }, { getProjectChat, getOrchestratorSubChat }, { resolveChatRunTarget }] = await Promise.all([
        import("../project-orchestrator/runner"), import("../project-orchestrator/repository"), import("../runs/targets"),
      ])
      // The project's main agent has its own queue of updates (one turn for all that arrived).
      if (getProjectChat(turn.chatId) && getOrchestratorSubChat(turn.chatId)?.id === turn.subChatId) {
        projectTaskRunner.notifyOrchestrator(turn.chatId, turn.prompt, { decision: true, kind: "task_update" })
        return "started"
      }
      const last = lastTurn(turn.subChatId)
      // The chat goes on as its last turn ran: engine, model, level, folder.
      const input = last ? getRunRegistry().getInput(last.id) : null
      if (!last || !input) throw new Error("the chat has no turn to go on from")
      const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value : undefined)
      const cwd = text(input.cwd)
      if (!cwd) throw new Error("the folder of the chat's last turn is unknown")
      try {
        await startEngineTurn({
          ...turn, provider: last.provider as never, model: text(input.model) ?? null, effort: text(input.effort) ?? null,
          ...(input.reasoning && typeof input.reasoning === "object" ? { reasoning: input.reasoning as never } : {}),
          mode: input.mode === "plan" ? "plan" : "agent", cwd, projectPath: text(input.projectPath), onlyIfIdle: true, target: resolveChatRunTarget(turn.chatId),
        })
        console.log(`[parent-wake] chat ${turn.subChatId.slice(-8)} goes on after its helpers`)
        return "started"
      } catch (error) {
        if (error instanceof Error && error.name === "SubChatBusyError") return "busy"
        throw error
      }
    },
    gatherMs: 15_000,
    retryMs: 60_000,
    startedAt: Date.now() - process.uptime() * 1000,
  })
}

/** For callers on the hot path: never throws, never waits. */
export function withParentWake(use: (wake: ReturnType<typeof createParentWake>) => void): void {
  void parentWake().then(use).catch((error) => console.warn("[parent-wake]", error instanceof Error ? error.message : error))
}
