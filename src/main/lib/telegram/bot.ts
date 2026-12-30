/**
 * The bot's brain: one Telegram update in, replies and Gora calls out. Transport-free (the gateway feeds it updates
 * from long polling or a webhook), Gora-free (everything goes through a `GoraPort`).
 *
 * Who is served: paired users only; in a group only after an owner runs /allow, and only when the bot is addressed
 * (command, @mention, reply to it, or the chat's "all messages" mode). Strangers get a polite refusal in a private
 * chat and silence in a group. Each chat (or forum topic) has one binding: the hub, a project's main chat or an agent.
 */
import { tmIn, ownerUiLocale } from "../i18n"
import type { Locale } from "../../../shared/i18n"
import { checkTelegramAction, TELEGRAM_ROLES, type TelegramAction, type TelegramRole } from "../../../shared/telegram"
import type { Kv } from "../db/kv"
import { TelegramApiError, type TelegramApi, type TgUpdate } from "./api"
import { RATE_LIMITS, RateLimiter, type TelegramAuth } from "./auth"
import { CAN_READ_ALL_KEY, GroupHistory } from "./history"
import { InlineAnswers } from "./inline"
import { agentListView, CallbackTokens, isActiveTask, projectCardView, projectListView, stopConfirmView, taskDetails, taskListView, taskRowsOf, taskStatusLabel, visibleTo, activeCount, type TaskRow, type View } from "./menus"
import { collectOutgoingFiles, receiveAttachments } from "./files"
import { PortError, type GoraPort, type ResolvedTarget, type TargetRef } from "./port"
import { QuestionRelay } from "./questions"
import { addressesBot, normalizeUpdate, type BotIdentity, type InboundCallback, type InboundMembership, type InboundMessage } from "./router"
import { Sender, type Place } from "./sender"
import { StreamView } from "./stream"
import type { TelegramStore, TgBindingRow, TgChatRow, TgUserRow } from "./store"
import { textsFor, type BotText } from "./texts"
import { describeStep } from "./steps"

type KvLike = Pick<Kv, "get" | "set" | "remove" | "getJson" | "setJson" | "listPrefix">

export interface BotOptions {
  now?: () => number
  /** Minimum gap between two edits of a streaming message (default 1500 ms). */
  editIntervalMs?: number
  /** Wait before the second try at delivering a final answer (default 2 s). */
  finishRetryMs?: number
  /** Minimum gap between two calls to one chat (default: 1.1 s in groups, 60 ms in private chats). */
  gapMs?: (chatId: number) => number
  ownerLocale?: () => Locale
  /** Stream answers of private chats as native drafts (default on). */
  drafts?: boolean
  /** The owner's time zone for the times in a group-history slice (default: the server's). */
  timeZone?: () => string | null
  log?: (message: string) => void
}

export interface BotDeps {
  api: TelegramApi
  store: TelegramStore
  auth: TelegramAuth
  port: GoraPort
  kv: KvLike
  identity: BotIdentity
  options?: BotOptions
}

interface ActiveTurn {
  chatKey: string
  runId: string
  /** Everyone whose message is in this run (a queued batch has several). */
  userIds: Set<string>
  /** The message this run answers in (the placeholder). */
  placeholderId: number
  subChatId: string
  view: StreamView
  detach: () => void
}

/** What of a resolved target a running turn needs (redaction, files, where its conversation is). */
interface RunTarget { chatId: string; subChatId: string; projectId: string | null }

/** The kv entry of an answer on its way: enough to pick it up again after a restart of the gateway in the same process. */
interface ActiveEntry {
  chatId: number; /** 0 until the answer has a message (the first words create it). */ messageId: number
  runId?: string; chatKey?: string; userId?: string; replyTo?: number; threadId?: number | null; languageCode?: string | null
  target?: RunTarget
}

interface PickerItem { kind: "hub" | "project" | "agent"; targetId: string; label: string }

/** One at a time per key: keeps the order messages reach the queue in. */
class Mutex {
  private readonly tails = new Map<string, Promise<unknown>>()
  run<T>(key: string, work: () => Promise<T>): Promise<T> {
    const next = (this.tails.get(key) ?? Promise.resolve()).catch(() => undefined).then(work)
    this.tails.set(key, next)
    void next.finally(() => { if (this.tails.get(key) === next) this.tails.delete(key) }).catch(() => undefined)
    return next
  }
}

const ACTIVE_KEY = (chatKey: string) => `telegram.active.${chatKey}`
const PICKER_TTL_MS = 60 * 60_000
const MAX_PICKER_ITEMS = 24
const REPLY_KEY = (chatId: number, messageId: number) => `telegram.reply.${chatId}.${messageId}`
const REPLY_TTL_MS = 60 * 60_000

/** What a force_reply prompt waits for: the text of a new task for a project, or a question for an agent. */
interface PendingReply { kind: "task" | "agent"; target: string; userId: string; expires: number }

/** Buttons that work under a message sent through inline mode (they need no chat): status and stop. */
const INLINE_OPS = new Set(["ps", "ts", "tx", "ty", "tn"])

/** The line the agent reads before each Telegram message: who spoke, where, with what role. Not shown back in Telegram. */
export function authorHeader(message: InboundMessage, user: TgUserRow): string {
  // i18n-ignore: header of the prompt to the model
  const where = message.chatType === "private" ? "private chat" : `group «${headerSafe(message.chatTitle)}» (several people write here: address each by name)`
  return `[Telegram · ${where} · from ${headerSafe(user.displayName)} (${user.role}, id ${user.userId})]`
}

/** A name or title goes into the header as one plain line: no newlines, brackets or guillemets to break out of it. */
const headerSafe = (text: string): string => text.replace(/[\r\n\u2028\u2029]+/g, " ").replace(/[\[\]«»]/g, "").trim()

/** Text people wrote must not be able to pass for a header: a line that starts like one loses its opening bracket. */
const defang = (text: string): string => text.replace(/^([ \t>]*)\[(?=\s*Telegram\b)/gim, "$1(")

export function composePrompt(message: InboundMessage, user: TgUserRow, body: string): string {
  const quote = message.replyTo && !message.replyTo.fromBot && message.replyTo.text
    // i18n-ignore: part of the prompt to the model
    ? `> quoting ${headerSafe(message.replyTo.author) || "a message"}: ${defang(message.replyTo.text.replace(/\s+/g, " ").slice(0, 400))}\n`
    : ""
  return `${authorHeader(message, user)}\n${quote}${defang(body)}`.trim()
}

export class TelegramBot {
  readonly sender: Sender
  readonly questions: QuestionRelay
  private readonly now: () => number
  private readonly limiter: RateLimiter
  private readonly mutex = new Mutex()
  /** Running turns by `chatKey#runId`: one chat can follow several runs (an agent and a task side by side). */
  private readonly active = new Map<string, ActiveTurn>()
  private readonly pickers = new Map<string, { items: PickerItem[]; expires: number }>()
  private readonly tokens: CallbackTokens
  private readonly inline: InlineAnswers
  /** Callback data for a button: itself, or a short token when it is over Telegram's 64 bytes. */
  private readonly cb = (data: string): string => this.tokens.shorten(data)
  private readonly unboundNoticed = new Set<string>()
  private readonly ownerLocale: () => Locale
  private readonly log: (message: string) => void
  private readonly editInterval: number
  private readonly finishRetryMs: number
  /** Cleared when Telegram refuses a draft once: the Bot API of that bot has none, messages are used from then on. */
  private draftsWork: boolean
  /** Drafts refused in a row (a 400 that is not about the text); a few in a row turn drafts off, one success resets it. */
  private draftFailures = 0
  private trimTimer: ReturnType<typeof setInterval> | null = null
  /** Runs this bot streamed to Telegram (newest 200): the reply mirror must not send those answers a second time. */
  private readonly followed = new Set<string>()
  readonly history: GroupHistory
  private readonly zone: () => string | null

  constructor(private readonly deps: BotDeps) {
    const options = deps.options ?? {}
    this.now = options.now ?? Date.now
    this.limiter = new RateLimiter(this.now)
    this.tokens = new CallbackTokens(this.now)
    this.inline = new InlineAnswers({ api: deps.api, port: deps.port, auth: deps.auth, limiter: this.limiter, username: () => this.deps.identity.username, ownerLocale: () => this.ownerLocale(), cb: this.cb, log: (message) => this.log(message) })
    this.ownerLocale = options.ownerLocale ?? ownerUiLocale
    this.log = options.log ?? (() => undefined)
    this.editInterval = options.editIntervalMs ?? 1500
    this.finishRetryMs = options.finishRetryMs ?? 2000
    this.draftsWork = options.drafts !== false
    this.history = new GroupHistory(deps.store, this.now)
    this.zone = options.timeZone ?? (() => process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || null)
    this.sender = new Sender(deps.api, { gapMs: options.gapMs, now: this.now, redact: (text) => deps.port.redact(text, null) })
    this.questions = new QuestionRelay({
      port: deps.port, sender: this.sender, store: deps.store, kv: deps.kv, ownerLocale: this.ownerLocale,
      audit: (entry) => this.audit(entry.userId, entry.chatKey, entry.action, entry.target, entry.ok),
    })
  }

  /** Who the bot is (from getMe): mentions and commands for other bots are told apart by it. */
  setIdentity(identity: BotIdentity): void { this.deps.identity = identity }

  // ── life ────────────────────────────────────────────────────────────────

  /** Placeholders of answers that were streaming (or waiting) when the bot went away: say so in each. */
  private async sweepActive(text: string, options: { adoptLive?: boolean } = {}): Promise<void> {
    for (const entry of this.deps.kv.listPrefix("telegram.active.")) {
      try {
        const saved = JSON.parse(entry.value ?? "null") as ActiveEntry | null
        // The gateway restarted inside a running server (the mode changed): a run that is still going keeps its message.
        if (options.adoptLive && saved && this.adopt(saved, entry.key)) continue
        this.deps.kv.remove(entry.key)
        if (saved?.messageId) await this.sender.edit(saved.chatId, saved.messageId, text, { html: false })
        else if (saved) await this.sender.sendPlain({ chatId: saved.chatId, threadId: saved.threadId ?? null }, text)
      } catch { this.deps.kv.remove(entry.key) /* the message is gone */ }
    }
  }

  /** Follow a run that was started before this bot object existed. False when it is over (or never got a run). */
  private adopt(saved: ActiveEntry, activeKey: string): boolean {
    const { port } = this.deps
    if (!saved.runId || !saved.target || !saved.chatKey || !port.isActive(saved.target.subChatId) || port.activeRunId(saved.target.subChatId) !== saved.runId) return false
    const place = { chatId: saved.chatId, messageId: saved.messageId || null, replyTo: saved.replyTo, threadId: saved.threadId ?? null }
    this.attachRun({ chatKey: saved.chatKey, runId: saved.runId, userId: saved.userId ?? "", place, target: saved.target, t: this.texts(), activeKey })
    return true
  }

  /** After a restart: answers that were streaming are gone (unless their run is still alive here); say so, then follow owner questions. */
  async start(): Promise<void> {
    // Group history is kept 72 h: purge on start and every hour, not only when new messages arrive.
    this.history.trim()
    this.trimTimer ??= setInterval(() => { try { this.history.trim() } catch { /* the store is closing */ } }, 3_600_000)
    this.trimTimer.unref?.()
    await this.sweepActive(textsFor(this.ownerLocale())("restarted"), { adoptLive: true })
    await this.questions.start()
  }

  /** The owner stopped the bot while answers were on their way: they will not come. */
  async abandonActive(): Promise<void> {
    this.stop()
    await this.sweepActive(textsFor(this.ownerLocale())("stoppedByOwner"))
  }

  stop(): void {
    if (this.trimTimer) clearInterval(this.trimTimer)
    this.trimTimer = null
    try { this.history.trim() } catch { /* the store is closing */ }
    this.questions.stop()
    for (const turn of this.active.values()) { turn.detach(); turn.view.abort() }
    this.active.clear()
  }

  /** The bot speaks the owner's Gora interface language, whoever it answers (one owner, one language setting). */
  private texts(): BotText { return textsFor(this.ownerLocale()) }

  /** The Telegram chats this run is being answered in right now (a queued batch can carry messages of several chats). */
  chatKeysFollowing(runId: string): string[] { return [...this.active.values()].filter((turn) => turn.runId === runId).map((turn) => turn.chatKey) }

  /** True when the bot answered (or is answering) this run in Telegram. */
  wasFollowing(runId: string): boolean { return this.followed.has(runId) }

  private turnsOf(chatKey: string): ActiveTurn[] { return [...this.active.values()].filter((turn) => turn.chatKey === chatKey) }
  private static turnKey = (chatKey: string, runId: string) => `${chatKey}#${runId}`

  private audit(userId: string | null, chatKey: string | null, action: string, target?: string | null, ok = true): void {
    try { this.deps.store.audit({ ts: this.now(), userId, chatKey, action, target, ok }) } catch { /* the log never stops the bot */ }
  }

  // ── updates ─────────────────────────────────────────────────────────────

  /** Never throws: a broken update is logged and skipped. */
  async handleUpdate(update: TgUpdate): Promise<void> {
    try {
      const inbound = normalizeUpdate(update, this.deps.identity)
      if (!inbound) return
      if (inbound.kind === "message") await this.onMessage(inbound)
      else if (inbound.kind === "callback") await this.onCallback(inbound)
      else if (inbound.kind === "inline") await this.inline.handle(inbound)
      else await this.onMembership(inbound)
    } catch (error) {
      this.log(`update ${update.update_id} failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private place(message: { chatId: number; messageId?: number; topicId: number | null }, replyTo = true): Place {
    return { chatId: message.chatId, ...(replyTo && message.messageId ? { replyTo: message.messageId } : {}), threadId: message.topicId }
  }

  private async reply(message: InboundMessage, text: string, keyboard?: Parameters<Sender["sendPlain"]>[2]) {
    return this.sender.sendPlain(this.place(message), text, keyboard)
  }

  private async onMembership(event: InboundMembership): Promise<void> {
    // Removed from the group: what was remembered of it goes too.
    if (!event.joined) { this.deps.store.purgeMessages(String(event.chatId)); return }
    const chat = this.deps.store.upsertChat({ chatId: event.chatId, topicId: null, title: event.chatTitle, kind: event.chatType, now: this.now() })
    this.audit(event.byUserId, event.chatKey, "group.added", event.chatTitle)
    const noticed = `telegram.noticed.${event.chatId}`
    if (chat.allowed || this.deps.kv.get(noticed)) return
    this.deps.kv.set(noticed, "1")
    await this.sender.sendPlain({ chatId: event.chatId }, textsFor(this.ownerLocale())("group.added")).catch(() => undefined)
  }

  private async onMessage(message: InboundMessage): Promise<void> {
    const { store, auth } = this.deps
    const now = this.now()
    const t = this.texts()
    const isGroup = message.chatType !== "private"
    store.upsertChat({ chatId: message.chatId, topicId: message.topicId, title: message.chatTitle, kind: message.chatType, now })
    const group = store.getChat(String(message.chatId))!
    let user = auth.userFor(message.userId)
    if (user) {
      store.touchUser(user.userId, now, message.displayName, message.username)
      user = { ...user, displayName: message.displayName }
    }

    if (isGroup && group.allowed) this.remember(message, group)
    if (isGroup) {
      if (!group.allowed) {
        // Only an owner's /allow opens a group; everything else in it is silence.
        if (message.command?.name === "allow" && user?.role === "owner") await this.cmdAllow(message, group, user, t)
        return
      }
      if (!addressesBot(message, group.mode) || !user) return
    } else if (!user) {
      await this.onStranger(message, t)
      return
    }

    // user is paired here.
    const verdict = this.limiter.take(`u:${user!.userId}`, RATE_LIMITS.userMessagesPerMinute)
    const chatVerdict = isGroup ? this.limiter.take(`c:${message.chatId}`, RATE_LIMITS.chatMessagesPerMinute) : { ok: true, notify: false }
    if (!verdict.ok || !chatVerdict.ok) {
      if (verdict.notify || chatVerdict.notify) await this.reply(message, t("rate")).catch(() => undefined)
      return
    }

    if (message.replyTo?.fromBot && !message.command) {
      const answered = await this.questions.onReply({ chatId: message.chatId, replyToMessageId: message.replyTo.messageId, text: message.text, user: user!, chatKey: message.chatKey })
      if (answered !== null) { await this.reply(message, answered); return }
      if (await this.onPromptReply(message, user!, t)) return
    }
    if (message.command) await this.onCommand(message, user!, group, t)
    else await this.onPlain(message, user!, t)
  }

  /** Keep a group message for «read the last messages» (text and captions; media only as a marker). Never throws. */
  private remember(message: InboundMessage, group: TgChatRow): void {
    if (message.command || group.kind === "private") return
    try {
      const tag = `@${this.deps.identity.username}`
      const written = (message.rawText ?? message.text).split(tag).join("").replace(/\s+/g, " ").trim()
      const marks = message.attachments.map((file) => `[${file.kind}${file.kind === "document" ? `: ${file.name}` : ""}]`).join(" ")
      const body = [marks, written].filter(Boolean).join(" ")
      if (!body) return
      this.history.record({
        chatId: String(message.chatId), messageId: message.messageId, chatKey: message.chatKey, userId: message.userId, name: message.displayName, text: body,
        replyToId: message.replyTo?.messageId ?? null, replyName: message.replyTo?.author || null,
      })
    } catch (error) { this.log(`history not kept: ${error instanceof Error ? error.message : String(error)}`) }
  }

  /** Telegram's privacy mode hides ordinary group messages: the line that tells the owner how to switch it off, or "". */
  private async privacyHint(t: BotText, chatId: number): Promise<string> {
    if (this.deps.kv.get(CAN_READ_ALL_KEY) !== "0") return ""
    // A group admin reads everything whatever the privacy mode says: nothing to tell then.
    const member = await this.deps.api.getChatMember(chatId, this.deps.identity.id).catch(() => null)
    return member && (member.status === "administrator" || member.status === "creator") ? "" : `\n\n${t("allow.privacy")}`
  }

  /** A private chat with someone who is not paired: `/start <code>` pairs, everything else is a refusal. */
  private async onStranger(message: InboundMessage, t: BotText): Promise<void> {
    // The «Connect» button of inline mode lands here: tell them what to send.
    if (message.command?.name === "start" && message.command.args === "connect") return void (await this.reply(message, t("connect")))
    if (message.command?.name === "start" && message.command.args) {
      const result = this.deps.auth.redeem({ userId: message.userId, displayName: message.displayName, username: message.username }, message.command.args.split(/\s+/)[0]!)
      this.audit(message.userId, message.chatKey, "pair", result.ok ? result.user.role : result.reason, result.ok)
      if (result.ok) await this.reply(message, t("paired", { role: t(`role.${result.user.role}`) }))
      else await this.reply(message, t(`pairFailed.${result.reason}`))
      return
    }
    this.audit(message.userId, message.chatKey, "denied", message.command?.name ?? "message", false)
    await this.reply(message, t("denied"))
  }

  // ── commands ────────────────────────────────────────────────────────────

  private can(user: TgUserRow, action: TelegramAction): boolean { return checkTelegramAction(user.role, action) }

  private async refuse(message: InboundMessage, t: BotText, action: string): Promise<void> {
    this.audit(message.userId, message.chatKey, `refused.${action}`, null, false)
    await this.reply(message, t("noRights"))
  }

  private async onCommand(message: InboundMessage, user: TgUserRow, group: TgChatRow, t: BotText): Promise<void> {
    const { name, args } = message.command!
    const isGroup = message.chatType !== "private"
    this.audit(user.userId, message.chatKey, `cmd.${name}`, args.slice(0, 80))
    switch (name) {
      case "start": case "help":
        // A paired user may redeem a new code (the owner changes a role by issuing one).
        if (name === "start" && args && !isGroup) {
          const link = args.match(/^([pat])_([A-Za-z0-9_-]+)$/)
          if (link) return this.openDeepLink(message, user, t, link[1]!, link[2]!)
          return this.onStranger(message, t)
        }
        return void (await this.reply(message, `${t("help")}\n\n${t("helpRole", { role: t(`role.${user.role}`) })}`))
      case "projects": return this.can(user, "projects") ? this.cmdProjects(message, user, t) : this.refuse(message, t, name)
      case "tasks": return this.can(user, "tasks") ? this.cmdTasks(message, user, t) : this.refuse(message, t, name)
      case "status": return this.can(user, "status") ? this.cmdStatus(message, user, group, t) : this.refuse(message, t, name)
      case "queue": return this.can(user, "queue") ? this.cmdQueue(message, t) : this.refuse(message, t, name)
      case "bind": return this.cmdBind(message, user, t)
      case "unbind": return this.cmdUnbind(message, user, t, isGroup)
      case "task": return this.can(user, "task") ? this.cmdTask(message, user, t) : this.refuse(message, t, name)
      case "agent": return this.can(user, "agent") ? this.cmdAgent(message, user, t) : this.refuse(message, t, name)
      case "ask": return this.can(user, "ask") ? this.ask(message, user, t, message.text) : this.refuse(message, t, name)
      case "stop": return this.cmdStop(message, user, t)
      case "new": return this.can(user, "new") ? this.cmdNew(message, user, t) : this.refuse(message, t, name)
      case "allow": return isGroup ? (this.can(user, "allow") ? this.cmdAllow(message, group, user, t) : this.refuse(message, t, name)) : void (await this.reply(message, t("groupOnly")))
      case "mode": return isGroup ? (this.can(user, "mode") ? this.cmdMode(message, group, t) : this.refuse(message, t, name)) : void (await this.reply(message, t("groupOnly")))
      default: await this.reply(message, t("unknownCommand"))
    }
  }

  /**
   * The projects a person may see. What the bot says in a group (or in a message of inline mode) is read by everyone
   * there, so outside a private chat only the public projects are listed, whoever asked.
   */
  private async visibleProjects(user: TgUserRow, chatType = "private") {
    return visibleTo(chatType === "private" ? user.role : "viewer", await this.deps.port.overview())
  }

  private async cmdProjects(message: InboundMessage, user: TgUserRow, t: BotText): Promise<void> {
    const projects = await this.visibleProjects(user, message.chatType)
    if (!projects.length) return void (await this.reply(message, t("projects.none")))
    const view = projectListView(t, this.cb, projects, 0)
    await this.reply(message, view.text, view.keyboard)
  }

  /** The active tasks a chat asks about: its project's when it is bound to one, else every project the person may see. */
  private async chatTaskRows(chatKey: string, user: TgUserRow, chatType: string): Promise<{ rows: TaskRow[]; showProject: boolean }> {
    const binding = this.deps.store.getBinding(chatKey)
    // A chat bound to a project was opened to it on purpose by whoever bound it; otherwise only what everyone here may see.
    const scope = binding?.kind === "project"
      ? (await this.visibleProjects(user)).filter((project) => project.id === binding.targetId)
      : await this.visibleProjects(user, chatType)
    const projects = scope
    return { rows: taskRowsOf(scope, { active: true }), showProject: scope.length > 1 }
  }

  private async cmdTasks(message: InboundMessage, user: TgUserRow, t: BotText): Promise<void> {
    const { rows, showProject } = await this.chatTaskRows(message.chatKey, user, message.chatType)
    if (!rows.length) return void (await this.reply(message, t("tasks.none")))
    const view = taskListView(t, this.cb, rows, 0, { scope: "tp", title: t("tasks.title"), showProject, canStop: this.can(user, "stop.any") })
    await this.reply(message, view.text, view.keyboard)
  }

  private async cmdStatus(message: InboundMessage, user: TgUserRow, group: TgChatRow, t: BotText): Promise<void> {
    const binding = this.deps.store.getBinding(message.chatKey)
    const lines = [t("status.mode", { mode: t(`mode.${group.mode}`) })]
    if (!binding) lines.unshift(t("status.unbound"))
    else {
      const label = await this.labelOf(binding, user)
      lines.unshift(t("status.bound", { kind: t(`kind.${binding.kind}`), name: label }))
      try {
        const target = await this.peekTarget(binding, message.chatKey)
        const running = target ? this.deps.port.isActive(target.subChatId) : false
        const waiting = target ? (await this.deps.port.queued(target.subChatId)).length : 0
        lines.push(running ? t("status.running") : t("status.idle"))
        if (waiting) lines.push(t("status.queue", { count: waiting }))
        if (binding.kind === "project") {
          const open = (await this.visibleProjects(user)).find((project) => project.id === binding.targetId)?.tasks.filter((task) => isActiveTask(task.status)).length
          if (open !== undefined) lines.push(t("status.tasks", { count: open }))
        }
      } catch { /* a target that is gone shows as bound only */ }
    }
    await this.reply(message, lines.join("\n"))
  }

  private async cmdQueue(message: InboundMessage, t: BotText): Promise<void> {
    const binding = this.deps.store.getBinding(message.chatKey)
    if (!binding) return void (await this.reply(message, t("status.unbound")))
    const target = await this.peekTarget(binding, message.chatKey)
    const queued = target ? await this.deps.port.queued(target.subChatId) : []
    await this.reply(message, queued.length ? `${t("queue.title")}\n${queued.map((entry, index) => `${index + 1}. ${entry.preview}`).join("\n")}` : t("queue.empty"))
  }

  private refOf(binding: TgBindingRow): TargetRef { return { kind: binding.kind, targetId: binding.targetId, subChatId: binding.subChatId } }

  /** A topic without a binding of its own follows its group's binding, but not its conversation: it has none until first used. */
  private hasOwnConversation(binding: TgBindingRow, chatKey: string): boolean {
    return binding.kind === "project" || binding.chatKey === chatKey || chatKey.indexOf(":") === -1
  }

  /** Where a chat's messages go, without creating anything; null when a topic has not started its own conversation yet. */
  private async peekTarget(binding: TgBindingRow, chatKey: string): Promise<ResolvedTarget | null> {
    if (!this.hasOwnConversation(binding, chatKey)) return null
    return this.deps.port.resolveTarget(this.refOf(binding), { peek: true }).catch(() => null)
  }

  /** The binding a topic writes under: its own row, made from the group's the first time (with a conversation of its own). */
  private async ownBinding(message: InboundMessage, binding: TgBindingRow, user: TgUserRow): Promise<TgBindingRow | null> {
    if (this.hasOwnConversation(binding, message.chatKey)) return binding
    const target = await this.deps.port.resolveTarget({ kind: binding.kind, targetId: binding.targetId }, { fresh: true, name: `Telegram · ${message.chatTitle}` }).catch(() => null)
    if (!target) return null
    this.deps.store.setBinding({ chatKey: message.chatKey, kind: binding.kind, targetId: binding.targetId, subChatId: target.subChatId, projectId: target.projectId, updatedBy: user.userId, now: this.now() })
    return this.deps.store.getBinding(message.chatKey)
  }

  private async labelOf(binding: TgBindingRow, user: TgUserRow): Promise<string> {
    if (binding.kind === "hub") return "Hub"
    if (binding.kind === "agent") return (await this.deps.port.listAgents()).find((agent) => agent.slug === binding.targetId)?.name ?? binding.targetId
    return (await this.visibleProjects(user)).find((project) => project.id === binding.targetId)?.name ?? binding.targetId
  }

  /** `<name> rest` where the name may have spaces: the longest known name that starts the text, else the first word. */
  private splitName<T extends { names: string[] }>(args: string, items: T[]): { item: T | null; rest: string; ambiguous: T[] } {
    const text = args.trim().replace(/^[«"“]/, "")
    const lower = text.toLowerCase()
    const candidates = items.flatMap((item) => item.names.map((name) => ({ item, name: name.toLowerCase() }))).sort((a, b) => b.name.length - a.name.length)
    for (const { item, name } of candidates) {
      if (lower === name || lower.startsWith(`${name} `) || lower.startsWith(`${name}»`) || lower.startsWith(`${name}"`) || lower.startsWith(`${name}”`)) {
        return { item, rest: text.slice(name.length).replace(/^[»"”]/, "").trim(), ambiguous: [] }
      }
    }
    const [first = "", ...restWords] = text.split(/\s+/)
    const near = items.filter((item) => item.names.some((name) => name.toLowerCase().startsWith(first.toLowerCase())))
    if (near.length === 1 && first) return { item: near[0]!, rest: restWords.join(" "), ambiguous: [] }
    return { item: null, rest: text, ambiguous: near.length > 1 ? near : [] }
  }

  private async findProject(args: string, user: TgUserRow) {
    const projects = await this.visibleProjects(user)
    return this.splitName(args, projects.map((project) => ({ ...project, names: [project.name] })))
  }

  private async findAgent(args: string) {
    const agents = await this.deps.port.listAgents()
    return this.splitName(args, agents.map((agent) => ({ ...agent, names: [agent.slug, agent.name] })))
  }

  private async cmdBind(message: InboundMessage, user: TgUserRow, t: BotText): Promise<void> {
    const isGroup = message.chatType !== "private"
    if (isGroup && !this.can(user, "bind.group")) return this.refuse(message, t, "bind")
    const args = message.command!.args.trim()
    if (!args) return this.showPicker(message, user, t)
    let item: PickerItem | null = null
    // i18n-ignore: matches what the owner types in Russian
    if (/^(hub|хаб)$/i.test(args)) item = { kind: "hub", targetId: "hub", label: "Hub" }
    else {
      const project = await this.findProject(args, user)
      if (project.item) item = { kind: "project", targetId: project.item.id, label: project.item.name }
      else {
        const agent = await this.findAgent(args)
        if (agent.item) item = { kind: "agent", targetId: agent.item.slug, label: agent.item.name }
        else if (project.ambiguous.length || agent.ambiguous.length) return void (await this.reply(message, t("bind.ambiguous", { names: [...project.ambiguous.map((p) => p.name), ...agent.ambiguous.map((a) => a.name)].join(", ") })))
      }
    }
    if (!item) return void (await this.reply(message, t("bind.notFound")))
    await this.bindTo(message.chatKey, message.chatId, message.chatType, user, item, t, (text) => this.reply(message, text))
  }

  /** Bind this chat; checks the role for the kind of target. */
  private async bindTo(chatKey: string, chatId: number, chatType: string, user: TgUserRow, item: PickerItem, t: BotText, say: (text: string) => Promise<unknown>): Promise<boolean> {
    const action: TelegramAction = item.kind === "hub" ? "bind.hub" : item.kind === "agent" ? "bind.agent" : "bind.project"
    if (!this.can(user, action) || (chatType !== "private" && !this.can(user, "bind.group"))) {
      this.audit(user.userId, chatKey, "refused.bind", item.targetId, false)
      await say(t("noRights"))
      return false
    }
    let projectId: string | null = null
    let subChatId: string | null = null
    if (item.kind === "project") projectId = item.targetId
    else if (item.kind === "agent" || chatType !== "private") {
      // An agent talks to this chat in a conversation of its own, and so does the hub in a group: no crosstalk with the desktop's chats.
      const target = await this.deps.port.resolveTarget({ kind: item.kind, targetId: item.targetId }, { fresh: true, name: `Telegram · ${chatKey}` }).catch(() => null)
      if (!target) { await say(t("bind.notFound")); return false }
      subChatId = target.subChatId
      projectId = target.projectId
    }
    this.deps.store.setBinding({ chatKey, kind: item.kind, targetId: item.targetId, subChatId, projectId, updatedBy: user.userId, now: this.now() })
    this.audit(user.userId, chatKey, "bind", `${item.kind}:${item.targetId}`)
    this.unboundNoticed.delete(chatKey)
    await say(t("bind.ok", { kind: t(`kind.${item.kind}`), name: item.label }))
    return true
  }

  private async cmdUnbind(message: InboundMessage, user: TgUserRow, t: BotText, isGroup: boolean): Promise<void> {
    if (!this.can(user, "unbind") || (isGroup && !this.can(user, "bind.group"))) return this.refuse(message, t, "unbind")
    const removed = this.deps.store.removeBinding(message.chatKey)
    if (removed) this.audit(user.userId, message.chatKey, "unbind")
    // A topic with no row of its own follows the group's: there is nothing to remove here.
    const inherited = !removed && message.chatKey.includes(":") && this.deps.store.getBinding(message.chatKey) !== null
    await this.reply(message, removed ? t("unbind.ok") : inherited ? t("unbind.inherited") : t("status.unbound"))
  }

  private async showPicker(message: { chatId: number; messageId?: number; topicId: number | null; chatType: string }, user: TgUserRow, t: BotText): Promise<void> {
    const items: PickerItem[] = []
    if (this.can(user, "bind.hub")) items.push({ kind: "hub", targetId: "hub", label: "Hub" })
    for (const project of (await this.visibleProjects(user, message.chatType)).slice(0, MAX_PICKER_ITEMS)) items.push({ kind: "project", targetId: project.id, label: project.name })
    for (const agent of (await this.deps.port.listAgents()).slice(0, MAX_PICKER_ITEMS)) items.push({ kind: "agent", targetId: agent.slug, label: agent.name })
    if (!items.length) return void (await this.sender.sendPlain(this.place(message), t("picker.empty")))
    const keyboard = items.map((item, index) => [{ text: `${t(`kindIcon.${item.kind}`)} ${item.label}`.slice(0, 60), callback_data: `b:${index}` }])
    const sent = await this.sender.sendPlain(this.place(message), t("picker.title"), keyboard)
    this.pickers.set(`${message.chatId}:${sent.message_id}`, { items, expires: this.now() + PICKER_TTL_MS })
    if (this.pickers.size > 200) for (const [key, picker] of this.pickers) if (picker.expires < this.now()) this.pickers.delete(key)
  }

  private async cmdAllow(message: InboundMessage, group: TgChatRow, user: TgUserRow, t: BotText): Promise<void> {
    // i18n-ignore: matches what the owner types in Russian
    const off = /^(off|выкл|нет)/i.test(message.command?.args ?? "")
    this.deps.store.setChatAllowed(group.chatKey, !off)
    this.audit(user.userId, message.chatKey, off ? "group.deny" : "group.allow", group.title)
    await this.reply(message, off ? t("allow.off") : `${t("allow.on")}${await this.privacyHint(t, message.chatId)}`)
  }

  private async cmdMode(message: InboundMessage, group: TgChatRow, t: BotText): Promise<void> {
    const arg = message.command!.args.trim().toLowerCase()
    // i18n-ignore: matches what the owner types in Russian
    const mode = /^(all|все|всё)/.test(arg) ? "all" : /^(mention|упомин|@)/.test(arg) ? "mention" : null
    if (!mode) return void (await this.reply(message, t("mode.usage", { mode: t(`mode.${group.mode}`) })))
    this.deps.store.setChatMode(group.chatKey, mode)
    this.audit(message.userId, message.chatKey, "group.mode", mode)
    await this.reply(message, t("mode.set", { mode: t(`mode.${mode}`) }))
  }

  private async cmdNew(message: InboundMessage, user: TgUserRow, t: BotText): Promise<void> {
    const binding = this.deps.store.getBinding(message.chatKey)
    if (!binding) return void (await this.reply(message, t("status.unbound")))
    if (binding.kind === "project") return void (await this.reply(message, t("new.project")))
    if (binding.kind === "hub" && !this.can(user, "use.hub")) return this.refuse(message, t, "new")
    const target = await this.deps.port.resolveTarget(this.refOf(binding), { fresh: true, name: `Telegram · ${message.chatTitle}` }).catch(() => null)
    if (!target) return void (await this.reply(message, t("failed", { error: t("bind.notFound") })))
    // Under this chat's own key: a topic starts its own conversation, the group's binding stays as it was.
    this.deps.store.setBinding({ ...binding, chatKey: message.chatKey, subChatId: target.subChatId, projectId: target.projectId, updatedBy: user.userId, now: this.now() })
    this.audit(user.userId, message.chatKey, "new", binding.targetId)
    await this.reply(message, t("new.done"))
  }

  private async cmdStop(message: InboundMessage, user: TgUserRow, t: BotText): Promise<void> {
    if (!this.can(user, "stop")) return this.refuse(message, t, "stop")
    const any = this.can(user, "stop.any")
    // Which run: the one the command replies to, else the caller's own latest, else (owner) the latest of the chat.
    const turns = this.turnsOf(message.chatKey)
    const replied = message.replyTo ? turns.find((candidate) => candidate.placeholderId !== 0 && candidate.placeholderId === message.replyTo!.messageId) : undefined
    const mine = [...turns].reverse().find((candidate) => candidate.userIds.has(user.userId))
    const turn = replied ?? mine ?? turns.at(-1)
    let runId = turn?.runId ?? null
    let tracked = turn !== undefined
    let subChatId = turn?.subChatId ?? null
    if (!runId) {
      const binding = this.deps.store.getBinding(message.chatKey)
      const target = binding ? await this.peekTarget(binding, message.chatKey) : null
      runId = target ? this.deps.port.activeRunId(target.subChatId) : null
      subChatId = target?.subChatId ?? null
      tracked = false
    }
    // The Hub's helpers work on between its turns: the owner's /stop reaches them too.
    const helpers = any && subChatId ? this.deps.port.stopHelpers?.bind(this.deps.port, subChatId) : undefined
    if (!runId) {
      if (!helpers?.()) return void (await this.reply(message, t("stop.none")))
      this.audit(user.userId, message.chatKey, "stop", subChatId)
      return void (await this.reply(message, t("stop.ok")))
    }
    // A run this person did not start (another author, the desktop, another chat, a run from before a restart) is the owner's to stop.
    if (!any && !(tracked && turn!.userIds.has(user.userId))) return void (await this.reply(message, t("stop.notYours")))
    this.deps.port.cancel(runId)
    helpers?.()
    this.audit(user.userId, message.chatKey, "stop", runId)
    await this.reply(message, t("stop.ok"))
  }

  /** `/task <project> <text>`: a message to that project's main chat, answered here. */
  private async cmdTask(message: InboundMessage, user: TgUserRow, t: BotText): Promise<void> {
    // Bare `/task` (the menu entry): ask for the text of a task for the bound project, else show the project list.
    if (!message.command!.args.trim() && !message.attachments.length) {
      const binding = this.deps.store.getBinding(message.chatKey)
      const bound = binding?.kind === "project" ? (await this.visibleProjects(user, message.chatType)).find((project) => project.id === binding.targetId) : undefined
      if (bound) {
        const sent = await this.sender.sendPrompt(this.place(message), t("newTask.prompt", { name: bound.name }), t("newTask.placeholder"))
        this.rememberReply(message.chatId, sent.message_id, { kind: "task", target: bound.id, userId: user.userId })
        this.audit(user.userId, message.chatKey, "menu.newTask", bound.id)
        return
      }
      return this.cmdProjects(message, user, t)
    }
    const found = await this.findProject(message.command!.args, user)
    if (!found.item) return void (await this.reply(message, found.ambiguous.length ? t("bind.ambiguous", { names: found.ambiguous.map((p) => p.name).join(", ") }) : t("task.unknown")))
    if (!found.rest && !message.attachments.length) return void (await this.reply(message, t("task.usage")))
    await this.turn(message, user, t, { kind: "project", targetId: found.item.id }, found.rest, "task")
  }

  /** `/agent <name> <text>`: a message to a system agent, in a conversation this chat keeps with it. */
  private async cmdAgent(message: InboundMessage, user: TgUserRow, t: BotText): Promise<void> {
    if (!message.command!.args.trim() && !message.attachments.length) return this.showAgentPicker(message, t)
    const found = await this.findAgent(message.command!.args)
    if (!found.item) return void (await this.reply(message, found.ambiguous.length ? t("bind.ambiguous", { names: found.ambiguous.map((a) => a.name).join(", ") }) : message.command!.args.trim() ? t("agent.unknown") : t("agent.usage")))
    if (!found.rest && !message.attachments.length) return void (await this.reply(message, t("agent.usage")))
    await this.agentTurn(message, user, t, found.item.slug, found.rest)
  }

  private async agentTurn(message: InboundMessage, user: TgUserRow, t: BotText, slug: string, text: string): Promise<void> {
    const key = `telegram.agentchat.${message.chatKey}.${slug}`
    const ref: TargetRef = { kind: "agent", targetId: slug, subChatId: this.deps.kv.get(key) }
    await this.turn(message, user, t, ref, text, "agent", (target) => this.deps.kv.set(key, target.subChatId))
  }

  private async showAgentPicker(message: { chatId: number; messageId?: number; topicId: number | null }, t: BotText): Promise<void> {
    const agents = await this.deps.port.listAgents()
    if (!agents.length) return void (await this.sender.sendPlain(this.place(message), t("agentPick.none")))
    const view = agentListView(t, this.cb, agents, 0)
    await this.sender.sendPlain(this.place(message), view.text, view.keyboard)
  }


  // ── plain messages and turns ────────────────────────────────────────────

  private async onPlain(message: InboundMessage, user: TgUserRow, t: BotText): Promise<void> {
    if (!message.text && !message.attachments.length) return
    if (!this.can(user, "ask")) return void (await this.reply(message, t("viewerHint")))
    await this.ask(message, user, t, message.text)
  }

  private async ask(message: InboundMessage, user: TgUserRow, t: BotText, text: string): Promise<void> {
    const binding = this.deps.store.getBinding(message.chatKey)
    if (!binding) {
      if (this.unboundNoticed.has(message.chatKey)) return
      this.unboundNoticed.add(message.chatKey)
      return this.showPicker(message, user, t)
    }
    if (binding.kind === "hub" && !this.can(user, "use.hub")) return this.refuse(message, t, "hub")
    if (!text && !message.attachments.length) return void (await this.reply(message, t("ask.usage")))
    const own = await this.ownBinding(message, binding, user)
    if (!own) return void (await this.reply(message, t("failed", { error: t("bind.notFound") })))
    const ref = this.refOf(own)
    await this.turn(message, user, t, ref, text, own.kind, (target) => {
      // The agent's conversation (and a group's hub conversation) is made on first use: remember it.
      if (!own.subChatId && (own.kind === "agent" || message.chatType !== "private") && own.kind !== "project") this.deps.store.setBinding({ ...own, chatKey: message.chatKey, subChatId: target.subChatId, now: this.now() })
    })
  }

  /** One turn: resolve the target, take what came with the message (files, voice), start the run and follow it. */
  private async turn(message: InboundMessage, user: TgUserRow, t: BotText, ref: TargetRef, text: string, action: string, onTarget?: (target: ResolvedTarget) => void): Promise<void> {
    const runs = this.limiter.take(`r:${user.userId}`, RATE_LIMITS.userRunsPerMinute)
    if (!runs.ok) {
      if (runs.notify) await this.reply(message, t("rate")).catch(() => undefined)
      return
    }
    if (ref.kind === "project") {
      const visible = (await this.visibleProjects(user)).some((project) => project.id === ref.targetId)
      if (!visible) return void (await this.reply(message, t("task.unknown")))
    }
    const key = message.chatKey
    // Resolve and register in order: messages of one chat reach the queue in the order they were sent.
    const started = await this.mutex.run(key, async () => {
      let target: ResolvedTarget
      try {
        target = await this.deps.port.resolveTarget(ref, { name: `Telegram · ${message.chatTitle}` })
      } catch (error) {
        await this.reply(message, t("failed", { error: error instanceof PortError ? t("bind.notFound") : t("errorGeneric") }))
        return null
      }
      onTarget?.(target)
      const received = message.attachments.length ? await receiveAttachments({ api: this.deps.api, port: this.deps.port, target, attachments: message.attachments }) : null
      const parts: string[] = []
      for (const heard of received?.transcripts ?? []) {
        await this.reply(message, t("voice.heard", { text: heard.text })).catch(() => undefined)
        // i18n-ignore: part of the prompt to the model
        parts.push(`[voice message, transcribed]: ${heard.text}`)
      }
      for (const failure of received?.failed ?? []) await this.reply(message, t(`file.${failure.reason}`, { name: failure.name })).catch(() => undefined)
      // i18n-ignore: part of the prompt to the model
      for (const file of received?.files ?? []) parts.push(`[файл: ${file.name} (${file.path})]`)
      if (text) parts.push(text)
      if (!parts.length) return null
      // «Look at the last 10 messages»: the slice goes into the prompt itself, so engines without tools read it too.
      const slice = message.chatType !== "private" ? this.history.sliceFor(message.chatKey, message.text, { excludeMessageId: message.messageId, timeZone: this.zone() }) : ""
      const prompt = composePrompt(message, user, parts.join("\n")) + (slice ? `\n\n${slice}` : "")

      const busy = this.deps.port.isActive(target.subChatId) || (await this.deps.port.queued(target.subChatId)).length > 0
      const waiting = busy ? (await this.deps.port.queued(target.subChatId)).length + 1 : 0
      // Only a queued message gets a notice right away; an answer that starts now has no message until its first words
      // (the chat shows "typing" meanwhile): a bare "…" is never sent.
      const placeholder = busy ? await this.sender.sendPlain(this.place(message), t("queued", { count: waiting })) : null
      this.deps.kv.setJson(ACTIVE_KEY(`${message.chatKey}.${placeholder?.message_id ?? `m${message.messageId}`}`), { chatId: message.chatId, messageId: placeholder?.message_id ?? 0, threadId: message.topicId })
      this.audit(user.userId, key, `run.${action}`, `${ref.kind}:${ref.targetId}`)
      // Not awaited: for a busy chat this resolves when the queued message's turn starts.
      const start = this.deps.port.start(target, { prompt, clientMessageId: `tg:${key}:${message.messageId}` })
      return { target, placeholder, start }
    })
    if (!started) return
    void this.follow(message, user, t, started).catch((error) => this.log(`turn failed: ${error instanceof Error ? error.message : String(error)}`))
  }

  private async follow(message: InboundMessage, user: TgUserRow, t: BotText, started: { target: ResolvedTarget; placeholder: { message_id: number } | null; start: Promise<{ runId: string | null; deduplicated: boolean }> }): Promise<void> {
    const { target, placeholder } = started
    const key = message.chatKey
    const activeKey = ACTIVE_KEY(`${key}.${placeholder?.message_id ?? `m${message.messageId}`}`)
    const place = { chatId: message.chatId, messageId: placeholder?.message_id ?? null, replyTo: message.messageId, threadId: message.topicId }
    let result: { runId: string | null; deduplicated: boolean }
    try {
      result = await started.start
    } catch (error) {
      this.deps.kv.remove(activeKey)
      await this.settle(message, placeholder, t("failed", { error: error instanceof PortError ? error.message : t("errorGeneric") }))
      return
    }
    if (!result.runId) { this.deps.kv.remove(activeKey); await this.settle(message, placeholder, t("alreadyHandled")); return }
    // Another message of the same queue batch started this run: its answer goes to the first message of the batch.
    const existing = this.active.get(TelegramBot.turnKey(key, result.runId)) ?? (result.deduplicated ? this.turnsOf(key).find((turn) => turn.subChatId === target.subChatId) : undefined)
    if (existing) {
      existing.userIds.add(user.userId)
      this.deps.kv.remove(activeKey)
      if (placeholder) await this.settle(message, placeholder, t("merged"))
      return
    }
    const entry: ActiveEntry = {
      chatId: message.chatId, messageId: placeholder?.message_id ?? 0, runId: result.runId, chatKey: key, userId: user.userId, replyTo: message.messageId, threadId: message.topicId,
      languageCode: message.languageCode, target: { chatId: target.chatId, subChatId: target.subChatId, projectId: target.projectId },
    }
    this.deps.kv.setJson(activeKey, entry)
    this.attachRun({ chatKey: key, runId: result.runId, userId: user.userId, place, target: entry.target!, t, activeKey })
  }

  /** Say the last word of a message that never became an answer: edit its notice, or reply when there is none. */
  private async settle(message: InboundMessage, placeholder: { message_id: number } | null, text: string): Promise<void> {
    if (placeholder) await this.sender.edit(message.chatId, placeholder.message_id, text, { html: false }).catch(() => undefined)
    else await this.reply(message, text).catch(() => undefined)
  }

  /** Stream a run into its message and finish it when it ends. */
  private attachRun(input: { chatKey: string; runId: string; userId: string; place: Place & { messageId?: number | null }; target: RunTarget; t: BotText; activeKey: string }): void {
    const { chatKey, runId, userId, place, target, t, activeKey } = input
    // Drafts are for private chats (positive chat ids); a message that already exists (a queue notice) is edited instead.
    const view = new StreamView({
      sender: this.sender, place, intervalMs: this.editInterval, now: this.now,
      draft: place.chatId > 0 && this.draftsWork,
      describeStep: (name) => describeStep(t, name),
      summary: (count) => t("steps", { count }),
      earlier: (count) => t("step.earlier", { count }),
      onDraftOk: () => { this.draftFailures = 0 },
      onDraftFailed: (error) => {
        if (!(error instanceof TelegramApiError) || error.parseFailure) return
        // «Method not found» means this Bot API has no drafts; a 400 can also be about one chat, thread or text: only a few in a row count.
        if (error.code === 404) this.draftsWork = false
        else if (error.code === 400 && ++this.draftFailures >= 3) this.draftsWork = false
      },
      typing: () => this.deps.api.sendChatAction(place.chatId, "typing", place.threadId),
      onMessage: (messageId) => {
        turn.placeholderId = messageId
        const saved = this.deps.kv.getJson<ActiveEntry>(activeKey)
        if (saved) this.deps.kv.setJson(activeKey, { ...saved, messageId })
      },
      redact: (text) => this.deps.port.redact(text, target.projectId),
    })
    const turn: ActiveTurn = { chatKey, runId, userIds: new Set(userId ? [userId] : []), placeholderId: place.messageId ?? 0, subChatId: target.subChatId, view, detach: () => undefined }
    this.active.set(TelegramBot.turnKey(chatKey, runId), turn)
    this.followed.add(runId)
    if (this.followed.size > 200) this.followed.delete(this.followed.values().next().value as string)
    // If attaching fails nothing would ever finish the view: stop its typing and forget the turn.
    try {
    turn.detach = this.deps.port.attach(runId, {
      onEvent: (event) => {
        if (event.type === "text") view.text(event.delta)
        else if (event.type === "text-break") view.breakBlock()
        else if (event.type === "tool") view.tool(event.name)
      },
      onDone: (done) => void this.finish(turn, { place, target, t, activeKey }, done).catch((error) => this.log(`finish failed: ${error instanceof Error ? error.message : String(error)}`)),
    })
    } catch (error) {
      view.abort()
      this.active.delete(TelegramBot.turnKey(chatKey, runId))
      throw error
    }
  }

  private async finish(turn: ActiveTurn, context: { place: Place & { messageId?: number | null }; target: RunTarget; t: BotText; activeKey: string }, done: { status: string; error: string | null }): Promise<void> {
    const { t, place, target } = context
    this.active.delete(TelegramBot.turnKey(turn.chatKey, turn.runId))
    turn.detach()
    const answer = turn.view.finalText
    const ended = done.status === "cancelled" ? t("cancelled") : done.status === "failed" || done.status === "interrupted" || done.status === "uncertain" ? t("failed", { error: done.error ? done.error.slice(0, 300) : t("errorGeneric") }) : null
    const fallback = ended ?? t("emptyAnswer")
    // A failure after a partial answer keeps the answer and adds the reason.
    // The answer is delivered or reported; either way the bookkeeping and the files below still happen.
    const finalText = answer && ended ? `${answer}\n\n${ended}` : answer
    try {
      try { await turn.view.finish(finalText, fallback) }
      catch (error) {
        this.log(`final answer not delivered, trying again: ${error instanceof Error ? error.message : String(error)}`)
        // No placeholder holds the place any more: one more try after a short wait, then at least a notice that the answer failed.
        await new Promise((resolve) => setTimeout(resolve, this.finishRetryMs).unref?.())
        try { await turn.view.finish(finalText, fallback) }
        catch (second) {
          this.log(`final answer not delivered: ${second instanceof Error ? second.message : String(second)}`)
          await this.sender.sendPlain({ chatId: place.chatId, replyTo: place.replyTo, threadId: place.threadId }, t("failed", { error: t("errorGeneric") })).catch(() => undefined)
        }
      }
    } finally { this.deps.kv.remove(context.activeKey) }
    const { files, tooBig } = await collectOutgoingFiles(this.deps.port, target.chatId, turn.view.allText)
    for (const file of files) await this.sender.sendDocument({ chatId: place.chatId, replyTo: place.replyTo, threadId: place.threadId }, file).catch(() => this.sender.sendPlain({ chatId: place.chatId, replyTo: place.replyTo, threadId: place.threadId }, t("file.sendFailed", { name: file.name })).catch(() => undefined))
    for (const name of tooBig) await this.sender.sendPlain({ chatId: place.chatId, replyTo: place.replyTo, threadId: place.threadId }, t("file.tooBigOut", { name })).catch(() => undefined)
  }

  // ── buttons ─────────────────────────────────────────────────────────────

  private async onCallback(callback: InboundCallback): Promise<void> {
    const { api, auth, store } = this.deps
    const t = this.texts()
    let user = auth.userFor(callback.userId)
    if (user) { store.touchUser(user.userId, this.now(), callback.displayName); user = { ...user, displayName: callback.displayName } }
    const group = callback.inlineMessageId ? null : store.getChat(String(callback.chatId))
    let toast = ""
    let alert = false
    try {
      if (!user) toast = t("denied")
      else if (callback.chatType !== "private" && !group?.allowed) toast = ""
      else if (!this.limiter.take(`cb:${user.userId}`, RATE_LIMITS.userCallbacksPerMinute).ok) toast = t("button.rate")
      else {
        // Long data travels as a token; an unknown or expired token is a stale button.
        const data = this.tokens.resolve(callback.data)
        if (data === null) toast = t("button.stale")
        else if (data.startsWith("q:")) {
          toast = (await this.questions.onButton({ data, chatId: callback.chatId, messageId: callback.messageId, user, chatKey: callback.chatKey })).toast
        } else if (data.startsWith("b:")) {
          const picker = this.pickers.get(`${callback.chatId}:${callback.messageId}`)
          const item = picker && picker.expires > this.now() ? picker.items[Number(data.slice(2))] : undefined
          if (!item) toast = t("picker.stale")
          else {
            const ok = await this.bindTo(callback.chatKey, callback.chatId, callback.chatType, user, item, t, async (text) => { toast = text })
            if (ok) {
              await this.sender.edit(callback.chatId, callback.messageId, toast, { html: false }).catch(() => undefined)
              this.pickers.delete(`${callback.chatId}:${callback.messageId}`)
            }
          }
        } else {
          const result = await this.onMenu(callback, data, user, t)
          toast = result.toast
          alert = result.alert === true
        }
      }
    } catch (error) {
      this.log(`callback failed: ${error instanceof Error ? error.message : String(error)}`)
      toast = t("errorGeneric")
    }
    await api.answerCallbackQuery(callback.id, toast || undefined, alert).catch(() => undefined)
  }

  // ── menus: lists, cards and prompts behind inline keyboards ─────────────

  /** Show `view` in the message a button sits under (a chat message, or a message sent through inline mode). */
  private async editView(callback: InboundCallback, view: View): Promise<void> {
    if (callback.inlineMessageId) {
      try { await this.deps.api.editInlineMessageText(callback.inlineMessageId, view.text, { keyboard: view.keyboard }) }
      catch (error) { if (!(error instanceof TelegramApiError && error.notModified)) throw error }
      return
    }
    await this.sender.edit(callback.chatId, callback.messageId, view.text, { keyboard: view.keyboard, html: false })
  }

  private cardRights(user: TgUserRow, chatType: string): { bind: boolean; task: boolean } {
    return { bind: this.can(user, "bind.project") && (chatType === "private" || this.can(user, "bind.group")), task: this.can(user, "task") }
  }

  private async findTask(user: TgUserRow, taskId: string, audience = "private"): Promise<TaskRow | null> {
    return taskRowsOf(await this.visibleProjects(user, audience)).find((row) => row.task.id === taskId) ?? null
  }

  private rememberReply(chatId: number, messageId: number, pending: Omit<PendingReply, "expires">): void {
    const now = this.now()
    // Prompts nobody answered do not pile up.
    for (const entry of this.deps.kv.listPrefix("telegram.reply.")) {
      try { if (((JSON.parse(entry.value ?? "null") as PendingReply | null)?.expires ?? 0) < now) this.deps.kv.remove(entry.key) } catch { this.deps.kv.remove(entry.key) }
    }
    this.deps.kv.setJson(REPLY_KEY(chatId, messageId), { ...pending, expires: now + REPLY_TTL_MS } satisfies PendingReply)
  }

  /** The answer to a force_reply prompt (a new task, a question for an agent). True when it was one and is handled. */
  private async onPromptReply(message: InboundMessage, user: TgUserRow, t: BotText): Promise<boolean> {
    const key = REPLY_KEY(message.chatId, message.replyTo!.messageId)
    const pending = this.deps.kv.getJson<PendingReply>(key)
    if (!pending || pending.userId !== message.userId || (!message.text && !message.attachments.length)) return false
    this.deps.kv.remove(key)
    if (pending.expires < this.now()) { await this.reply(message, t("button.stale")); return true }
    if (pending.kind === "task") {
      if (!this.can(user, "task")) { await this.refuse(message, t, "task"); return true }
      await this.turn(message, user, t, { kind: "project", targetId: pending.target }, message.text, "task")
    } else {
      if (!this.can(user, "agent")) { await this.refuse(message, t, "agent"); return true }
      await this.agentTurn(message, user, t, pending.target, message.text)
    }
    return true
  }

  /** `/start p_<id>` / `a_<slug>` / `t_<id>`: the «Open» button of an inline result lands in the chat with the bot. */
  private async openDeepLink(message: InboundMessage, user: TgUserRow, t: BotText, kind: string, id: string): Promise<void> {
    if (kind === "p") {
      if (!this.can(user, "projects")) return this.refuse(message, t, "projects")
      const project = (await this.visibleProjects(user)).find((candidate) => candidate.id === id)
      if (!project) return void (await this.reply(message, t("projectCard.gone")))
      const view = projectCardView(t, this.cb, project, this.cardRights(user, message.chatType), 0)
      return void (await this.reply(message, view.text, view.keyboard))
    }
    if (kind === "a") {
      if (!this.can(user, "agent")) return this.refuse(message, t, "agent")
      const agent = (await this.deps.port.listAgents()).find((candidate) => candidate.slug === id)
      if (!agent) return void (await this.reply(message, t("agent.unknown")))
      const sent = await this.sender.sendPrompt(this.place(message, false), t("agentPick.prompt", { name: agent.name }), t("agentPick.placeholder"))
      this.rememberReply(message.chatId, sent.message_id, { kind: "agent", target: agent.slug, userId: user.userId })
      return
    }
    if (!this.can(user, "tasks")) return this.refuse(message, t, "tasks")
    const row = await this.findTask(user, id)
    if (!row) return void (await this.reply(message, t("tasksView.gone")))
    const view = taskListView(t, this.cb, [row], 0, { scope: "tp", title: t("tasks.title"), showProject: true, canStop: this.can(user, "stop.any") })
    await this.reply(message, view.text, view.keyboard)
  }

  /** A press on one of the menu buttons. Returns the toast (and whether it is a pop-up) for answerCallbackQuery. */
  private async onMenu(callback: InboundCallback, data: string, user: TgUserRow, t: BotText): Promise<{ toast: string; alert?: boolean }> {
    const [op = "", a = "", b = ""] = data.split(":")
    const stale = { toast: t("button.stale") }
    if (callback.inlineMessageId && !INLINE_OPS.has(op)) return { toast: t("button.inlineOnly") }
    const page = Number.parseInt(b, 10) || 0
    // A message sent through inline mode lands in any chat: it is public like a group.
    const audience = callback.inlineMessageId ? "inline" : callback.chatType
    switch (op) {
      case "pp": {
        if (!this.can(user, "projects")) return { toast: t("noRights") }
        const projects = await this.visibleProjects(user, audience)
        if (!projects.length) return { toast: t("projects.none") }
        await this.editView(callback, projectListView(t, this.cb, projects, Number.parseInt(a, 10) || 0))
        return { toast: "" }
      }
      case "pc": {
        if (!this.can(user, "projects")) return { toast: t("noRights") }
        const project = (await this.visibleProjects(user, audience)).find((candidate) => candidate.id === a)
        if (!project) return { toast: t("projectCard.gone") }
        await this.editView(callback, projectCardView(t, this.cb, project, this.cardRights(user, callback.chatType), page))
        return { toast: "" }
      }
      case "pb": {
        const project = (await this.visibleProjects(user, audience)).find((candidate) => candidate.id === a)
        if (!project) return { toast: t("projectCard.gone") }
        let said = ""
        const ok = await this.bindTo(callback.chatKey, callback.chatId, callback.chatType, user, { kind: "project", targetId: project.id, label: project.name }, t, async (text) => { said = text })
        if (ok) await this.editView(callback, { text: said })
        return { toast: ok ? "" : said }
      }
      case "pt": {
        if (!this.can(user, "tasks")) return { toast: t("noRights") }
        const project = (await this.visibleProjects(user, audience)).find((candidate) => candidate.id === a)
        if (!project) return { toast: t("projectCard.gone") }
        const rows = taskRowsOf([project], { active: true })
        if (!rows.length) return { toast: t("tasks.none") }
        await this.editView(callback, taskListView(t, this.cb, rows, page, {
          scope: `pt:${project.id}`, title: t("tasksView.project", { name: project.name }), showProject: false, canStop: this.can(user, "stop.any"),
          back: { label: t("tasksView.back"), data: `pc:${project.id}:0` },
        }))
        return { toast: "" }
      }
      case "tp": {
        if (!this.can(user, "tasks")) return { toast: t("noRights") }
        const { rows, showProject } = await this.chatTaskRows(callback.chatKey, user, audience)
        if (!rows.length) return { toast: t("tasks.none") }
        await this.editView(callback, taskListView(t, this.cb, rows, Number.parseInt(a, 10) || 0, { scope: "tp", title: t("tasks.title"), showProject, canStop: this.can(user, "stop.any") }))
        return { toast: "" }
      }
      case "pn": {
        if (!this.can(user, "task")) return { toast: t("noRights") }
        const project = (await this.visibleProjects(user, audience)).find((candidate) => candidate.id === a)
        if (!project) return { toast: t("projectCard.gone") }
        const sent = await this.sender.sendPrompt({ chatId: callback.chatId, threadId: callback.topicId }, t("newTask.prompt", { name: project.name }), t("newTask.placeholder"))
        this.rememberReply(callback.chatId, sent.message_id, { kind: "task", target: project.id, userId: user.userId })
        this.audit(user.userId, callback.chatKey, "menu.newTask", project.id)
        return { toast: "" }
      }
      case "ps": {
        if (!this.can(user, "status")) return { toast: t("noRights") }
        const project = (await this.visibleProjects(user, audience)).find((candidate) => candidate.id === a)
        if (!project) return { toast: t("projectCard.gone") }
        const target = await this.deps.port.resolveTarget({ kind: "project", targetId: project.id }, { peek: true }).catch(() => null)
        const running = target ? this.deps.port.isActive(target.subChatId) : false
        return { toast: t("projectCard.state", { name: project.name, count: activeCount(project), running: running ? t("projectCard.running") : t("projectCard.quiet") }), alert: true }
      }
      case "ts": {
        if (!this.can(user, "tasks")) return { toast: t("noRights") }
        const row = await this.findTask(user, a, audience)
        return row ? { toast: `${t("tasksView.info", { title: row.task.title, status: taskStatusLabel(t, row.task.status) })}\n${taskDetails(t, row)}`, alert: true } : { toast: t("tasksView.gone") }
      }
      case "tx":
      case "ty":
      case "tn": {
        // Stopping a task is the owner's, and goes through a confirm step; the role is checked again on «Yes».
        if (!this.can(user, "stop.any")) { this.audit(user.userId, callback.chatKey, "refused.stopTask", a, false); return { toast: t("stopTask.ownerOnly") } }
        const row = await this.findTask(user, a, audience)
        if (!row) return { toast: t("tasksView.gone") }
        if (!isActiveTask(row.task.status)) return { toast: t("stopTask.gone") }
        if (op === "tx") { await this.editView(callback, stopConfirmView(t, this.cb, row.task)); return { toast: "" } }
        if (op === "tn") { await this.editView(callback, { text: t("stopTask.kept") }); return { toast: "" } }
        const stopped = await this.deps.port.cancelTask(row.task.id).catch(() => false)
        this.audit(user.userId, callback.chatKey, "stop.task", row.task.id, stopped)
        if (!stopped) return { toast: t("stopTask.failed") }
        await this.editView(callback, { text: t("stopTask.done", { title: row.task.title }) })
        return { toast: "" }
      }
      case "ap": {
        if (!this.can(user, "agent")) return { toast: t("noRights") }
        const agents = await this.deps.port.listAgents()
        if (!agents.length) return { toast: t("agentPick.none") }
        await this.editView(callback, agentListView(t, this.cb, agents, Number.parseInt(a, 10) || 0))
        return { toast: "" }
      }
      case "ag": {
        if (!this.can(user, "agent")) return { toast: t("noRights") }
        const agent = (await this.deps.port.listAgents()).find((candidate) => candidate.slug === a)
        if (!agent) return stale
        const sent = await this.sender.sendPrompt({ chatId: callback.chatId, threadId: callback.topicId }, t("agentPick.prompt", { name: agent.name }), t("agentPick.placeholder"))
        this.rememberReply(callback.chatId, sent.message_id, { kind: "agent", target: agent.slug, userId: user.userId })
        this.audit(user.userId, callback.chatKey, "menu.agent", agent.slug)
        return { toast: "" }
      }
      default: return stale
    }
  }

  // ── for the rest of Gora ────────────────────────────────────────────────

  /** A message from an agent to a chat bound to it (the `telegram` tool). */
  async notify(chatKey: string, markdown: string, file?: { name: string; data: Buffer; mime?: string }): Promise<boolean> {
    const chatId = Number(chatKey.split(":")[0])
    const topicId = chatKey.includes(":") ? Number(chatKey.split(":")[1]) : null
    if (!Number.isFinite(chatId)) return false
    const place = { chatId, threadId: topicId }
    try {
      if (markdown.trim()) await this.sender.sendMarkdown(place, markdown, { expandable: true })
      if (file) await this.sender.sendDocument(place, file)
      return true
    } catch { return false }
  }

  /** Slash commands for Telegram's menu, in both languages. */
  async registerCommands(): Promise<void> {
    // A short menu: the rest (/bind, /agent, /ask, /tasks, /queue, /unbind, /allow, /mode) still works and is in /help.
    const names = ["projects", "task", "status", "stop", "new", "help", "business"] as const
    const locale = this.ownerLocale()
    const commands = names.map((command) => ({ command, description: tmIn(locale, `tgBot.menu.${command}`).slice(0, 256) }))
    // The default list is in the owner's Gora language; the same list under that language code wins over a client's own default.
    await this.deps.api.setMyCommands(commands)
    // Every language code an earlier version registered gets the same short list, or a client in that language keeps the old menu.
    for (const code of new Set(["ru", "en", locale])) await this.deps.api.setMyCommands(commands, code)
  }

  /** Who is asking: the roles of a Telegram user for the settings screen. */
  static roles = TELEGRAM_ROLES as readonly TelegramRole[]
}
