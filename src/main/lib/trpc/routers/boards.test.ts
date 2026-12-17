import Database from "better-sqlite3"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { drizzle } from "drizzle-orm/better-sqlite3"
import { readFileSync, rmSync } from "fs"
import { resolve } from "path"
import * as schema from "../../db/schema"
import { BoardRemoteCredentialStore } from "../../boards/remote-credentials"
import {
  registerBoardSyncRuntime,
  type BoardSyncRuntimeCallbacks,
} from "../../boards/remote-sync-runtime-bridge"
import type { RemoteBoardSyncRunResult } from "../../boards/remote-sync"
import type { SafeStorageLike } from "../../safe-storage"

let productionDatabase: unknown

vi.mock("electron", () => ({
  app: {},
  BrowserWindow: class BrowserWindow {},
}))

vi.mock("../../db", () => ({
  getDatabase: () => {
    if (!productionDatabase) {
      throw new Error("Production test database is not initialized")
    }
    return productionDatabase
  },
}))

const { createBoardsRouter } = await import("./boards")

class FakeSafeStorage implements SafeStorageLike {
  isEncryptionAvailable(): boolean {
    return true
  }

  encryptString(value: string): Buffer {
    return Buffer.from(value)
  }

  decryptString(value: Buffer): string {
    return value.toString()
  }
}

function createTestDatabase() {
  const sqlite = new Database(":memory:")
  sqlite.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE boards (
      id text PRIMARY KEY NOT NULL, title text NOT NULL, description text,
      position integer DEFAULT 0 NOT NULL, created_at integer, updated_at integer
    );
    CREATE TABLE board_columns (
      id text PRIMARY KEY NOT NULL,
      board_id text NOT NULL REFERENCES boards(id) ON DELETE cascade,
      title text NOT NULL, position integer DEFAULT 0 NOT NULL,
      created_at integer, updated_at integer
    );
    CREATE TABLE board_tasks (
      id text PRIMARY KEY NOT NULL,
      board_id text NOT NULL REFERENCES boards(id) ON DELETE cascade,
      column_id text NOT NULL REFERENCES board_columns(id) ON DELETE cascade,
      title text NOT NULL, description text, position integer DEFAULT 0 NOT NULL,
      due_date integer, completed integer DEFAULT 0 NOT NULL,
      created_at integer, updated_at integer
    );
  `)
  for (const migration of [
    "0024_fantastic_kronos.sql",
    "0025_overrated_nightcrawler.sql",
    "0026_board_sync_outbox_retry.sql",
    "0031_board_remote_identity.sql",
    "0051_board_management.sql",
    "0073_board_subtasks.sql",
  ]) {
    for (const statement of readFileSync(resolve(process.cwd(), "drizzle", migration), "utf8").split("--> statement-breakpoint")) {
      if (statement.trim()) sqlite.exec(statement)
    }
  }
  // Migration 0070 (members): the link from a board participant to a Gora member.
  sqlite.exec("ALTER TABLE board_members ADD member_id text")
  return sqlite
}

describe("CAPTURE boards router", () => {
  let sqlite: Database.Database
  let caller: ReturnType<ReturnType<typeof createBoardsRouter>["createCaller"]>
  let unregisterRuntimeBridge: (() => void) | undefined
  const temporaryPaths: string[] = []

  beforeEach(() => {
    sqlite = createTestDatabase()
    const db = drizzle(sqlite, { schema })
    productionDatabase = db
    caller = createBoardsRouter({
      getDatabase: () => db,
    }).createCaller({ getWindow: () => null, identity: { kind: "internal", source: "test" } })
  })

  afterEach(() => {
    unregisterRuntimeBridge?.()
    unregisterRuntimeBridge = undefined
    productionDatabase = undefined
    sqlite.close()
    for (const path of temporaryPaths.splice(0)) {
      rmSync(path, { force: true })
    }
  })

  it("keeps legacy mutation inputs working while assigning active local members", async () => {
    const board = await caller.create({ title: "Home" })
    expect(board.kind).toBe("local")
    expect(board.syncStatus).toBe("local")
    expect(await caller.membersList({ boardId: board.id })).toMatchObject([
      { id: `${board.id}:me`, memberKey: "me", displayName: "Я", isMe: 1 },
    ])

    const member = await caller.membersCreate({
      boardId: board.id, memberKey: "partner", displayName: "Partner",
    })
    const column = await caller.columnsCreate({ boardId: board.id, title: "Inbox" })
    const task = await caller.tasksCreate({
      boardId: board.id, columnId: column.id, title: "Buy bread",
      assigneeId: member.id, participantIds: [member.id, `${board.id}:me`, member.id],
      dueDate: 1_700_000_000_000,
    })
    expect(task.revision).toBe(1)
    expect(task.dirty).toBe(0)
    expect(JSON.parse(task.participantIds)).toEqual([member.id, `${board.id}:me`])

    const updated = await caller.tasksUpdate({ id: task.id, completed: 1 })
    expect(updated?.revision).toBe(2)
    expect(updated?.completed).toBe(1)
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM board_sync_outbox").get()).toEqual({ count: 0 })
  })

  it("appends tasks created without a position to the end of their column", async () => {
    const board = await caller.create({ title: "Home" })
    const column = await caller.columnsCreate({ boardId: board.id, title: "Inbox" })
    const first = await caller.tasksCreate({ boardId: board.id, columnId: column.id, title: "First" })
    const second = await caller.tasksCreate({ boardId: board.id, columnId: column.id, title: "Second" })
    const third = await caller.tasksCreate({ boardId: board.id, columnId: column.id, title: "Third", position: 7 })
    const fourth = await caller.tasksCreate({ boardId: board.id, columnId: column.id, title: "Fourth" })
    expect([first.position, second.position, third.position, fourth.position]).toEqual([0, 1, 7, 8])
  })

  it("renumbers the target column when a task moves", async () => {
    const board = await caller.create({ title: "Home" })
    const todo = await caller.columnsCreate({ boardId: board.id, title: "Todo" })
    const doing = await caller.columnsCreate({ boardId: board.id, title: "Doing" })
    const a = await caller.tasksCreate({ boardId: board.id, columnId: todo.id, title: "A" })
    const b = await caller.tasksCreate({ boardId: board.id, columnId: todo.id, title: "B" })
    const c = await caller.tasksCreate({ boardId: board.id, columnId: todo.id, title: "C" })
    const x = await caller.tasksCreate({ boardId: board.id, columnId: doing.id, title: "X" })
    type Row = { title: string; columnId: string; position: number }
    const order = async (columnId: string) => ((await caller.tasksList({ boardId: board.id })) as Row[])
      .filter((task) => task.columnId === columnId)
      .sort((left, right) => left.position - right.position)
      .map((task) => `${task.title}:${task.position}`)

    await caller.tasksMove({ id: c.id, columnId: todo.id, position: 0 })
    expect(await order(todo.id)).toEqual(["C:0", "A:1", "B:2"])

    await caller.tasksMove({ id: a.id, columnId: doing.id, position: 0 })
    expect(await order(doing.id)).toEqual(["A:0", "X:1"])

    await caller.tasksMove({ id: b.id, columnId: doing.id, position: 1_000_000 })
    expect(await order(doing.id)).toEqual(["A:0", "X:1", "B:2"])
    expect(x.position).toBe(0)
  })

  it("summarises open, overdue and due-today tasks per board", async () => {
    const board = await caller.create({ title: "Home" })
    const column = await caller.columnsCreate({ boardId: board.id, title: "Inbox" })
    const todayStart = 1_700_000_000_000
    const todayEnd = todayStart + 86_400_000 - 1
    await caller.tasksCreate({ boardId: board.id, columnId: column.id, title: "Late", dueDate: todayStart - 60_000 })
    await caller.tasksCreate({ boardId: board.id, columnId: column.id, title: "Today", dueDate: todayStart + 3_600_000 })
    await caller.tasksCreate({ boardId: board.id, columnId: column.id, title: "Later", dueDate: todayEnd + 3_600_000 })
    await caller.tasksCreate({ boardId: board.id, columnId: column.id, title: "Someday" })
    const done = await caller.tasksCreate({ boardId: board.id, columnId: column.id, title: "Done", dueDate: todayStart - 60_000 })
    await caller.tasksUpdate({ id: done.id, completed: 1 })
    const removed = await caller.tasksCreate({ boardId: board.id, columnId: column.id, title: "Removed", dueDate: todayStart - 60_000 })
    await caller.tasksDelete({ id: removed.id })

    expect(await caller.summary({ todayStart, todayEnd })).toEqual({
      [board.id]: { open: 4, done: 1, overdue: 1, dueToday: 1 },
    })
  })

  it("rejects members from another board", async () => {
    const first = await caller.create({ title: "First" })
    const second = await caller.create({ title: "Second" })
    const member = await caller.membersCreate({
      boardId: first.id, memberKey: "first-only", displayName: "First only",
    })
    const column = await caller.columnsCreate({ boardId: second.id, title: "Inbox" })

    await expect(caller.tasksCreate({
      boardId: second.id, columnId: column.id, title: "Invalid", assigneeId: member.id,
    })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Assignees and participants must be active members of this board",
    })
  })

  it("marks remote task edits dirty and writes a revisioned outbox operation", async () => {
    sqlite.exec(`
      INSERT INTO boards (id, title, kind, sync_status, revision)
      VALUES ('remote', 'Remote', 'remote', 'synced', 7);
      INSERT INTO board_columns (id, board_id, title, revision)
      VALUES ('remote-column', 'remote', 'Inbox', 3);
      INSERT INTO board_tasks (id, board_id, column_id, title, revision)
      VALUES ('remote-task', 'remote', 'remote-column', 'Old', 11);
    `)

    const updated = await caller.tasksUpdate({ id: "remote-task", title: "New" })
    expect(updated).toMatchObject({ title: "New", revision: 12, dirty: 1 })
    await caller.tasksDelete({ id: "remote-task" })
    await caller.tasksDelete({ id: "remote-task" })
    sqlite.exec(`
      INSERT INTO board_columns (id, board_id, title, revision)
      VALUES ('empty-remote-column', 'remote', 'Empty', 4);
    `)
    await caller.columnsDelete({ id: "empty-remote-column" })
    expect(
      sqlite.prepare("SELECT deleted_at, dirty, revision FROM board_tasks WHERE id = 'remote-task'").get(),
    ).toMatchObject({ dirty: 1, revision: 13 })
    expect(
      sqlite.prepare("SELECT deleted_at, dirty, revision FROM board_columns WHERE id = 'empty-remote-column'").get(),
    ).toMatchObject({ dirty: 1, revision: 5 })
    expect(sqlite.prepare(`
      SELECT board_id, task_id, entity_type, entity_id, operation, base_revision
      FROM board_sync_outbox
      ORDER BY created_at, rowid
    `).all()).toEqual([{
      board_id: "remote", task_id: "remote-task", entity_type: "task",
      entity_id: "remote-task", operation: "update", base_revision: 11,
    }, {
      board_id: "remote", task_id: "remote-task", entity_type: "task",
      entity_id: "remote-task", operation: "delete", base_revision: 12,
    }, {
      board_id: "remote", task_id: null, entity_type: "column",
      entity_id: "empty-remote-column", operation: "delete", base_revision: 4,
    }])

    sqlite.exec(
      "INSERT INTO boards (id, title, kind, sync_status, revision) VALUES ('remote-delete', 'Remote delete', 'remote', 'synced', 3)",
    )
    await caller.delete({ id: "remote-delete" })
    await caller.delete({ id: "remote-delete" })
    expect(
      sqlite
        .prepare(
          "SELECT COUNT(*) AS count FROM board_sync_outbox WHERE entity_type = 'board' AND entity_id = 'remote-delete'",
        )
        .get(),
    ).toEqual({ count: 0 })
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM boards WHERE id = 'remote-delete'").get())
      .toEqual({ count: 0 })
  })

  it("coalesces repeated remote task edits into one pending outbox update", async () => {
    sqlite.exec(`
      INSERT INTO boards (id, title, kind, sync_status, revision)
      VALUES ('remote', 'Remote', 'remote', 'synced', 7);
      INSERT INTO board_columns (id, board_id, title, revision)
      VALUES ('remote-column', 'remote', 'Inbox', 3);
      INSERT INTO board_tasks (id, board_id, column_id, title, revision)
      VALUES ('remote-task', 'remote', 'remote-column', 'Old', 11);
    `)

    await caller.tasksUpdate({ id: "remote-task", title: "One" })
    await caller.tasksUpdate({ id: "remote-task", title: "Two" })
    await caller.tasksUpdate({ id: "remote-task", title: "Three" })

    const rows = sqlite.prepare(
      "SELECT operation, base_revision, payload FROM board_sync_outbox",
    ).all() as Array<{ operation: string; base_revision: number; payload: string }>
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ operation: "update", base_revision: 11 })
    expect(JSON.parse(rows[0]!.payload)).toMatchObject({ title: "Three", revision: 14 })
  })

  it("requires confirmation before disconnect discards unsynced changes", async () => {
    sqlite.exec(`
      INSERT INTO boards (id, title, kind, remote_origin, remote_board_id, sync_status)
      VALUES ('remote', 'Remote', 'remote', 'https://crm.lan:3000', 'remote_123', 'synced');
      INSERT INTO board_columns (id, board_id, title, revision)
      VALUES ('remote-column', 'remote', 'Inbox', 1);
      INSERT INTO board_tasks (id, board_id, column_id, title, revision)
      VALUES ('remote-task', 'remote', 'remote-column', 'Old', 1);
    `)
    const credentials = new BoardRemoteCredentialStore({
      filePath: `/tmp/gora-board-router-${crypto.randomUUID()}.bin`,
      safeStorage: new FakeSafeStorage(),
    })
    caller = createBoardsRouter({
      getDatabase: () => drizzle(sqlite, { schema }),
      getCredentialStore: () => credentials,
    }).createCaller({ getWindow: () => null, identity: { kind: "internal", source: "test" } })
    await caller.tasksUpdate({ id: "remote-task", title: "Unsynced" })

    await expect(caller.remoteDisconnect({ boardId: "remote" })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    })
    expect(sqlite.prepare("SELECT kind FROM boards WHERE id = 'remote'").get())
      .toEqual({ kind: "remote" })

    const disconnected = await caller.remoteDisconnect({ boardId: "remote", force: true })
    expect(disconnected.droppedOutboxItems).toBe(1)
    expect(disconnected.board).toMatchObject({ kind: "local" })
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM board_sync_outbox").get())
      .toEqual({ count: 0 })
  })

  it("publishes an immediate sync wake after a committed remote mutation", async () => {
    const notifications: Array<{
      boardId: string
      reason: string
      wakeSync?: boolean
    }> = []
    caller = createBoardsRouter({
      getDatabase: () => drizzle(sqlite, { schema }),
      notifyBoardChanged: (boardId, reason, options) => {
        notifications.push({ boardId, reason, wakeSync: options?.wakeSync })
      },
    }).createCaller({ getWindow: () => null, identity: { kind: "internal", source: "test" } })
    sqlite.exec(`
      INSERT INTO boards (id, title, kind, remote_origin, remote_board_id, sync_status)
      VALUES ('remote', 'Remote', 'remote', 'https://crm.lan:3000', 'remote_123', 'synced');
      INSERT INTO board_columns (id, board_id, title, revision)
      VALUES ('remote-column', 'remote', 'Inbox', 1);
      INSERT INTO board_tasks (id, board_id, column_id, title, revision)
      VALUES ('remote-task', 'remote', 'remote-column', 'Old', 1);
    `)

    await caller.tasksUpdate({ id: "remote-task", title: "Committed" })

    expect(notifications).toEqual([{
      boardId: "remote",
      reason: "local-mutation",
      wakeSync: true,
    }])
    expect(sqlite.prepare("SELECT title FROM board_tasks WHERE id = 'remote-task'").get())
      .toEqual({ title: "Committed" })
  })

  it("uses the registered production bridge for credentials, sync, and task wakes", async () => {
    const credentialPath = `/tmp/gora-board-router-bridge-${crypto.randomUUID()}.bin`
    temporaryPaths.push(credentialPath)
    const credentials = new BoardRemoteCredentialStore({
      filePath: credentialPath,
      safeStorage: new FakeSafeStorage(),
    })
    const notifications: Array<{
      boardId: string
      reason: string
      wakeSync?: boolean
    }> = []
    const syncCalls: string[] = []
    let credentialLookups = 0
    const syncResult: RemoteBoardSyncRunResult = {
      status: "synced",
      retryable: false,
      push: {
        delivered: 0,
        queued: 0,
        conflicts: 0,
        blocked: 0,
        status: "idle",
      },
      pull: { status: "success" },
    }
    const callbacks: BoardSyncRuntimeCallbacks = {
      getCredentialStore: () => {
        credentialLookups += 1
        return credentials
      },
      syncNow: async (boardId) => {
        syncCalls.push(boardId)
        return syncResult
      },
      notifyBoardChanged: (boardId, reason, options) => {
        notifications.push({
          boardId,
          reason,
          wakeSync: options?.wakeSync,
        })
      },
    }
    unregisterRuntimeBridge = registerBoardSyncRuntime(callbacks)
    caller = createBoardsRouter().createCaller({ getWindow: () => null, identity: { kind: "internal", source: "test" } })

    sqlite.exec(`
      INSERT INTO boards (
        id, title, kind, remote_origin, remote_board_id, sync_status, revision
      ) VALUES (
        'remote', 'Remote', 'remote', 'https://crm.lan:3000',
        'remote_123', 'synced', 7
      );
      INSERT INTO board_columns (id, board_id, title, revision)
      VALUES
        ('inbox', 'remote', 'Inbox', 1),
        ('done', 'remote', 'Done', 1);
      INSERT INTO board_tasks (id, board_id, column_id, title, revision)
      VALUES ('remote-task', 'remote', 'inbox', 'Old', 11);
    `)

    await caller.remoteConnect({
      boardId: "remote",
      shareUrl: "https://crm.lan:3000/boards/v1/boards/remote_123",
      bearerToken: "bridge-secret",
    })
    await expect(caller.remoteSyncNow({ boardId: "remote" }))
      .resolves.toEqual(syncResult)
    await caller.tasksUpdate({ id: "remote-task", completed: 1 })
    await caller.tasksMove({
      id: "remote-task",
      columnId: "done",
      position: 2,
    })
    await caller.tasksUpdate({ id: "remote-task", title: "Updated" })

    expect(credentialLookups).toBe(1)
    expect(await credentials.get("remote")).toEqual({
      bearerToken: "bridge-secret",
    })
    expect(syncCalls).toEqual(["remote"])
    expect(notifications).toEqual([
      { boardId: "remote", reason: "remote-connected", wakeSync: true },
      { boardId: "remote", reason: "local-mutation", wakeSync: true },
      { boardId: "remote", reason: "local-mutation", wakeSync: true },
      { boardId: "remote", reason: "local-mutation", wakeSync: true },
    ])
    expect(sqlite.prepare(`
      SELECT title, completed, column_id, position
      FROM board_tasks WHERE id = 'remote-task'
    `).get()).toEqual({
      title: "Updated",
      completed: 1,
      column_id: "done",
      // "done" was empty, so the requested position 2 is clamped to the end.
      position: 0,
    })
  })

  it("contains no lazy relative require for the board sync runtime", () => {
    const source = readFileSync(
      resolve(
        process.cwd(),
        "src/main/lib/trpc/routers/boards.ts",
      ),
      "utf8",
    )
    expect(source).not.toContain(
      'require("../../boards/remote-sync-runtime")',
    )
  })

  it("does not delete a column that contains active tasks", async () => {
    const board = await caller.create({ title: "Home" })
    const column = await caller.columnsCreate({ boardId: board.id, title: "Inbox" })
    await caller.tasksCreate({ boardId: board.id, columnId: column.id, title: "Keep" })

    await expect(caller.columnsDelete({ id: column.id })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Cannot delete a column that contains active tasks",
    })
  })

  it("configures a remote board without leaking URL access or bearer credentials", async () => {
    const credentials = new BoardRemoteCredentialStore({
      filePath: `/tmp/gora-board-router-${crypto.randomUUID()}.bin`,
      safeStorage: new FakeSafeStorage(),
    })
    caller = createBoardsRouter({
      getDatabase: () => drizzle(sqlite, { schema }),
      getCredentialStore: () => credentials,
    }).createCaller({ getWindow: () => null, identity: { kind: "internal", source: "test" } })

    const result = await caller.remoteConnect({
      shareUrl: "https://crm.lan:3000/boards/v1/boards/remote_123?access=url-secret",
      bearerToken: "bearer-secret",
    })

    expect(result.board).toMatchObject({
      kind: "remote",
      remoteOrigin: "https://crm.lan:3000",
      remoteBoardId: "remote_123",
      syncStatus: "configured",
    })
    expect(JSON.stringify(result)).not.toContain("secret")
    expect(sqlite.prepare("SELECT remote_origin, remote_board_id FROM boards").get()).toEqual({
      remote_origin: "https://crm.lan:3000",
      remote_board_id: "remote_123",
    })
    expect(await credentials.get(result.board.id)).toEqual({
      bearerToken: "bearer-secret",
      accessToken: "url-secret",
    })

    const disconnected = await caller.remoteDisconnect({ boardId: result.board.id })
    expect(disconnected.board).toMatchObject({
      kind: "local", remoteOrigin: null, remoteBoardId: null, syncStatus: "local",
    })
    expect(await credentials.get(result.board.id)).toBeNull()
  })

  it("resolves a task conflict without silently discarding the selected version", async () => {
    sqlite.exec(`
      INSERT INTO boards (id, title, kind, sync_status) VALUES ('remote', 'Remote', 'remote', 'conflict');
      INSERT INTO board_columns (id, board_id, title, revision) VALUES ('column-1', 'remote', 'Inbox', 1);
      INSERT INTO board_tasks (id, board_id, column_id, title, revision, dirty, conflict)
      VALUES ('task-1', 'remote', 'column-1', 'Local', 1, 1, 1);
      INSERT INTO board_sync_outbox (id, board_id, task_id, entity_type, entity_id, operation, payload, base_revision, status)
      VALUES ('old-outbox', 'remote', 'task-1', 'task', 'task-1', 'update', '{"title":"Local"}', 1, 'conflict');
      INSERT INTO board_sync_conflicts (id, board_id, task_id, entity_type, entity_id, local_version, server_version)
      VALUES ('conflict-1', 'remote', 'task-1', 'task', 'task-1', '{"title":"Local"}',
        '{"id":"task-1","columnId":"column-1","title":"Server","description":"","position":0,"completed":false,"dueAt":null,"assigneeId":null,"participantIds":[],"revision":2,"updatedAt":"2026-08-28T00:00:00.000Z","deletedAt":null}');
    `)
    await expect(caller.remoteResolveConflict({ conflictId: "conflict-1", choice: "keep-local" }))
      .resolves.toEqual({ resolved: true, choice: "keep-local" })
    expect(sqlite.prepare("SELECT title, revision, dirty, conflict FROM board_tasks WHERE id = 'task-1'").get())
      .toEqual({ title: "Local", revision: 2, dirty: 1, conflict: 0 })
    expect(sqlite.prepare("SELECT base_revision, status FROM board_sync_outbox WHERE id != 'old-outbox'").get())
      .toEqual({ base_revision: 2, status: "pending" })

    sqlite.exec(`
      INSERT INTO board_sync_conflicts (id, board_id, task_id, entity_type, entity_id, local_version, server_version)
      VALUES ('conflict-2', 'remote', 'task-1', 'task', 'task-1', '{"title":"Local"}',
        '{"id":"task-1","columnId":"column-1","title":"Server wins","description":"","position":0,"completed":true,"dueAt":null,"assigneeId":null,"participantIds":[],"revision":3,"updatedAt":"2026-08-28T00:01:00.000Z","deletedAt":null}');
    `)
    await expect(caller.remoteResolveConflict({ conflictId: "conflict-2", choice: "accept-remote" }))
      .resolves.toEqual({ resolved: true, choice: "accept-remote" })
    expect(sqlite.prepare("SELECT title, revision, completed, dirty, conflict FROM board_tasks WHERE id = 'task-1'").get())
      .toEqual({ title: "Server wins", revision: 3, completed: 1, dirty: 0, conflict: 0 })
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM board_sync_outbox").get()).toEqual({ count: 0 })
  })

  it("maps remote conflict references back to board-local entity IDs", async () => {
    sqlite.exec(`
      INSERT INTO boards (id, title, kind, sync_status)
      VALUES ('remote', 'Remote', 'remote', 'conflict');
      INSERT INTO board_members (id, board_id, member_key, display_name)
      VALUES ('local-member', 'remote', 'remote-member', 'Owner');
      INSERT INTO board_columns (id, board_id, remote_id, title, revision)
      VALUES ('local-column', 'remote', 'remote-column', 'Inbox', 1);
      INSERT INTO board_tasks
        (id, board_id, remote_id, column_id, title, revision, dirty, conflict)
      VALUES ('local-task', 'remote', 'remote-task', 'local-column', 'Local', 1, 1, 1);
      INSERT INTO board_sync_conflicts
        (id, board_id, task_id, entity_type, entity_id, local_version, server_version)
      VALUES (
        'mapped-conflict', 'remote', 'local-task', 'task', 'local-task',
        '{"title":"Local"}',
        '{"id":"remote-task","columnId":"remote-column","title":"Server","description":"","position":0,"completed":false,"dueAt":null,"assigneeId":"remote-member","participantIds":["remote-member"],"revision":2,"updatedAt":"2026-08-28T00:00:00.000Z","deletedAt":null}'
      );
    `)

    await expect(caller.remoteResolveConflict({
      conflictId: "mapped-conflict",
      choice: "accept-remote",
    })).resolves.toEqual({ resolved: true, choice: "accept-remote" })
    expect(sqlite.prepare(`
      SELECT remote_id, column_id, assignee_id, participant_ids
      FROM board_tasks WHERE id = 'local-task'
    `).get()).toEqual({
      remote_id: "remote-task",
      column_id: "local-column",
      assignee_id: "local-member",
      participant_ids: '["local-member"]',
    })
  })

  it("keeps a card's checklist: add, toggle, rename, reorder, delete with undo, per-board list", async () => {
    const board = await caller.create({ title: "Home" })
    const column = await caller.columnsCreate({ boardId: board.id, title: "Inbox" })
    const task = await caller.tasksCreate({ boardId: board.id, columnId: column.id, title: "Trip" })
    const other = await caller.tasksCreate({ boardId: board.id, columnId: column.id, title: "Other" })

    const a = await caller.subtasksAdd({ taskId: task.id, title: "  Tickets " })
    const b = await caller.subtasksAdd({ taskId: task.id, title: "Hotel" })
    const c = await caller.subtasksAdd({ taskId: task.id, title: "Bags", done: true })
    await caller.subtasksAdd({ taskId: other.id, title: "Elsewhere" })
    expect([a.position, b.position, c.position]).toEqual([0, 1, 2])
    expect(a.title).toBe("Tickets")
    await expect(caller.subtasksAdd({ taskId: task.id, title: "   " })).rejects.toThrow()

    expect((await caller.subtasksList({ taskId: task.id })).map((row) => [row.title, row.done]))
      .toEqual([["Tickets", 0], ["Hotel", 0], ["Bags", 1]])
    expect(await caller.subtasksList({ boardId: board.id })).toHaveLength(4)
    await expect(caller.subtasksList({})).rejects.toThrow()

    await caller.subtasksUpdate({ id: a.id, done: true })
    await caller.subtasksUpdate({ id: b.id, title: "Hotel Roma" })
    await caller.subtasksReorder({ taskId: task.id, ids: [c.id, a.id, b.id] })
    expect((await caller.subtasksList({ taskId: task.id })).map((row) => [row.title, row.done]))
      .toEqual([["Bags", 1], ["Tickets", 1], ["Hotel Roma", 0]])
    await expect(caller.subtasksReorder({ taskId: task.id, ids: [c.id, a.id] })).rejects.toThrow()
    await expect(caller.subtasksReorder({ taskId: task.id, ids: [c.id, a.id, "nope"] })).rejects.toThrow()

    await caller.subtasksDelete({ id: a.id })
    expect(await caller.subtasksList({ taskId: task.id })).toHaveLength(2)
    await caller.subtasksRestore({ id: a.id })
    expect(await caller.subtasksList({ taskId: task.id })).toHaveLength(3)

    // A new item goes after the last one; deleted cards hide their checklist.
    const d = await caller.subtasksAdd({ taskId: task.id, title: "Visa" })
    expect(d.position).toBe(3)
    await caller.tasksDelete({ id: other.id })
    expect(await caller.subtasksList({ boardId: board.id })).toHaveLength(4)
    await expect(caller.subtasksAdd({ taskId: other.id, title: "x" })).rejects.toThrow()
    // Local only: nothing is queued for sync.
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM board_sync_outbox").get()).toEqual({ count: 0 })
  })

  it("copies the checklist with its progress when a card is duplicated", async () => {
    const board = await caller.create({ title: "Home" })
    const column = await caller.columnsCreate({ boardId: board.id, title: "Inbox" })
    const task = await caller.tasksCreate({ boardId: board.id, columnId: column.id, title: "Trip" })
    const a = await caller.subtasksAdd({ taskId: task.id, title: "Tickets", done: true })
    await caller.subtasksAdd({ taskId: task.id, title: "Hotel" })
    const gone = await caller.subtasksAdd({ taskId: task.id, title: "Dropped" })
    await caller.subtasksDelete({ id: gone.id })
    const copy = await caller.tasksDuplicate({ id: task.id })
    expect((await caller.subtasksList({ taskId: copy.id })).map((row) => [row.title, row.done, row.position]))
      .toEqual([["Tickets", 1, 0], ["Hotel", 0, 1]])
    expect((await caller.subtasksList({ taskId: task.id })).map((row) => row.id)).toContain(a.id)
  })
})
