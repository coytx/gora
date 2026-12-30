/**
 * After a restart of the server: the answer of a turn it cut is rebuilt from the run's events, for the engines that
 * run their own loop (Claude Code, Codex, the ACP agents). API agents have their own (agent-kit/resume.ts). The answer
 * is stored only when the turn had not saved one itself.
 */
import type Database from "better-sqlite3"
import { isOpenAICompatibleProviderId } from "../../../shared/openai-compatible"
import { isEngineAnswer, isServiceJobNote } from "../../../shared/service-jobs"
import { insertInterruptedAnswer, markInterrupted, rebuildAnswerFromRunEvents, type InterruptedAnswer } from "../runs/interrupted-turn"
import { transcriptsSync } from "../transcripts/store"

export interface CutEngineRun {
  runId: string
  subChatId: string
  target: string
  provider: string
}

/** Puts the interrupted answers into their chats; returns how many were stored. Never throws. */
export function keepInterruptedEngineAnswers(
  db: Database.Database,
  runs: readonly CutEngineRun[],
  rebuild: (runId: string) => InterruptedAnswer | null = (runId) => rebuildAnswerFromRunEvents(db, runId),
): number {
  let stored = 0
  for (const run of runs) {
    // A helper writes no transcript of its own.
    if (run.target === "subagent" || isOpenAICompatibleProviderId(run.provider)) continue
    try {
      const answer = rebuild(run.runId)
      if (!answer) continue
      const row = db.prepare("SELECT client_message_id AS userMessageId, provider_session_id AS sessionId FROM runs WHERE id = ?")
        .get(run.runId) as { userMessageId: string; sessionId: string | null } | undefined
      const messages = transcriptsSync(db).read(run.subChatId).messages as Array<{ id?: unknown; role?: unknown }>
      let own = messages.findIndex((message) => message?.id === row?.userMessageId)
      if (own === -1) {
        // A resent message keeps the id it was first stored under: it is this run's only while nothing follows it.
        own = messages.length - 1
        while (own >= 0 && isServiceJobNote(messages[own])) own -= 1
        if (messages[own]?.role !== "user") continue
      }
      const next = messages.findIndex((message, index) => index > own && message?.role === "user")
      // The turn saved its answer before the process ended.
      if (messages.slice(own + 1, next === -1 ? undefined : next).some(isEngineAnswer)) continue
      const marked = markInterrupted(answer)
      // The provider and the session: the next turn goes on in the same session of the same engine.
      marked.metadata = {
        ...marked.metadata,
        provider: marked.metadata?.provider ?? run.provider,
        ...(row?.sessionId && !marked.metadata?.sessionId ? { sessionId: row.sessionId } : {}),
      }
      const userMessageId = messages[own]?.id
      if (insertInterruptedAnswer(db, { subChatId: run.subChatId, userMessageId: typeof userMessageId === "string" ? userMessageId : null, message: marked })) stored += 1
    } catch (error) {
      console.warn(`[runs] could not keep the interrupted turn of run ${run.runId}:`, error instanceof Error ? error.message : error)
    }
  }
  return stored
}
