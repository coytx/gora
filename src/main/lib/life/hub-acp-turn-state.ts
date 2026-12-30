/**
 * What a running agent session (Claude Code, and ACP agents: Kimi, Codex,
 * Cursor, …) has been told of the Hub context, per sub-chat.
 *
 * Neither reads a new system prompt on a later turn. The ACP provider sends it
 * only on the first turn of a fresh agent session. The Claude Code CLI stores
 * the system prompt of a session's start and sends that one again on every
 * resume and fork, whatever the new query passes (seen in the requests of CLI
 * 2.1.330). Only the OpenAI-compatible engines build it for each request.
 * The per-turn parts of the Hub context — the active personality, the phone
 * rules, the today digest and the memory recall — would otherwise stay as they
 * were when the session started. `planAcpHubTurn` compares the current context
 * with what the session was last told and returns a short block for the turn
 * prompt with only what changed; the record is kept in the profile's key/value
 * store so a server restart or a resumed session neither loses nor repeats it.
 * Memory recall is searched by each new question, so it differs almost every
 * turn: only the recall items this session has not seen yet are sent, with a
 * small cap, or the session would grow by a block per turn.
 *
 * Claude's Hub system prompt carries none of those parts (`inMessage`): its
 * fresh session gets all of them in the message, like every later change.
 */
import { createHash } from "node:crypto"
import { formatDeviceContextBlock, type DeviceContext } from "../../../shared/device-context"
import { kv, type KvSqlite } from "../db/kv"
import { DEFAULT_CHAT_MODE_ID } from "./chat-modes"
import {
  formatChatModeTurnBlock,
  formatDigestJson,
  isBaseChatMode,
  type HubPromptDigest,
  type HubPromptMode,
} from "./hub-prompt"

const KEY_PREFIX = "hub_acp_turn:"
/** Memory recall in a turn block (the system prompt has it in full). */
export const ACP_RECALL_MAX_CHARS = 1500
/** New recall items per turn, at most. */
export const ACP_RECALL_TURN_MAX_CHARS = 600
/** Recall items remembered per session (16 hex characters each). */
const RECALL_SEEN_MAX = 200

export interface AcpHubTurnState {
  /** The agent session this record describes (null: unknown). */
  sessionId: string | null
  modeId: string
  modeName: string
  /** `modeFingerprint(mode).hash`: a changed name or prompt is a new personality. */
  modeHash: string
  /** Hash of the phone rules the session last got; null: none. */
  phoneHash: string | null
  digestHash: string | null
  recallHash: string | null
  /** Hashes of the recall items the session has seen (absent in records written before). */
  recallSeen?: string[]
  /** The session's last block said the phone is locked. */
  locked?: boolean
  at: number
}

/** The Hub context of this turn (`HubTurnContext`). */
export interface AcpHubContext {
  mode?: HubPromptMode | null
  digest?: HubPromptDigest | null
  evoBlock?: string | null
  graphHints?: string | null
}

// i18n-ignore: prompt sent to the AI model
const PHONE_UNLOCKED_NOTE = "Телефон разблокирован: ограничения заблокированного телефона из более ранних сообщений больше не действуют."

const shortHash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16)

/** Identity of a personality as the agent sees it; the default mode's stored prompt is ignored, as in the system prompt. */
export function modeFingerprint(mode: HubPromptMode | null | undefined): { modeId: string; modeName: string; hash: string } {
  if (!mode || isBaseChatMode(mode)) {
    return { modeId: mode?.id ?? DEFAULT_CHAT_MODE_ID, modeName: mode?.name ?? "", hash: shortHash(DEFAULT_CHAT_MODE_ID) }
  }
  return { modeId: mode.id, modeName: mode.name, hash: shortHash(`${mode.id}\n${mode.name}\n${mode.systemPrompt?.trim() ?? ""}`) }
}

/** The memory recall of this turn (as the system prompt shows it), cut at a line to `max` characters. */
export function formatRecallBlock(evoBlock: string | null | undefined, graphHints: string | null | undefined, max = ACP_RECALL_MAX_CHARS): string {
  const parts: string[] = []
  if (evoBlock?.trim()) parts.push(evoBlock.trim())
  if (graphHints?.trim()) parts.push(`## Graph hints\n${graphHints.trim()}`)
  const full = parts.join("\n\n")
  if (full.length <= max) return full
  const cut = full.slice(0, max)
  const lastLine = cut.lastIndexOf("\n")
  return `${(lastLine > 0 ? cut.slice(0, lastLine) : cut).trimEnd()}\n…`
}

/** Recall split into items (a «- » line with its indented lines), each under its headings. */
function recallItems(recall: string): Array<{ headings: string[]; text: string; hash: string }> {
  const items: Array<{ headings: string[]; text: string; hash: string }> = []
  let headings: string[] = []
  let current: string[] | null = null
  const close = () => {
    if (current) {
      const text = current.join("\n")
      items.push({ headings, text, hash: shortHash(text.trim()) })
    }
    current = null
  }
  for (const line of recall.split("\n")) {
    if (/^#{2,}\s/.test(line)) {
      close()
      const level = line.match(/^#+/)![0].length
      headings = [...headings.filter((h) => h.match(/^#+/)![0].length < level), line]
    } else if (/^\s+\S/.test(line) && current) {
      current.push(line)
    } else if (line.trim() && line.trim() !== "…") {
      close()
      current = [line]
    } else {
      close()
    }
  }
  close()
  return items
}

/**
 * How much an item is worth a place in a turn's block: what is known about the owner and their world first; the
 * host's own record of earlier turns (a «memory» node, a past experience) is mostly in the session already.
 */
function recallRank(item: { headings: string[]; text: string }): number {
  if (item.headings.some((heading) => heading.includes("Past experiences"))) return 2
  return /^- [([]memory[)\]]/.test(item.text) ? 1 : 0
}

/**
 * The items of `recall` not in `seen`, under their headings, up to `max` characters. With `rankFirst`, facts go
 * first and the records of earlier turns keep the small cap, so they never crowd a new fact out.
 */
function unseenRecall(recall: string, seen: ReadonlySet<string>, max = ACP_RECALL_TURN_MAX_CHARS, rankFirst = false): { text: string | null; sent: string[] } {
  const out: string[] = []
  const sent: string[] = []
  let shown: string[] = []
  let length = 0
  const items = recallItems(recall)
  if (rankFirst) items.sort((a, b) => recallRank(a) - recallRank(b))
  for (const item of items) {
    if (seen.has(item.hash)) continue
    const heads = item.headings.filter((h, i) => shown[i] !== h)
    const add = [...heads, item.text].join("\n")
    if (length + add.length > (rankFirst && recallRank(item) > 0 ? Math.min(max, ACP_RECALL_TURN_MAX_CHARS) : max)) continue
    out.push(...heads.map((h, i) => (i === 0 && out.length ? `\n${h}` : h)), item.text)
    shown = item.headings
    length += add.length + 1
    sent.push(item.hash)
  }
  return { text: out.length ? out.join("\n") : null, sent }
}

const key = (subChatId: string) => `${KEY_PREFIX}${subChatId}`

function isState(value: unknown): value is AcpHubTurnState {
  if (!value || typeof value !== "object") return false
  const v = value as Record<string, unknown>
  const nullableString = (x: unknown) => x === null || typeof x === "string"
  return nullableString(v.sessionId) && typeof v.modeId === "string" && typeof v.modeName === "string"
    && typeof v.modeHash === "string" && nullableString(v.phoneHash) && nullableString(v.digestHash) && nullableString(v.recallHash)
}

/** The stored record; null when absent or malformed. */
export function readAcpTurnState(subChatId: string, sqlite?: KvSqlite): AcpHubTurnState | null {
  try {
    const value = kv.getJson<unknown>(key(subChatId), sqlite)
    return isState(value) ? value : null
  } catch {
    return null
  }
}

export function writeAcpTurnState(subChatId: string, state: AcpHubTurnState, sqlite?: KvSqlite): void {
  kv.setJson(key(subChatId), state, sqlite)
}

export function clearAcpTurnState(subChatId: string, sqlite?: KvSqlite): void {
  kv.remove(key(subChatId), sqlite)
}

/**
 * The block this turn adds to the prompt (null: nothing to add) and the
 * record to keep once the turn succeeded.
 *
 * `fresh`: the provider starts a new agent session with this turn. Anything
 * else (a resumed or a running session, or a flag the library no longer
 * exposes) counts as not fresh. For ACP a fresh session's system prompt
 * carries everything; with `inMessage` (Claude) the block does.
 */
export function planAcpHubTurn(input: {
  hub: AcpHubContext
  sessionId: string | null | undefined
  fresh: boolean | undefined
  deviceContext?: DeviceContext | null
  prior: AcpHubTurnState | null
  /** The system prompt never carries these parts (Claude). */
  inMessage?: boolean
  /** A lock-screen turn: the lock rules, which go with every such turn; no digest and no memory. */
  lockedRules?: string | null
  now?: number
}): { block: string | null; next: AcpHubTurnState } {
  const sessionId = input.sessionId || null
  const fp = modeFingerprint(input.hub.mode)
  const phoneRules = formatDeviceContextBlock(input.deviceContext)
  const phoneHash = phoneRules ? shortHash(phoneRules) : null
  const digest = formatDigestJson(input.hub.digest)
  const digestHash = shortHash(digest)
  // A fresh Claude session gets the recall in full, as its system prompt had it.
  const recall = formatRecallBlock(input.hub.evoBlock, input.hub.graphHints, input.inMessage ? Number.MAX_SAFE_INTEGER : ACP_RECALL_MAX_CHARS)
  const recallHash = recall ? shortHash(recall) : null
  const at = input.now ?? Date.now()

  if (input.fresh === true && !input.inMessage) {
    // The system prompt carried this recall in full.
    const recallSeen = recallItems(recall).map((i) => i.hash).slice(-RECALL_SEEN_MAX)
    return {
      block: null,
      next: { sessionId, modeId: fp.modeId, modeName: fp.modeName, modeHash: fp.hash, phoneHash, digestHash, recallHash, recallSeen, at },
    }
  }

  const fresh = input.fresh === true
  const prior = fresh ? null : input.prior
  const same = Boolean(prior && sessionId && prior.sessionId === sessionId)
  const keep = same ? prior! : null
  const parts: string[] = []
  if (keep?.locked && !input.lockedRules) parts.push(PHONE_UNLOCKED_NOTE)

  if (!same || prior!.modeHash !== fp.hash) {
    const previousName = prior && prior.modeId !== DEFAULT_CHAT_MODE_ID && prior.modeId !== fp.modeId ? prior.modeName : null
    // A new session has no earlier character to drop.
    if (!fresh || !isBaseChatMode(input.hub.mode)) parts.push(formatChatModeTurnBlock(input.hub.mode, previousName))
  }
  if (phoneRules && (!same || prior!.phoneHash !== phoneHash)) parts.push(phoneRules)

  const mode = { sessionId, modeId: fp.modeId, modeName: fp.modeName, modeHash: fp.hash }
  // A turn without phone rules leaves what the session already knows.
  const phone = phoneHash ?? keep?.phoneHash ?? null

  if (input.lockedRules) {
    parts.push(input.lockedRules)
    return {
      block: parts.join("\n\n"),
      // What the session was told of the digest and the memory stays as it was.
      next: { ...mode, phoneHash: phone, digestHash: keep?.digestHash ?? null, recallHash: keep?.recallHash ?? null, recallSeen: keep?.recallSeen ?? [], locked: true, at },
    }
  }

  if (!same || prior!.digestHash !== digestHash) {
    // i18n-ignore: text sent to the AI model
    parts.push(`## Today digest${fresh ? "" : " (обновлено)"}\n\`\`\`json\n${digest}\n\`\`\``)
  }
  const seen = keep?.recallSeen ?? []
  let recallSeen = seen
  if (recall && (!same || prior!.recallHash !== recallHash)) {
    // Claude: a session that has had no digest yet (new, or started by a locked turn) has had no memory either.
    if (input.inMessage && (keep?.digestHash ?? null) === null) {
      parts.push(recall)
      recallSeen = recallItems(recall).map((i) => i.hash).slice(-RECALL_SEEN_MAX)
    } else {
      const added = unseenRecall(recall, new Set(seen), input.inMessage ? ACP_RECALL_MAX_CHARS : ACP_RECALL_TURN_MAX_CHARS, input.inMessage)
      if (added.text) parts.push(added.text)
      recallSeen = [...seen, ...added.sent].slice(-RECALL_SEEN_MAX)
    }
  }

  return {
    block: parts.length ? parts.join("\n\n") : null,
    next: { ...mode, phoneHash: phone, digestHash, recallHash: recallHash ?? keep?.recallHash ?? null, recallSeen, at },
  }
}

/**
 * The record while a turn that carries `next` is under way: what it changes counts as unknown until the model
 * answered, so a turn that failed or was cancelled sends it again — also when the value went back meanwhile.
 */
export function unconfirmedTurnState(prior: AcpHubTurnState, next: AcpHubTurnState): AcpHubTurnState {
  // What the session never had (null) stays so.
  const known = (before: string | null, after: string | null) => (before === null || before === after ? before : "")
  return {
    ...prior,
    modeHash: prior.modeHash === next.modeHash ? prior.modeHash : "",
    phoneHash: known(prior.phoneHash, next.phoneHash),
    digestHash: known(prior.digestHash, next.digestHash),
    recallHash: known(prior.recallHash, next.recallHash),
    ...(prior.locked || next.locked ? { locked: true } : {}),
  }
}
