/**
 * The wait for the owner's answer to an agent's question, for every engine:
 * the stored setting (shared/ask-user-wait.ts) resolved to a timeout and to
 * what the engine does when it runs out, plus what the model is told then.
 * The Claude engine uses it in `canUseTool` (engines/claude/approvals.ts).
 */
import { ASK_USER_WAIT_MODES, DEFAULT_ASK_USER_WAIT_MODE, isAskUserWaitMode, type AskUserWaitMode } from "../../../shared/ask-user-wait"
import { kv, type KvSqlite } from "../db/kv"

const KEY = "ask_user_wait"
const HOUR_MS = 60 * 60_000

export interface AskUserWait {
  mode: AskUserWaitMode
  /** How long the question waits; null = until the owner answers or stops the run. */
  timeoutMs: number | null
  /** Out of time: `stop` ends the turn with the question still open, `continue` lets the agent go on by itself. */
  onTimeout: "stop" | "continue"
}

const WAITS: Record<AskUserWaitMode, Pick<AskUserWait, "timeoutMs" | "onTimeout">> = {
  "stop-6h": { timeoutMs: 6 * HOUR_MS, onTimeout: "stop" },
  "stop-24h": { timeoutMs: 24 * HOUR_MS, onTimeout: "stop" },
  unlimited: { timeoutMs: null, onTimeout: "stop" },
  "continue-6h": { timeoutMs: 6 * HOUR_MS, onTimeout: "continue" },
}

/** The stored mode; the default when nothing (or something unknown) is stored or no profile is open. */
export function getAskUserWaitMode(sqlite?: KvSqlite): AskUserWaitMode {
  try {
    const stored = kv.get(KEY, sqlite)
    return isAskUserWaitMode(stored) ? stored : DEFAULT_ASK_USER_WAIT_MODE
  } catch {
    return DEFAULT_ASK_USER_WAIT_MODE
  }
}

export function setAskUserWaitMode(mode: AskUserWaitMode, sqlite?: KvSqlite): AskUserWaitMode {
  if (!isAskUserWaitMode(mode)) throw new Error(`Unknown question wait: ${String(mode)} (expected one of ${ASK_USER_WAIT_MODES.join(", ")})`)
  kv.set(KEY, mode, sqlite)
  return mode
}

/** The wait every engine applies to a question it has just shown the owner. */
export function getAskUserWait(sqlite?: KvSqlite): AskUserWait {
  const mode = getAskUserWaitMode(sqlite)
  return { mode, ...WAITS[mode] }
}

/** What the model is told when the wait ran out and it goes on by itself. */
export const ASK_USER_CONTINUE_MESSAGE =
  "The owner has not answered this question yet. Do not take disruptive or irreversible actions. " +
  "Choose the safest reversible default, continue with it, and say clearly what you assumed."

/** What the model is told when the wait ran out and the turn ends with the question left open. */
export const ASK_USER_STOP_MESSAGE =
  "The owner has not answered this question yet. This turn ends here and the question stays open: " +
  "the owner's answer will arrive as their next message. Do not act on a guess."

/** A question the broker routes (a project task's) holds its tool call this long at most; after that the turn ends or goes on with the agent's default. */
export const ASK_USER_ROUTED_WAIT_CAP_MS = 30 * 60_000

/** What the model is told when the owner did not answer in time and the agent's own safe default is applied. */
export function askUserProceedMessage(defaultAnswer: string): string {
  // i18n-ignore: message for the model
  return `The user did not answer in time; proceed with your own default: ${defaultAnswer}. ` +
    "Record this assumption in your final task_report (under \"Assumptions\") so it can be changed. Do not stop and do not ask again."
}
