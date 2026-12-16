/**
 * Questions an agent has for the owner, in Telegram. A question that becomes the owner's (routed to them at once, or
 * escalated by the main agent or by the deadline) is posted with its options as buttons: in the chats bound to the
 * task's project, or, with none, in the DM of every owner. A button answers it (high-risk ones only for the owner); a
 * reply to the message is a free-text answer. The message is edited to the answer afterwards. Button data is
 * `q:<questionId>:<option>` (ids are short), so buttons keep working after a restart.
 */
import type { InlineKeyboardButton } from "./api"
import type { GoraPort, OwnerQuestion } from "./port"
import type { Place, Sender } from "./sender"
import { visibleTo } from "./menus"
import type { TelegramStore, TgUserRow } from "./store"
import { cleanName, collapseLongReport, localiseDefault, localiseRecommended, plainToHtml, type FormatTexts } from "./format"
import { markdownToTelegramHtml, splitMarkdown } from "./render"
import { textsFor, type BotText } from "./texts"
import type { Locale } from "../../../shared/i18n"
import type { Kv } from "../db/kv"

type KvLike = Pick<Kv, "get" | "set" | "remove" | "getJson" | "setJson">

const answerer = (user: TgUserRow) => ({ userId: user.userId, name: user.displayName, role: user.role })

const POSTED_KEY = "telegram.questions.posted"
const MESSAGE_KEY = (chatId: number, messageId: number) => `telegram.qmsg.${chatId}.${messageId}`
const MAX_POSTED = 300
/** The question text of one message (the title, the notes and the markup come on top of it). */
const QUESTION_PART_LIMIT = 3000

const formatTexts = (t: BotText): FormatTexts => ({ defaultLine: t("question.defaultLine"), recommended: t("question.recommended") })
const bold = (text: string): string => `<b>${plainToHtml(text)}</b>`

export class QuestionRelay {
  private detach: (() => void) | null = null

  constructor(private readonly deps: {
    port: GoraPort; sender: Sender; store: TelegramStore; kv: KvLike; ownerLocale: () => Locale
    audit: (entry: { userId: string | null; chatKey: string | null; action: string; target?: string | null; ok?: boolean }) => void
  }) {}

  async start(): Promise<void> {
    this.detach = this.deps.port.onOwnerQuestion((question) => { void this.post(question).catch(() => undefined) })
    // What was asked while the bot was down (and not posted yet).
    for (const question of await this.deps.port.pendingOwnerQuestions()) await this.post(question).catch(() => undefined)
  }

  stop(): void { this.detach?.(); this.detach = null }

  private posted(): string[] { return this.deps.kv.getJson<string[]>(POSTED_KEY) ?? [] }

  /**
   * Where a question goes: the chats bound to its project (a group only when allowed; a private chat only while its
   * person is still paired and may see the project; a forum topic keeps its topic), else every owner's DM.
   */
  private async destinations(question: OwnerQuestion): Promise<Place[]> {
    const { store } = this.deps
    let overview: Awaited<ReturnType<GoraPort["overview"]>> | null = null
    const places = new Map<string, Place>()
    for (const binding of store.listBindings()) {
      if (binding.kind !== "project" || binding.projectId !== question.projectId) continue
      const [chatPart, topicPart] = binding.chatKey.split(":")
      const chat = store.getChat(chatPart!)
      if (!chat) continue
      if (chat.kind === "private") {
        const user = store.getUser(chat.chatKey)
        if (!user) continue
        overview ??= await this.deps.port.overview()
        if (!visibleTo(user.role, overview).some((project) => project.id === question.projectId)) continue
      } else if (!chat.allowed) continue
      places.set(binding.chatKey, { chatId: Number(chatPart), threadId: topicPart ? Number(topicPart) : null })
    }
    if (places.size) return [...places.values()]
    return store.listUsers().filter((user) => user.role === "owner").map((user) => ({ chatId: Number(user.userId) }))
  }

  private keyboard(question: OwnerQuestion, t: BotText): InlineKeyboardButton[][] {
    const rows = question.options.slice(0, 8).map((option, index): InlineKeyboardButton[] => [{ text: localiseRecommended(option, formatTexts(t)).slice(0, 60), callback_data: `q:${question.id}:${index}` }])
    rows.push([{ text: t("question.replyText"), callback_data: `q:${question.id}:t` }])
    return rows
  }

  /** The question as Telegram HTML pieces (markdown of the agent: code, lists, bold; «Default if no answer» in the owner's language). */
  private questionParts(question: OwnerQuestion, t: BotText): string[] {
    const text = localiseDefault(question.question, formatTexts(t))
    const parts = splitMarkdown(text, QUESTION_PART_LIMIT).map((part) => markdownToTelegramHtml(part))
    // A long question: its body in one collapsed quote (the title and the buttons stay in view).
    if (parts.length === 1) parts[0] = collapseLongReport(parts[0]!)
    return parts.length ? parts : [""]
  }

  private notes(question: OwnerQuestion, t: BotText): string[] {
    const lines: string[] = []
    if (question.whyBlocking) lines.push(`<i>${plainToHtml(question.whyBlocking)}</i>`)
    if (question.risk === "high") lines.push(plainToHtml(t("question.high")))
    if (question.count > 1) lines.push(plainToHtml(t("question.more", { count: question.count })))
    return lines
  }

  /** The messages of a question: the title with the first part, the notes after the last; the buttons go on the last. */
  private bodies(question: OwnerQuestion, t: BotText): string[] {
    const parts = this.questionParts(question, t)
    const title = bold(t("question.title", { task: question.taskTitle || "-" }))
    const out = parts.map((part, index) => (index === 0 ? [title, part] : [part]).filter(Boolean).join("\n"))
    out[out.length - 1] = [out[out.length - 1]!, ...this.notes(question, t)].join("\n")
    return out
  }

  async post(question: OwnerQuestion): Promise<void> {
    const posted = this.posted()
    if (posted.includes(question.id)) return
    this.deps.kv.setJson(POSTED_KEY, [...posted, question.id].slice(-MAX_POSTED))
    const t = textsFor(this.deps.ownerLocale())
    const bodies = this.bodies(question, t)
    for (const place of await this.destinations(question)) {
      const { chatId } = place
      try {
        for (const [index, html] of bodies.entries()) {
          const last = index === bodies.length - 1
          const message = await this.deps.sender.sendHtml(place, html, last ? this.keyboard(question, t) : undefined)
          this.deps.kv.set(MESSAGE_KEY(chatId, message.message_id), question.id)
        }
        this.deps.audit({ userId: null, chatKey: place.threadId ? `${chatId}:${place.threadId}` : String(chatId), action: "question.post", target: question.id })
      } catch { /* the chat is gone or the bot was removed: the question stays in the app */ }
    }
  }

  /** The question a replied-to bot message carried, if any. */
  questionOfMessage(chatId: number, messageId: number): string | null { return this.deps.kv.get(MESSAGE_KEY(chatId, messageId)) }

  /** A button press `q:<id>:<option|t>`. */
  async onButton(input: { data: string; chatId: number; messageId: number; user: TgUserRow | null; chatKey: string }): Promise<{ toast: string }> {
    const t = textsFor(this.deps.ownerLocale())
    const [, id, option] = input.data.split(":")
    if (!id || option === undefined || this.questionOfMessage(input.chatId, input.messageId) !== id) return { toast: t("question.stale") }
    const user = input.user
    if (!user || user.role === "viewer") return { toast: t("question.noRights") }
    const pending = (await this.deps.port.pendingOwnerQuestions()).find((question) => question.id === id)
    if (option === "t") return { toast: t("question.replyHint") }
    if (!pending) return { toast: t("question.answered") }
    if (pending.risk === "high" && user.role !== "owner") {
      this.deps.audit({ userId: user.userId, chatKey: input.chatKey, action: "question.answer", target: id, ok: false })
      return { toast: t("question.ownerOnly") }
    }
    const index = Number(option)
    const outcome = await this.deps.port.answerQuestion(id, { optionIndex: index, by: answerer(user) })
    this.deps.audit({ userId: user.userId, chatKey: input.chatKey, action: "question.answer", target: id, ok: outcome.ok })
    if (!outcome.ok) {
      if (outcome.alreadyAnswered) {
        await this.close(input.chatId, input.messageId, pending, t("question.answeredBefore"))
        return { toast: t("question.answeredBefore") }
      }
      return { toast: t("question.failed") }
    }
    await this.close(input.chatId, input.messageId, pending, this.answeredLine(t, pending.options[index] ?? "", user.displayName))
    return { toast: t("question.sent") }
  }

  /** A reply to a question message: its text is the answer. Returns the reply text for the chat, or null when the reply is not an answer. */
  async onReply(input: { chatId: number; replyToMessageId: number; text: string; user: TgUserRow | null; chatKey: string }): Promise<string | null> {
    const id = this.questionOfMessage(input.chatId, input.replyToMessageId)
    if (!id) return null
    const t = textsFor(this.deps.ownerLocale())
    const user = input.user
    if (!user || user.role === "viewer") return t("question.noRights")
    const pending = (await this.deps.port.pendingOwnerQuestions()).find((question) => question.id === id)
    if (!pending) return t("question.answered")
    if (pending.risk === "high" && user.role !== "owner") return t("question.ownerOnly")
    const outcome = await this.deps.port.answerQuestion(id, { text: input.text, by: answerer(user) })
    this.deps.audit({ userId: user.userId, chatKey: input.chatKey, action: "question.answer", target: id, ok: outcome.ok })
    if (!outcome.ok) return outcome.alreadyAnswered ? t("question.answeredBefore") : t("question.failed")
    await this.close(input.chatId, input.replyToMessageId, pending, this.answeredLine(t, input.text.slice(0, 200), user.displayName))
    return t("question.sent")
  }

  /** «Answered: <answer> (<name>)»; no parentheses when the Telegram name is «-» or empty. */
  private answeredLine(t: BotText, answer: string, name: string): string {
    const shown = localiseRecommended(answer, formatTexts(t))
    const who = cleanName(name)
    return who ? t("question.answeredWith", { answer: shown, name: who }) : t("question.answeredNoName", { answer: shown })
  }

  private async close(chatId: number, messageId: number, question: OwnerQuestion, line: string): Promise<void> {
    const t = textsFor(this.deps.ownerLocale())
    const [head, ...more] = splitMarkdown(localiseDefault(question.question, formatTexts(t)), QUESTION_PART_LIMIT)
    const body = collapseLongReport(markdownToTelegramHtml(`${head ?? ""}${more.length ? " …" : ""}`))
    const html = [question.taskTitle ? bold(question.taskTitle) : "", body, "", `<i>${plainToHtml(line)}</i>`].filter((part, index) => part !== "" || index === 2).join("\n")
    await this.deps.sender.edit(chatId, messageId, html).catch(() => undefined)
  }
}
