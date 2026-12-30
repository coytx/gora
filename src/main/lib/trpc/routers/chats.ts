import { isEngineAnswer } from "../../../../shared/service-jobs"
import { claudeResumeSessionId } from "../../../../shared/claude-session"
import { and, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm"
import { archiveWorkspaceChat, ChatNotArchivableError } from "../../chat-archive"
import { stopAgentProcessesOfChat } from "../../agent-processes/service"
import { pendingPlanApprovalsOfSubChats } from "../../project-orchestrator/chat-attention"
import { TRPCError } from "@trpc/server"
import * as fs from "fs/promises"
import * as path from "path"
import simpleGit from "simple-git"
import { assertLockedAssistantSubChat } from "../locked-assistant"
import { deviceScopeOf, isPathInScope } from "../../device-file-scope"
import { z } from "zod"
import {
  trackPRCreated,
  trackWorkspaceDeleted,
} from "../../analytics"
import { fileStatsCache } from "../../chat-file-stats"
import { chats, getDatabase, getSqlite, projects, subChats } from "../../db"
import { subChatIdsOfChats } from "../../sub-chat-transcript-cache"
import { readToolOutputBounded } from "../../tool-output-cap"
import { SLICE_FIELDS, SLICE_MAX_CHARS } from "../../transcript-compact"
import { trpcErrorWithData } from "../error-data"
import { getRuntime } from "../../../runtime"
import {
  fetchGitHubPRStatus,
  getWorktreeDiff,
  removeWorktree,
} from "../../git"
import { computeContentHash, gitCache } from "../../git/cache"
import { splitUnifiedDiffByFile } from "../../git/diff-parser"
import { execWithShellEnv } from "../../git/shell-env"
import { applyRollbackStash } from "../../git/stash"
import { checkOllamaStatus } from "../../ollama"
import { terminalManager } from "../../terminal/manager"
import {
  createWorkspaceChat,
  workspaceCreateInputSchema,
} from "../../workspace-creation"
import { isChatProviderId, type ChatProviderId } from "../../../../shared/provider-policy"
import { publicProcedure, router, splitProcedure } from "../index"
import { filterByProject, viewerOf } from "../../project-visibility"
import { resolveMainChatId } from "../../project-orchestrator/repository"
import { withRunEngines } from "../../runs/sub-chat-engine"
import { movedChatStats } from "../../transcripts/moved/store"
import {
  subChatColumns,
  SubChatMessageRevisionConflictError,
  TranscriptBusyError,
  transcripts,
  transcriptsSync,
  type PartQuery,
} from "../../transcripts/store"
import { reconcileHubChatRows } from "../../hub-chat-reconciliation"
import { clearAcpTurnState } from "../../life/hub-acp-turn-state"
import { isArchivableLegacyHubDuplicate } from "../../../../shared/workspace-lifecycle"
import {
  hasStoredTranscriptData,
  orderHubSubChats,
  selectCanonicalHubChat,
} from "../../../../shared/hub-chat-selection"

import { plainMentionText } from "../../../../shared/mention-title"
import { tm } from "../../i18n"
import {
  ChatHistoryError,
  clearChat as clearChatHistory,
  deleteMessages as deleteChatMessages,
  setMessagesInContext as setChatMessagesInContext,
  undoChange as undoChatHistoryChange,
} from "../../chat-history"

/** The chat-history service's refusals as tRPC errors the clients show as they are. */
async function runChatHistory<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (error) {
    if (!(error instanceof ChatHistoryError)) throw error
    const map = {
      BUSY: ["PRECONDITION_FAILED", "chatHistory.busy"],
      NOT_FOUND: ["NOT_FOUND", "chatHistory.notFound"],
      CONFLICT: ["CONFLICT", "chatHistory.conflict"],
      EXPIRED: ["PRECONDITION_FAILED", "chatHistory.expired"],
      EMPTY: ["NOT_FOUND", "chatHistory.empty"],
    } as const
    const [code, key] = map[error.code]
    throw new TRPCError({ code, message: tm(`srvMisc.${key}` as never), cause: error })
  }
}
import { findAgentRow } from "../../gora-agents/store"

// Fallback to truncated user message if AI generation fails
function getFallbackName(userMessage: string): string {
  const trimmed = plainMentionText(userMessage, (slug) => findAgentRow(slug)?.name)
  if (trimmed.length <= 60) {
    return trimmed || "New Chat"
  }
  // Cut on a word boundary, never in the middle of a word
  const head = trimmed.substring(0, 60)
  const space = head.lastIndexOf(" ")
  return (space > 30 ? head.substring(0, space) : head).replace(/[\s,;:.\-–—]+$/, "") + "..."
}

/**
 * Generate a chat title with a local Ollama model, when one is running.
 * @param userMessage - The user message to generate a title for
 */
async function generateChatNameWithOllama(
  userMessage: string,
): Promise<string | null> {
  try {
    const ollamaStatus = await checkOllamaStatus()
    if (!ollamaStatus.available) {
      return null
    }

    // Use the recommended model, or the first available
    const modelToUse = ollamaStatus.recommendedModel || ollamaStatus.models[0]
    if (!modelToUse) {
      console.error("[Ollama] No model available")
      return null
    }

    const prompt = `Generate a very short (2-5 words) title for a coding chat that starts with this message. The title MUST be in the same language as the user's message. Only output the title, nothing else. No quotes, no explanations.

User message: "${userMessage.slice(0, 500)}"

Title:`

    const response = await fetch("http://localhost:11434/api/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: modelToUse,
        prompt,
        stream: false,
        options: {
          temperature: 0.3,
          num_predict: 50,
        },
      }),
    })

    if (!response.ok) {
      console.error("[Ollama] Generate chat name failed:", response.status)
      return null
    }

    const data = await response.json()
    const result = data.response?.trim()
    if (result) {
      // Clean up the result - remove quotes, trim, limit length
      const cleaned = result
        .replace(/^["']|["']$/g, "")
        .replace(/^title:\s*/i, "")
        .trim()
        .slice(0, 50)
      if (cleaned.length > 0) {
        return cleaned
      }
    }
    return null
  } catch (error) {
    console.error("[Ollama] Generate chat name error:", error)
    return null
  }
}

/**
 * Generate a commit message with a local Ollama model, when one is running.
 * @param diff - The diff text
 * @param fileCount - Number of files changed
 * @param additions - Lines added
 * @param deletions - Lines deleted
 */
async function generateCommitMessageWithOllama(
  diff: string,
  fileCount: number,
  additions: number,
  deletions: number,
): Promise<string | null> {
  try {
    const ollamaStatus = await checkOllamaStatus()
    if (!ollamaStatus.available) {
      return null
    }

    // Use the recommended model, or the first available
    const modelToUse = ollamaStatus.recommendedModel || ollamaStatus.models[0]
    if (!modelToUse) {
      console.error("[Ollama] No model available")
      return null
    }

    const prompt = `Generate a conventional commit message for these changes. Use format: type: short description

Types: feat (new feature), fix (bug fix), docs, style, refactor, test, chore

Changes: ${fileCount} files, +${additions}/-${deletions} lines

Diff (truncated):
${diff.slice(0, 3000)}

Commit message:`

    const response = await fetch("http://localhost:11434/api/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: modelToUse,
        prompt,
        stream: false,
        options: {
          temperature: 0.3,
          num_predict: 50,
        },
      }),
    })

    if (!response.ok) {
      console.error("[Ollama] Generate commit message failed:", response.status)
      return null
    }

    const data = await response.json()
    const result = data.response?.trim()
    if (result) {
      // Clean up - get just the first line
      const firstLine = result.split("\n")[0]?.trim()
      if (firstLine && firstLine.length > 0 && firstLine.length < 100) {
        return firstLine
      }
    }
    return null
  } catch (error) {
    console.error("[Ollama] Generate commit message error:", error)
    return null
  }
}

const HUB_CHAT_NAME = "Main"
const CHAT_KIND_HUB = "hub"
const CHAT_KIND_WORKSPACE = "workspace"

function loadHubChatBundle(
  chat: typeof chats.$inferSelect,
  project: typeof projects.$inferSelect,
  light = false,
) {
  let chatSubChats: Array<Record<string, unknown> & { id: string; createdAt: Date | null; updatedAt: Date | null; messages: unknown }> = light
    ? loadHubSubChatsWithoutMessages(chat.id)
    : transcriptsSync().rowsOfChat(chat.id)

  if (chatSubChats.length === 0) {
    const createdSub = transcriptsSync().create({ chatId: chat.id, mode: "agent" })
    chatSubChats = createdSub ? [createdSub] : []
  }
  chatSubChats = orderHubSubChats(chatSubChats)
  if (light) chatSubChats = chatSubChats.map((subChat) => ({ ...subChat, messages: "[]" }))

  return {
    ...chat,
    kind: CHAT_KIND_HUB,
    name: HUB_CHAT_NAME,
    projectId: project.id,
    worktreePath: project.path,
    subChats: chatSubChats,
    canonicalSubChatId: chatSubChats[0]?.id ?? null,
    project,
  }
}

/**
 * The Hub's sub-chats without their transcripts: every column but `messages`, the message count and the stored size.
 * `messages` is the literal "[]" (like `chats.getSubChat` with `includeMessages: false`); the ranking of the sub-chats
 * uses a stand-in array of the right length, so the order equals the full bundle's.
 */
function loadHubSubChatsWithoutMessages(chatId: string) {
  const db = getDatabase()
  const rows = db
    .select({ ...subChatColumns.withoutTranscript, ...subChatColumns.shape })
    .from(subChats)
    .where(eq(subChats.chatId, chatId))
    .all()
  return rows.map(({ isBlank, ...row }) => ({
    ...row,
    // Counting a long transcript means parsing it: nobody waits for the number, so it is not told.
    messageCount: Number(row.messagesBytes) > 4096 ? null : row.messageCount,
    // The ranking reads this; it is replaced by "[]" in the answer below.
    messages: (row.messageCount != null ? new Array<unknown>(Number(row.messageCount)) : Number(isBlank) === 1 ? "" : "\u0000unparsable") as unknown,
  }))
}

/**
 * Repair the selected Hub identity and archive only proven-empty extra Hub
 * rows. A normal Home workspace must never be inferred to be a duplicate.
 */
function reconcileHubChat(
  candidates: Array<
    typeof chats.$inferSelect & { subChats: Array<HubSubChatSummary> }
  >,
  hubChatId: string,
  project: typeof projects.$inferSelect,
) {
  const emptyDuplicateHubIds: string[] = []
  for (const leftover of candidates) {
    if (leftover.id === hubChatId) continue
    if (!isArchivableLegacyHubDuplicate(leftover)) continue
    const hasTranscriptData = leftover.subChats.some((subChat) =>
      hasStoredTranscriptData(subChat.messages),
    )
    // Never hide a second transcript. A later release can offer an explicit
    // merge UI; startup reconciliation only archives proven-empty duplicates.
    if (hasTranscriptData) continue
    emptyDuplicateHubIds.push(leftover.id)
  }

  const result = reconcileHubChatRows(getSqlite(), {
    canonicalChatId: hubChatId,
    homeProjectId: project.id,
    homePath: project.path,
    emptyDuplicateHubIds,
  })
  for (const duplicateId of result.archivedDuplicateIds) {
    console.log("[chats.ensureMain] archived empty Hub duplicate:", duplicateId)
  }
}

/**
 * Sub-chat metadata for Hub selection. Transcripts can be large, so SQLite
 * reports only their size; `messages` is a stand-in with the same
 * hub-chat-selection semantics (array of N slots for a JSON array, "" for a
 * blank value, an unparsable marker for other non-empty data).
 */
type HubSubChatSummary = {
  id: string
  chatId: string
  createdAt: Date | null
  updatedAt: Date | null
  messages: unknown[] | string
}

function loadHubCandidates(candidateChats: Array<typeof chats.$inferSelect>) {
  const db = getDatabase()
  const chatIds = candidateChats.map((chat) => chat.id)
  const rows = chatIds.length
    ? db
        .select({
          id: subChats.id,
          chatId: subChats.chatId,
          createdAt: subChats.createdAt,
          updatedAt: subChats.updatedAt,
          messageCount: subChatColumns.shape.messageCount,
          isBlank: subChatColumns.shape.isBlank,
        })
        .from(subChats)
        .where(inArray(subChats.chatId, chatIds))
        .all()
    : []
  const byChat = new Map<string, HubSubChatSummary[]>()
  for (const row of rows) {
    const summary: HubSubChatSummary = {
      id: row.id,
      chatId: row.chatId,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      messages:
        row.messageCount != null
          ? new Array<unknown>(Number(row.messageCount))
          : Number(row.isBlank) === 1
            ? ""
            : "\u0000unparsable",
    }
    const list = byChat.get(row.chatId) ?? []
    list.push(summary)
    byChat.set(row.chatId, list)
  }
  return candidateChats.map((chat) => ({
    ...chat,
    subChats: byChat.get(chat.id) ?? [],
  }))
}

/** A full read queue or a long wait is a retryable error for the client. */
async function retryWhenBusy<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read()
  } catch (error) {
    if (error instanceof TranscriptBusyError) {
      throw trpcErrorWithData("TOO_MANY_REQUESTS", tm("srvMisc.mobileContract.transcriptBusy"), { cause: "TRANSCRIPT_BUSY", reason: "retry" })
    }
    throw error
  }
}

async function ensureMainHub(light: boolean) {
  const homePath = path.join(getRuntime().host.paths.userData, "home")
  const db = getDatabase()

  try {
    await fs.mkdir(homePath, { recursive: true })
  } catch {
    // exists
  }

  let project = db
    .select()
    .from(projects)
    .where(eq(projects.path, homePath))
    .get()

  if (!project) {
    project = db
      .insert(projects)
      .values({
        name: "Home",
        path: homePath,
      })
      .returning()
      .get()
  }

  if (!project) {
    throw new Error("Failed to ensure Home project")
  }

  // 1) Prefer an explicit Hub row that owns transcript history. Updated-at
  // alone can select a newly-created empty duplicate and make Home look blank.
  const explicitHubCandidates = loadHubCandidates(
    db
      .select()
      .from(chats)
      .where(
        and(
          eq(chats.kind, CHAT_KIND_HUB),
          isNull(chats.archivedAt),
        ),
      )
      .all(),
  )
  let candidates = explicitHubCandidates
  let existing = selectCanonicalHubChat(explicitHubCandidates)

  // 2) Legacy: name "Main" on Home before kind existed
  if (!existing) {
    candidates = loadHubCandidates(
      db
        .select()
        .from(chats)
        .where(
          and(
            eq(chats.projectId, project.id),
            eq(chats.name, HUB_CHAT_NAME),
            isNull(chats.archivedAt),
          ),
        )
        .all(),
    )
    existing = selectCanonicalHubChat(candidates)
  }

  if (existing) {
    reconcileHubChat(candidates, existing.id, project)
    const bundle = loadHubChatBundle(existing, project, light)
    return bundle
  }

  const chat = db
    .insert(chats)
    .values({
      name: HUB_CHAT_NAME,
      projectId: project.id,
      worktreePath: project.path,
      kind: CHAT_KIND_HUB,
    })
    .returning()
    .get()

  if (!chat) {
    throw new Error("Failed to create Hub chat")
  }

  const subChat = transcriptsSync().create({ chatId: chat.id, mode: "agent" })

  console.log("[chats.ensureMain] created Hub chat:", chat.id)

  return {
    ...chat,
    kind: CHAT_KIND_HUB,
    worktreePath: project.path,
    subChats: subChat ? [subChat] : [],
    canonicalSubChatId: subChat?.id ?? null,
    project,
  }
}

/** A Claude answer by its own metadata (older ones name no provider). */
const isClaudeAnswer = (message: any): boolean =>
  message?.metadata?.provider === "claude-code" || message?.metadata?.provider === "claude" || claudeResumeSessionId([message]) !== undefined

export const chatsRouter = router({
  /**
   * Ensure the Hub life-assistant chat exists.
   * Stored as chats.kind = "hub" — never returned by workspace list endpoints.
   */
  ensureMain: publicProcedure
    .input(z.object({ includeMessages: z.boolean().optional() }).optional())
    .mutation(({ input }) => ensureMainHub(input?.includeMessages === false)),

  /**
   * The Hub chat's id for a client that does not need its history (Gora Mobile): the same chat `ensureMain` finds or
   * creates, with its sub-chats' metadata but NO transcripts, so the answer stays a few hundred bytes however long the
   * Hub grows (`ensureMain` answers the whole transcript, 3.9 MB on the owner's profile).
   * `{ id, name, kind: "hub", projectId, canonicalSubChatId, subChats: [{ id, name, mode, messageRevision, messageCount, ... }] }`.
   */
  hubId: publicProcedure.query(async () => {
    const hub = await ensureMainHub(true)
    return {
      id: hub.id,
      name: hub.name,
      kind: hub.kind,
      projectId: hub.projectId,
      canonicalSubChatId: hub.canonicalSubChatId,
      subChats: hub.subChats,
    }
  }),

  /**
   * List workspace chats only (Hub kind is excluded).
   */
  list: publicProcedure
    .input(z.object({ projectId: z.string().optional() }))
    .query(({ input, ctx }) => {
      const db = getDatabase()
      const conditions = [
        isNull(chats.archivedAt),
        // A chat sent to the trash is not a card on the board or a row in the sidebar
        isNull(chats.deletedAt),
        eq(chats.kind, CHAT_KIND_WORKSPACE),
      ]
      if (input.projectId) {
        conditions.push(eq(chats.projectId, input.projectId))
      }
      return filterByProject(viewerOf(ctx), db
        .select()
        .from(chats)
        .where(and(...conditions))
        .orderBy(desc(chats.updatedAt))
        .all(), (chat) => chat.projectId, db)
    }),

  /**
   * List archived workspace chats (Hub kind excluded).
   */
  listArchived: publicProcedure
    .input(z.object({ projectId: z.string().optional() }))
    .query(({ input, ctx }) => {
      const db = getDatabase()
      const conditions = [
        isNotNull(chats.archivedAt),
        eq(chats.kind, CHAT_KIND_WORKSPACE),
        isNull(chats.deletedAt),
      ]
      if (input.projectId) {
        conditions.push(eq(chats.projectId, input.projectId))
      }
      return filterByProject(viewerOf(ctx), db
        .select()
        .from(chats)
        .where(and(...conditions))
        .orderBy(desc(chats.archivedAt))
        .all(), (chat) => chat.projectId, db)
    }),

  /**
   * Get a single chat with all sub-chats
   */
  get: publicProcedure
    // `includeMessages: false` (contract C1): every sub-chat comes back with messages "[]" and the
    // transcript column is never read (use getSubChatMessagesPage / getSubChatMessages).
    .input(z.object({ id: z.string(), includeMessages: z.boolean().optional() }))
    .query(async ({ input }) => {
      const db = getDatabase()
      const chat = db.select().from(chats).where(eq(chats.id, input.id)).get()
      if (!chat) return null

      // Provider/model as the latest run used them (read-time repair of stale rows).
      const chatSubChats = withRunEngines(
        input.id,
        input.includeMessages === false
          ? db.select(subChatColumns.blankTranscript).from(subChats).where(eq(subChats.chatId, input.id)).orderBy(subChats.createdAt).all()
          : await transcripts().rowsOfChat(input.id, "created"),
        db,
      )

      const project = db
        .select()
        .from(projects)
        .where(eq(projects.id, chat.projectId))
        .get()

      return { ...chat, subChats: chatSubChats, project }
    }),

  /**
   * `get` without the transcripts: the chat, its project and each sub-chat's
   * name, mode, engine, `messageRevision` and `messagesBytes`. For everything
   * that needs names, modes or revisions but not messages (a chat's
   * transcripts are megabytes; load one with `getSubChatMessages`).
   */
  getMeta: publicProcedure
    .input(z.object({ chatId: z.string() }))
    .query(({ input }) => {
      const db = getDatabase()
      const chat = db.select().from(chats).where(eq(chats.id, input.chatId)).get()
      if (!chat) return null

      const chatSubChats = withRunEngines(
        input.chatId,
        db
          .select(subChatColumns.meta)
          .from(subChats)
          .where(eq(subChats.chatId, input.chatId))
          .orderBy(subChats.createdAt)
          .all(),
        db,
      )

      const project = db
        .select()
        .from(projects)
        .where(eq(projects.id, chat.projectId))
        .get()

      return { ...chat, subChats: chatSubChats, project }
    }),

  /**
   * Create a new chat with optional git worktree
   */
  create: publicProcedure
    .input(workspaceCreateInputSchema)
    .mutation(async ({ input, ctx }) => {
      // Ids and options only: the first message (text, images) must not reach a log
      // (the server's, or the desktop's main.log on the local runtime). The answer
      // carries the message too, so it is not printed either.
      console.log("[chats.create] called with:", {
        projectId: input.projectId, provider: input.provider, model: input.model, mode: input.mode,
        useWorktree: input.useWorktree, baseBranch: input.baseBranch, parentChatId: input.parentChatId,
        messageParts: input.initialMessageParts?.length ?? (input.initialMessage ? 1 : 0),
      })
      const parentChatId = input.parentChatId ?? resolveMainChatId(input.projectId)
      const response = await createWorkspaceChat({ ...input, parentChatId }, {
        actor: "user",
        engine: "renderer",
        requestingWindowId: ctx.getWindow?.()?.id ?? null,
      })
      return response
    }),

  /**
   * Rename a chat. Hub chat keeps a stable name.
   */
  rename: publicProcedure
    .input(z.object({ id: z.string(), name: z.string().min(1) }))
    .mutation(({ input }) => {
      const db = getDatabase()
      const existing = db.select().from(chats).where(eq(chats.id, input.id)).get()
      if (!existing) throw new Error("Chat not found")
      if (existing.kind === CHAT_KIND_HUB) {
        return existing
      }
      return db
        .update(chats)
        .set({ name: input.name, updatedAt: new Date() })
        .where(eq(chats.id, input.id))
        .returning()
        .get()
    }),

  /**
   * Archive a chat (also kills any terminal processes in the workspace)
   * Optionally deletes the worktree to free disk space
   */
  archive: publicProcedure
    .input(
      z.object({
        id: z.string(),
        deleteWorktree: z.boolean().default(false),
      }),
    )
    .mutation(({ input }) => {
      try {
        return archiveWorkspaceChat(input.id, { deleteWorktree: input.deleteWorktree })
      } catch (error) {
        if (error instanceof ChatNotArchivableError) throw new TRPCError({ code: "NOT_FOUND", message: "Chat not found" })
        throw error
      }
    }),

  /**
   * Restore an archived chat
   */
  restore: publicProcedure
    .input(z.object({ id: z.string() }))
    .mutation(({ input }) => {
      const db = getDatabase()
      const workspace = db
        .select({ id: chats.id, kind: chats.kind })
        .from(chats)
        .where(eq(chats.id, input.id))
        .get()
      if (!workspace || workspace.kind !== CHAT_KIND_WORKSPACE) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Chat not found",
        })
      }
      return db
        .update(chats)
        .set({ archivedAt: null })
        .where(eq(chats.id, input.id))
        .returning()
        .get()
    }),

  /**
   * Archive multiple chats at once (also kills terminal processes in each workspace)
   */
  archiveBatch: publicProcedure
    .input(z.object({ chatIds: z.array(z.string()) }))
    .mutation(({ input }) => {
      const db = getDatabase()
      if (input.chatIds.length === 0) return []
      const requested = db
        .select({ id: chats.id, kind: chats.kind })
        .from(chats)
        .where(inArray(chats.id, input.chatIds))
        .all()
      if (
        requested.length !== new Set(input.chatIds).size ||
        requested.some((chat) => chat.kind !== CHAT_KIND_WORKSPACE)
      ) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "One or more chats were not found",
        })
      }

      // Identify worktree-mode workspaces before archiving (for terminal cleanup)
      const worktreeChats = db
        .select({ id: chats.id, branch: chats.branch })
        .from(chats)
        .where(inArray(chats.id, input.chatIds))
        .all()
        .filter((c) => c.branch != null)

      // Archive immediately (optimistic)
      const result = db
        .update(chats)
        .set({ archivedAt: new Date() })
        .where(inArray(chats.id, input.chatIds))
        .returning()
        .all()

      // Kill terminal processes only for worktree-mode workspaces.
      // Local-mode terminals are shared and should not be killed.

      if (worktreeChats.length > 0) {
        Promise.all(
          worktreeChats.map((c) => terminalManager.killByWorkspaceId(c.id)),
        ).then((killResults) => {
          const totalKilled = killResults.reduce((sum, r) => sum + r.killed, 0)
          if (totalKilled > 0) {
            console.log(
              `[chats.archiveBatch] Killed ${totalKilled} terminal session(s) for ${worktreeChats.length} worktree workspace(s)`,
            )
          }
        }).catch((error) => {
          console.error(`[chats.archiveBatch] Error killing processes:`, error)
        })
      }

      return result
    }),

  /**
   * Delete a chat permanently. Its worktree folder is removed only with `deleteFiles: true`.
   */
  delete: publicProcedure
    .input(
      z.object({
        id: z.string(),
        deleteFiles: z.boolean().default(false),
      }),
    )
    .mutation(async ({ input }) => {
      const db = getDatabase()

      // Get chat before deletion
      const chat = db.select().from(chats).where(eq(chats.id, input.id)).get()
      if (!chat || chat.kind !== CHAT_KIND_WORKSPACE) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Chat not found",
        })
      }

      // Remove the worktree folder only when asked («Также удалить с диска папку worktree»): it can hold
      // uncommitted work, and the delete dialogs keep it by default. has branch = a real worktree, not the project path
      if (input.deleteFiles && chat?.worktreePath && chat?.branch) {
        const project = db
          .select()
          .from(projects)
          .where(eq(projects.id, chat.projectId))
          .get()
        if (project) {
          const result = await removeWorktree(project.path, chat.worktreePath)
          if (!result.success) {
            console.warn(`[Worktree] Cleanup failed: ${result.error}`)
          }
        }
      }

      // Kill terminal processes for worktree-mode workspaces.
      // Local-mode terminals are shared and should not be killed on delete.
      if (chat?.branch) {
        // Before the row goes: the janitor attributes by the chat's worktree.
        stopAgentProcessesOfChat(input.id, "chat-closed", { now: true })
        terminalManager.killByWorkspaceId(input.id).catch((error) => {
          console.error(`[chats.delete] Error killing processes:`, error)
        })
      }

      // Track workspace deleted
      trackWorkspaceDeleted(input.id)

      // Invalidate git cache for this worktree
      if (chat?.worktreePath) {
        gitCache.invalidateStatus(chat.worktreePath)
        gitCache.invalidateParsedDiff(chat.worktreePath)
      }

      const deleted = db.delete(chats).where(eq(chats.id, input.id)).run()
      const lifecycle = {
        deletedChat: deleted.changes > 0,
        deletedSubChats: 0,
        deletedFiles: input.deleteFiles,
      }
      console.log("[chats.delete] Workspace lifecycle result:", lifecycle)
      return lifecycle
    }),

  // ============ Sub-chat procedures ============

  /**
   * Get a single sub-chat
   */
  getSubChat: publicProcedure
    // `includeMessages: false` skips the transcript (use getSubChatMessagesPage).
    .input(z.object({ id: z.string(), includeMessages: z.boolean().optional() }))
    .query(async ({ input, ctx }) => {
      assertLockedAssistantSubChat(ctx.identity, input.id)
      const db = getDatabase()
      // Skipping the transcript means not reading it from the row either.
      const stored = input.includeMessages === false
        ? db
            .select(subChatColumns.blankTranscript)
            .from(subChats)
            .where(eq(subChats.id, input.id))
            .get()
        : await transcripts().row(input.id)

      if (!stored) return null
      const [subChat] = withRunEngines(stored.chatId, [stored], db)

      const chat = db
        .select()
        .from(chats)
        .where(eq(chats.id, subChat.chatId))
        .get()

      const project = chat
        ? db
            .select()
            .from(projects)
            .where(eq(projects.id, chat.projectId))
            .get()
        : null

      return { ...subChat, chat: chat ? { ...chat, project } : null }
    }),

  /**
   * One sub-chat's transcript (the raw JSON array text) and its revision.
   * With `knownRevision` equal to the stored one, `messages` is null and the
   * transcript is not read: a caller that already holds that revision keeps it.
   */
  getSubChatMessages: publicProcedure
    .input(z.object({ subChatId: z.string(), knownRevision: z.number().int().optional() }))
    .query(async ({ input }) => {
      if (input.knownRevision !== undefined) {
        const revision = await transcripts().revision(input.subChatId)
        if (revision === undefined) return null
        if (revision === input.knownRevision) {
          return { subChatId: input.subChatId, revision, messages: null }
        }
      }
      const row = await transcripts().stored(input.subChatId)
      if (!row) return null
      return { subChatId: input.subChatId, revision: row.revision, messages: row.messages || "[]" }
    }),

  /**
   * One page of a sub-chat's transcript, newest first in time order: the
   * `limit` messages ending just before index `before` (default: the end).
   * Lets clients (Gora Mobile) open long chats instantly and fetch older
   * history only when the user scrolls up. `revision` lets the caller detect
   * a rewrite (rewind/edit) between pages and reload from the end.
   */
  getSubChatMessagesPage: publicProcedure
    .input(z.object({
      id: z.string(),
      before: z.number().int().min(0).optional(),
      limit: z.number().int().min(1).max(200).default(40),
      // Contract C1: with `compact`, fill the page newest-first up to `maxBytes` (default 512 KiB) and replace heavy fields.
      // Without `compact`, `maxBytes` still bounds the page (whole messages, at least one).
      compact: z.boolean().optional(),
      maxBytes: z.number().int().min(1024).max(16 * 1024 * 1024).optional(),
    }))
    .query(async ({ input }) => {
      const { id, ...query } = input
      return retryWhenBusy(() => transcripts().page(id, query))
    }),

  /**
   * One part of a transcript in full (contract C1): what a compact page cut
   * out of a tool call. `input`, `output` and `result` are each capped at
   * 256 KiB of text (`truncated` says so). Null when the sub-chat, message or part does not exist.
   *
   * Slice mode (`field`, optionally `offset`/`length`): the text of ONE field of the part (`input`, `output`,
   * `result`), the whole part's JSON (`part`), the message's `metadata` or the whole message's JSON (`message`,
   * `metadata` need no `partIndex`) in slices of up to 1 Mi characters, so a client can read any oversize part
   * a compact page replaced with a `goraTruncated` marker (its `field`/`from` say what it replaced):
   * `{ field, text, offset, length, totalChars, totalBytes, nextOffset|null, revision }`. Offsets count Unicode code
   * points and are valid for the same `revision`.
   */
  getSubChatToolPart: publicProcedure
    .input(z.object({
      id: z.string(),
      messageIndex: z.number().int().min(0),
      partIndex: z.number().int().min(0).optional(),
      field: z.enum(SLICE_FIELDS as unknown as [string, ...string[]]).optional(),
      offset: z.number().int().min(0).optional(),
      length: z.number().int().min(1).max(SLICE_MAX_CHARS).optional(),
    }))
    .query(async ({ input }) => {
      const { id, field, ...rest } = input
      const query = { ...rest, field: field as PartQuery["field"] }
      const slice = query.field !== undefined || query.offset !== undefined || query.length !== undefined
      if (!slice && query.partIndex === undefined) {
        if (!(await transcripts().head(id))) return null
        throw new TRPCError({ code: "BAD_REQUEST", message: "partIndex is required" })
      }
      return retryWhenBusy(() => transcripts().part(id, query))
    }),

  /**
   * The full text of a tool output the transcript only keeps in part (`truncated: true` on the part): it was
   * written to <data>/tool-output/<subChatId>/<toolCallId>.txt when the turn was saved
   * (src/main/lib/tool-output-cap.ts). `field` picks `output` (default) or `result` when both were kept apart.
   * Null when there is no file (the output was never cut, or the file is gone). Capped at 8 MiB of text.
   */
  getToolOutput: publicProcedure
    .input(z.object({
      subChatId: z.string(),
      toolCallId: z.string(),
      field: z.enum(["output", "result"]).optional(),
    }))
    .query(({ input, ctx }) => {
      assertLockedAssistantSubChat(ctx.identity, input.subChatId)
      // Read at most 8 MiB from the file: a spilled output can be far bigger and the heap is shared.
      const found = readToolOutputBounded(input.subChatId, input.toolCallId, input.field ?? "output", 8 * 1024 * 1024)
      return found ? { text: found.text, truncated: found.truncated, bytes: found.bytes } : null
    }),

  /**
   * Create a new sub-chat
   */
  createSubChat: publicProcedure
    .input(
      z.object({
        chatId: z.string(),
        name: z.string().optional(),
        mode: z.enum(["plan", "agent"]).default("agent"),
        model: z.string().optional(),
        provider: z.string().refine(isChatProviderId, "Invalid chat provider").transform(value => value as ChatProviderId).optional(),
        initialMessageParts: z
          .array(
            z.union([
              z.object({ type: z.literal("text"), text: z.string() }),
              z.object({
                type: z.literal("file-content"),
                filePath: z.string(),
                content: z.string(),
              }),
            ]),
          )
          .optional(),
      }),
    )
    .mutation(async ({ input }) => {
      // Seed an initial user message when provided (mirrors chats.create), so the
      // sub-chat auto-runs the agent on open.
      let messages = "[]"
      if (input.initialMessageParts && input.initialMessageParts.length > 0) {
        messages = JSON.stringify([
          {
            id: `msg-${Date.now()}`,
            role: "user",
            parts: input.initialMessageParts,
            ...(input.model || input.provider
              ? { metadata: { ...(input.model ? { model: input.model } : {}), ...(input.provider ? { provider: input.provider } : {}) } }
              : {}),
          },
        ])
      }
      return transcripts().create({
        chatId: input.chatId,
        name: input.name,
        mode: input.mode,
        provider: input.provider ?? null,
        model: input.model ?? null,
        messages,
      })
    }),

  /**
   * Fork a sub-chat from a specific message, preserving SDK session context.
   * Creates a new sub-chat with messages up to the target message,
   * copies the .jsonl session file, and marks it for forkSession resume.
   */
  forkSubChat: publicProcedure
    .input(
      z.object({
        subChatId: z.string(),
        messageId: z.string(),
        messageIndex: z.number().int().nonnegative().optional(),
        name: z.string().optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const db = getDatabase()

      // 1. Get the source sub-chat
      const sourceSubChat = await transcripts().row(input.subChatId)
      if (!sourceSubChat) throw new Error("Source sub-chat not found")

      // 2. Parse messages and find the cutoff point
      const allMessages = JSON.parse(sourceSubChat.messages || "[]")
      let cutoffIndex = allMessages.findIndex(
        (m: any) => m.id === input.messageId,
      )
      // Fallback: AI SDK generates its own message IDs on the client which differ
      // from the server-generated UUIDs stored in the DB. Use the message index
      // (passed from the client) as a fallback when the ID doesn't match.
      if (cutoffIndex === -1 && input.messageIndex !== undefined && input.messageIndex < allMessages.length) {
        cutoffIndex = input.messageIndex
      }
      if (cutoffIndex === -1) throw new Error("Message not found")

      // 3. Slice messages up to and including the target
      const messagesToFork = allMessages.slice(0, cutoffIndex + 1)

      // 4. Find sdkMessageUuid of last assistant message (for resumeSessionAt)
      const lastAssistant = [...messagesToFork]
        .reverse()
        .find(isEngineAnswer)
      const forkAtSdkUuid = lastAssistant?.metadata?.sdkMessageUuid || null

      // 5. Generate new IDs for all messages + set shouldForkResume on last assistant
      const forkedMessages = messagesToFork.map((msg: any, i: number) => ({
        ...msg,
        id: `fork-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 7)}`,
        metadata: {
          ...msg.metadata,
          shouldResume: undefined,
          // Only Claude forks a session (shouldForkResume below). Another engine's id would make the fork write into
          // the source chat's own session: without it the fork starts a fresh one and is given the history.
          ...(msg.metadata?.sessionId && !isClaudeAnswer(msg) && { sessionId: undefined }),
          ...(msg === lastAssistant &&
            forkAtSdkUuid && {
              shouldForkResume: true,
            }),
        },
      }))

      // 6. Generate fork name: [N] originalName
      let forkName = input.name
      if (!forkName) {
        // Strip existing [N] prefix from source name to get base name
        const sourceName = sourceSubChat.name || "Chat"
        const baseName = sourceName.replace(/^\[\d+\]\s*/, "")

        // Find highest [N] among all sibling sub-chats
        const siblings = db
          .select({ name: subChats.name })
          .from(subChats)
          .where(eq(subChats.chatId, sourceSubChat.chatId))
          .all()

        let maxN = 0
        for (const s of siblings) {
          const match = s.name?.match(/^\[(\d+)\]/)
          if (match) {
            maxN = Math.max(maxN, parseInt(match[1], 10))
          }
        }

        forkName = `[${maxN + 1}] ${baseName}`
      }

      // 7. Insert new sub-chat with sessionId from original (needed for resume)
      const newSubChat = await transcripts().create({
        chatId: sourceSubChat.chatId,
        name: forkName,
        mode: sourceSubChat.mode,
        messages: JSON.stringify(forkedMessages),
        sessionId: sourceSubChat.sessionId,
      })

      // 8. Copy .jsonl session files to the new isolated config dir
      if (sourceSubChat.sessionId) {
        try {
          const userDataPath = getRuntime().host.paths.userData
          const sourceDir = path.join(
            userDataPath,
            "claude-sessions",
            input.subChatId,
            "projects",
          )
          const targetDir = path.join(
            userDataPath,
            "claude-sessions",
            newSubChat.id,
            "projects",
          )

          const sourceDirExists = await fs
            .stat(sourceDir)
            .then(() => true)
            .catch(() => false)

          if (sourceDirExists) {
            await fs.cp(sourceDir, targetDir, { recursive: true })
          }
        } catch (err) {
          console.warn("[forkSubChat] Failed to copy session files:", err)
          // Clear shouldForkResume since there's no .jsonl to fork from
          for (const m of forkedMessages) {
            if (m.metadata?.shouldForkResume) {
              delete m.metadata.shouldForkResume
            }
          }
          await transcripts().replaceCas({
            subChatId: newSubChat.id,
            expectedRevision: newSubChat.messageRevision,
            messages: forkedMessages,
          })
        }
      }

      console.log("[forkSubChat] Created", { id: newSubChat.id, name: forkName, messages: forkedMessages.length })

      return {
        subChat: newSubChat,
        messageCount: forkedMessages.length,
        forkAtSdkUuid,
      }
    }),

  /**
   * Update sub-chat messages
   */
  updateSubChatMessages: publicProcedure
    .input(
      z.object({
        id: z.string(),
        messages: z.string(),
        expectedRevision: z.number().int().nonnegative(),
      }),
    )
    .mutation(async ({ input }) => {
      const db = getDatabase()
      let messages: unknown
      try {
        messages = JSON.parse(input.messages)
      } catch {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Sub-chat messages must be valid JSON",
        })
      }
      if (!Array.isArray(messages)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Sub-chat messages must be a JSON array",
        })
      }
      try {
        await transcripts().replaceCas({
          subChatId: input.id,
          expectedRevision: input.expectedRevision,
          messages,
        })
      } catch (error) {
        if (error instanceof SubChatMessageRevisionConflictError) {
          throw new TRPCError({
            code: "CONFLICT",
            message: error.message,
            cause: error,
          })
        }
        throw error
      }
      // Without the transcript the caller just wrote: sending it back would cost the whole row again.
      return db
        .select(subChatColumns.blankTranscript)
        .from(subChats)
        .where(eq(subChats.id, input.id))
        .get()
    }),

  /**
   * Rollback to a specific message by sdkMessageUuid
   * Handles both git state rollback and message truncation
   * Git rollback is done first - if it fails, the whole operation aborts
   */
  rollbackToMessage: publicProcedure
    .input(
      z.object({
        subChatId: z.string(),
        sdkMessageUuid: z.string(),
      }),
    )
    .mutation(async ({ input }): Promise<
      | { success: false; error: string }
      | { success: true; messages: any[]; filesKept?: true }
    > => {
      const db = getDatabase()

      // 1. Get the sub-chat and its messages
      const subChat = await transcripts().row(input.subChatId)
      if (!subChat) {
        return { success: false, error: "Sub-chat not found" }
      }

      // 2. Parse messages and find the target message by sdkMessageUuid
      const messages = JSON.parse(subChat.messages || "[]")
      const targetIndex = messages.findIndex(
        (m: any) => m.metadata?.sdkMessageUuid === input.sdkMessageUuid,
      )

      if (targetIndex === -1) {
        return { success: false, error: "Message not found" }
      }

      // 3. Get the parent chat for worktreePath
      const chat = db
        .select()
        .from(chats)
        .where(eq(chats.id, subChat.chatId))
        .get()

      // 4. Truncate messages to include up to and including the target message
      let truncatedMessages = messages.slice(0, targetIndex + 1)

      // 4.5. Clear any old shouldResume flags, then set on the target message
      truncatedMessages = truncatedMessages.map((m: any, i: number) => {
        const { shouldResume, ...restMeta } = m.metadata || {}
        return {
          ...m,
          metadata: {
            ...restMeta,
            ...(i === truncatedMessages.length - 1 && { shouldResume: true }),
          },
        }
      })

      // 5. Commit the truncated transcript with a revision CAS *before*
      // touching git: a concurrent writer aborts the rollback while the
      // worktree is still untouched.
      let truncatedRevision: number
      try {
        truncatedRevision = (await transcripts().replaceCas({
          subChatId: input.subChatId,
          expectedRevision: subChat.messageRevision,
          messages: truncatedMessages,
        })).revision
      } catch (error) {
        if (error instanceof SubChatMessageRevisionConflictError) {
          return {
            success: false,
            error: "Conversation changed while rollback was running; retry.",
          }
        }
        throw error
      }

      // 6. Roll back git state. On failure restore the original transcript so
      // messages and worktree cannot diverge.
      let filesKept = false
      if (chat?.worktreePath) {
        const res = await applyRollbackStash(chat.worktreePath, input.sdkMessageUuid)
        // A missing checkpoint also fails: we can't safely rollback without
        // reverting the git state to match the message history.
        const gitError = !res.success
          ? `Git rollback failed: ${res.error}`
          : !res.checkpointFound
            ? "Checkpoint not found - cannot rollback git state"
            : null
        if (gitError) {
          try {
            await transcripts().replaceCas({
              subChatId: input.subChatId,
              expectedRevision: truncatedRevision,
              messages,
            })
          } catch (restoreError) {
            console.error(
              "[chats.rollbackToMessage] failed to restore transcript after git rollback failure:",
              restoreError,
            )
          }
          return { success: false, error: gitError }
        }
        filesKept = "filesKept" in res
      }

      return {
        success: true,
        messages: truncatedMessages,
        // The folder is shared with other chats: only the conversation went back.
        ...(filesKept ? { filesKept: true as const } : {}),
      }
    }),

  // ============ History: delete, keep out of the context, start over ============

  /** Delete messages (or their whole turns). Refused while a turn runs; undoable for a few seconds. */
  deleteMessages: publicProcedure
    .input(z.object({ subChatId: z.string(), messageIds: z.array(z.string()).min(1).max(500), scope: z.enum(["message", "pair"]) }))
    .mutation(({ input }) => runChatHistory(() => deleteChatMessages(input))),

  /** Take messages out of the agent's context (they stay visible) or put them back. */
  setMessagesInContext: publicProcedure
    .input(z.object({ subChatId: z.string(), messageIds: z.array(z.string()).min(1).max(500), inContext: z.boolean() }))
    .mutation(({ input }) => runChatHistory(() => setChatMessagesInContext(input))),

  /** «Очистить чат»: start over (history stays, the agent forgets it) or delete the whole history. */
  clearHistory: publicProcedure
    .input(z.object({ subChatId: z.string(), mode: z.enum(["restart", "delete"]) }))
    .mutation(({ input }) => runChatHistory(() => clearChatHistory(input))),

  /** Take back the last delete or restart while its window is open. */
  undoHistoryChange: publicProcedure
    .input(z.object({ token: z.string().min(1).max(100) }))
    .mutation(({ input }) => runChatHistory(() => undoChatHistoryChange(input))),

  /**
   * Update sub-chat session ID (for Claude resume).
   * This and the two procedures below return the row without its transcript:
   * a rename or a mode switch must not send megabytes back.
   */
  updateSubChatSession: publicProcedure
    .input(z.object({ id: z.string(), sessionId: z.string().nullable() }))
    .mutation(({ input }) => {
      const db = getDatabase()
      return db
        .update(subChats)
        .set({ sessionId: input.sessionId })
        .where(eq(subChats.id, input.id))
        .returning(subChatColumns.withoutTranscript)
        .get()
    }),

  /**
   * Update sub-chat mode
   */
  updateSubChatMode: publicProcedure
    .input(z.object({ id: z.string(), mode: z.enum(["plan", "agent"]) }))
    .mutation(({ input }) => {
      const db = getDatabase()
      return db
        .update(subChats)
        .set({ mode: input.mode })
        .where(eq(subChats.id, input.id))
        .returning(subChatColumns.withoutTranscript)
        .get()
    }),

  /**
   * Rename a sub-chat
   */
  renameSubChat: publicProcedure
    .input(z.object({ id: z.string(), name: z.string().min(1) }))
    .mutation(({ input }) => {
      const db = getDatabase()
      return db
        .update(subChats)
        .set({ name: input.name })
        .where(eq(subChats.id, input.id))
        .returning(subChatColumns.withoutTranscript)
        .get()
    }),

  /**
   * Delete a sub-chat
   */
  deleteSubChat: publicProcedure
    .input(
      z.object({
        id: z.string(),
        deleteFiles: z.boolean().default(false),
      }),
    )
    .mutation(async ({ input }) => {
      const deleted = await transcripts().remove(input.id)
      // What its Kimi/Codex session was told (hub-acp-turn-state) goes with it.
      if (deleted) {
        try { clearAcpTurnState(input.id) } catch (error) { console.warn("[chats.deleteSubChat] ACP turn state:", error) }
      }
      return {
        deletedSubChat: deleted,
        deletedFiles: input.deleteFiles,
      }
    }),

  /**
   * Get git diff for a chat's worktree
   */
  getDiff: publicProcedure
    .input(z.object({ chatId: z.string() }))
    .query(async ({ input }) => {
      const db = getDatabase()
      const chat = db
        .select()
        .from(chats)
        .where(eq(chats.id, input.chatId))
        .get()

      if (!chat?.worktreePath) {
        return { diff: null, error: "No worktree path" }
      }

      const result = await getWorktreeDiff(
        chat.worktreePath,
        chat.baseBranch ?? undefined,
      )

      if (!result.success) {
        return { diff: null, error: result.error }
      }

      return { diff: result.diff || "" }
    }),

  /**
   * Get parsed diff with prefetched file contents
   * This endpoint does all diff parsing on the server side to avoid blocking UI
   * Uses GitCache for instant responses when diff hasn't changed
   */
  getParsedDiff: publicProcedure
    // statsOnly: just the files and their counts (no diff text, no contents) — the header's numbers while the changes
    // panel is closed. A copy full of generated files once made this answer 67 MB on every chat open.
    .input(z.object({ chatId: z.string(), statsOnly: z.boolean().optional() }))
    .query(async ({ ctx, input }) => {
      const db = getDatabase()
      const chat = db
        .select()
        .from(chats)
        .where(eq(chats.id, input.chatId))
        .get()

      if (!chat?.worktreePath) {
        return {
          files: [],
          totalAdditions: 0,
          totalDeletions: 0,
          fileContents: {},
          error: "No worktree path",
        }
      }

      // 1. Get raw diff (only uncommitted changes - don't show branch diff after commit)
      const result = await getWorktreeDiff(
        chat.worktreePath,
        chat.baseBranch ?? undefined,
        { onlyUncommitted: true },
      )

      if (!result.success) {
        return {
          files: [],
          totalAdditions: 0,
          totalDeletions: 0,
          fileContents: {},
          error: result.error,
        }
      }

      // 2. Check cache using diff hash
      const diffHash = computeContentHash(result.diff || "")
      type ParsedDiffResponse = {
        files: ReturnType<typeof splitUnifiedDiffByFile>
        totalAdditions: number
        totalDeletions: number
        fileContents: Record<string, string>
      }
      // A restricted device gets the diff of every file but the prefetched
      // contents only of files its role may read (no `.env`, keys, `.git`, …).
      const worktreePath = chat.worktreePath
      const scope = deviceScopeOf(ctx)
      const permissions = ctx.devicePermissions
      const forCaller = (response: ParsedDiffResponse): ParsedDiffResponse => {
        if (!scope || !permissions) return response
        const pathOf = new Map(response.files.map((f) => [f.key, f.newPath !== "/dev/null" ? f.newPath : f.oldPath]))
        const fileContents = Object.fromEntries(
          Object.entries(response.fileContents).filter(([key]) => {
            const filePath = pathOf.get(key)
            return Boolean(filePath) && filePath !== "/dev/null" && isPathInScope(path.join(worktreePath, filePath!), scope, permissions)
          }),
        )
        return { ...response, fileContents }
      }
      const answer = (response: ParsedDiffResponse): ParsedDiffResponse => {
        const scoped = forCaller(response)
        return input.statsOnly ? { ...scoped, files: scoped.files.map((f) => ({ ...f, diffText: "" })), fileContents: {} } : scoped
      }
      const cached = gitCache.getParsedDiff<ParsedDiffResponse>(chat.worktreePath, diffHash)
      if (cached) {
        return answer(cached)
      }

      // 3. Parse diff into files; one file's diff above 256 KB, or past 4 MB in all, travels as counts only
      const files = splitUnifiedDiffByFile(result.diff || "")
      const MAX_FILE_DIFF = 256 * 1024
      let diffBudget = 4 * 1024 * 1024
      for (const f of files) {
        const size = f.diffText.length
        if (size > MAX_FILE_DIFF || size > diffBudget) {
          f.diffText = ""
          f.tooLarge = true
        } else {
          diffBudget -= size
        }
      }

      // 4. Calculate totals
      const totalAdditions = files.reduce((sum, f) => sum + f.additions, 0)
      const totalDeletions = files.reduce((sum, f) => sum + f.deletions, 0)

      // 5. Prefetch file contents (first 20 files, non-deleted, non-binary)
      const MAX_PREFETCH = 20
      const MAX_FILE_SIZE = 512 * 1024 // 512 KB
      const MAX_PREFETCH_TOTAL = 3 * 1024 * 1024 // 3 MB of contents in all

      const filesToFetch = files
        .filter((f) => !f.isBinary && !f.isDeletedFile && !f.tooLarge)
        .slice(0, MAX_PREFETCH)
        .map((f) => ({
          key: f.key,
          filePath: f.newPath !== "/dev/null" ? f.newPath : f.oldPath,
        }))
        .filter((f) => f.filePath && f.filePath !== "/dev/null")

      const fileContents: Record<string, string> = {}

      // Read files in parallel
      await Promise.all(
        filesToFetch.map(async ({ key, filePath }) => {
          try {
            const fullPath = path.join(chat.worktreePath!, filePath)

            // Check file size first
            const stats = await fs.stat(fullPath)
            if (stats.size > MAX_FILE_SIZE) {
              return // Skip large files
            }

            const content = await fs.readFile(fullPath, "utf-8")

            // Quick binary check (NUL bytes in first 8KB)
            const checkLength = Math.min(content.length, 8192)
            for (let i = 0; i < checkLength; i++) {
              if (content.charCodeAt(i) === 0) {
                return // Skip binary files
              }
            }

            fileContents[key] = content
          } catch {
            // File might not exist or be unreadable - skip
          }
        }),
      )

      // Keep the contents within the total, in the files' own order
      let contentBudget = MAX_PREFETCH_TOTAL
      for (const { key } of filesToFetch) {
        const content = fileContents[key]
        if (content === undefined) continue
        if (content.length > contentBudget) delete fileContents[key]
        else contentBudget -= content.length
      }

      const response: ParsedDiffResponse = {
        files,
        totalAdditions,
        totalDeletions,
        fileContents,
      }

      // 6. Store in cache
      gitCache.setParsedDiff(chat.worktreePath, diffHash, response)
      return answer(response)
    }),

  /**
   * Generate a commit message using AI based on the diff
   * @param chatId - The chat ID to get worktree path from
   * @param filePaths - Optional list of file paths to generate message for (if not provided, uses all changed files)
   */
  generateCommitMessage: publicProcedure
    .input(z.object({
      chatId: z.string(),
      filePaths: z.array(z.string()).optional(),
    }))
    .mutation(async ({ input }) => {
      const db = getDatabase()
      const chat = db
        .select()
        .from(chats)
        .where(eq(chats.id, input.chatId))
        .get()

      if (!chat?.worktreePath) {
        throw new Error("No worktree path")
      }

      // Get the diff to understand what changed
      const result = await getWorktreeDiff(
        chat.worktreePath,
        chat.baseBranch ?? undefined,
      )

      if (!result.success || !result.diff) {
        throw new Error("Failed to get diff")
      }

      // Parse diff to get file list
      let files = splitUnifiedDiffByFile(result.diff)

      // Filter to only selected files if filePaths provided
      if (input.filePaths && input.filePaths.length > 0) {
        const selectedPaths = new Set(input.filePaths)
        files = files.filter((f) => {
          const filePath = f.newPath !== "/dev/null" ? f.newPath : f.oldPath
          // Match by exact path or by path suffix (handle different path formats)
          return selectedPaths.has(filePath) ||
            [...selectedPaths].some(sp => filePath.endsWith(sp) || sp.endsWith(filePath))
        })
        console.log(`[generateCommitMessage] Filtered ${files.length} files from ${input.filePaths.length} selected paths`)
      }

      if (files.length === 0) {
        throw new Error("No changes to commit")
      }

      // Build filtered diff text for API (only selected files)
      const filteredDiff = files.map(f => f.diffText).join('\n')
      const additions = files.reduce((sum, f) => sum + f.additions, 0)
      const deletions = files.reduce((sum, f) => sum + f.deletions, 0)

      // Keep source diffs local: use Ollama when available, then a heuristic.
      console.log("[generateCommitMessage] Trying local Ollama...")
      const ollamaMessage = await generateCommitMessageWithOllama(
        filteredDiff,
        files.length,
        additions,
        deletions,
      )
      if (ollamaMessage) {
        console.log("[generateCommitMessage] Generated via Ollama:", ollamaMessage)
        return { message: ollamaMessage }
      }
      console.log("[generateCommitMessage] Ollama unavailable, using heuristic fallback")

      // Fallback: Generate commit message with conventional commits style
      const fileNames = files.map((f) => {
        const filePath = f.newPath !== "/dev/null" ? f.newPath : f.oldPath
        // Note: Git diff paths always use forward slashes
        return path.posix.basename(filePath) || filePath
      })

      // Detect commit type from file changes
      const hasNewFiles = files.some((f) => f.oldPath === "/dev/null")
      const hasDeletedFiles = files.some((f) => f.newPath === "/dev/null")
      const hasOnlyDeletions = files.every((f) => f.additions === 0 && f.deletions > 0)

      // Detect type from file paths
      const allPaths = files.map((f) => f.newPath !== "/dev/null" ? f.newPath : f.oldPath)
      const hasTestFiles = allPaths.some((p) => p.includes("test") || p.includes("spec"))
      const hasDocFiles = allPaths.some((p) => p.endsWith(".md") || p.includes("doc"))
      const hasConfigFiles = allPaths.some((p) =>
        p.includes("config") ||
        p.endsWith(".json") ||
        p.endsWith(".yaml") ||
        p.endsWith(".yml") ||
        p.endsWith(".toml")
      )

      // Determine commit type prefix
      let prefix = "chore"
      if (hasNewFiles && !hasDeletedFiles) {
        prefix = "feat"
      } else if (hasOnlyDeletions) {
        prefix = "chore"
      } else if (hasTestFiles && !hasDocFiles && !hasConfigFiles) {
        prefix = "test"
      } else if (hasDocFiles && !hasTestFiles && !hasConfigFiles) {
        prefix = "docs"
      } else if (allPaths.some((p) => p.includes("fix") || p.includes("bug"))) {
        prefix = "fix"
      } else if (files.length > 0 && files.every((f) => f.additions > 0 || f.deletions > 0)) {
        // Default to fix for modifications (most common case)
        prefix = "fix"
      }

      const uniqueFileNames = [...new Set(fileNames)]
      let message: string

      if (uniqueFileNames.length === 1) {
        message = `${prefix}: update ${uniqueFileNames[0]}`
      } else if (uniqueFileNames.length <= 3) {
        message = `${prefix}: update ${uniqueFileNames.join(", ")}`
      } else {
        message = `${prefix}: update ${uniqueFileNames.length} files`
      }

      console.log("[generateCommitMessage] Generated fallback message:", message)
      return { message }
    }),

  /**
   * Generate a name for a sub-chat with a local Ollama model when one is
   * running, otherwise a truncated first message.
   */
  generateSubChatName: publicProcedure
    .input(z.object({
      userMessage: z.string(),
    }))
    .mutation(async ({ input }) => {
      try {
        console.log("[generateSubChatName] Trying local Ollama...")
        const ollamaName = await generateChatNameWithOllama(
          plainMentionText(input.userMessage, (slug) => findAgentRow(slug)?.name),
        )
        if (ollamaName) {
          console.log("[generateSubChatName] Generated via Ollama:", ollamaName)
          return { name: ollamaName }
        }
        return { name: getFallbackName(input.userMessage) }
      } catch (error) {
        console.error("[generateSubChatName] Error:", error)
        return { name: getFallbackName(input.userMessage) }
      }
    }),

  // ============ PR-related procedures ============

  /**
   * Get PR context for message generation (branch info, uncommitted changes, etc.)
   */
  getPrContext: publicProcedure
    .input(z.object({ chatId: z.string() }))
    .query(async ({ input }) => {
      const db = getDatabase()
      const chat = db
        .select()
        .from(chats)
        .where(eq(chats.id, input.chatId))
        .get()

      if (!chat?.worktreePath) {
        return null
      }

      try {
        const git = simpleGit(chat.worktreePath)
        const status = await git.status()

        // Check if upstream exists
        let hasUpstream = false
        try {
          const tracking = await git.raw([
            "rev-parse",
            "--abbrev-ref",
            "@{upstream}",
          ])
          hasUpstream = !!tracking.trim()
        } catch {
          hasUpstream = false
        }

        return {
          branch: chat.branch || status.current || "unknown",
          baseBranch: chat.baseBranch || "main",
          uncommittedCount: status.files.length,
          hasUpstream,
        }
      } catch (error) {
        console.error("[getPrContext] Error:", error)
        return null
      }
    }),

  /**
   * Update PR info after Claude creates a PR
   */
  updatePrInfo: publicProcedure
    .input(
      z.object({
        chatId: z.string(),
        prUrl: z.string(),
        prNumber: z.number(),
      }),
    )
    .mutation(async ({ input }) => {
      const db = getDatabase()
      const result = db
        .update(chats)
        .set({
          prUrl: input.prUrl,
          prNumber: input.prNumber,
        })
        .where(eq(chats.id, input.chatId))
        .returning()
        .get()

      // Track PR created
      trackPRCreated({
        workspaceId: input.chatId,
        prNumber: input.prNumber,
      })

      return result
    }),

  /**
   * Get PR status from GitHub (via gh CLI)
   */
  getPrStatus: publicProcedure
    .input(z.object({ chatId: z.string() }))
    .query(async ({ input }) => {
      const db = getDatabase()
      const chat = db
        .select()
        .from(chats)
        .where(eq(chats.id, input.chatId))
        .get()

      if (!chat?.worktreePath) {
        return null
      }

      return await fetchGitHubPRStatus(chat.worktreePath)
    }),

  /**
   * Merge PR via gh CLI
   * First checks if PR is mergeable, returns helpful error if conflicts exist
   */
  mergePr: publicProcedure
    .input(
      z.object({
        chatId: z.string(),
        method: z.enum(["merge", "squash", "rebase"]).default("squash"),
      }),
    )
    .mutation(async ({ input }) => {
      const db = getDatabase()
      const chat = db
        .select()
        .from(chats)
        .where(eq(chats.id, input.chatId))
        .get()

      if (!chat?.worktreePath || !chat?.prNumber) {
        throw new Error("No PR to merge")
      }

      // Check PR mergeability before attempting merge
      const prStatus = await fetchGitHubPRStatus(chat.worktreePath)
      if (prStatus?.pr?.mergeable === "CONFLICTING") {
        throw new Error(
          "MERGE_CONFLICT: This PR has merge conflicts with the base branch. " +
          "Please sync your branch with the latest changes from main to resolve conflicts."
        )
      }

      try {
        await execWithShellEnv(
          "gh",
          [
            "pr",
            "merge",
            String(chat.prNumber),
            `--${input.method}`,
            "--delete-branch",
          ],
          { cwd: chat.worktreePath },
        )
        return { success: true }
      } catch (error) {
        console.error("[mergePr] Error:", error)
        const errorMsg = error instanceof Error ? error.message : "Failed to merge PR"

        // Check for conflict-related error messages from gh CLI
        if (
          errorMsg.includes("not mergeable") ||
          errorMsg.includes("merge conflict") ||
          errorMsg.includes("cannot be cleanly created") ||
          errorMsg.includes("CONFLICTING")
        ) {
          throw new Error(
            "MERGE_CONFLICT: This PR has merge conflicts with the base branch. " +
            "Please sync your branch with the latest changes from main to resolve conflicts."
          )
        }

        throw new Error(errorMsg)
      }
    }),

  /**
   * Get file change stats for workspaces
   * Aggregates the Edit/Write tool calls of the specified sub-chats per chat.
   * Supports two modes:
   * - openSubChatIds: query specific sub-chats (used by main sidebar)
   * - chatIds: query all sub-chats for given chats (used by archive popover)
   * Polled every few seconds: a transcript is read and parsed only when its
   * message revision changed (chat-file-stats.ts), never on a repeated call.
   */
  getFileStats: publicProcedure
    .input(z.object({
      openSubChatIds: z.array(z.string()).optional(),
      chatIds: z.array(z.string()).optional(),
    }))
    .query(async ({ input }) => {
    const archiveMode = Boolean(input.chatIds && input.chatIds.length > 0)
    // Early return if nothing to check
    if (!archiveMode && (!input.openSubChatIds || input.openSubChatIds.length === 0)) {
      return []
    }

    const heads = await transcripts().heads(
      archiveMode ? subChatIdsOfChats(getSqlite(), input.chatIds!) : input.openSubChatIds!,
    )
    const statsBySubChat = await transcripts().derive(fileStatsCache, heads)

    // Aggregate stats per workspace (chatId)
    const statsMap = new Map<
      string,
      { additions: number; deletions: number; fileCount: number }
    >()
    for (const head of heads) {
      const stats = statsBySubChat.get(head.id)
      // Archive mode lists only chats that edited files at all.
      if (!stats || (archiveMode && !stats.hasEdits)) continue
      const existing = statsMap.get(head.chatId) || {
        additions: 0,
        deletions: 0,
        fileCount: 0,
      }
      existing.additions += stats.additions
      existing.deletions += stats.deletions
      existing.fileCount += stats.fileCount
      statsMap.set(head.chatId, existing)
    }

    // Convert to array for easier consumption
    return Array.from(statsMap.entries()).map(([chatId, stats]) => ({
      chatId,
      ...stats,
    }))
  }),

  /**
   * Get sub-chats with pending plan approvals
   * Uses mode field as source of truth: mode="plan" + completed ExitPlanMode = pending approval
   * Logic must match active-chat.tsx hasUnapprovedPlan
   * REQUIRES openSubChatIds to avoid loading all sub-chats (performance optimization)
   * Polled every few seconds: see pendingPlanApprovalsOfSubChats.
   */
  getPendingPlanApprovals: publicProcedure
    .input(z.object({ openSubChatIds: z.array(z.string()) }))
    // Only the newest turn counts, minus plans the owner marked resolved
    // (an approved/answered plan deep in history must not keep the chat
    // "needs input" forever). Agent-mode sub-chats are never read.
    .query(({ input }) => pendingPlanApprovalsOfSubChats(input.openSubChatIds)),

  /**
   * Get worktree status for archive dialog
   * Returns whether workspace has a worktree and uncommitted changes count
   */
  getWorktreeStatus: publicProcedure
    .input(z.object({ chatId: z.string() }))
    .query(async ({ input }) => {
      const db = getDatabase()
      const chat = db
        .select()
        .from(chats)
        .where(eq(chats.id, input.chatId))
        .get()

      // No worktree if no branch (local mode)
      if (!chat?.worktreePath || !chat?.branch) {
        return { hasWorktree: false, uncommittedCount: 0 }
      }

      try {
        const git = simpleGit(chat.worktreePath)
        const status = await git.status()

        return {
          hasWorktree: true,
          uncommittedCount: status.files.length,
        }
      } catch (error) {
        // Worktree path doesn't exist or git error
        console.warn("[getWorktreeStatus] Error checking worktree:", error)
        return { hasWorktree: false, uncommittedCount: 0 }
      }
    }),

  /**
   * Export a chat conversation to various formats.
   * Supports exporting entire workspace or a single sub-chat.
   * Useful for sharing, backup, or importing into other tools.
   */
  exportChat: splitProcedure
    .input(
      z.object({
        chatId: z.string(),
        subChatId: z.string().optional(), // If provided, export only this sub-chat
        format: z.enum(["json", "markdown", "text"]).default("markdown"),
      }),
    )
    .query(async ({ input }) => {
      const db = getDatabase()
      const chat = db
        .select()
        .from(chats)
        .where(eq(chats.id, input.chatId))
        .get()

      if (!chat) {
        throw new Error("Chat not found")
      }

      const project = db
        .select()
        .from(projects)
        .where(eq(projects.id, chat.projectId))
        .get()

      // Query sub-chats: either a specific one or all for the chat
      let chatSubChats
      if (input.subChatId) {
        // Export single sub-chat
        // Ensure sub-chat belongs to this chat
        const singleSubChat = await transcripts().rowInChat(input.subChatId, input.chatId)

        if (!singleSubChat) {
          throw new Error("Sub-chat not found")
        }
        chatSubChats = [singleSubChat]
      } else {
        // Export all sub-chats
        chatSubChats = await transcripts().rowsOfChat(input.chatId, "created")
      }

      // parse messages from sub-chats
      const allMessages: Array<{
        subChatId: string
        subChatName: string | null
        messages: Array<{
          id: string
          role: string
          parts: Array<{ type: string; text?: string; [key: string]: any }>
          metadata?: any
        }>
      }> = []

      for (const subChat of chatSubChats) {
        try {
          const messages = JSON.parse(subChat.messages || "[]")
          allMessages.push({
            subChatId: subChat.id,
            subChatName: subChat.name,
            messages,
          })
        } catch {
          // skip invalid json
        }
      }

      // Sanitize filename - remove characters that are invalid on Windows/macOS/Linux
      const sanitizeFilename = (name: string): string => {
        return name
          .replace(/[<>:"/\\|?*\x00-\x1F]/g, "_") // Invalid chars
          .replace(/\s+/g, "_") // Replace spaces with underscores
          .replace(/_+/g, "_") // Collapse multiple underscores
          .replace(/^_|_$/g, "") // Trim underscores from ends
          .slice(0, 100) // Limit length
          || "chat" // Fallback if empty
      }

      // Use sub-chat name if exporting single sub-chat, otherwise use chat name
      const exportName = input.subChatId && chatSubChats[0]?.name
        ? `${chat.name || "chat"}-${chatSubChats[0].name}`
        : (chat.name || "chat")
      const safeFilename = sanitizeFilename(exportName)

      if (input.format === "json") {
        return {
          format: "json" as const,
          content: JSON.stringify(
            {
              exportedAt: new Date().toISOString(),
              chat: {
                id: chat.id,
                name: chat.name,
                createdAt: chat.createdAt,
                branch: chat.branch,
                baseBranch: chat.baseBranch,
                prUrl: chat.prUrl,
              },
              project: project
                ? {
                    id: project.id,
                    name: project.name,
                    path: project.path,
                  }
                : null,
              conversations: allMessages,
            },
            null,
            2,
          ),
          filename: `${safeFilename}-${chat.id.slice(0, 8)}.json`,
        }
      }

      if (input.format === "text") {
        // plain text format
        let text = `# ${chat.name || "Untitled Chat"}\n`
        text += `exported: ${new Date().toISOString()}\n`
        if (project) {
          text += `project: ${project.name}\n`
        }
        text += `\n---\n\n`

        for (const subChatData of allMessages) {
          if (subChatData.subChatName) {
            text += `## ${subChatData.subChatName}\n\n`
          }

          for (const msg of subChatData.messages) {
            const role = msg.role === "user" ? "You" : "Assistant"
            text += `${role}:\n`

            for (const part of msg.parts || []) {
              if (part.type === "text" && part.text) {
                text += `${part.text}\n`
              } else if (part.type?.startsWith("tool-") && part.toolName) {
                text += `[used ${part.toolName} tool]\n`
              }
            }
            text += "\n"
          }
        }

        return {
          format: "text" as const,
          content: text,
          filename: `${safeFilename}-${chat.id.slice(0, 8)}.txt`,
        }
      }

      // markdown format (default)
      let markdown = `# ${chat.name || "Untitled Chat"}\n\n`
      markdown += `**Exported:** ${new Date().toISOString()}\n\n`
      if (project) {
        markdown += `**Project:** ${project.name}\n\n`
      }
      if (chat.branch) {
        markdown += `**Branch:** \`${chat.branch}\`\n\n`
      }
      if (chat.prUrl) {
        markdown += `**PR:** [${chat.prUrl}](${chat.prUrl})\n\n`
      }
      markdown += `---\n\n`

      for (const subChatData of allMessages) {
        if (subChatData.subChatName) {
          markdown += `## ${subChatData.subChatName}\n\n`
        }

        for (const msg of subChatData.messages) {
          const role = msg.role === "user" ? "**You**" : "**Assistant**"
          markdown += `### ${role}\n\n`

          for (const part of msg.parts || []) {
            if (part.type === "text" && part.text) {
              markdown += `${part.text}\n\n`
            } else if (part.type?.startsWith("tool-") && part.toolName) {
              const toolName = part.toolName
              if (toolName === "Bash" && part.input?.command) {
                markdown += `\`\`\`bash\n${part.input.command}\n\`\`\`\n\n`
              } else if (
                (toolName === "Edit" || toolName === "Write") &&
                part.input?.file_path
              ) {
                markdown += `> Modified: \`${part.input.file_path}\`\n\n`
              } else if (toolName === "Read" && part.input?.file_path) {
                markdown += `> Read: \`${part.input.file_path}\`\n\n`
              } else {
                markdown += `> *Used ${toolName} tool*\n\n`
              }
            }
          }
        }
      }

      return {
        format: "markdown" as const,
        content: markdown,
        filename: `${safeFilename}-${chat.id.slice(0, 8)}.md`,
      }
    }),

  /**
   * Get basic stats for a chat (message count, tool usage, etc.)
   * Supports both full chat stats and individual sub-chat stats.
   * Useful for showing chat summary in sidebar or export dialogs.
   */
  getChatStats: publicProcedure
    .input(z.object({
      chatId: z.string(),
      subChatId: z.string().optional(), // If provided, return stats for only this sub-chat
    }))
    .query(async ({ input }) => {
      let chatSubChats
      if (input.subChatId) {
        // Get stats for a single sub-chat
        const singleSubChat = await transcripts().rowInChat(input.subChatId, input.chatId)

        chatSubChats = singleSubChat ? [singleSubChat] : []
      } else {
        // Get stats for all sub-chats
        chatSubChats = await transcripts().rowsOfChat(input.chatId)
      }

      let messageCount = 0
      let userMessageCount = 0
      let assistantMessageCount = 0
      let toolCalls = 0
      const toolUsage: Record<string, number> = {}
      let totalInputTokens = 0
      let totalOutputTokens = 0

      // A moved transcript is counted by gora-core (transcripts/moved), not parsed here.
      const counted = await movedChatStats(chatSubChats.map((subChat) => subChat.id))
      if (counted) {
        messageCount = counted.stats.messageCount
        userMessageCount = counted.stats.userMessageCount
        assistantMessageCount = counted.stats.assistantMessageCount
        toolCalls = counted.stats.toolCalls
        for (const [name, calls] of counted.stats.toolUsage) toolUsage[name] = calls
        totalInputTokens = counted.stats.totalInputTokens
        totalOutputTokens = counted.stats.totalOutputTokens
      }

      for (const subChat of chatSubChats) {
        if (counted?.moved.has(subChat.id)) continue
        try {
          const messages = JSON.parse(subChat.messages || "[]") as Array<{
            role: string
            parts?: Array<{ type: string; toolName?: string }>
            metadata?: { usage?: { inputTokens?: number; outputTokens?: number } }
          }>

          for (const msg of messages) {
            messageCount++
            if (msg.role === "user") {
              userMessageCount++
            } else if (msg.role === "assistant") {
              assistantMessageCount++

              // count tool calls
              for (const part of msg.parts || []) {
                if (part.type?.startsWith("tool-") && part.toolName) {
                  toolCalls++
                  toolUsage[part.toolName] = (toolUsage[part.toolName] || 0) + 1
                }
              }

              // aggregate token usage
              if (msg.metadata?.usage) {
                totalInputTokens += msg.metadata.usage.inputTokens || 0
                totalOutputTokens += msg.metadata.usage.outputTokens || 0
              }
            }
          }
        } catch {
          // skip invalid json
        }
      }

      return {
        messageCount,
        userMessageCount,
        assistantMessageCount,
        toolCalls,
        toolUsage,
        totalInputTokens,
        totalOutputTokens,
        subChatCount: chatSubChats.length,
      }
    }),
})
