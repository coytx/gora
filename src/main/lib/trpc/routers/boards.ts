import { TRPCError } from "@trpc/server"
import { z } from "zod"
import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm"
import { router, publicProcedure } from "../index"
import {
  boards,
  boardColumns,
  boardMembers,
  boardSyncConflicts,
  boardSyncOutbox,
  boardTasks,
  boardSubtasks,
} from "../../db/schema"
import { getDatabase } from "../../db"
import type { BoardRemoteCredentialStore } from "../../boards/remote-credentials"
import { parseBoardShareUrl } from "../../boards/remote-share"
import {
  getBoardRemoteCredentialStoreFromRuntime,
  notifyBoardChangedThroughRuntime,
  syncBoardNowThroughRuntime,
} from "../../boards/remote-sync-runtime-bridge"
import { SafeStorageUnavailableError } from "../../safe-storage"
import type { BoardChangeReason } from "../../../../shared/board-sync-events"
import type { RemoteBoardSyncRunResult } from "../../boards/remote-sync"
import { tm } from "../../i18n"

const idSchema = z.string().min(1)
export type SubtaskRow = { id: string; taskId: string; title: string; done: number; position: number }
const memberInputSchema = z.object({
  memberKey: z.string().trim().min(1),
  displayName: z.string().trim().min(1),
  role: z.string().trim().min(1).optional(),
})
type BoardDatabase = {
  select: (...args: any[]) => any
  insert: (...args: any[]) => any
  update: (...args: any[]) => any
  delete: (...args: any[]) => any
  transaction: <T>(callback: (tx: BoardDatabase) => T) => T
}

function getProductionBoardDatabase(): BoardDatabase {
  return getDatabase()
}

function getProductionBoardCredentialStore(): BoardRemoteCredentialStore {
  return getBoardRemoteCredentialStoreFromRuntime()
}

function badRequest(message: string): never {
  throw new TRPCError({ code: "BAD_REQUEST", message })
}

function notFound(message: string): never {
  throw new TRPCError({ code: "NOT_FOUND", message })
}

const colorSchema = z
  .string()
  .refine((value) => /^#[0-9a-fA-F]{6}$/.test(value), () => ({ message: tm("srvConnection.boards.colorFormat") }))
  .transform((value) => value.toLowerCase())

/** Ordered, de-duplicated id list for reorder procedures. */
const orderedIdsSchema = z
  .array(idSchema)
  .refine((ids) => ids.length >= 1, () => ({ message: tm("srvConnection.boards.sortEmpty") }))
  .refine((ids) => ids.length <= 500, () => ({ message: tm("srvConnection.boards.sortTooMany") }))
  .refine((ids) => new Set(ids).size === ids.length, () => ({ message: tm("srvConnection.boards.sortDuplicates") }))

export function createBoardsRouter(options?: {
  getDatabase?: () => BoardDatabase
  getCredentialStore?: () => BoardRemoteCredentialStore
  getSyncCoordinator?: () => {
    syncNow: (boardId: string) => Promise<RemoteBoardSyncRunResult>
  }
  notifyBoardChanged?: (
    boardId: string,
    reason: BoardChangeReason,
    options?: { wakeSync?: boolean; syncStatus?: string },
  ) => void
}) {
  const database = options?.getDatabase ?? getProductionBoardDatabase
  const credentialStore = options?.getCredentialStore
    ?? (options?.getDatabase ? undefined : getProductionBoardCredentialStore)
  const syncCoordinator = options?.getSyncCoordinator
    ?? (options?.getDatabase ? undefined : (() => ({
      syncNow: syncBoardNowThroughRuntime,
    })))
  const notifyBoardChanged = options?.notifyBoardChanged
    ?? (options?.getDatabase ? (() => undefined) : notifyBoardChangedThroughRuntime)

  function publish(
    boardId: string,
    reason: BoardChangeReason,
    wakeSync = false,
  ): void {
    notifyBoardChanged(boardId, reason, { wakeSync })
  }

  function requireSyncCoordinator() {
    const coordinator = syncCoordinator?.()
    if (!coordinator) {
      throw new TRPCError({
        code: "INTERNAL_SERVER_ERROR",
        message: "Board sync coordinator is unavailable",
      })
    }
    return coordinator
  }

  function requireCredentialStore(): BoardRemoteCredentialStore {
    const store = credentialStore?.()
    if (!store) {
      throw new TRPCError({
        code: "INTERNAL_SERVER_ERROR",
        message: "Board credential store is unavailable",
      })
    }
    return store
  }

  function requireActiveMembers(
    db: BoardDatabase,
    boardId: string,
    assigneeId: string | null | undefined,
    participantIds: string[],
  ) {
    const memberIds = [...new Set([
      ...(assigneeId ? [assigneeId] : []),
      ...participantIds,
    ])]
    if (memberIds.length === 0) return

    const activeMembers = db
      .select({ id: boardMembers.id })
      .from(boardMembers)
      .where(
        and(
          eq(boardMembers.boardId, boardId),
          eq(boardMembers.archived, 0),
          inArray(boardMembers.id, memberIds),
        ),
      )
      .all()
    if (activeMembers.length !== memberIds.length) {
      badRequest("Assignees and participants must be active members of this board")
    }
  }

  function localColumnForRemoteId(
    db: BoardDatabase,
    boardId: string,
    remoteId: string,
  ) {
    return db.select().from(boardColumns).where(and(
      eq(boardColumns.boardId, boardId),
      eq(boardColumns.remoteId, remoteId),
    )).get() ?? db.select().from(boardColumns).where(and(
      eq(boardColumns.boardId, boardId),
      eq(boardColumns.id, remoteId),
    )).get()
  }

  function localMemberIdForRemoteId(
    db: BoardDatabase,
    boardId: string,
    remoteId: string,
  ): string | null {
    const member = db.select({ id: boardMembers.id }).from(boardMembers).where(and(
      eq(boardMembers.boardId, boardId),
      eq(boardMembers.memberKey, remoteId),
    )).get() ?? db.select({ id: boardMembers.id }).from(boardMembers).where(and(
      eq(boardMembers.boardId, boardId),
      eq(boardMembers.id, remoteId),
    )).get()
    return member?.id ?? null
  }

  function enqueueRemoteMutation(
    db: BoardDatabase,
    boardId: string,
    entityType: "board" | "column" | "task",
    entityId: string,
    operation: "create" | "update" | "delete",
    baseRevision: number,
    payload: unknown,
  ) {
    if (operation === "update") {
      // Coalesce repeated edits: when the entity's newest queued item is a
      // pending create/update, replace its payload (a full entity snapshot)
      // instead of queueing another request. Its base revision is what the
      // server still holds; a delivery already in flight is detected by the
      // outbox processor and rebased instead of dropped.
      const latest = db.select().from(boardSyncOutbox).where(and(
        eq(boardSyncOutbox.boardId, boardId),
        eq(boardSyncOutbox.entityType, entityType),
        eq(boardSyncOutbox.entityId, entityId),
      )).orderBy(
        desc(boardSyncOutbox.enqueueOrder),
        desc(boardSyncOutbox.createdAt),
        desc(boardSyncOutbox.id),
      ).get()
      if (
        latest
        && latest.status === "pending"
        && (latest.operation === "update" || latest.operation === "create")
      ) {
        db.update(boardSyncOutbox)
          .set({ payload: JSON.stringify(payload) })
          .where(eq(boardSyncOutbox.id, latest.id))
          .run()
        return
      }
    }
    db.insert(boardSyncOutbox)
      .values({
        boardId,
        entityType,
        entityId,
        operation,
        baseRevision,
        payload: JSON.stringify(payload),
        taskId: entityType === "task" ? entityId : undefined,
        columnId: entityType === "column" ? entityId : undefined,
      })
      .run()
  }

  return router({
  list: publicProcedure.query(() => {
    const db = database()
    return db
      .select()
      .from(boards)
      .where(isNull(boards.deletedAt))
      .orderBy(asc(boards.position))
      .all()
  }),

  /**
   * Per-board counters for the board list: open tasks, overdue ones and those
   * due today. `todayStart`/`todayEnd` come from the caller, because the
   * server runs in UTC and "today" is the owner's local day.
   */
  summary: publicProcedure
    .input(z.object({ todayStart: z.number(), todayEnd: z.number() }))
    .query(({ input }) => {
      const db = database()
      const rows = db.select({
        boardId: boardTasks.boardId,
        dueDate: boardTasks.dueDate,
        completed: boardTasks.completed,
      }).from(boardTasks)
        .innerJoin(boardColumns, eq(boardTasks.columnId, boardColumns.id))
        .where(and(isNull(boardTasks.deletedAt), isNull(boardColumns.deletedAt)))
        .all() as Array<{ boardId: string; dueDate: Date | null; completed: number }>
      const byBoard: Record<string, { open: number; done: number; overdue: number; dueToday: number }> = {}
      for (const row of rows) {
        const counts = byBoard[row.boardId] ??= { open: 0, done: 0, overdue: 0, dueToday: 0 }
        if (row.completed) {
          counts.done += 1
          continue
        }
        counts.open += 1
        const due = row.dueDate?.getTime()
        if (due === undefined) continue
        if (due < input.todayStart) counts.overdue += 1
        else if (due <= input.todayEnd) counts.dueToday += 1
      }
      return byBoard
    }),

  get: publicProcedure
    .input(z.object({ id: z.string() }))
    .query(({ input }) => {
      const db = database()
      return db
        .select()
        .from(boards)
        .where(and(eq(boards.id, input.id), isNull(boards.deletedAt)))
        .get()
    }),

  remoteConnect: publicProcedure
    .input(z.object({
      boardId: idSchema.optional(),
      shareUrl: z.string().min(1),
      bearerToken: z.string().trim().min(1).optional(),
    }))
    .mutation(async ({ input }) => {
      let parsed: ReturnType<typeof parseBoardShareUrl>
      try {
        parsed = parseBoardShareUrl(input.shareUrl)
      } catch (error) {
        badRequest(error instanceof Error ? error.message : "Invalid board share URL")
      }

      const db = database()
      const board = db.transaction((tx) => {
        const existing = input.boardId
          ? tx.select().from(boards).where(eq(boards.id, input.boardId)).get()
          : undefined
        if (input.boardId && (!existing || existing.deletedAt)) badRequest("Board not found")
        if (existing?.kind === "remote" && existing.remoteBoardId !== parsed.boardId) {
          badRequest("A remote board cannot be connected to a different board ID")
        }

        const metadata = {
          kind: "remote",
          remoteOrigin: parsed.origin,
          remoteBoardId: parsed.boardId,
          syncStatus: "configured",
          dirty: 0,
          updatedAt: new Date(),
        }
        return existing
          ? tx.update(boards).set(metadata).where(eq(boards.id, existing.id)).returning().get()
          : tx.insert(boards).values({
            ...metadata,
            title: `Remote board ${parsed.boardId}`,
          }).returning().get()
      })

      const warnings: string[] = []
      if (input.bearerToken || parsed.accessToken) {
        try {
          const store = requireCredentialStore()
          // Read-modify-write runs atomically inside the store's write queue.
          await store.update(board.id, (existingCredential) => ({
            ...(input.bearerToken || existingCredential?.bearerToken
              ? { bearerToken: input.bearerToken ?? existingCredential?.bearerToken }
              : {}),
            ...(parsed.accessToken ? { accessToken: parsed.accessToken } : {}),
          }))
        } catch (error) {
          if (!(error instanceof SafeStorageUnavailableError)) throw error
          warnings.push("Secure credential storage is unavailable; credentials were not saved.")
        }
      }

      publish(board.id, "remote-connected", true)
      return { board, warnings }
    }),

  remoteDisconnect: publicProcedure
    .input(z.object({
      boardId: idSchema,
      /** Required to discard unsynced local changes still in the outbox. */
      force: z.boolean().optional(),
    }))
    .mutation(async ({ input }) => {
      let droppedOutboxItems = 0
      const board = database().transaction((tx) => {
        const existing = tx.select().from(boards).where(eq(boards.id, input.boardId)).get()
        if (!existing || existing.deletedAt) badRequest("Board not found")
        if (existing.kind !== "remote") return existing
        droppedOutboxItems = tx.select({ id: boardSyncOutbox.id })
          .from(boardSyncOutbox)
          .where(eq(boardSyncOutbox.boardId, existing.id))
          .all()
          .length
        if (droppedOutboxItems > 0 && !input.force) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: `${droppedOutboxItems} unsynced change${droppedOutboxItems === 1 ? "" : "s"} would be discarded. Confirm to disconnect anyway.`,
          })
        }
        tx.delete(boardSyncOutbox).where(eq(boardSyncOutbox.boardId, existing.id)).run()
        return tx.update(boards).set({
          kind: "local",
          remoteOrigin: null,
          remoteBoardId: null,
          syncStatus: "local",
          dirty: 0,
          updatedAt: new Date(),
        }).where(eq(boards.id, existing.id)).returning().get()
      })

      const warnings: string[] = []
      try {
        await requireCredentialStore().clear(board.id)
      } catch (error) {
        if (!(error instanceof SafeStorageUnavailableError)) throw error
        warnings.push("Secure credential storage is unavailable; previously saved credentials could not be cleared.")
      }
      publish(board.id, "remote-disconnected")
      return { board, warnings, droppedOutboxItems }
    }),

  remoteSyncPull: publicProcedure
    .input(z.object({ boardId: idSchema }))
    .mutation(async ({ input }) => {
      const db = database()
      const board = db.select().from(boards).where(eq(boards.id, input.boardId)).get()
      if (!board || board.deletedAt || board.kind !== "remote" || !board.remoteOrigin || !board.remoteBoardId) {
        badRequest("Remote board not found")
      }
      return (await requireSyncCoordinator().syncNow(input.boardId)).pull
    }),

  remoteSyncPush: publicProcedure
    .input(z.object({ boardId: idSchema }))
    .mutation(async ({ input }) => {
      const board = database().select().from(boards).where(eq(boards.id, input.boardId)).get()
      if (!board || board.deletedAt || board.kind !== "remote") badRequest("Remote board not found")
      return (await requireSyncCoordinator().syncNow(input.boardId)).push
    }),

  remoteSyncNow: publicProcedure
    .input(z.object({ boardId: idSchema }))
    .mutation(async ({ input }) => {
      const board = database().select().from(boards).where(eq(boards.id, input.boardId)).get()
      if (!board || board.deletedAt || board.kind !== "remote") badRequest("Remote board not found")
      return requireSyncCoordinator().syncNow(input.boardId)
    }),

  remoteSyncStatus: publicProcedure
    .input(z.object({ boardId: idSchema }))
    .query(({ input }) => {
      const db = database()
      const board = db.select().from(boards).where(eq(boards.id, input.boardId)).get()
      if (!board || board.deletedAt || board.kind !== "remote") badRequest("Remote board not found")
      const outbox = db.select({
        status: boardSyncOutbox.status,
        lastError: boardSyncOutbox.lastError,
        nextAttemptAt: boardSyncOutbox.nextAttemptAt,
      }).from(boardSyncOutbox)
        .where(eq(boardSyncOutbox.boardId, board.id))
        .orderBy(
          asc(boardSyncOutbox.enqueueOrder),
          asc(boardSyncOutbox.createdAt),
          asc(boardSyncOutbox.id),
        )
        .all() as Array<{
          status: string
          lastError: string | null
          nextAttemptAt: Date | null
        }>
      const errorItem = outbox.find((item) => item.lastError)
      return {
        syncStatus: board.syncStatus,
        lastSyncedAt: board.lastSyncedAt,
        pending: outbox.filter((item) => item.status === "pending").length,
        blocked: outbox.filter((item) => item.status === "blocked").length,
        conflicts: outbox.filter((item) => item.status === "conflict").length,
        lastError: errorItem?.lastError ?? null,
        nextAttemptAt: errorItem?.nextAttemptAt ?? null,
      }
    }),

  remoteConflictsList: publicProcedure
    .input(z.object({ boardId: idSchema }))
    .query(({ input }) => database().select().from(boardSyncConflicts).where(and(
      eq(boardSyncConflicts.boardId, input.boardId),
      isNull(boardSyncConflicts.resolvedAt),
    )).orderBy(asc(boardSyncConflicts.detectedAt)).all()),

  remoteResolveConflict: publicProcedure
    .input(z.object({
      conflictId: idSchema,
      choice: z.enum(["keep-local", "accept-remote"]),
    }))
    .mutation(({ input }) => {
      const db = database()
      const result = db.transaction((tx) => {
        const conflict = tx.select().from(boardSyncConflicts).where(eq(boardSyncConflicts.id, input.conflictId)).get()
        if (!conflict || conflict.resolvedAt) badRequest("Conflict not found")
        if (!["task", "column"].includes(conflict.entityType)) {
          badRequest("This remote conflict cannot be resolved by the /boards/v1 protocol")
        }
        let server: Record<string, unknown>
        try {
          server = JSON.parse(conflict.serverVersion) as Record<string, unknown>
        } catch {
          badRequest("Stored remote conflict is invalid")
        }
        if (!Number.isInteger(server.revision)) badRequest("Stored remote conflict has no revision")
        const table = conflict.entityType === "task" ? boardTasks : boardColumns
        const local = tx.select().from(table).where(eq(table.id, conflict.entityId)).get()
        if (!local) badRequest("Local entity for conflict no longer exists")
        if (
          typeof server.id !== "string"
          || server.id !== (local.remoteId ?? local.id)
        ) {
          badRequest("Stored remote conflict has a mismatched entity ID")
        }
        tx.delete(boardSyncOutbox).where(and(
          eq(boardSyncOutbox.boardId, conflict.boardId),
          eq(boardSyncOutbox.entityType, conflict.entityType),
          eq(boardSyncOutbox.entityId, conflict.entityId),
        )).run()
        if (input.choice === "keep-local") {
          const operation = local.deletedAt ? "delete" : "update"
          const localVersion = { ...local, revision: server.revision, remoteUpdatedAt: server.updatedAt }
          tx.update(table).set({
            revision: server.revision,
            remoteUpdatedAt: new Date(String(server.updatedAt)),
            dirty: 1,
            ...(conflict.entityType === "task" ? { conflict: 0 } : {}),
          }).where(eq(table.id, conflict.entityId)).run()
          enqueueRemoteMutation(tx, conflict.boardId, conflict.entityType, conflict.entityId, operation, server.revision as number, localVersion)
        } else if (conflict.entityType === "task") {
          const task = server
          const column = typeof task.columnId === "string"
            ? localColumnForRemoteId(tx, conflict.boardId, task.columnId)
            : undefined
          if (!column || column.deletedAt) {
            badRequest("Stored remote conflict references an unknown column")
          }
          const participantIds = Array.isArray(task.participantIds)
            ? task.participantIds.filter((id): id is string => typeof id === "string") : []
          const localParticipantIds = participantIds.map((memberId) => {
            const localMemberId = localMemberIdForRemoteId(
              tx,
              conflict.boardId,
              memberId,
            )
            if (!localMemberId) {
              badRequest("Stored remote conflict references an unknown member")
            }
            return localMemberId
          })
          const localAssigneeId = task.assigneeId === null
            ? null
            : typeof task.assigneeId === "string"
              ? localMemberIdForRemoteId(tx, conflict.boardId, task.assigneeId)
              : null
          if (task.assigneeId !== null && !localAssigneeId) {
            badRequest("Stored remote conflict references an unknown member")
          }
          tx.update(boardTasks).set({
            remoteId: String(task.id),
            columnId: column.id, title: String(task.title), description: String(task.description),
            position: Number(task.position), completed: task.completed ? 1 : 0,
            dueDate: task.dueAt ? new Date(String(task.dueAt)) : null,
            assigneeId: localAssigneeId,
            participantIds: JSON.stringify([...new Set(localParticipantIds)]),
            revision: server.revision as number, remoteUpdatedAt: new Date(String(server.updatedAt)),
            deletedAt: task.deletedAt ? new Date(String(task.deletedAt)) : null, dirty: 0, conflict: 0,
          }).where(eq(boardTasks.id, conflict.entityId)).run()
        } else {
          tx.update(boardColumns).set({
            remoteId: String(server.id),
            title: String(server.title), position: Number(server.position),
            revision: server.revision as number, remoteUpdatedAt: new Date(String(server.updatedAt)),
            deletedAt: server.deletedAt ? new Date(String(server.deletedAt)) : null, dirty: 0,
          }).where(eq(boardColumns.id, conflict.entityId)).run()
        }
        tx.update(boardSyncConflicts).set({ resolvedAt: new Date() }).where(eq(boardSyncConflicts.id, conflict.id)).run()
        const remaining = tx.select({ id: boardSyncConflicts.id }).from(boardSyncConflicts).where(and(
          eq(boardSyncConflicts.boardId, conflict.boardId), isNull(boardSyncConflicts.resolvedAt),
        )).get()
        tx.update(boards).set({ syncStatus: remaining ? "conflict" : "synced" })
          .where(eq(boards.id, conflict.boardId)).run()
        return { resolved: true, choice: input.choice }
      })
      const conflict = db.select({ boardId: boardSyncConflicts.boardId })
        .from(boardSyncConflicts)
        .where(eq(boardSyncConflicts.id, input.conflictId))
        .get()
      if (conflict) publish(conflict.boardId, "conflict-resolved", input.choice === "keep-local")
      return result
    }),

  create: publicProcedure
    .input(
      z.object({
        title: z.string().min(1),
        description: z.string().optional(),
      }),
    )
    .mutation(({ input }) => {
      const db = database()
      const board = db
        .insert(boards)
        .values({
          title: input.title,
          description: input.description,
          kind: "local",
          syncStatus: "local",
        })
        .returning()
        .get()
      publish(board.id, "local-mutation")
      return board
    }),

  update: publicProcedure
    .input(
      z.object({
        id: z.string(),
        title: z.string().optional(),
        description: z.string().nullable().optional(),
        position: z.number().optional(),
        color: colorSchema.nullable().optional(),
      }),
    )
    .mutation(({ input }) => {
      const db = database()
      const { id, ...rest } = input
      if (rest.title !== undefined && !rest.title.trim()) badRequest(tm("srvConnection.boards.titleEmpty"))
      const updated = db.transaction((tx) => {
        const board = tx.select().from(boards).where(eq(boards.id, id)).get()
        if (!board || board.deletedAt) return undefined
        if (
          board.kind === "remote"
          && (rest.title !== undefined || rest.description !== undefined)
        ) {
          badRequest("Remote board details are managed by the CRM")
        }
        if (board.kind === "remote") {
          // Position and color are local presentation metadata: no revision bump, no outbox.
          return tx.update(boards).set({
            ...(rest.position !== undefined ? { position: rest.position } : {}),
            ...(rest.color !== undefined ? { color: rest.color } : {}),
            updatedAt: new Date(),
          }).where(eq(boards.id, id)).returning().get()
        }
        const baseRevision = board.revision
        const patch: Record<string, unknown> = {
          updatedAt: new Date(),
          revision: baseRevision + 1,
        }
        if (rest.title !== undefined) patch.title = rest.title
        if (rest.description !== undefined) patch.description = rest.description
        if (rest.position !== undefined) patch.position = rest.position
        if (rest.color !== undefined) patch.color = rest.color
        const updated = tx
          .update(boards)
          .set(patch)
          .where(eq(boards.id, id))
          .returning()
          .get()
        return updated
      })
      if (updated) publish(id, "local-mutation")
      return updated
    }),

  delete: publicProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ input }) => {
      const db = database()
      let changed = false
      let remote = false
      const result = db.transaction((tx) => {
        const board = tx.select().from(boards).where(eq(boards.id, input.id)).get()
        if (!board || board.deletedAt) return { success: true }
        changed = true
        remote = board.kind === "remote"
        if (remote) {
          // Remote boards drop their local mirror and credentials; the UI defers this call for undo.
          tx.delete(boards).where(eq(boards.id, input.id)).run()
        } else {
          // Local boards are soft-deleted so `restore` can undo the deletion.
          tx.update(boards).set({ deletedAt: new Date(), updatedAt: new Date() })
            .where(eq(boards.id, input.id)).run()
        }
        return { success: true }
      })
      if (remote) {
        try {
          const store = credentialStore?.()
          if (store) await store.clear(input.id)
        } catch (error) {
          if (!(error instanceof SafeStorageUnavailableError)) throw error
        }
      }
      if (changed) publish(input.id, "local-mutation")
      return result
    }),

  restore: publicProcedure
    .input(z.object({ id: idSchema }))
    .mutation(({ input }) => {
      const db = database()
      const board = db.select().from(boards).where(eq(boards.id, input.id)).get()
      if (!board) notFound(tm("srvConnection.boards.notFound"))
      if (board.kind === "remote") badRequest(tm("srvConnection.boards.remoteRestore"))
      if (!board.deletedAt) return board
      const restored = db.update(boards).set({ deletedAt: null, updatedAt: new Date() })
        .where(eq(boards.id, input.id)).returning().get()
      publish(input.id, "local-mutation")
      return restored
    }),

  archive: publicProcedure
    .input(z.object({ id: idSchema, archived: z.boolean() }))
    .mutation(({ input }) => {
      const db = database()
      const board = db.select().from(boards).where(eq(boards.id, input.id)).get()
      if (!board || board.deletedAt) notFound(tm("srvConnection.boards.notFound"))
      // Archive is local view state for every board kind: nothing is queued for a remote CRM.
      const updated = db.update(boards).set({
        archivedAt: input.archived ? (board.archivedAt ?? new Date()) : null,
        updatedAt: new Date(),
      }).where(eq(boards.id, input.id)).returning().get()
      publish(input.id, "local-mutation")
      return updated
    }),

  reorder: publicProcedure
    .input(z.object({ ids: orderedIdsSchema }))
    .mutation(({ input }) => {
      const db = database()
      const changed = db.transaction((tx) => {
        const rows = tx.select().from(boards).where(inArray(boards.id, input.ids)).all() as Array<typeof boards.$inferSelect>
        const byId = new Map(rows.filter((row) => !row.deletedAt).map((row) => [row.id, row]))
        if (byId.size !== input.ids.length) notFound(tm("srvConnection.boards.someNotFound"))
        const changed: string[] = []
        input.ids.forEach((id, position) => {
          if (byId.get(id)!.position === position) return
          // Board order is local presentation metadata for both kinds (see `update`).
          tx.update(boards).set({ position, updatedAt: new Date() }).where(eq(boards.id, id)).run()
          changed.push(id)
        })
        return changed
      })
      for (const id of changed) publish(id, "local-mutation")
      return { success: true, changed: changed.length }
    }),

  columnsList: publicProcedure
    .input(z.object({ boardId: z.string() }))
    .query(({ input }) => {
      const db = database()
      return db
        .select()
        .from(boardColumns)
        .where(
          and(
            eq(boardColumns.boardId, input.boardId),
            isNull(boardColumns.deletedAt),
          ),
        )
        .orderBy(asc(boardColumns.position))
        .all()
    }),

  columnsCreate: publicProcedure
    .input(
      z.object({
        boardId: z.string(),
        title: z.string().min(1),
        position: z.number().optional(),
      }),
    )
    .mutation(({ input }) => {
      const db = database()
      let remote = false
      const column = db.transaction((tx) => {
        const board = tx.select().from(boards).where(eq(boards.id, input.boardId)).get()
        if (!board || board.deletedAt) badRequest("Board not found")
        remote = board.kind === "remote"
        const inserted = tx
          .insert(boardColumns)
          .values({
            boardId: input.boardId,
            title: input.title,
            position: input.position,
            dirty: board.kind === "remote" ? 1 : 0,
          })
          .returning()
          .get()
        const column = board.kind === "remote"
          ? tx.update(boardColumns).set({ remoteId: inserted.id })
            .where(eq(boardColumns.id, inserted.id)).returning().get()
          : inserted
        if (board.kind === "remote") {
          enqueueRemoteMutation(tx, board.id, "column", column.id, "create", 0, column)
        }
        return column
      })
      publish(input.boardId, "local-mutation", remote)
      return column
    }),

  columnsUpdate: publicProcedure
    .input(
      z.object({
        id: z.string(),
        title: z.string().optional(),
        position: z.number().optional(),
      }),
    )
    .mutation(({ input }) => {
      const db = database()
      const { id, ...rest } = input
      let boardId: string | undefined
      let remote = false
      const updated = db.transaction((tx) => {
        const column = tx.select().from(boardColumns).where(eq(boardColumns.id, id)).get()
        if (!column || column.deletedAt) return undefined
        const board = tx.select().from(boards).where(eq(boards.id, column.boardId)).get()
        if (!board || board.deletedAt) return undefined
        boardId = board.id
        remote = board.kind === "remote"
        const patch: Record<string, unknown> = {
          updatedAt: new Date(),
          revision: column.revision + 1,
        }
        if (board.kind === "remote") patch.dirty = 1
        if (rest.title !== undefined) patch.title = rest.title
        if (rest.position !== undefined) patch.position = rest.position
        const updated = tx.update(boardColumns).set(patch).where(eq(boardColumns.id, id)).returning().get()
        if (board.kind === "remote") {
          enqueueRemoteMutation(tx, board.id, "column", id, "update", column.revision, updated)
        }
        return updated
      })
      if (boardId && updated) publish(boardId, "local-mutation", remote)
      return updated
    }),

  columnsDelete: publicProcedure
    .input(z.object({ id: z.string() }))
    .mutation(({ input }) => {
      const db = database()
      let boardId: string | undefined
      let changed = false
      let remote = false
      const result = db.transaction((tx) => {
        const column = tx.select().from(boardColumns).where(eq(boardColumns.id, input.id)).get()
        if (!column || column.deletedAt) return { success: true }
        boardId = column.boardId
        changed = true
        const activeTask = tx
          .select({ id: boardTasks.id })
          .from(boardTasks)
          .where(and(eq(boardTasks.columnId, column.id), isNull(boardTasks.deletedAt)))
          .get()
        if (activeTask) badRequest("Cannot delete a column that contains active tasks")
        const board = tx.select().from(boards).where(eq(boards.id, column.boardId)).get()
        remote = board?.kind === "remote"
        if (board?.kind === "remote") {
          const updated = tx.update(boardColumns).set({
            deletedAt: new Date(), dirty: 1, revision: column.revision + 1, updatedAt: new Date(),
          }).where(eq(boardColumns.id, column.id)).returning().get()
          enqueueRemoteMutation(tx, board.id, "column", column.id, "delete", column.revision, updated)
        } else {
          tx.update(boardColumns).set({ deletedAt: new Date(), updatedAt: new Date() })
            .where(eq(boardColumns.id, column.id)).run()
        }
        return { success: true }
      })
      if (changed && boardId) publish(boardId, "local-mutation", remote)
      return result
    }),

  columnsRestore: publicProcedure
    .input(z.object({ id: idSchema }))
    .mutation(({ input }) => {
      const db = database()
      const column = db.select().from(boardColumns).where(eq(boardColumns.id, input.id)).get()
      if (!column) notFound(tm("srvConnection.boards.columnNotFound"))
      const board = db.select().from(boards).where(eq(boards.id, column.boardId)).get()
      if (!board || board.deletedAt) notFound(tm("srvConnection.boards.notFound"))
      if (board.kind === "remote") badRequest(tm("srvConnection.boards.remoteColumnRestore"))
      if (!column.deletedAt) return column
      const restored = db.update(boardColumns).set({ deletedAt: null, updatedAt: new Date() })
        .where(eq(boardColumns.id, input.id)).returning().get()
      publish(board.id, "local-mutation")
      return restored
    }),

  columnsReorder: publicProcedure
    .input(z.object({ boardId: idSchema, ids: orderedIdsSchema }))
    .mutation(({ input }) => {
      const db = database()
      let remote = false
      const changed = db.transaction((tx) => {
        const board = tx.select().from(boards).where(eq(boards.id, input.boardId)).get()
        if (!board || board.deletedAt) notFound(tm("srvConnection.boards.notFound"))
        remote = board.kind === "remote"
        const rows = tx.select().from(boardColumns).where(and(
          eq(boardColumns.boardId, board.id),
          isNull(boardColumns.deletedAt),
        )).all() as Array<typeof boardColumns.$inferSelect>
        const byId = new Map(rows.map((row) => [row.id, row]))
        if (input.ids.some((id) => !byId.has(id)) || input.ids.length !== rows.length) {
          badRequest(tm("srvConnection.boards.columnsOrder"))
        }
        let changed = 0
        input.ids.forEach((id, position) => {
          const column = byId.get(id)!
          if (column.position === position) return
          changed++
          // Same dirty/revision/outbox semantics as columnsUpdate.
          const patch: Record<string, unknown> = {
            position, updatedAt: new Date(), revision: column.revision + 1,
          }
          if (remote) patch.dirty = 1
          const updated = tx.update(boardColumns).set(patch).where(eq(boardColumns.id, id)).returning().get()
          if (remote) enqueueRemoteMutation(tx, board.id, "column", id, "update", column.revision, updated)
        })
        return changed
      })
      if (changed > 0) publish(input.boardId, "local-mutation", remote)
      return { success: true, changed }
    }),

  tasksList: publicProcedure
    .input(z.object({ boardId: z.string() }))
    .query(({ input }) => {
      const db = database()
      return db
        .select()
        .from(boardTasks)
        .where(
          and(eq(boardTasks.boardId, input.boardId), isNull(boardTasks.deletedAt)),
        )
        .orderBy(asc(boardTasks.position))
        .all()
    }),

  tasksCreate: publicProcedure
    .input(
      z.object({
        boardId: z.string(),
        columnId: z.string(),
        title: z.string().min(1),
        description: z.string().optional(),
        position: z.number().optional(),
        dueDate: z.number().nullable().optional(),
        assigneeId: idSchema.nullable().optional(),
        participantIds: z.array(idSchema).optional(),
      }),
    )
    .mutation(({ input }) => {
      const db = database()
      let remote = false
      const task = db.transaction((tx) => {
        const board = tx.select().from(boards).where(eq(boards.id, input.boardId)).get()
        const column = tx.select().from(boardColumns).where(eq(boardColumns.id, input.columnId)).get()
        if (!board || board.deletedAt) badRequest("Board not found")
        remote = board.kind === "remote"
        if (!column || column.boardId !== board.id || column.deletedAt) {
          badRequest("Column must belong to the task board")
        }
        const participantIds = [...new Set(input.participantIds ?? [])]
        requireActiveMembers(tx, board.id, input.assigneeId, participantIds)
        // Without an explicit position the task goes to the end of its column
        // (the calendar creates tasks without knowing the column's contents).
        const position = input.position ?? (tx.select({ position: boardTasks.position }).from(boardTasks)
          .where(and(eq(boardTasks.columnId, column.id), isNull(boardTasks.deletedAt))).all() as Array<{ position: number }>)
          .reduce((next, task) => Math.max(next, task.position + 1), 0)
        const inserted = tx.insert(boardTasks).values({
          boardId: board.id, columnId: column.id, title: input.title,
          description: input.description, position,
          dueDate: input.dueDate === undefined || input.dueDate === null ? null : new Date(input.dueDate),
          assigneeId: input.assigneeId ?? null,
          participantIds: JSON.stringify(participantIds),
          dirty: board.kind === "remote" ? 1 : 0,
        }).returning().get()
        const task = board.kind === "remote"
          ? tx.update(boardTasks).set({ remoteId: inserted.id })
            .where(eq(boardTasks.id, inserted.id)).returning().get()
          : inserted
        if (board.kind === "remote") {
          enqueueRemoteMutation(tx, board.id, "task", task.id, "create", 0, task)
        }
        return task
      })
      publish(input.boardId, "local-mutation", remote)
      return task
    }),

  tasksUpdate: publicProcedure
    .input(
      z.object({
        id: z.string(),
        title: z.string().optional(),
        description: z.string().nullable().optional(),
        position: z.number().optional(),
        dueDate: z.number().nullable().optional(),
        completed: z.number().optional(),
        columnId: z.string().optional(),
        assigneeId: idSchema.nullable().optional(),
        participantIds: z.array(idSchema).optional(),
      }),
    )
    .mutation(({ input }) => {
      const db = database()
      const { id, ...rest } = input
      let boardId: string | undefined
      let remote = false
      const updated = db.transaction((tx) => {
        const task = tx.select().from(boardTasks).where(eq(boardTasks.id, id)).get()
        if (!task || task.deletedAt) return undefined
        const board = tx.select().from(boards).where(eq(boards.id, task.boardId)).get()
        if (!board || board.deletedAt) return undefined
        boardId = board.id
        remote = board.kind === "remote"
        if (rest.columnId !== undefined) {
          const column = tx.select().from(boardColumns).where(eq(boardColumns.id, rest.columnId)).get()
          if (!column || column.boardId !== board.id || column.deletedAt) {
            badRequest("Column must belong to the task board")
          }
        }
        const participants = rest.participantIds === undefined
          ? JSON.parse(task.participantIds) as string[]
          : [...new Set(rest.participantIds)]
        const assigneeId = rest.assigneeId === undefined ? task.assigneeId : rest.assigneeId
        requireActiveMembers(tx, board.id, assigneeId, participants)
        const patch: Record<string, unknown> = {
          updatedAt: new Date(), revision: task.revision + 1,
        }
        if (board.kind === "remote") patch.dirty = 1
        if (rest.title !== undefined) patch.title = rest.title
        if (rest.description !== undefined) patch.description = rest.description
        if (rest.position !== undefined) patch.position = rest.position
        if (rest.dueDate !== undefined) patch.dueDate = rest.dueDate === null ? null : new Date(rest.dueDate)
        if (rest.completed !== undefined) patch.completed = rest.completed
        if (rest.columnId !== undefined) patch.columnId = rest.columnId
        if (rest.assigneeId !== undefined) patch.assigneeId = rest.assigneeId
        if (rest.participantIds !== undefined) patch.participantIds = JSON.stringify(participants)
        const updated = tx.update(boardTasks).set(patch).where(eq(boardTasks.id, id)).returning().get()
        if (board.kind === "remote") {
          enqueueRemoteMutation(tx, board.id, "task", id, "update", task.revision, updated)
        }
        return updated
      })
      if (updated && boardId) publish(boardId, "local-mutation", remote)
      return updated
    }),

  tasksDelete: publicProcedure
    .input(z.object({ id: z.string() }))
    .mutation(({ input }) => {
      const db = database()
      let boardId: string | undefined
      let changed = false
      let remote = false
      const result = db.transaction((tx) => {
        const task = tx.select().from(boardTasks).where(eq(boardTasks.id, input.id)).get()
        if (!task || task.deletedAt) return { success: true }
        const board = task && tx.select().from(boards).where(eq(boards.id, task.boardId)).get()
        boardId = task.boardId
        changed = true
        remote = board?.kind === "remote"
        if (board?.kind === "remote") {
          const updated = tx.update(boardTasks).set({
            deletedAt: new Date(), dirty: 1, revision: task.revision + 1, updatedAt: new Date(),
          }).where(eq(boardTasks.id, task.id)).returning().get()
          enqueueRemoteMutation(tx, board.id, "task", task.id, "delete", task.revision, updated)
        } else {
          tx.update(boardTasks).set({ deletedAt: new Date(), updatedAt: new Date() })
            .where(eq(boardTasks.id, input.id)).run()
        }
        return { success: true }
      })
      if (changed && boardId) publish(boardId, "local-mutation", remote)
      return result
    }),

  tasksRestore: publicProcedure
    .input(z.object({ id: idSchema }))
    .mutation(({ input }) => {
      const db = database()
      const task = db.select().from(boardTasks).where(eq(boardTasks.id, input.id)).get()
      if (!task) notFound(tm("srvConnection.boards.taskNotFound"))
      const board = db.select().from(boards).where(eq(boards.id, task.boardId)).get()
      if (!board || board.deletedAt) notFound(tm("srvConnection.boards.notFound"))
      if (board.kind === "remote") badRequest(tm("srvConnection.boards.remoteTaskRestore"))
      if (!task.deletedAt) return task
      const column = db.select().from(boardColumns).where(eq(boardColumns.id, task.columnId)).get()
      if (!column || column.deletedAt) badRequest(tm("srvConnection.boards.taskColumnDeleted"))
      const restored = db.update(boardTasks).set({ deletedAt: null, updatedAt: new Date() })
        .where(eq(boardTasks.id, input.id)).returning().get()
      publish(board.id, "local-mutation")
      return restored
    }),

  tasksDuplicate: publicProcedure
    .input(z.object({ id: idSchema }))
    .mutation(({ input }) => {
      const db = database()
      let boardId: string | undefined
      let remote = false
      const copy = db.transaction((tx) => {
        const task = tx.select().from(boardTasks).where(eq(boardTasks.id, input.id)).get()
        if (!task || task.deletedAt) notFound(tm("srvConnection.boards.taskNotFound"))
        const board = tx.select().from(boards).where(eq(boards.id, task.boardId)).get()
        if (!board || board.deletedAt) notFound(tm("srvConnection.boards.notFound"))
        boardId = board.id
        remote = board.kind === "remote"
        const participantIds = JSON.parse(task.participantIds) as string[]
        // Members may have been archived since the original was assigned.
        const active = new Set((tx.select({ id: boardMembers.id }).from(boardMembers).where(and(
          eq(boardMembers.boardId, board.id), eq(boardMembers.archived, 0),
        )).all() as Array<{ id: string }>).map((member) => member.id))
        // Make room right below the original; shifted tasks follow tasksUpdate semantics.
        const later = tx.select().from(boardTasks).where(and(
          eq(boardTasks.columnId, task.columnId), isNull(boardTasks.deletedAt),
        )).all() as Array<typeof boardTasks.$inferSelect>
        for (const other of later) {
          if (other.id === task.id || other.position <= task.position) continue
          const patch: Record<string, unknown> = {
            position: other.position + 1, updatedAt: new Date(), revision: other.revision + 1,
          }
          if (remote) patch.dirty = 1
          const shifted = tx.update(boardTasks).set(patch).where(eq(boardTasks.id, other.id)).returning().get()
          if (remote) enqueueRemoteMutation(tx, board.id, "task", other.id, "update", other.revision, shifted)
        }
        const inserted = tx.insert(boardTasks).values({
          boardId: board.id, columnId: task.columnId, title: task.title,
          description: task.description, position: task.position + 1,
          dueDate: task.dueDate, completed: task.completed,
          assigneeId: task.assigneeId && active.has(task.assigneeId) ? task.assigneeId : null,
          participantIds: JSON.stringify(participantIds.filter((id) => active.has(id))),
          dirty: remote ? 1 : 0,
        }).returning().get()
        // Same create semantics as tasksCreate (remote id + outbox create).
        const copy = remote
          ? tx.update(boardTasks).set({ remoteId: inserted.id })
            .where(eq(boardTasks.id, inserted.id)).returning().get()
          : inserted
        if (remote) enqueueRemoteMutation(tx, board.id, "task", copy.id, "create", 0, copy)
        // The checklist is copied with its progress (device-local, no outbox).
        const items = tx.select().from(boardSubtasks).where(and(
          eq(boardSubtasks.taskId, task.id), isNull(boardSubtasks.deletedAt),
        )).orderBy(asc(boardSubtasks.position)).all() as Array<typeof boardSubtasks.$inferSelect>
        items.forEach((item, position) => {
          tx.insert(boardSubtasks).values({ taskId: copy.id, title: item.title, done: item.done, position }).run()
        })
        return copy
      })
      if (boardId) publish(boardId, "local-mutation", remote)
      return copy
    }),

  // A card's checklist (migration 0073). Device-local on every board kind: the
  // remote board sync does not carry it, so no revision/outbox bookkeeping.
  subtasksList: publicProcedure
    .input(z.object({ boardId: idSchema.optional(), taskId: idSchema.optional() })
      .refine((value) => Boolean(value.boardId || value.taskId), { message: "boardId or taskId is required" }))
    .query(({ input }) => {
      const db = database()
      const conditions = [isNull(boardSubtasks.deletedAt), isNull(boardTasks.deletedAt)]
      if (input.boardId) conditions.push(eq(boardTasks.boardId, input.boardId))
      if (input.taskId) conditions.push(eq(boardSubtasks.taskId, input.taskId))
      return db
        .select({
          id: boardSubtasks.id, taskId: boardSubtasks.taskId, title: boardSubtasks.title,
          done: boardSubtasks.done, position: boardSubtasks.position,
        })
        .from(boardSubtasks)
        .innerJoin(boardTasks, eq(boardTasks.id, boardSubtasks.taskId))
        .where(and(...conditions))
        .orderBy(asc(boardSubtasks.position), asc(boardSubtasks.createdAt))
        .all() as SubtaskRow[]
    }),

  subtasksAdd: publicProcedure
    .input(z.object({ taskId: idSchema, title: z.string().trim().min(1).max(500), done: z.boolean().optional() }))
    .mutation(({ input }) => {
      const db = database()
      const task = db.select().from(boardTasks).where(eq(boardTasks.id, input.taskId)).get()
      if (!task || task.deletedAt) notFound(tm("srvConnection.boards.taskNotFound"))
      const siblings = db.select({ position: boardSubtasks.position }).from(boardSubtasks)
        .where(and(eq(boardSubtasks.taskId, task.id), isNull(boardSubtasks.deletedAt))).all() as Array<{ position: number }>
      const position = siblings.reduce((next, row) => Math.max(next, row.position + 1), 0)
      const created = db.insert(boardSubtasks).values({
        taskId: task.id, title: input.title, done: input.done ? 1 : 0, position,
      }).returning().get()
      publish(task.boardId, "local-mutation")
      return created
    }),

  subtasksUpdate: publicProcedure
    .input(z.object({ id: idSchema, title: z.string().trim().min(1).max(500).optional(), done: z.boolean().optional() }))
    .mutation(({ input }) => {
      const db = database()
      const row = db.select().from(boardSubtasks).where(eq(boardSubtasks.id, input.id)).get()
      if (!row || row.deletedAt) notFound(tm("srvConnection.boards.taskNotFound"))
      const patch: Record<string, unknown> = { updatedAt: new Date() }
      if (input.title !== undefined) patch.title = input.title
      if (input.done !== undefined) patch.done = input.done ? 1 : 0
      const updated = db.update(boardSubtasks).set(patch).where(eq(boardSubtasks.id, input.id)).returning().get()
      const task = db.select().from(boardTasks).where(eq(boardTasks.id, row.taskId)).get()
      if (task) publish(task.boardId, "local-mutation")
      return updated
    }),

  subtasksReorder: publicProcedure
    .input(z.object({ taskId: idSchema, ids: orderedIdsSchema }))
    .mutation(({ input }) => {
      const db = database()
      const task = db.select().from(boardTasks).where(eq(boardTasks.id, input.taskId)).get()
      if (!task || task.deletedAt) notFound(tm("srvConnection.boards.taskNotFound"))
      const changed = db.transaction((tx) => {
        const rows = tx.select().from(boardSubtasks).where(and(
          eq(boardSubtasks.taskId, task.id), isNull(boardSubtasks.deletedAt),
        )).all() as Array<typeof boardSubtasks.$inferSelect>
        const byId = new Map(rows.map((row) => [row.id, row]))
        if (input.ids.length !== rows.length || input.ids.some((id) => !byId.has(id))) {
          badRequest("The order must include all subtasks of this task")
        }
        let changed = 0
        input.ids.forEach((id, position) => {
          if (byId.get(id)!.position === position) return
          changed++
          tx.update(boardSubtasks).set({ position, updatedAt: new Date() }).where(eq(boardSubtasks.id, id)).run()
        })
        return changed
      })
      if (changed > 0) publish(task.boardId, "local-mutation")
      return { success: true, changed }
    }),

  subtasksDelete: publicProcedure
    .input(z.object({ id: idSchema }))
    .mutation(({ input }) => {
      const db = database()
      const row = db.select().from(boardSubtasks).where(eq(boardSubtasks.id, input.id)).get()
      if (!row || row.deletedAt) return { success: true }
      db.update(boardSubtasks).set({ deletedAt: new Date(), updatedAt: new Date() })
        .where(eq(boardSubtasks.id, input.id)).run()
      const task = db.select().from(boardTasks).where(eq(boardTasks.id, row.taskId)).get()
      if (task) publish(task.boardId, "local-mutation")
      return { success: true }
    }),

  subtasksRestore: publicProcedure
    .input(z.object({ id: idSchema }))
    .mutation(({ input }) => {
      const db = database()
      const row = db.select().from(boardSubtasks).where(eq(boardSubtasks.id, input.id)).get()
      if (!row) notFound(tm("srvConnection.boards.taskNotFound"))
      const task = db.select().from(boardTasks).where(eq(boardTasks.id, row.taskId)).get()
      if (!task || task.deletedAt) notFound(tm("srvConnection.boards.taskNotFound"))
      if (!row.deletedAt) return row
      const restored = db.update(boardSubtasks).set({ deletedAt: null, updatedAt: new Date() })
        .where(eq(boardSubtasks.id, input.id)).returning().get()
      publish(task.boardId, "local-mutation")
      return restored
    }),

  tasksMove: publicProcedure
    .input(
      z.object({
        id: z.string(),
        columnId: z.string(),
        position: z.number(),
      }),
    )
    .mutation(({ input }) => {
      const db = database()
      let boardId: string | undefined
      let remote = false
      const updated = db.transaction((tx) => {
        const task = tx.select().from(boardTasks).where(eq(boardTasks.id, input.id)).get()
        if (!task || task.deletedAt) return undefined
        const board = tx.select().from(boards).where(eq(boards.id, task.boardId)).get()
        const column = tx.select().from(boardColumns).where(eq(boardColumns.id, input.columnId)).get()
        if (!board || board.deletedAt || !column || column.boardId !== board.id || column.deletedAt) {
          badRequest("Column must belong to the task board")
        }
        boardId = board.id
        remote = board.kind === "remote"
        // Renumber the target column 0..n-1 with the task at `position`
        // (clamped), so positions never tie and an oversized position means
        // "append". Shifted tasks follow tasksUpdate semantics.
        const siblings = (tx.select().from(boardTasks).where(and(
          eq(boardTasks.columnId, input.columnId), isNull(boardTasks.deletedAt),
        )).all() as Array<typeof boardTasks.$inferSelect>)
          .filter((other) => other.id !== task.id)
          .sort((a, b) => a.position - b.position)
        const insertAt = Math.max(0, Math.min(Math.trunc(input.position), siblings.length))
        siblings.forEach((other, index) => {
          const position = index < insertAt ? index : index + 1
          if (other.position === position) return
          const patch: Record<string, unknown> = {
            position, updatedAt: new Date(), revision: other.revision + 1,
          }
          if (remote) patch.dirty = 1
          const shifted = tx.update(boardTasks).set(patch).where(eq(boardTasks.id, other.id)).returning().get()
          if (remote) enqueueRemoteMutation(tx, board.id, "task", other.id, "update", other.revision, shifted)
        })
        const updated = tx.update(boardTasks).set({
          columnId: input.columnId, position: insertAt, updatedAt: new Date(),
          revision: task.revision + 1, dirty: board.kind === "remote" ? 1 : task.dirty,
        }).where(eq(boardTasks.id, input.id)).returning().get()
        if (board.kind === "remote") {
          enqueueRemoteMutation(tx, board.id, "task", task.id, "update", task.revision, updated)
        }
        return updated
      })
      if (updated && boardId) publish(boardId, "local-mutation", remote)
      return updated
    }),
  membersList: publicProcedure
    .input(z.object({ boardId: idSchema }))
    .query(({ input }) =>
      database().select().from(boardMembers)
        .where(and(eq(boardMembers.boardId, input.boardId), eq(boardMembers.archived, 0))).all(),
    ),

  membersCreate: publicProcedure
    .input(z.object({ boardId: idSchema }).extend(memberInputSchema.shape))
    .mutation(({ input }) => {
      const db = database()
      const board = db.select().from(boards).where(eq(boards.id, input.boardId)).get()
      if (!board || board.deletedAt) badRequest("Board not found")
      if (board.kind === "remote") badRequest("Remote board members are managed by the CRM")
      const member = db.insert(boardMembers).values({
        boardId: input.boardId, memberKey: input.memberKey, displayName: input.displayName,
        role: input.role ?? "member",
      }).returning().get()
      publish(board.id, "local-mutation")
      return member
    }),

  membersUpdate: publicProcedure
    .input(z.object({
      id: idSchema, displayName: z.string().trim().min(1).optional(),
      role: z.string().trim().min(1).optional(),
    }))
    .mutation(({ input }) => {
      const db = database()
      const member = db.select().from(boardMembers).where(eq(boardMembers.id, input.id)).get()
      if (!member) return undefined
      const board = db.select().from(boards).where(eq(boards.id, member.boardId)).get()
      if (board?.kind === "remote") badRequest("Remote board members are managed by the CRM")
      const patch: Record<string, unknown> = {}
      if (input.displayName !== undefined) patch.displayName = input.displayName
      if (input.role !== undefined) patch.role = input.role
      const updated = db.update(boardMembers).set(patch).where(eq(boardMembers.id, input.id)).returning().get()
      publish(member.boardId, "local-mutation")
      return updated
    }),

  membersArchive: publicProcedure
    .input(z.object({ id: idSchema }))
    .mutation(({ input }) => {
      const db = database()
      const member = db.select().from(boardMembers).where(eq(boardMembers.id, input.id)).get()
      if (member?.isMe) badRequest("The system owner cannot be archived")
      if (!member) return { success: true }
      const board = db.select().from(boards).where(eq(boards.id, member.boardId)).get()
      if (board?.kind === "remote") badRequest("Remote board members are managed by the CRM")
      db.update(boardMembers).set({ archived: 1 }).where(eq(boardMembers.id, input.id)).run()
      publish(member.boardId, "local-mutation")
      return { success: true }
    }),
  })
}

export const boardsRouter = createBoardsRouter()
