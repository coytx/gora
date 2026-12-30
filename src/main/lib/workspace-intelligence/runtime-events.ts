import { createId } from "../db/utils"
import { workspaceStatement, type WorkspaceIntelligenceDatabase } from "./activity"

export type WorkspaceRuntimeStreamKind = "turn" | "run" | "cloud"

export interface AppendWorkspaceRuntimeEventInput {
  workspaceId: string
  subChatId?: string
  streamKind: WorkspaceRuntimeStreamKind
  streamId: string
  eventType: string
  sequence?: number
  idempotencyKey: string
  payload?: Record<string, unknown>
  occurredAt?: Date
}

export interface WorkspaceRuntimeEventRecord {
  id: string
  workspaceId: string
  subChatId?: string
  streamKind: WorkspaceRuntimeStreamKind
  streamId: string
  eventType: string
  sequence: number
  idempotencyKey: string
  payload: Record<string, unknown>
  occurredAt: Date
  createdAt: Date
}

type RuntimeEventRow = {
  id: string
  workspace_id: string
  sub_chat_id: string | null
  stream_kind: WorkspaceRuntimeStreamKind
  stream_id: string
  event_type: string
  sequence: number
  idempotency_key: string
  payload: string
  occurred_at: number
  created_at: number
}

function parsePayload(payload: string): Record<string, unknown> {
  const parsed = JSON.parse(payload)
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Workspace runtime event payload must be an object")
  }
  return parsed as Record<string, unknown>
}

function mapRuntimeEvent(row: RuntimeEventRow): WorkspaceRuntimeEventRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    ...(row.sub_chat_id ? { subChatId: row.sub_chat_id } : {}),
    streamKind: row.stream_kind,
    streamId: row.stream_id,
    eventType: row.event_type,
    sequence: row.sequence,
    idempotencyKey: row.idempotency_key,
    payload: parsePayload(row.payload),
    occurredAt: new Date(row.occurred_at),
    createdAt: new Date(row.created_at),
  }
}

export function appendWorkspaceRuntimeEvent(
  database: WorkspaceIntelligenceDatabase,
  input: AppendWorkspaceRuntimeEventInput,
): { event: WorkspaceRuntimeEventRecord; created: boolean } {
  if (!input.workspaceId.trim()) throw new Error("workspaceId is required")
  if (!input.streamId.trim()) throw new Error("streamId is required")
  if (!input.eventType.trim()) throw new Error("eventType is required")
  if (!input.idempotencyKey.trim()) {
    throw new Error("idempotencyKey is required")
  }

  const id = createId()
  const sequence = input.sequence ?? 0
  const occurredAt = input.occurredAt ?? new Date()
  const createdAt = new Date()
  const payload = JSON.stringify(input.payload ?? {})
  const result = workspaceStatement(
    database,
    `INSERT INTO workspace_runtime_events (
       id, workspace_id, sub_chat_id, stream_kind, stream_id, event_type,
       sequence, idempotency_key, payload, occurred_at, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(workspace_id, idempotency_key) DO NOTHING`,
  ).run(
    id,
    input.workspaceId,
    input.subChatId ?? null,
    input.streamKind,
    input.streamId,
    input.eventType,
    sequence,
    input.idempotencyKey,
    payload,
    occurredAt.getTime(),
    createdAt.getTime(),
  )
  const created = Number(result.changes) === 1
  const row = workspaceStatement(
    database,
    `SELECT * FROM workspace_runtime_events
     WHERE workspace_id = ? AND idempotency_key = ?`,
  ).get(input.workspaceId, input.idempotencyKey) as RuntimeEventRow | null
  if (!row) throw new Error("Workspace runtime event write disappeared")
  if (
    row.stream_kind !== input.streamKind ||
    row.stream_id !== input.streamId ||
    row.event_type !== input.eventType ||
    row.sequence !== sequence
  ) {
    throw new Error(
      `Workspace runtime event idempotency payload mismatch: ${input.idempotencyKey}`,
    )
  }
  return { event: mapRuntimeEvent(row), created }
}
