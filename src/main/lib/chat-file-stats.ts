/**
 * File-change totals of a sub-chat, from the Edit/Write tool calls in its
 * transcript (the sidebar, kanban and archive badges: `chats.getFileStats`).
 * Cached per (sub-chat, message revision): see sub-chat-transcript-cache.ts.
 */
import { isSubChatStreaming } from "./sub-chat-streaming"
import { createTranscriptCache } from "./sub-chat-transcript-cache"

export interface TranscriptFileStats {
  additions: number
  deletions: number
  fileCount: number
  /** The transcript text mentions an Edit or Write tool part at all. */
  hasEdits: boolean
}

type StoredMessage = {
  role: string
  parts?: Array<{
    type: string
    input?: { file_path?: string; old_string?: string; new_string?: string; content?: string }
  }>
}

/** Totals for one transcript; null when it is empty or not a JSON array (the row is skipped). */
export function transcriptFileStats(messagesJson: string): TranscriptFileStats | null {
  if (!messagesJson) return null
  try {
    const messages = JSON.parse(messagesJson) as StoredMessage[]

    // First and latest content of every file this sub-chat touched.
    const fileStates = new Map<string, { originalContent: string | null; currentContent: string }>()
    for (const msg of messages) {
      if (msg.role !== "assistant") continue
      for (const part of msg.parts || []) {
        if (part.type !== "tool-Edit" && part.type !== "tool-Write") continue
        const filePath = part.input?.file_path
        if (!filePath) continue
        // Skip session files
        if (filePath.includes("claude-sessions") || filePath.includes("Application Support")) continue

        const oldString = part.input?.old_string || ""
        const newString = part.input?.new_string || part.input?.content || ""
        const existing = fileStates.get(filePath)
        if (existing) {
          existing.currentContent = newString
        } else {
          fileStates.set(filePath, {
            originalContent: part.type === "tool-Write" ? null : oldString,
            currentContent: newString,
          })
        }
      }
    }

    const stats: TranscriptFileStats = {
      additions: 0,
      deletions: 0,
      fileCount: 0,
      hasEdits: messagesJson.includes("tool-Edit") || messagesJson.includes("tool-Write"),
    }
    for (const [, state] of fileStates) {
      const original = state.originalContent || ""
      if (original === state.currentContent) continue
      stats.additions += state.currentContent ? state.currentContent.split("\n").length : 0
      // A new file has nothing to delete.
      if (original) stats.deletions += original.split("\n").length
      stats.fileCount += 1
    }
    return stats
  } catch {
    return null
  }
}

export const fileStatsCache = createTranscriptCache({ derive: transcriptFileStats, native: "fileStats", isStreaming: isSubChatStreaming })
