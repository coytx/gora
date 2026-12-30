/**
 * The conversation a new agent session did not see, handed over in its first prompt.
 *
 * Engines cannot resume each other's sessions: after the owner switches a chat from
 * Claude to Kimi (or back), or when a session was lost, the new session starts empty.
 * Gora hands it the conversation instead: the newest messages in full (up to
 * INLINE_CHARS), and when the chat is longer than that, the whole transcript in a
 * file next to the chat's pasted files, which the agent can read. Only what the
 * owner and the agents wrote travels, plus one prose line per tool call (which file, which
 * command; for the Mac command tool the operation and the first line of its command);
 * tool output, typed text, images and metadata never do, and vault/API keys are
 * redacted (shared/secret-patterns). The tool lines read as a record, never as a call
 * transcript: a model that sees `name` lines without arguments imitates them.
 */
import { isContextExcluded, isRunErrorNote } from "../../../shared/chat-context"
import { isServiceJobNote } from "../../../shared/service-jobs"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { redactSecrets } from "../../../shared/secret-patterns"
import { getRuntime } from "../../runtime"

/** Text handed over inline; about 15–20k tokens, far below every engine's context. */
export const INLINE_CHARS = 60_000
const MESSAGE_CHARS = 8_000
const FILE_MESSAGE_CHARS = 40_000
const TOOL_LINES = 12
const TOOL_LINE_CHARS = 160

type Message = { role?: unknown; parts?: unknown; content?: unknown; metadata?: Record<string, unknown> }

const cutMiddle = (text: string, max: number) => {
  if (text.length <= max) return text
  const head = Math.floor(max * 0.35)
  const tail = max - head
  return `${text.slice(0, head).trimEnd()}\n…[${text.length - max} characters skipped]…\n${text.slice(-tail).trimStart()}`
}

function messageText(message: Message): string {
  if (typeof message.content === "string") return message.content.trim()
  const parts = Array.isArray(message.parts) ? message.parts : []
  return parts
    .filter((part: any) => part?.type === "text" && typeof part.text === "string")
    .map((part: any) => part.text.trim())
    .filter(Boolean)
    .join("\n")
}

const firstString = (input: any, keys: string[]) => {
  for (const key of keys) if (typeof input?.[key] === "string" && input[key].trim()) return input[key].trim()
  return ""
}

/**
 * The arguments of a stored tool call. An ACP dynamic tool stores `{ toolCallId, toolName, args }`: the real tool
 * is the `toolName` inside and its arguments are `args`.
 */
function unwrapToolInput(part: any): { name: string | null; input: Record<string, unknown> | null } {
  const raw = part.input && typeof part.input === "object" && !Array.isArray(part.input) ? part.input as Record<string, unknown> : null
  if (!raw) return { name: null, input: null }
  const wrapped = typeof raw.toolName === "string" && raw.toolName.trim() && (typeof raw.toolCallId === "string" || "args" in raw)
  if (!wrapped) return { name: null, input: raw }
  const args = raw.args && typeof raw.args === "object" && !Array.isArray(raw.args) ? raw.args as Record<string, unknown> : null
  return { name: (raw.toolName as string).trim(), input: args }
}

/** Keys of a typed operation's arguments that name what it works on. Typed text, values and contents are not among them. */
const OPERATION_TARGET_KEYS = ["argv", "command", "cmd", "path", "file", "filePath", "url", "app", "bundleId", "name", "query", "pattern"]

const firstLine = (text: string) => (text.split(/\r?\n/).find((line) => line.trim()) ?? "").replace(/\s+/g, " ").trim()

/** `{ op, args }` (the Mac command tool): the operation and the first line of what it runs or touches. */
function operationDetail(command: unknown): string {
  if (!command || typeof command !== "object" || Array.isArray(command)) return ""
  const { op, args } = command as { op?: unknown; args?: unknown }
  if (typeof op !== "string" || !op.trim()) return ""
  const record = args && typeof args === "object" && !Array.isArray(args) ? args as Record<string, unknown> : {}
  let target = ""
  for (const key of OPERATION_TARGET_KEYS) {
    const value = record[key]
    const text = typeof value === "string" ? value : Array.isArray(value) && value.every((item) => typeof item === "string") ? value.join(" ") : ""
    if (text.trim()) { target = firstLine(text); break }
  }
  return target ? `for ${op.trim()}: ${target}` : `for ${op.trim()}`
}

const SECRET_NAME = String.raw`[\w.-]*(?:token|key|secret|password|passwd|pwd|auth|credential|session|cookie|signature)[\w.-]*`
const MASK = "***"

/**
 * A command or URL that travels in a tool line, with what authenticates it masked, the rest left readable:
 * userinfo of URLs, values of query parameters, env assignments and flags whose NAME looks secret, the value of
 * Authorization / Cookie / X-*-Key headers, `-u user:pass`, `mysql -pSECRET`, `sshpass -p SECRET`, and standalone
 * high-entropy strings (24+ characters with letters and digits that are not a path or a word). It runs before
 * redactSecrets (key prefixes) and before the line is cut. Only tool lines pass through it.
 */
export function scrubCommandText(text: string): string {
  let out = text
    // https://user:pass@host → https://***@host
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, `$1${MASK}@`)
    // Authorization / Proxy-Authorization / Cookie / X-...-Key headers: the whole value
    .replace(/\b((?:proxy-)?authorization|(?:set-)?cookie|x-[\w-]*(?:key|token|secret|auth)[\w-]*)(\s*[:=]\s*)[^"'\n]+/gi, `$1$2${MASK}`)
    // name=value where the name looks secret (query parameters, env assignments, --password=x)
    .replace(new RegExp(String.raw`(^|[\s?&;,'"])(${SECRET_NAME})=([^&\s"';]+)`, "gi"), `$1$2=${MASK}`)
    // --password x, --token x (value as the next argument)
    .replace(new RegExp(String.raw`(\s--?(?:${SECRET_NAME})\s+)(?!-)[^\s"']+`, "gi"), `$1${MASK}`)
    // -u user:pass
    .replace(/(\s-u\s+)[^\s:]+:[^\s"']+/g, `$1${MASK}`)
    // sshpass -p SECRET, mysql -pSECRET
    .replace(/(\bsshpass\b[^|;&\n]*?\s-p\s*)[^\s"']+/g, `$1${MASK}`)
    .replace(/(\b(?:mysql|mysqldump|mysqladmin|mariadb|psql)\b[^|;&\n]*?\s)-p(?=[^\s-])[^\s"']+/g, `$1-p${MASK}`)
  // Standalone high-entropy strings; paths (/…, ./…, ~/…) and words without digits stay.
  out = out.replace(/(^|[\s"'=:,])([A-Za-z0-9+_=-][A-Za-z0-9+/_=-]{23,})(?=$|[\s"',;])/g, (match, lead: string, token: string) =>
    /\d/.test(token) && /[A-Za-z]/.test(token) && !token.includes(".") ? `${lead}${MASK}` : match)
  return out
}

/** `mcp__server__tool` → `tool`: the server prefix says nothing the model needs to read back. */
const shortToolName = (name: string) => name.replace(/^mcp__.*?__/, "") || name

// i18n-ignore: text sent to the AI model
export const TOOL_BLOCK_HEAD = "Tools used earlier (a record of what was done, not calls to copy):"

/** One prose line per tool call: that the tool was used and, when the input says, on which file or command. Never its output. */
function toolLines(message: Message): string[] {
  const parts = Array.isArray(message.parts) ? message.parts : []
  const lines: string[] = []
  let skipped = 0
  for (const part of parts as any[]) {
    const type = typeof part?.type === "string" ? part.type : ""
    if (!type.startsWith("tool-") && type !== "dynamic-tool") continue
    const { name: wrappedName, input } = unwrapToolInput(part)
    const name = shortToolName(wrappedName ?? ((type === "dynamic-tool" && typeof part.toolName === "string" ? part.toolName : type.slice(5)) || "tool"))
    const target = input ? firstString(input, ["file_path", "filePath", "path", "notebook_path", "url"]) : ""
    const command = input ? firstString(input, ["description", "command", "query", "pattern"]) : ""
    const plain = firstLine(target || command)
    const operation = input && !plain ? operationDetail(input.command) : ""
    const detail = plain ? `: ${plain}` : operation ? ` ${operation}` : ""
    if (lines.length >= TOOL_LINES) { skipped += 1; continue }
    const line = redactSecrets(`  - used ${name}${scrubCommandText(detail)}`)
    lines.push(line.length > TOOL_LINE_CHARS ? `${line.slice(0, TOOL_LINE_CHARS - 1)}…` : line)
  }
  if (skipped) lines.push(`  - ...and ${skipped} more tool calls`)
  return lines
}

function speaker(message: Message): string {
  if (message.role === "user") return "Owner"
  const provider = message.metadata?.provider
  return `Agent (${typeof provider === "string" && provider ? provider : "earlier engine"})`
}

/** A message as the handoff shows it; null when it has nothing to show. */
function renderMessage(message: Message, maxChars: number): string | null {
  if (message?.role !== "user" && message?.role !== "assistant") return null
  // The owner took it out of the context (chat-history): never part of what an agent is handed
  if (isContextExcluded(message)) return null
  // Gora's note that a turn failed is not something an agent said
  if (isRunErrorNote(message)) return null
  // Gora's note about a background job is not part of the conversation: the context line of the next turn says it
  if (isServiceJobNote(message)) return null
  const text = messageText(message)
  const tools = message.role === "assistant" ? toolLines(message) : []
  if (!text && tools.length === 0) return null
  const body = text ? cutMiddle(redactSecrets(text), maxChars) : ""
  const toolBlock = tools.length ? `${body ? "\n" : ""}  ${TOOL_BLOCK_HEAD}\n${redactSecrets(tools.join("\n"))}` : ""
  return `${speaker(message)}: ${body}${toolBlock}`
}

export interface HandoffTranscript {
  /** The newest messages that fit INLINE_CHARS, oldest first. */
  inline: string
  /** Messages left out of `inline` (older ones). */
  omitted: number
  /** The whole transcript, for the file; null when `inline` already holds everything. */
  full: string | null
}

export function handoffTranscript(messages: readonly Message[], inlineChars: number = INLINE_CHARS): HandoffTranscript {
  const rendered: string[] = []
  for (const message of messages) {
    const line = renderMessage(message, MESSAGE_CHARS)
    if (line) rendered.push(line)
  }
  const inline: string[] = []
  let total = 0
  for (let i = rendered.length - 1; i >= 0; i--) {
    const cost = rendered[i]!.length + 2
    if (total + cost > inlineChars && inline.length > 0) break
    inline.unshift(rendered[i]!)
    total += cost
  }
  const omitted = rendered.length - inline.length
  if (omitted === 0) return { inline: inline.join("\n\n"), omitted: 0, full: null }
  const full = messages
    .map((message) => renderMessage(message, FILE_MESSAGE_CHARS))
    .filter((line): line is string => !!line)
    .join("\n\n")
  return { inline: inline.join("\n\n"), omitted, full }
}

/**
 * Write the full transcript next to the chat's pasted files (the folder files.writePastedText uses; the secrets
 * guard opens it to the chat's own agent: secrets/hooks.ts ownPastedDirs) and return its path; the same text
 * reuses the same file. Null when it cannot be written.
 */
export function spillHandoffFile(dir: string, text: string): string | null {
  try {
    mkdirSync(dir, { recursive: true })
    const name = `chat-history-${createHash("sha256").update(text).digest("hex").slice(0, 12)}.md`
    const path = join(dir, name)
    if (!existsSync(path)) writeFileSync(path, `# Earlier conversation in this Gora chat\n\n${text}\n`, { encoding: "utf8", mode: 0o600 })
    return path
  } catch {
    return null
  }
}

/**
 * One line that says where the whole conversation is, for a session that was handed only its last exchanges
 * (`before`: what was said earlier); null when there is nothing earlier or the file cannot be written.
 */
export function olderHistoryPointer(messages: readonly Message[], before: readonly Message[], spill: (text: string) => string | null): string | null {
  const older = handoffTranscript(before, Number.MAX_SAFE_INTEGER).inline
  if (!older) return null
  const all = messages.map((message) => renderMessage(message, FILE_MESSAGE_CHARS)).filter(Boolean).join("\n\n")
  const path = spill(all)
  // i18n-ignore: text sent to the AI model
  return path ? `[Older messages are not shown here; the whole conversation is in ${path}. Read it when you need what was said earlier.]` : null
}

/**
 * The handoff block for a session that did not see `messages` (oldest first), or null when there is nothing to
 * hand over. `spill` writes the full transcript when it is longer than the inline part and returns its path.
 */
export function conversationHandoff(
  messages: readonly Message[],
  options: { head: string; spill?: (text: string) => string | null; inlineChars?: number; note?: string | null },
): string | null {
  const transcript = handoffTranscript(messages, options.inlineChars)
  if (!transcript.inline) return null
  const path = transcript.full && options.spill ? options.spill(transcript.full) : null
  // i18n-ignore: text sent to the AI model
  const older = transcript.omitted > 0
    ? path
      ? `\n[${transcript.omitted} older messages are not shown here; the whole conversation is in ${path}. Read it when you need what was said earlier.]`
      : `\n[${transcript.omitted} older messages are not shown here.]`
    : ""
  return `${options.head}${options.note ? `\n${options.note}` : ""}${older}\n\n${transcript.inline}`
}

/** `spill` for a sub-chat: the full transcript goes to <claudeSessions>/<subChatId>/pasted, beside pasted texts. */
export function handoffSpillFor(subChatId: string): (text: string) => string | null {
  return (text) => {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(subChatId)) return null
    try {
      return spillHandoffFile(join(getRuntime().host.paths.claudeSessions, subChatId, "pasted"), text)
    } catch {
      return null
    }
  }
}
