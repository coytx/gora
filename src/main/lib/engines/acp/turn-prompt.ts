/**
 * What an ACP agent session is told in the prompt of a turn.
 *
 * The provider library sends the system messages to a NEW agent session only;
 * a resumed or running one gets just the latest user message (hub chats have
 * their own refresh: life/hub-acp-turn-state.ts). Project and task chats
 * depended on the system messages, so a resumed Kimi session never saw the
 * orchestrator guide's later sections, the task ledger or the provider list.
 * Here the same mechanism as the hub's: a hash of what the session was last
 * told is kept per sub-chat, and a compact block is put before the owner's
 * message when it changed or the session is not the one that was told. A chat
 * that switched engines also gets a short digest of what the other engine did
 * (a new session knows nothing of the conversation).
 */
import { createHash } from "node:crypto"
import { kv, type KvSqlite } from "../../db/kv"
import { buildDockerGuide } from "../../server-runtime/docker-guide"
import { buildAgentToolsGuide } from "../../agent-tools/guide"
import { conversationHandoff } from "../handoff"

// i18n-ignore: instructions for the model
/** The rules every ACP agent session of a chat gets (the system prompt of a new session, the block of a resumed one). */
export const ACP_ENGINE_GUIDE = `# How you work in Gora
- Reply in the language of the owner's messages, whatever language the files, tool output or this guide are in.
- Do not end a turn promising a later result from a background job ("I will report when it finishes"). Nobody reads what you do after the turn ends: wait for the job inside the turn, or delegate it to a project task and say so.
- Ask one question per AskUserQuestion call: only the first question of a call reaches the owner. Ask the next one after the answer.
- In a project task, your question goes to the project's main agent only, never to the owner directly (it answers technical and reversible ones itself and puts the owner's own to them): ask one concrete question, name the safe default you would take, and keep working on the parts that do not depend on the answer.`

/** The rules of every ACP session, plus the Preview panel section when its tools can work for this chat, and the structure map section when the project has it on. */
export function acpEngineGuide(previewSection?: string, serverRuntime: string = [buildDockerGuide(), buildAgentToolsGuide()].filter(Boolean).join("\n\n"), structureSection?: string): string {
  return [ACP_ENGINE_GUIDE, previewSection, serverRuntime, structureSection].filter(Boolean).join("\n\n")
}

const LANGUAGE_REMINDER = "(Reply in the language of the owner's messages.)"

const KEY_PREFIX = "acp_turn_context:"
const key = (subChatId: string) => `${KEY_PREFIX}${subChatId}`

export interface AcpContextState {
  /** The agent session this record describes. */
  sessionId: string | null
  hash: string
  at: number
}

const shortHash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16)

export function readAcpContextState(subChatId: string, sqlite?: KvSqlite): AcpContextState | null {
  try {
    const value = kv.getJson<Partial<AcpContextState> | null>(key(subChatId), sqlite)
    return value && typeof value.hash === "string" && (value.sessionId === null || typeof value.sessionId === "string")
      ? { sessionId: value.sessionId ?? null, hash: value.hash, at: typeof value.at === "number" ? value.at : 0 }
      : null
  } catch {
    return null
  }
}

export function clearAcpContextState(subChatId: string, sqlite?: KvSqlite): void {
  kv.remove(key(subChatId), sqlite)
}

export function writeAcpContextState(subChatId: string, state: AcpContextState, sqlite?: KvSqlite): void {
  kv.setJson(key(subChatId), state, sqlite)
}

/**
 * The block this turn puts before the request (null: the session is up to date)
 * and the record to keep once the turn was answered.
 *
 * `context`: the guide, provider list and task ledger of the chat (the engine
 * rules above included). `fresh`: the provider starts a new session with this
 * turn, so its system messages carry the context in full.
 */
export function planAcpContextTurn(input: {
  context: string
  sessionId: string | null | undefined
  fresh: boolean | undefined
  prior: AcpContextState | null
  now?: number
}): { block: string | null; next: AcpContextState } {
  const sessionId = input.sessionId || null
  const hash = shortHash(input.context)
  const next = { sessionId, hash, at: input.now ?? Date.now() }
  if (input.fresh === true) return { block: null, next }
  const upToDate = Boolean(input.prior && sessionId && input.prior.sessionId === sessionId && input.prior.hash === hash)
  if (upToDate) return { block: LANGUAGE_REMINDER, next }
  // i18n-ignore: text sent to the AI model
  return { block: `[Gora refreshes your instructions: your session started before they last changed. Follow this from now on.]\n\n${input.context}\n\n${LANGUAGE_REMINDER}`, next }
}

/**
 * What happened in the chat that this agent session did not see, for its prompt
 * (engines/handoff.ts): after an engine switch, what the other engine did since this
 * engine last answered; for a new session (`fresh`: the owner switched to this engine,
 * or its earlier session ended), the whole conversation. Null when the session saw
 * everything or there was nothing before this turn. `history` excludes this turn's own
 * user message; `spill` writes the full transcript when it does not fit inline.
 */
export function engineSwitchDigest(
  engine: string,
  history: any[],
  options: { fresh?: boolean; spill?: (text: string) => string | null; inlineChars?: number; note?: string | null } = {},
): string | null {
  let ownAnswer = -1
  let otherAnswered = false
  for (let i = history.length - 1; i >= 0; i--) {
    const message = history[i]
    if (message?.role !== "assistant") continue
    const provider = message?.metadata?.provider
    if (provider === engine) { ownAnswer = i; break }
    if (typeof provider === "string") otherAnswered = true
  }
  const fresh = options.fresh === true
  // This engine answered last (or only legacy answers without an engine) in a session it still holds: it saw everything.
  if (!fresh && ownAnswer !== -1 && !otherAnswered) return null
  const unseen = fresh ? history : history.slice(ownAnswer + 1)
  // i18n-ignore: text sent to the AI model
  const head = fresh || ownAnswer === -1
    ? "[This chat already has a conversation your session did not see: the owner switched the agent, or your earlier session ended. Here it is. Continue from it as if you had been there; do not redo finished work.]"
    : "[Another engine worked in this chat since your last answer; your session did not see it. Here is what was said since:]"
  return conversationHandoff(unseen, { head, spill: options.spill, inlineChars: options.inlineChars, note: options.note })
}
