/**
 * «Ответы в Telegram»: a per-chat switch on the desktop chat page. While it is on, the final answer of each turn of
 * that Gora chat (a message sent from the desktop or the phone) is also sent to Telegram: to the chat(s) bound to it,
 * else to the paired owner's private chat with the bot. Off by default. A turn that came from Telegram is answered
 * there already by the bot, so it is never mirrored (its client message id is `tg:...`). Only the final answer goes,
 * not the stream, behind a one-line header with the chat's name.
 * One turn goes with the switch off too: the report of work that was asked in Telegram (`hub-notice:tg:<chat>/...`). It
 * goes to the chat that asked while that chat may still have it, else to the owner like the rest.
 */
import { checkTelegramAction } from "../../../shared/telegram"
import type { Kv } from "../db/kv"
import type { GoraPort } from "./port"
import type { TelegramStore } from "./store"

export const MIRROR_KEY = (chatId: string) => `telegram.mirror.${chatId}`

/** Runs of these targets are conversations with the owner; task and subagent runs are not. */
const MIRRORED_TARGETS = new Set(["workspace", "hub"])
const MAX_REMEMBERED = 200
const COLLECT_TIMEOUT_MS = 10_000
const MAX_MIRRORED_CHARS = 3_500

export interface MirrorRun {
  id: string
  chatId: string
  subChatId: string
  clientMessageId: string
  target: string
  parentRunId: string | null
}

export interface MirrorDeps {
  kv: Pick<Kv, "get" | "set" | "remove">
  store: Pick<TelegramStore, "listUsers" | "getUser" | "getChat" | "getBinding">
  port: Pick<GoraPort, "attach" | "redact" | "projectOfChat">
  run: (runId: string) => MirrorRun | null
  chatName: (chatId: string) => string | null
  /** Telegram chat keys bound to this Gora chat (empty while the bot is not running). */
  boundChats: (chatId: string) => Promise<string[]>
  notify: (chatKey: string, markdown: string) => Promise<boolean>
  /** The bot streamed this run to Telegram itself. */
  followed?: (runId: string) => boolean
  /** The closing line of a cut answer, in the bot's language. */
  cutNote?: () => string
  log?: (message: string) => void
}

/** Header names go into markdown: no characters that format. */
const plainName = (name: string): string => name.replace(/[*_`\[\]\r\n]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80)

/** An answer over the limit is cut at the last paragraph (or line, or word) break and says so. */
function shorten(answer: string, note: string): string {
  if (answer.length <= MAX_MIRRORED_CHARS) return answer
  const head = answer.slice(0, MAX_MIRRORED_CHARS)
  const cut = Math.max(head.lastIndexOf("\n\n"), head.lastIndexOf("\n"), head.lastIndexOf(" "))
  const kept = (cut > MAX_MIRRORED_CHARS / 2 ? head.slice(0, cut) : head).trimEnd()
  // A code block left open would swallow the note.
  const open = (kept.match(/```/g)?.length ?? 0) % 2 === 1
  return `${kept}${open ? "\n```" : ""}${note ? `\n\n_${note}_` : ""}`
}

export class ReplyMirror {
  private readonly done = new Set<string>()

  constructor(private readonly deps: MirrorDeps) {}

  enabled(chatId: string): boolean { return this.deps.kv.get(MIRROR_KEY(chatId)) === "1" }

  set(chatId: string, on: boolean): void {
    if (on) this.deps.kv.set(MIRROR_KEY(chatId), "1")
    else this.deps.kv.remove(MIRROR_KEY(chatId))
  }

  /** The final text of a finished run: its last block with text (what the bot itself shows as the answer). */
  private collect(runId: string): Promise<string> {
    return new Promise((resolve) => {
      const blocks = [""]
      let settled = false
      let detach: () => void = () => undefined
      const end = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        detach()
        resolve([...blocks].reverse().find((block) => block.trim())?.trim() ?? "")
      }
      const timer = setTimeout(end, COLLECT_TIMEOUT_MS)
      timer.unref?.()
      detach = this.deps.port.attach(runId, {
        onEvent: (event) => {
          if (event.type === "text") blocks[blocks.length - 1] += event.delta
          else if (event.type === "text-break" && blocks[blocks.length - 1]!.trim()) blocks.push("")
        },
        onDone: end,
      })
      // A replay can finish before `attach` returned.
      if (settled) detach()
    })
  }

  /**
   * The chat a report was asked in, while it may still have it: an owner's private chat, or an allowed group bound to
   * the Hub conversation the report was written in (a report written anywhere else may hold what the group never saw).
   */
  private asker(run: MirrorRun): string | null {
    const key = /^hub-notice:tg:([^/]+)\//.exec(run.clientMessageId)?.[1]
    const chat = key ? this.deps.store.getChat(key.split(":")[0]!) : null
    if (!key || !chat) return null
    if (chat.kind === "private") return checkTelegramAction(this.deps.store.getUser(chat.chatKey)?.role, "use.hub") ? key : null
    const binding = this.deps.store.getBinding(key)
    return chat.allowed && binding?.kind === "hub" && binding.subChatId === run.subChatId ? key : null
  }

  /**
   * Where any other answer goes: only the owner's private chat with the bot (the whole answer is sent without anyone choosing
   * it, so never a group or another person's chat). A binding to the owner's private chat counts; anything else falls
   * back to the owner's chat.
   */
  private async destinations(chatId: string): Promise<string[]> {
    const owners = this.deps.store.listUsers().filter((user) => user.role === "owner").map((user) => user.userId)
    if (!owners.length) return []
    const bound = await this.deps.boundChats(chatId).catch((): string[] => [])
    const mine = owners.filter((owner) => bound.includes(owner))
    return [mine[0] ?? owners[0]!]
  }

  /** A run changed status (the runtime's `run.status.changed`). Never throws. */
  async onRunStatus(payload: { runId: string; status: string }): Promise<void> {
    try {
      if (payload.status !== "completed" || this.done.has(payload.runId)) return
      const run = this.deps.run(payload.runId)
      if (!run || run.parentRunId || !MIRRORED_TARGETS.has(run.target)) return
      // Answered in Telegram by the bot already (it started the run, or a Telegram message joined a desktop run it follows).
      if (run.clientMessageId.startsWith("tg:") || this.deps.followed?.(payload.runId)) return
      if (!run.clientMessageId.startsWith("hub-notice:tg:") && !this.enabled(run.chatId)) return
      this.done.add(payload.runId)
      if (this.done.size > MAX_REMEMBERED) this.done.delete(this.done.values().next().value as string)
      const answer = await this.collect(payload.runId)
      if (!answer) return
      const projectId = this.deps.port.projectOfChat(run.chatId)
      const name = plainName(this.deps.chatName(run.chatId) ?? "") || "Gora"
      const text = this.deps.port.redact(`**${name}**\n\n${shorten(answer, this.deps.cutNote?.() ?? "")}`, projectId)
      const asker = this.asker(run)
      if (asker && await this.deps.notify(asker, text)) return
      for (const key of await this.destinations(run.chatId)) await this.deps.notify(key, text)
    } catch (error) {
      this.deps.log?.(`reply mirror failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}
