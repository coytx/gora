/**
 * Sends and edits messages for the bot, one chat at a time: calls to a chat are serialized and paced (Telegram allows
 * about one message a second to a chat and 20 a minute to a group; 429 `retry_after` is honoured by the API client).
 * Markdown goes out as HTML; when Telegram cannot parse it, the same text goes out plain. Everything sent is redacted.
 */
import { TelegramApiError, type InlineKeyboardButton, type TelegramApi, type TgMessage } from "./api"
import { htmlToPlain, plainToHtml } from "./format"
import { markdownToTelegramHtml, plainText, renderCaption, renderForTelegram, splitMarkdown } from "./render"

export interface SenderOptions {
  /** Minimum gap between two calls to one chat. */
  gapMs?: (chatId: number) => number
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  redact?: (text: string) => string
}

export interface Place { chatId: number; replyTo?: number; threadId?: number | null }

export class Sender {
  private readonly chains = new Map<number, Promise<unknown>>()
  private readonly lastAt = new Map<number, number>()
  private readonly now: () => number
  private readonly sleep: (ms: number) => Promise<void>
  private readonly gap: (chatId: number) => number

  constructor(readonly api: TelegramApi, private readonly options: SenderOptions = {}) {
    this.now = options.now ?? Date.now
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
    this.gap = options.gapMs ?? ((chatId) => (chatId < 0 ? 1100 : 60))
  }

  private redact(text: string): string { return this.options.redact ? this.options.redact(text) : text }

  /** Run `work` after the earlier calls to this chat, at least `gap` after the last one. */
  private enqueue<T>(chatId: number, work: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(chatId) ?? Promise.resolve()
    const next = previous.catch(() => undefined).then(async () => {
      const wait = (this.lastAt.get(chatId) ?? 0) + this.gap(chatId) - this.now()
      if (wait > 0) await this.sleep(wait)
      try { return await work() } finally { this.lastAt.set(chatId, this.now()) }
    })
    this.chains.set(chatId, next)
    void next.finally(() => { if (this.chains.get(chatId) === next) this.chains.delete(chatId) }).catch(() => undefined)
    return next
  }

  /**
   * Text without markup (notices of the bot itself, texts of the agents). It goes out escaped as HTML with code-like
   * tokens (shas, paths, branches, migration ids, NAME=value) in <code>; text with nothing to mark goes out as it is.
   */
  sendPlain(place: Place, text: string, keyboard?: InlineKeyboardButton[][]): Promise<TgMessage> {
    const plain = this.redact(text).slice(0, 4096)
    const html = plainToHtml(plain)
    const options = { replyTo: place.replyTo, threadId: place.threadId, keyboard }
    if (html === plain || html.length > 4096) return this.enqueue(place.chatId, () => this.api.sendMessage(place.chatId, plain, options))
    return this.enqueue(place.chatId, async () => {
      try { return await this.api.sendMessage(place.chatId, html, { ...options, parseMode: "HTML" }) }
      catch (error) {
        if (error instanceof TelegramApiError && error.parseFailure) return this.api.sendMessage(place.chatId, plain, options)
        throw error
      }
    })
  }

  /** A question the person answers by replying to it: the client opens the reply field (force_reply). */
  sendPrompt(place: Place, text: string, placeholder?: string): Promise<TgMessage> {
    return this.enqueue(place.chatId, () => this.api.sendMessage(place.chatId, this.redact(text).slice(0, 4096), { replyTo: place.replyTo, threadId: place.threadId, forceReply: { placeholder } }))
  }

  /** A message with HTML the caller built (and escaped). */
  sendHtml(place: Place, html: string, keyboard?: InlineKeyboardButton[][]): Promise<TgMessage> {
    return this.enqueue(place.chatId, async () => {
      try { return await this.api.sendMessage(place.chatId, html, { parseMode: "HTML", replyTo: place.replyTo, threadId: place.threadId, keyboard }) }
      catch (error) {
        if (error instanceof TelegramApiError && error.parseFailure) return this.api.sendMessage(place.chatId, htmlToPlain(html), { replyTo: place.replyTo, threadId: place.threadId, keyboard })
        throw error
      }
    })
  }

  /** A native draft of a message being written (private chats): ephemeral, replaced by the final message. Plain text when HTML cannot be parsed. */
  draft(place: Place, draftId: number, html: string): Promise<void> {
    return this.enqueue(place.chatId, async () => {
      // A draft is disposable: on a rate limit it is dropped, never waited out (the final answer must not queue behind it).
      try { await this.api.sendMessageDraft(place.chatId, draftId, html, { parseMode: "HTML", threadId: place.threadId, maxRetries: 0 }) }
      catch (error) {
        if (error instanceof TelegramApiError && error.parseFailure) await this.api.sendMessageDraft(place.chatId, draftId, htmlToPlain(html), { threadId: place.threadId, maxRetries: 0 })
        else throw error
      }
    })
  }

  /**
   * Markdown, split into as many messages as it needs; the first replies to `place.replyTo`, the rest follow it.
   * `expandable`: a long report puts its body (after a bold title line) into a collapsed quote.
   */
  async sendMarkdown(place: Place, markdown: string, options: { expandable?: boolean } = {}): Promise<TgMessage[]> {
    const sent: TgMessage[] = []
    for (const chunk of renderForTelegram(this.redact(markdown), { expandable: options.expandable })) {
      sent.push(await this.enqueue(place.chatId, async () => {
        try { return await this.api.sendMessage(place.chatId, chunk.html, { parseMode: "HTML", replyTo: place.replyTo, threadId: place.threadId }) }
        catch (error) {
          if (error instanceof TelegramApiError && error.parseFailure) return this.api.sendMessage(place.chatId, chunk.plain, { replyTo: place.replyTo, threadId: place.threadId })
          throw error
        }
      }))
    }
    return sent
  }

  /** Edit a message to `html` (falling back to plain on a parse error). "Not modified" is not an error. */
  edit(chatId: number, messageId: number, html: string, options: { keyboard?: InlineKeyboardButton[][]; html?: boolean; live?: boolean } = {}): Promise<void> {
    const body = options.html === false ? plainToHtml(html) : html
    // A live edit of a streaming answer is disposable like a draft: no waiting out a 429.
    const maxRetries = options.live ? 0 : undefined
    return this.enqueue(chatId, async () => {
      try { await this.api.editMessageText(chatId, messageId, body, { parseMode: "HTML", keyboard: options.keyboard, maxRetries }) }
      catch (error) {
        if (!(error instanceof TelegramApiError)) throw error
        if (error.notModified) return
        if (error.parseFailure) {
          try { await this.api.editMessageText(chatId, messageId, htmlToPlain(body), { keyboard: options.keyboard, maxRetries }) } catch (second) { if (!(second instanceof TelegramApiError && second.notModified)) throw second }
          return
        }
        throw error
      }
    })
  }

  /** Edit to markdown (the first chunk); returns the markdown of the extra chunks that did not fit, for the caller to send. */
  async editMarkdown(chatId: number, messageId: number, markdown: string): Promise<string[]> {
    const parts = splitMarkdown(this.redact(markdown))
    if (!parts.length) return []
    await this.edit(chatId, messageId, markdownToTelegramHtml(parts[0]!))
    return parts.slice(1)
  }

  /** A file; the caption is markdown (at most 1024 characters, cut on a line boundary), plain when Telegram cannot parse it. */
  sendDocument(place: Place, file: { name: string; data: Buffer; mime?: string }, caption?: string): Promise<TgMessage> {
    const rendered = caption?.trim() ? renderCaption(this.redact(caption)) : null
    return this.enqueue(place.chatId, async () => {
      const base = { replyTo: place.replyTo, threadId: place.threadId }
      if (!rendered) return this.api.sendDocument(place.chatId, file, base)
      try { return await this.api.sendDocument(place.chatId, file, { ...base, caption: rendered.html, parseMode: "HTML" }) }
      catch (error) {
        if (error instanceof TelegramApiError && error.parseFailure) return this.api.sendDocument(place.chatId, file, { ...base, caption: rendered.plain })
        throw error
      }
    })
  }

  /** Waits until everything queued so far has gone out (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.chains.size) await Promise.all([...this.chains.values()].map((chain) => chain.catch(() => undefined)))
  }
}

export { plainText }
