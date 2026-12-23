import { Chat } from "@ai-sdk/react"
import { SingleStreamChat } from "../../lib/single-stream-chat"
import type { ChatOnFinishCallback, ChatTransport, UIMessage } from "ai"
import { selectionForDocumentSnapshot, type DocumentContext } from "../../../shared/document-context"
import { translate } from "../../lib/i18n"
import type { ChatProviderId } from "../../../shared/provider-policy"
import { bindChatStop } from "../agents/lib/transports/chat-stop"

export type ComposerDraft = { text: string; mentions: Array<{ id: string; title: string }> }
type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">
const draftKey = (key: string) => `diary:chat-draft:${key}`
export function readComposerDraft(storage: DraftStorage, key: string): ComposerDraft {
  try {
    const value = JSON.parse(storage.getItem(draftKey(key)) ?? "null")
    if (value && typeof value.text === "string" && Array.isArray(value.mentions)) {
      return { text: value.text, mentions: value.mentions.filter((item: unknown): item is { id: string; title: string } =>
        !!item && typeof item === "object" && "id" in item && typeof item.id === "string" && "title" in item && typeof item.title === "string") }
    }
  } catch { /* A damaged or unavailable draft cannot block opening a conversation. */ }
  return { text: "", mentions: [] }
}
export function writeComposerDraft(storage: DraftStorage, key: string, draft: ComposerDraft) {
  if (draft.text || draft.mentions.length) storage.setItem(draftKey(key), JSON.stringify(draft))
  else storage.removeItem(draftKey(key))
}

export type DocumentChatMetadata = {
  scope: string
  spaceId: string
  spaceName: string
  chatId: string
  title: string
}

/**
 * Identity of a transcript snapshot without serialising all of it: the message ids in order and the last message in full.
 * A transcript can weigh megabytes; stringifying it for every received chunk (and keeping 32 copies) was the cost.
 */
export function snapshotKey(messages: UIMessage[]): string {
  const last = messages.at(-1)
  return `${messages.length}|${messages.map(message => message.id).join(",")}|${last ? JSON.stringify(last) : ""}`
}

export class DocumentChatSession {
  transport: ChatTransport<UIMessage> | null = null
  context: DocumentContext | null = null
  lastDraft: ComposerDraft | null = null
  onError?: (error: Error) => void
  onFinish?: ChatOnFinishCallback<UIMessage>
  readonly chat: Chat<UIMessage>
  metadata: DocumentChatMetadata | null = null
  private turnGeneration = 0
  private turnPending = false
  private failedUserMessageId: string | null = null
  private storedSnapshots = new Set<string>()
  private preparing = false
  private selectedProvider: ChatProviderId | null = null
  private providerHandoff = false
  private preparationListeners = new Set<() => void>()
  getPreparing = () => this.preparing
  subscribePreparation = (listener: () => void) => { this.preparationListeners.add(listener); return () => { this.preparationListeners.delete(listener) } }
  setPreparing = (value: boolean) => {
    if (this.preparing === value) return
    this.preparing = value
    this.preparationListeners.forEach(listener => listener())
    this.changed()
  }
  configure(metadata: DocumentChatMetadata) {
    if (this.metadata && Object.keys(metadata).every(key => this.metadata![key as keyof DocumentChatMetadata] === metadata[key as keyof DocumentChatMetadata])) return
    this.metadata = { ...metadata }
    this.changed()
  }
  beginTurn(): number {
    const token = ++this.turnGeneration
    this.turnPending = true
    this.setPreparing(true)
    return token
  }
  tryBeginTurn(): number | null { return this.active ? null : this.beginTurn() }
  isCurrentTurn = (token: number): boolean => token === this.turnGeneration
  finishTurn(token: number) {
    if (!this.isCurrentTurn(token)) return
    this.turnPending = false
    this.setPreparing(false)
    this.changed()
  }
  async cancel(): Promise<void> {
    ++this.turnGeneration
    this.turnPending = false
    this.setPreparing(false)
    this.changed()
    await this.chat.stop()
  }
  get active() { return this.turnPending || this.preparing || this.chat.status === "submitted" || this.chat.status === "streaming" }
  get retryMessageId(): string | null {
    const latestUser = [...this.chat.messages].reverse().find(message => message.role === "user")
    return latestUser?.id === this.failedUserMessageId ? this.failedUserMessageId : null
  }
  canRetryDraft(draft: ComposerDraft): boolean {
    return !!this.retryMessageId && this.lastDraft?.text === draft.text
      && JSON.stringify(this.lastDraft.mentions) === JSON.stringify(draft.mentions)
  }
  async sendDraft(draft: ComposerDraft): Promise<void> {
    const retryId = this.canRetryDraft(draft) ? this.retryMessageId : null
    this.lastDraft = { text: draft.text, mentions: draft.mentions.map(mention => ({ ...mention })) }
    if (retryId) {
      await this.chat.regenerate({ messageId: retryId })
      return
    }
    this.failedUserMessageId = null
    // i18n-ignore: part of the prompt sent to the model
    const refs = draft.mentions.length ? `\n\nЗаписи для контекста: ${draft.mentions.map(mention => `${mention.title} (entryId: ${mention.id})`).join(", ")}` : ""
    await this.chat.sendMessage({ text: draft.text + refs })
  }
  async retryFailedTurn(): Promise<void> {
    const messageId = this.retryMessageId
    if (!messageId) throw new Error(translate("notesEditor.session.retryMissing"))
    await this.chat.regenerate({ messageId })
  }
  get needsProviderHandoff() { return this.providerHandoff }
  selectProvider(next: ChatProviderId, persistedProvider: ChatProviderId = next): boolean {
    if (this.active) return false
    const previous = this.selectedProvider ?? persistedProvider
    if (next !== previous && this.chat.messages.length) this.providerHandoff = true
    this.selectedProvider = next
    return true
  }
  prepareProviderTurn(context: DocumentContext, resetSession: () => void) {
    // A different provider cannot resume the previous provider's session. The
    // backend supplies bounded stored history alongside the fresh page snapshot.
    // Keep this pending until success so failed/aborted handoffs can be retried.
    if (this.providerHandoff) resetSession()
    this.context = { ...context, includeConversationHistory: this.providerHandoff ? true : undefined }
  }
  prepareRetryTurn(nextContext: DocumentContext, resetSession: () => void) {
    const previous = this.context
    // Keep operation idempotency and target binding across retries. A newly
    // opened tab must not turn a failed request into an edit of another record.
    const sameTarget = !previous || (previous.spaceId === nextContext.spaceId && previous.entryId === nextContext.entryId)
    const snapshot = previous && !sameTarget ? previous : nextContext
    this.prepareProviderTurn({ ...snapshot, requestId: previous?.requestId ?? snapshot.requestId,
      selection: selectionForDocumentSnapshot(snapshot.markdown, snapshot.selection) }, resetSession)
  }
  receive(messages: UIMessage[]) {
    if (this.active || messages.length < this.chat.messages.length) return
    const serialized = snapshotKey(messages)
    // Query cache can replay an earlier server snapshot after a local turn.
    if (this.storedSnapshots.has(serialized)) return
    this.storedSnapshots.add(serialized)
    if (this.storedSnapshots.size > 32) this.storedSnapshots.delete(this.storedSnapshots.values().next().value!)
    // The backend assigns its own user UUID. Remap only this known failed turn,
    // at the same transcript position, with identical content and no later user.
    // This is not a global same-text deduplication rule.
    const retryId = this.retryMessageId
    if (retryId) {
      const index = this.chat.messages.findIndex(message => message.id === retryId)
      const incoming = messages[index]
      if (incoming?.role === "user" && !messages.slice(index + 1).some(message => message.role === "user")
        && JSON.stringify(incoming.parts) === JSON.stringify(this.chat.messages[index].parts)) {
        this.failedUserMessageId = incoming.id
      }
    }
    this.chat.messages = messages
  }
  constructor(id: string, messages: UIMessage[], private changed: () => void = () => {}) {
    this.storedSnapshots.add(snapshotKey(messages))
    // The SDK retains its original transport. Resolve the selected provider at
    // request time, while each returned stream stays with its original provider.
    // `streaming` remembers which one served the latest stream, for Stop.
    let streaming: ChatTransport<UIMessage> | null = null
    const transport: ChatTransport<UIMessage> = {
      sendMessages: options => {
        if (!this.transport) throw new Error(translate("notesEditor.session.pickProvider"))
        streaming = this.transport
        return this.transport.sendMessages(options)
      },
      reconnectToStream: options => {
        streaming = this.transport
        return this.transport?.reconnectToStream(options) ?? Promise.resolve(null)
      },
    }
    this.chat = new SingleStreamChat({ id, messages, transport,
      onError: error => {
        this.failedUserMessageId = [...this.chat.messages].reverse().find(message => message.role === "user")?.id ?? null
        this.onError?.(error)
      }, onFinish: event => {
        if (!event.isAbort && !event.isDisconnect && !event.isError) {
          this.providerHandoff = false
          this.failedUserMessageId = null
        }
        this.onFinish?.(event)
      } })
    // Stop must also reach a resumed stream, which the SDK gives no abort signal.
    bindChatStop(this.chat, () => streaming)
    // Same SDK subscription used by useChat; sessions outlive mounted panels.
    this.chat["~registerStatusCallback"](this.changed)
  }
}

export class DocumentChatSessions {
  private sessions = new Map<string, DocumentChatSession>()
  private version = 0
  private listeners = new Set<() => void>()
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  getSnapshot = () => this.version
  private changed = () => { ++this.version; this.listeners.forEach(listener => listener()) }
  getActive(scope: string): DocumentChatSession[] {
    return [...this.sessions.values()].filter(session => session.metadata?.scope === scope && session.active)
  }
  async cancelChat(scope: string, chatId: string): Promise<void> {
    await Promise.all([...this.sessions.values()].filter(session => session.metadata?.scope === scope && session.metadata.chatId === chatId).map(session => session.cancel()))
  }
  get(key: string, id: string, messages: UIMessage[]) {
    let session = this.sessions.get(key)
    if (!session) {
      session = new DocumentChatSession(id, messages, this.changed)
      this.sessions.set(key, session)
    } else session.receive(messages)
    return session
  }
}

export const documentChatSessions = new DocumentChatSessions()
