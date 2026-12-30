/**
 * After a restart of the server: what an interrupted API-agent turn had done is kept, and the owner can go on.
 *
 * The run's stream is stored event by event (run_events), but the answer message is saved only when the turn ends, so
 * a restart in the middle used to leave the chat with the owner's message and nothing of the work. On startup the
 * recovery of interrupted runs (runs/recovery.ts) calls this: the answer is rebuilt from the run's events (text,
 * tool calls with their results) and put into the chat marked `interrupted` and `resumable`. The chat shows
 * «Продолжить»; the next turn replays that answer as real tool calls and results (agent-kit/history.ts), a call that
 * had no result comes back as "interrupted, effect unknown", so the agent checks the state and does not repeat a
 * finished edit. A turn is not restarted by itself: a tool may have had an effect, so the owner decides.
 */
import type Database from "better-sqlite3"
import { isOpenAICompatibleProviderId } from "../../../shared/openai-compatible"
import { insertInterruptedAnswer, markInterrupted, rebuildAnswerFromRunEvents, type InterruptedAnswer } from "../runs/interrupted-turn"
import { reapOrphanShells } from "./background-bash"
import { agentKitEnabled } from "./flag"

export interface RecoveredApiRun {
  runId: string
  subChatId: string
  target: string
  provider: string
  danglingToolCalls: ReadonlyArray<{ toolCallId: string; toolName: string }>
}

/** Runs whose work is kept for a continuation: an API agent's chat turns (not a Task child, not the hub). */
export function isResumableRun(run: Pick<RecoveredApiRun, "target" | "provider">): boolean {
  return isOpenAICompatibleProviderId(run.provider) && (run.target === "workspace" || run.target === "project-task")
}

/** Puts the interrupted answers into their chats; returns how many were stored. Never throws. */
export function resumeInterruptedApiTurns(
  db: Database.Database,
  runs: readonly RecoveredApiRun[],
  options: { kit?: boolean; rebuild?: (runId: string) => InterruptedAnswer | null } = {},
): number {
  const rebuild = options.rebuild ?? ((runId: string) => rebuildAnswerFromRunEvents(db, runId))
  // Background shells a killed server left behind are ended first: the history may name shells that no longer have an owner.
  try { reapOrphanShells() } catch { /* nothing to reap */ }
  if (!(options.kit ?? agentKitEnabled(db))) return 0
  let stored = 0
  for (const run of runs) {
    if (!isResumableRun(run)) continue
    try {
      const answer = rebuild(run.runId)
      if (!answer) continue
      const row = db.prepare("SELECT client_message_id AS userMessageId FROM runs WHERE id = ?").get(run.runId) as { userMessageId: string } | undefined
      const marked = markInterrupted(answer)
      marked.metadata = {
        ...(marked.metadata ?? {}),
        resumable: { reason: "restart", runId: run.runId, ...(run.danglingToolCalls.length ? { unfinished: run.danglingToolCalls.map((call) => call.toolName).slice(0, 5) } : {}) },
      }
      if (insertInterruptedAnswer(db, { subChatId: run.subChatId, userMessageId: row?.userMessageId ?? null, message: marked })) stored += 1
    } catch (error) {
      console.warn(`[agent-kit] could not keep the interrupted turn of run ${run.runId}:`, error instanceof Error ? error.message : error)
    }
  }
  return stored
}
