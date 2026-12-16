/**
 * A thin Telegram Bot API client. The base URL and `fetch` are injectable (tests point it at a local mock; a real bot
 * uses https://api.telegram.org). A 429 waits `retry_after` and retries; every other failure is a TelegramApiError.
 * The token only ever appears in the request URL, never in an error message.
 */

export const TELEGRAM_API_BASE = "https://api.telegram.org"
export const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024
/** Bots upload up to 50 MB with sendDocument. */
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024

export class TelegramApiError extends Error {
  constructor(
    readonly code: number,
    readonly description: string,
    readonly retryAfter?: number,
  ) {
    super(`Telegram ${code}: ${description}`)
  }
  get notModified(): boolean { return this.code === 400 && /message is not modified/i.test(this.description) }
  get parseFailure(): boolean { return this.code === 400 && /can't parse entities|unsupported start tag|can't find end tag/i.test(this.description) }
}

export interface TgUser { id: number; is_bot?: boolean; first_name?: string; last_name?: string; username?: string; language_code?: string
  /** Only in getMe: false while the bot's privacy mode hides ordinary group messages from it. */
  can_read_all_group_messages?: boolean }
export interface TgChatInfo { id: number; type: "private" | "group" | "supergroup" | "channel"; title?: string; username?: string; first_name?: string; is_forum?: boolean }
export interface TgEntity { type: string; offset: number; length: number; user?: TgUser }
export interface TgFileRef { file_id: string; file_unique_id?: string; file_size?: number; file_name?: string; mime_type?: string }
export interface TgMessage {
  message_id: number
  /** Set when the message was posted through an inline bot (this one, for a card of inline mode). */
  via_bot?: TgUser
  message_thread_id?: number
  is_topic_message?: boolean
  from?: TgUser
  chat: TgChatInfo
  date?: number
  text?: string
  caption?: string
  entities?: TgEntity[]
  caption_entities?: TgEntity[]
  reply_to_message?: TgMessage
  photo?: TgFileRef[]
  document?: TgFileRef
  voice?: TgFileRef & { duration?: number }
  audio?: TgFileRef & { duration?: number }
  new_chat_members?: TgUser[]
  /** Telegram Business: the connection a message came through, and the bot that wrote it on the owner's behalf. */
  business_connection_id?: string
  sender_business_bot?: TgUser
  /** Sent by an implicit action (a Business away/greeting message, a scheduled message). */
  is_from_offline?: boolean
  sticker?: unknown; video?: unknown; video_note?: unknown; animation?: unknown; location?: unknown; contact?: unknown; poll?: unknown; venue?: unknown
}
/** Bot API 9.0+: what the bot may do for the business account (only the keys that are true are present). */
export interface TgBusinessConnection {
  id: string
  user: TgUser
  user_chat_id: number
  date?: number
  rights?: Record<string, boolean | undefined>
  /** Bot API before 9.0. */
  can_reply?: boolean
  is_enabled: boolean
}
export interface TgBusinessMessagesDeleted { business_connection_id: string; chat: TgChatInfo; message_ids: number[] }
export interface TgCallbackQuery { id: string; from: TgUser; message?: TgMessage; data?: string; /** Set when the button sits under a message sent through inline mode. */ inline_message_id?: string }
export interface TgInlineQuery { id: string; from: TgUser; query: string; offset: string; chat_type?: string }
export interface TgChatMemberUpdate { chat: TgChatInfo; from: TgUser; date?: number; old_chat_member: { status: string; user: TgUser }; new_chat_member: { status: string; user: TgUser } }
export interface TgUpdate {
  update_id: number
  message?: TgMessage
  edited_message?: TgMessage
  callback_query?: TgCallbackQuery
  inline_query?: TgInlineQuery
  my_chat_member?: TgChatMemberUpdate
  business_connection?: TgBusinessConnection
  business_message?: TgMessage
  edited_business_message?: TgMessage
  deleted_business_messages?: TgBusinessMessagesDeleted
}

/** Every kind of update the bot asks for (the business ones feed src/main/lib/telegram/business). */
export const ALLOWED_UPDATES = ["message", "callback_query", "inline_query", "my_chat_member", "business_connection", "business_message", "edited_business_message", "deleted_business_messages"]

/** Buttons: a callback (data up to 64 bytes) or a link. Never a web_app: the bot has no Mini App. */
export interface InlineKeyboardButton { text: string; callback_data?: string; url?: string }

export interface InlineArticle {
  id: string
  title: string
  description?: string
  messageText: string
  keyboard?: InlineKeyboardButton[][]
}
export interface InlineAnswerOptions { cacheTime: number; isPersonal: boolean; nextOffset?: string; button?: { text: string; startParameter: string } }
export interface SendOptions {
  parseMode?: "HTML"
  replyTo?: number
  threadId?: number | null
  keyboard?: InlineKeyboardButton[][]
  /** Ask the client to open a reply to this message (the answer to a prompt); `placeholder` is the input hint. */
  forceReply?: { placeholder?: string }
  silent?: boolean
}

export interface TelegramApiOptions {
  token: string
  baseUrl?: string
  fetchImpl?: typeof fetch
  sleep?: (ms: number) => Promise<void>
  /** Retries after a 429 (default 3). */
  maxRetries?: number
  /** How long one request may take before it is given up (default 30 s; a long poll adds its own wait). */
  requestTimeoutMs?: number
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export class TelegramApi {
  private readonly base: string
  private readonly fetchImpl: typeof fetch
  private readonly sleep: (ms: number) => Promise<void>
  private readonly maxRetries: number

  constructor(private readonly options: TelegramApiOptions) {
    this.base = (options.baseUrl ?? TELEGRAM_API_BASE).replace(/\/+$/, "")
    this.fetchImpl = options.fetchImpl ?? fetch
    this.sleep = options.sleep ?? defaultSleep
    this.maxRetries = options.maxRetries ?? 3
  }

  private url(method: string): string { return `${this.base}/bot${this.options.token}/${method}` }

  /** The caller's abort signal plus a timeout: a connection that stalls (half-open TCP) must not hang its caller forever. */
  private guard(signal?: AbortSignal, extraMs = 0): AbortSignal {
    const timeout = AbortSignal.timeout((this.options.requestTimeoutMs ?? 30_000) + extraMs)
    return signal ? AbortSignal.any([signal, timeout]) : timeout
  }

  async call<T>(method: string, params: Record<string, unknown> = {}, signal?: AbortSignal, extraMs = 0, maxRetries = this.maxRetries): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const response = await this.fetchImpl(this.url(method), {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(params), signal: this.guard(signal, extraMs),
      })
      const body = (await response.json().catch(() => null)) as { ok?: boolean; result?: T; error_code?: number; description?: string; parameters?: { retry_after?: number } } | null
      if (body?.ok) return body.result as T
      const code = body?.error_code ?? response.status
      const retryAfter = body?.parameters?.retry_after
      if (code === 429 && attempt < maxRetries) {
        await this.sleep(Math.min(Math.max(retryAfter ?? 1, 0), 60) * 1000)
        continue
      }
      throw new TelegramApiError(code, body?.description ?? `HTTP ${response.status}`, retryAfter)
    }
  }

  getMe(): Promise<TgUser> { return this.call("getMe") }

  getUpdates(params: { offset?: number; timeout?: number; limit?: number }, signal?: AbortSignal): Promise<TgUpdate[]> {
    return this.call("getUpdates", { allowed_updates: ALLOWED_UPDATES, ...params }, signal, (params.timeout ?? 0) * 1000)
  }

  private messageParams(chatId: number | string, text: string, options: SendOptions): Record<string, unknown> {
    return {
      chat_id: chatId, text,
      ...(options.parseMode ? { parse_mode: options.parseMode } : {}),
      link_preview_options: { is_disabled: true },
      ...(options.replyTo ? { reply_parameters: { message_id: options.replyTo, allow_sending_without_reply: true } } : {}),
      ...(options.threadId ? { message_thread_id: options.threadId } : {}),
      ...(options.keyboard ? { reply_markup: { inline_keyboard: options.keyboard } } : options.forceReply ? { reply_markup: { force_reply: true, ...(options.forceReply.placeholder ? { input_field_placeholder: options.forceReply.placeholder.slice(0, 64) } : {}) } } : {}),
      ...(options.silent ? { disable_notification: true } : {}),
    }
  }

  sendMessage(chatId: number | string, text: string, options: SendOptions = {}): Promise<TgMessage> {
    return this.call("sendMessage", this.messageParams(chatId, text, options))
  }

  editMessageText(chatId: number | string, messageId: number, text: string, options: Pick<SendOptions, "parseMode" | "keyboard"> & { maxRetries?: number } = {}): Promise<TgMessage | true> {
    return this.call("editMessageText", {
      chat_id: chatId, message_id: messageId, text,
      ...(options.parseMode ? { parse_mode: options.parseMode } : {}),
      link_preview_options: { is_disabled: true },
      // An empty keyboard removes the buttons of an answered question.
      reply_markup: { inline_keyboard: options.keyboard ?? [] },
    }, undefined, 0, options.maxRetries)
  }

  answerCallbackQuery(id: string, text?: string, alert = false): Promise<true> {
    return this.call("answerCallbackQuery", { callback_query_id: id, ...(text ? { text: text.slice(0, 200) } : {}), ...(alert && text ? { show_alert: true } : {}) })
  }

  /** Edit a message that was sent through inline mode (it has no chat, only an inline message id). */
  editInlineMessageText(inlineMessageId: string, text: string, options: Pick<SendOptions, "parseMode" | "keyboard"> = {}): Promise<TgMessage | true> {
    return this.call("editMessageText", {
      inline_message_id: inlineMessageId, text,
      ...(options.parseMode ? { parse_mode: options.parseMode } : {}),
      link_preview_options: { is_disabled: true },
      reply_markup: { inline_keyboard: options.keyboard ?? [] },
    })
  }

  /** Answer an inline query with articles (at most 50). An empty list with `button` shows a «connect» button above it. */
  answerInlineQuery(id: string, articles: InlineArticle[], options: InlineAnswerOptions): Promise<true> {
    return this.call("answerInlineQuery", {
      inline_query_id: id,
      results: articles.slice(0, 50).map((article) => ({
        type: "article", id: article.id, title: article.title.slice(0, 256),
        ...(article.description ? { description: article.description.slice(0, 256) } : {}),
        input_message_content: { message_text: article.messageText.slice(0, 4096), link_preview_options: { is_disabled: true } },
        ...(article.keyboard ? { reply_markup: { inline_keyboard: article.keyboard } } : {}),
      })),
      cache_time: options.cacheTime, is_personal: options.isPersonal,
      ...(options.nextOffset ? { next_offset: options.nextOffset } : {}),
      ...(options.button ? { button: { text: options.button.text.slice(0, 64), start_parameter: options.button.startParameter } } : {}),
    })
  }

  setMyCommands(commands: Array<{ command: string; description: string }>, languageCode?: string): Promise<true> {
    return this.call("setMyCommands", { commands, ...(languageCode ? { language_code: languageCode } : {}) })
  }

  getChatMember(chatId: number | string, userId: number): Promise<{ status: string }> { return this.call("getChatMember", { chat_id: chatId, user_id: userId }) }

  sendChatAction(chatId: number | string, action = "typing", threadId?: number | null): Promise<true> {
    return this.call("sendChatAction", { chat_id: chatId, action, ...(threadId ? { message_thread_id: threadId } : {}) })
  }

  /** Bot API 9.5+: stream a partial message to a private chat as a native draft (a 30-second preview; the final text is a normal sendMessage). Empty text shows «thinking». */
  sendMessageDraft(chatId: number | string, draftId: number, text: string, options: Pick<SendOptions, "parseMode" | "threadId"> & { maxRetries?: number } = {}): Promise<true> {
    return this.call("sendMessageDraft", {
      chat_id: chatId, draft_id: draftId, text,
      ...(options.parseMode && text ? { parse_mode: options.parseMode } : {}),
      ...(options.threadId ? { message_thread_id: options.threadId } : {}),
    }, undefined, 0, options.maxRetries)
  }

  setWebhook(url: string, secretToken: string): Promise<true> {
    return this.call("setWebhook", { url, secret_token: secretToken, allowed_updates: ALLOWED_UPDATES })
  }

  deleteWebhook(): Promise<true> { return this.call("deleteWebhook", { drop_pending_updates: false }) }

  getFile(fileId: string): Promise<{ file_id: string; file_path?: string; file_size?: number }> { return this.call("getFile", { file_id: fileId }) }

  /** The bytes of a file `getFile` named; refuses more than `limit`. */
  async downloadFile(filePath: string, limit = MAX_DOWNLOAD_BYTES): Promise<Buffer> {
    const response = await this.fetchImpl(`${this.base}/file/bot${this.options.token}/${filePath}`, { signal: this.guard(undefined, 60_000) })
    if (!response.ok) throw new TelegramApiError(response.status, "file download failed")
    const length = Number(response.headers.get("content-length") ?? 0)
    if (length > limit) throw new TelegramApiError(413, "file too large")
    const data = Buffer.from(await response.arrayBuffer())
    if (data.length > limit) throw new TelegramApiError(413, "file too large")
    return data
  }

  async sendDocument(chatId: number | string, file: { name: string; data: Buffer; mime?: string }, options: SendOptions & { caption?: string } = {}): Promise<TgMessage> {
    if (file.data.length > MAX_UPLOAD_BYTES) throw new TelegramApiError(413, "file too large")
    for (let attempt = 0; ; attempt++) {
      const form = new FormData()
      form.set("chat_id", String(chatId))
      if (options.replyTo) form.set("reply_parameters", JSON.stringify({ message_id: options.replyTo, allow_sending_without_reply: true }))
      if (options.threadId) form.set("message_thread_id", String(options.threadId))
      if (options.caption) form.set("caption", options.caption.slice(0, 1024))
      if (options.caption && options.parseMode) form.set("parse_mode", options.parseMode)
      form.set("document", new Blob([new Uint8Array(file.data)], { type: file.mime ?? "application/octet-stream" }), file.name)
      const response = await this.fetchImpl(this.url("sendDocument"), { method: "POST", body: form, signal: this.guard(undefined, 60_000) })
      const body = (await response.json().catch(() => null)) as { ok?: boolean; result?: TgMessage; error_code?: number; description?: string; parameters?: { retry_after?: number } } | null
      if (body?.ok) return body.result as TgMessage
      const code = body?.error_code ?? response.status
      if (code === 429 && attempt < this.maxRetries) { await this.sleep(Math.min(body?.parameters?.retry_after ?? 1, 60) * 1000); continue }
      throw new TelegramApiError(code, body?.description ?? `HTTP ${response.status}`, body?.parameters?.retry_after)
    }
  }
}
