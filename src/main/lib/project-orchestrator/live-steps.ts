import type BetterSqlite from "better-sqlite3"
import { getSqlite } from "../db"
import { getTask } from "./repository"
import { getTaskExecutionView, stepLabel } from "./execution-view"
import { andThen, runEventLog, syncOnly, type Awaitable, type LiveCallRow, type LiveStepRows } from "../runs/event-log"
import { acpOutputText, isAcpDynamicToolName, parseAcpProxyInput, unwrapAcpCall, unwrapAcpToolOutput } from "../../../shared/acp-tool-unwrap"

/** One tool call of a task's current run, as the «Фоновые» panel draws it. */
export interface TaskLiveStep {
  id: string
  tool: string
  /** A short target: the file, command, pattern or address. */
  label: string | null
  /** ms since the epoch: when the call was recorded. */
  at: number
  /** The call has an answer (a result or an error). */
  done: boolean
  isError: boolean
  /** The few input fields a row needs, each cut short. */
  input: Record<string, string>
  /** What the agent called the step («ls …/gora-messages»), for ACP agents that run their own tools; null otherwise. */
  title?: string | null
  /** The result as text, cut short; null while the call has none (or the engine kept none). */
  output?: string | null
  /** Exit status of a command that reported one. */
  exitCode?: number | null
}

/** What a task is doing right now, read from the events of its current run (not from saved messages). */
export interface TaskLiveSteps {
  runId: string | null
  /** A run of the task is in flight. */
  live: boolean
  startedAt: number | null
  eventCount: number
  /** The newest event of the run or of a subagent under it: silence is measured from here. */
  lastEventAt: number | null
  /** Tool calls in total in this run, and the newest ones (oldest first). */
  stepCount: number
  steps: TaskLiveStep[]
  /** The newest call that has no answer yet. */
  current: { tool: string; label: string | null; since: number; title?: string | null } | null
  /** The end of what the agent wrote last. */
  textTail: string | null
}

export const LIVE_STEPS_LIMIT = 60
const INPUT_KEYS = ["file_path", "path", "command", "pattern", "url", "query", "description", "prompt"] as const
const INPUT_VALUE_MAX = 300
const OUTPUT_MAX = 1_500
/** More events than steps: an ACP agent announces one call many times, and every announcement is an event. */
const EVENTS_PER_STEP = 8
/** A result bigger than this (a whole file) is not read for the panel. */
const OUTPUT_PAYLOAD_MAX = 200_000
const TEXT_TAIL_MAX = 600

type InputFields = Parameters<typeof stepLabel>[0]

function clipOutput(text: string): string | null {
  const body = text.trimEnd()
  if (!body) return ""
  return body.length > OUTPUT_MAX ? `${body.slice(0, OUTPUT_MAX - 1)}…` : body
}

/** The text of a recorded result (the raw proxy shape or an unwrapped one); an error's own text when it has no output. */
function outputOf(output: unknown, errorText: string | null): string | null {
  const text = acpOutputText(unwrapAcpToolOutput(null, output).output)
  const stderr = output && typeof output === "object" && typeof (output as Record<string, unknown>).stderr === "string" ? ((output as Record<string, unknown>).stderr as string) : ""
  if (text !== null) return clipOutput(stderr && !text.trim() ? stderr : text)
  if (errorText) return clipOutput(errorText)
  if (output === undefined || output === null) return null
  return clipOutput(JSON.stringify(output) ?? "")
}

function exitOf(output: unknown): number | null {
  if (!output || typeof output !== "object") return null
  const record = output as Record<string, unknown>
  const metadata = record.metadata && typeof record.metadata === "object" ? (record.metadata as Record<string, unknown>) : {}
  for (const value of [record.exit_code, record.exitCode, metadata.exit, metadata.exitCode]) if (typeof value === "number") return value
  return null
}

function clip(value: unknown): string | null {
  if (typeof value !== "string") return null
  const text = value.trim()
  if (!text) return null
  return text.length > INPUT_VALUE_MAX ? `${text.slice(0, INPUT_VALUE_MAX - 1)}…` : text
}

/** The live steps of the run `runId` (and the silence of the subagents `childRunIds` under it), from any event log. */
export function loadRunLiveSteps(
  sqlite: BetterSqlite.Database,
  runId: string,
  childRunIds: readonly string[] = [],
  live = true,
): Awaitable<TaskLiveSteps> {
  const query = { runId, childRunIds, callsLimit: LIVE_STEPS_LIMIT * EVENTS_PER_STEP, outputPayloadMax: OUTPUT_PAYLOAD_MAX }
  return andThen(runEventLog(sqlite).liveStepRows(query), (rows) => buildLiveSteps(sqlite, runId, live, rows))
}

/** `loadRunLiveSteps` against the profile database, where it needs no waiting. */
export function readRunLiveSteps(
  sqlite: BetterSqlite.Database,
  runId: string,
  childRunIds: readonly string[] = [],
  live = true,
): TaskLiveSteps {
  return syncOnly(loadRunLiveSteps(sqlite, runId, childRunIds, live))
}

function buildLiveSteps(sqlite: BetterSqlite.Database, runId: string, live: boolean, rows: LiveStepRows): TaskLiveSteps {
  const calls = rows.calls as Array<LiveCallRow & InputFields>
  // The result of each call: a string, or the parts of it a row shows (the full text can be a whole file).
  const answered = new Map<string, { isError: boolean; output: string | null; exitCode: number | null }>()
  for (const row of rows.results) {
    if (typeof row.id !== "string") continue
    answered.set(row.id, { isError: row.type === "tool-output-error", output: null, exitCode: null })
    const entry = answered.get(row.id)!
    if (typeof row.body === "string") {
      try {
        const payload = JSON.parse(row.body) as { output?: unknown }
        entry.output = outputOf(payload.output, row.type === "tool-output-error" && typeof row.error_text === "string" ? row.error_text : null)
        entry.exitCode = exitOf(payload.output)
      } catch { /* a payload that does not parse has no text */ }
    } else if (typeof row.error_text === "string") entry.output = clipOutput(row.error_text)
  }
  const stepAt = new Map<string, number>()
  const steps: TaskLiveStep[] = []
  for (const call of calls) {
    if (typeof call.tool !== "string" || !call.tool) continue
    const id = typeof call.id === "string" && call.id ? call.id : `seq-${call.seq}`
    const input: Record<string, string> = {}
    let tool = call.tool
    let title: string | null = typeof call.acp_title === "string" && call.acp_title.trim() ? call.acp_title.trim() : null
    let fields: InputFields = call
    // An ACP agent's call before it was unwrapped (older runs): its tool is the library proxy, its facts are in the input.
    if (isAcpDynamicToolName(call.tool) && typeof call.proxy === "string") {
      try {
        const proxy = parseAcpProxyInput((JSON.parse(call.proxy) as { input?: unknown }).input)
        if (proxy) {
          const unwrapped = unwrapAcpCall(proxy)
          tool = unwrapped.tool ?? "Tool"
          title = unwrapped.title || null
          fields = unwrapped.input
        }
      } catch { /* an unreadable payload stays as the proxy */ }
    }
    for (const key of INPUT_KEYS) {
      const value = clip((fields as Record<string, unknown>)[key])
      if (value) input[key] = value
    }
    const label = stepLabel(fields) ?? (title && title !== tool ? title : null)
    const settled = answered.get(id)
    const step: TaskLiveStep = {
      id, tool, label, at: typeof call.at === "number" ? call.at : 0, done: settled !== undefined, isError: settled?.isError === true, input,
      title, output: settled?.output ?? null, exitCode: settled?.exitCode ?? null,
    }
    // An engine announces a call many times (input started, input complete, more input): one row, the newest facts, the first time.
    const earlier = stepAt.get(id)
    if (earlier !== undefined) {
      steps[earlier] = { ...step, at: steps[earlier]!.at }
      continue
    }
    stepAt.set(id, steps.length)
    steps.push(step)
  }
  if (steps.length > LIVE_STEPS_LIMIT) steps.splice(0, steps.length - LIVE_STEPS_LIMIT)
  const open = [...steps].reverse().find((step) => !step.done)
  const tail = rows.textDeltas.map((delta) => (typeof delta === "string" ? delta : "")).join("").trim()
  const started = sqlite.prepare("SELECT COALESCE(started_at, accepted_at) AS at FROM runs WHERE id = ?").get(runId) as { at: number | null } | undefined
  return {
    runId,
    live,
    startedAt: started?.at ?? null,
    eventCount: rows.eventCount,
    lastEventAt: rows.lastEventAt,
    stepCount: rows.total,
    steps,
    current: live && open ? { tool: open.tool, label: open.label, since: open.at, title: open.title } : null,
    textTail: tail ? (tail.length > TEXT_TAIL_MAX ? `…${tail.slice(-TEXT_TAIL_MAX)}` : tail) : null,
  }
}

/** The live steps of a task's current run; null when the task has no run yet. */
export function loadTaskLiveSteps(taskId: string, sqlite: BetterSqlite.Database = getSqlite()): Awaitable<TaskLiveSteps | null> {
  const task = getTask(taskId)
  if (!task) return null
  const view = getTaskExecutionView(task, sqlite)
  const runId = view.execution.currentRunId
  if (!runId) return null
  const active = view.execution.activeRunIds
  return loadRunLiveSteps(sqlite, runId, active.filter((id) => id !== runId), active.length > 0)
}

/** `loadTaskLiveSteps` against the profile database, where it needs no waiting. */
export function readTaskLiveSteps(taskId: string, sqlite: BetterSqlite.Database = getSqlite()): TaskLiveSteps | null {
  return syncOnly(loadTaskLiveSteps(taskId, sqlite))
}
