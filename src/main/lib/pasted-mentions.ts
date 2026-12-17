/**
 * Pasted text and chat-history chips, read on the server before a prompt reaches any engine.
 *
 * The composer turns a big paste into a chip and the message carries `@[pasted:<size>:<preview>|<path>]`. The
 * path used to reach the engine as it was, and the agent had to open it itself. That failed whenever the agent
 * could not: a chat that was still new (the composer files the paste under a temporary id that is not one of the
 * chat's sub-chats, so the secrets guard refused the read), an engine without file tools, or a path that is not
 * on this machine. The server owns the file, so the server reads it and puts the text into the prompt. The
 * transcript keeps the token, so the chip stays.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import { basename, join, relative, resolve, sep } from "node:path"

/** Pasted text up to this many characters goes into the prompt whole; more gets its head and a path. */
export const PASTED_INLINE_LIMIT = 200_000

const TOKEN = /@\[(pasted|chatHistory):(\d*):([^\]]*)\|([^\]|]+)\]/g
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/
/** The composer files a paste of a chat that is not created yet under this id. */
const TEMP_SESSION_ID = /^new-chat-\d+$/

export interface PastedExpansionContext {
  /** `<claudeSessions>`: the only place a pasted file may live. */
  sessionsRoot: string
  /** The sub-chat ids of this chat: their `pasted` folders are the chat's own. */
  ownSubChatIds: string[]
  /** The sub-chat this turn runs in; an over-long paste is copied into its own folder. */
  subChatId?: string
  limit?: number
}

function real(path: string): string {
  try { return realpathSync(path) } catch { return resolve(path) }
}

/** The session id whose `pasted` folder holds `path`, or null when it is anywhere else. */
function sessionOf(path: string, sessionsRoot: string): string | null {
  const rel = relative(real(sessionsRoot), real(path)).split(sep)
  if (rel.length !== 3 || rel[1] !== "pasted" || !SESSION_ID.test(rel[0]!) || rel[0] === "..") return null
  return rel[0]!
}

function labelOf(kind: string): string {
  return kind === "chatHistory" ? "Earlier conversation" : "Pasted text"
}

function missing(kind: string, size: string, preview: string): string {
  return `[${labelOf(kind)}${size ? ` of ${size} characters` : ""} could not be read on the server${preview ? `; it starts with: ${preview}` : ""}. Ask the owner to paste it again.]`
}

/** The prompt with every pasted / chat-history token replaced by what it points to. */
export function expandPastedMentions(prompt: string, context: PastedExpansionContext): string {
  if (!prompt.includes("@[pasted:") && !prompt.includes("@[chatHistory:")) return prompt
  const limit = context.limit ?? PASTED_INLINE_LIMIT
  return prompt.replace(TOKEN, (_all, kind: string, size: string, preview: string, path: string) => {
    const owner = sessionOf(path, context.sessionsRoot)
    // Only this chat's own files (or the composer's temporary folder): never another chat's paste, never an arbitrary path.
    if (!owner || !(context.ownSubChatIds.includes(owner) || TEMP_SESSION_ID.test(owner)) || !existsSync(path)) {
      return missing(kind, size, preview)
    }
    try {
      if (!statSync(path).isFile()) return missing(kind, size, preview)
      const text = readFileSync(path, "utf-8")
      const label = labelOf(kind)
      if (text.length <= limit) return `[${label}, ${text.length} characters]\n${text}\n[end of ${label.toLowerCase()}]`
      // Too long to inline: the head here, the rest in a file the agent may read (a copy in this chat's own folder).
      let where = path
      const sub = context.subChatId
      if (sub && SESSION_ID.test(sub) && !context.ownSubChatIds.includes(owner)) {
        const dir = join(context.sessionsRoot, sub, "pasted")
        mkdirSync(dir, { recursive: true })
        where = join(dir, basename(path))
        copyFileSync(path, where)
      }
      return `[${label}, ${text.length} characters; the first ${limit} follow, the whole text is in ${where}]\n${text.slice(0, limit)}\n[truncated]`
    } catch {
      return missing(kind, size, preview)
    }
  })
}
