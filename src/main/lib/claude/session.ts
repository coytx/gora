import { isEngineAnswer } from "../../../shared/service-jobs"
import { claudeResumeSessionId } from "../../../shared/claude-session"
import { conversationHandoff } from "../engines/handoff"

export function prepareClaudeSessionTurn(input: {
  messages: any[]
  prompt: string
  requestedSessionId?: string
  storedSessionId?: string | null
  forceNewSession?: boolean
  /**
   * Whether this runtime actually holds the CLI session file. A session created
   * on another host (e.g. a chat transferred from the Mac to the server) cannot
   * be resumed here; the turn then starts a fresh session with the chat history
   * handed over as reference text instead of failing.
   */
  isSessionAvailable?: (sessionId: string) => boolean
  /** Writes the full transcript when it does not fit inline and returns its path (engines/handoff.ts). */
  spill?: (text: string) => string | null
  /** Why the history is shorter than the owner remembers (chat-history/note.ts); told to a new session only. */
  note?: string | null
  /** How much of the history goes inline (the Home chat takes less, see hub-session-rotation.ts). */
  inlineChars?: number
}) {
  const candidate = input.forceNewSession ? undefined : claudeResumeSessionId(input.messages, input.requestedSessionId, input.storedSessionId ?? undefined)
  const resume = candidate && input.isSessionAvailable && !input.isSessionAvailable(candidate) ? undefined : candidate
  const last = [...input.messages].reverse().find(isEngineAnswer)
  const sessionOptions: { resume?: string; resumeSessionAt?: string; forkSession?: boolean } = {}
  if (resume) {
    sessionOptions.resume = resume
    if (last?.metadata?.shouldForkResume && last.metadata.sdkMessageUuid) {
      sessionOptions.resumeSessionAt = last.metadata.sdkMessageUuid
      sessionOptions.forkSession = true
    } else if (last?.metadata?.shouldResume && last.metadata.sdkMessageUuid) {
      sessionOptions.resumeSessionAt = last.metadata.sdkMessageUuid
    }
  }
  // The current user turn may already be persisted after a failed attempt.
  // Hand off prior dialogue as bounded reference text without replaying that turn.
  const lastMessage = input.messages.at(-1)
  const lastText = lastMessage?.parts?.filter((part: any) => part?.type === "text").map((part: any) => part.text).join("\n")
  const historyMessages = lastMessage?.role === "user" && lastText === input.prompt ? input.messages.slice(0, -1) : input.messages
  // A new session (the owner switched to Claude, or the session file is gone) gets the whole conversation.
  // i18n-ignore: text sent to the AI model
  const history = !resume && !input.forceNewSession
    ? conversationHandoff(historyMessages, {
      head: "[This chat already has a conversation your session did not see: the owner switched the agent, or your earlier session ended. Continue from it as if you had been there; do not redo finished work.]",
      spill: input.spill,
      note: input.note,
      inlineChars: input.inlineChars,
    }) ?? ""
    : ""
  return { sessionOptions, history }
}
