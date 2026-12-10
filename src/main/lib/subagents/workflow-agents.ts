/**
 * The inner agents of a Claude `Workflow` run, read from the CLI's own session files.
 *
 * A Workflow is a script the CLI runs in the background; its agents are not Gora runs (no `runs` row, no
 * activity snapshot), so the only record is `<CLAUDE_CONFIG_DIR>/projects/<cwd>/<session>/subagents/workflows/wf_<id>/`
 * with a `journal.jsonl` (`started` / `result` / `failed` per agent, with label and phase) and one
 * `agent-<id>.meta.json` + `agent-<id>.jsonl` per agent. This module turns them into rows for the
 * sub-agent lists (Hub header, task board, «Фоновые задачи»). Read only; it never writes.
 */
import fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"

export type WorkflowAgentStatus = "running" | "done" | "failed" | "interrupted"

export interface WorkflowAgentRow {
  agentId: string
  workflowId: string
  /** The script's label for the agent («discover:gpucloud»). */
  label: string
  phase: string | null
  status: WorkflowAgentStatus
  startedAt: number
  /** Set on finished rows only. */
  finishedAt: number | null
  model: string | null
  /** The agent's final answer (a `result` event), cut; null while it runs or when it failed. */
  output: string | null
}

type JournalState = "started" | "done" | "failed"

export interface JournalAgent {
  agentId: string
  label: string
  phase: string | null
  state: JournalState
  output: string | null
}

const OUTPUT_CHARS = 600

/** The agents of a journal, in the order they started; a later `result` / `failed` settles the `started` before it. */
export function parseWorkflowJournal(text: string): JournalAgent[] {
  const agents = new Map<string, JournalAgent>()
  for (const line of text.split("\n")) {
    if (!line.trim()) continue
    let event: Record<string, unknown>
    try { event = JSON.parse(line) } catch { continue }
    const agentId = typeof event.agentId === "string" ? event.agentId : null
    if (!agentId) continue
    if (event.type === "started") {
      agents.set(agentId, {
        agentId,
        label: typeof event.label === "string" && event.label ? event.label : agentId,
        phase: typeof event.phase === "string" && event.phase ? event.phase : null,
        state: "started",
        output: null,
      })
    } else if (event.type === "result" || event.type === "failed") {
      const agent = agents.get(agentId) ?? { agentId, label: agentId, phase: null, state: "started" as JournalState, output: null }
      agent.state = event.type === "result" ? "done" : "failed"
      if (event.type === "result" && typeof event.result === "string") {
        const result = event.result.trim()
        agent.output = result.length > OUTPUT_CHARS ? `${result.slice(0, OUTPUT_CHARS - 1)}…` : result || null
      }
      agents.set(agentId, agent)
    }
  }
  return [...agents.values()]
}

/**
 * How recent a write to the journal or an agent file must be for an unfinished agent to count as running. A process
 * can be alive (a tail, a turn) while an old workflow of the same sub-chat stays unfinished for good; without a recent
 * write that workflow is `interrupted`, never revived by the process of a newer one.
 */
export const WORKFLOW_RECENT_WRITE_MS = 5 * 60_000
/** Workflow directories read per call (the newest by journal write); older ones are history of no interest here. */
const WORKFLOWS_READ = 12

async function mtime(file: string): Promise<number | null> {
  try { return (await fsp.stat(file)).mtimeMs } catch { return null }
}

async function birth(file: string): Promise<number | null> {
  try {
    const stat = await fsp.stat(file)
    return stat.birthtimeMs > 0 ? Math.min(stat.birthtimeMs, stat.mtimeMs) : stat.mtimeMs
  } catch { return null }
}

async function modelOf(metaFile: string): Promise<string | null> {
  try {
    const meta = JSON.parse(await fsp.readFile(metaFile, "utf8")) as { model?: unknown }
    return typeof meta.model === "string" && meta.model ? meta.model : null
  } catch { return null }
}

/** Parsed journals by path, valid while the journal's mtime and size are unchanged (polled every few seconds). */
const journalCache = new Map<string, { key: string; agents: JournalAgent[] }>()
const JOURNAL_CACHE_MAX = 200

async function readJournal(file: string, stat: { mtimeMs: number; size: number }): Promise<JournalAgent[] | null> {
  const key = `${stat.mtimeMs}:${stat.size}`
  const cached = journalCache.get(file)
  if (cached?.key === key) return cached.agents
  let text: string
  try { text = await fsp.readFile(file, "utf8") } catch { return null }
  const agents = parseWorkflowJournal(text)
  if (journalCache.size >= JOURNAL_CACHE_MAX) journalCache.delete(journalCache.keys().next().value as string)
  journalCache.set(file, { key, agents })
  return agents
}

/** Every `subagents/workflows` directory of a config dir (one per CLI session and working directory). */
async function workflowRoots(configDir: string): Promise<string[]> {
  const roots: string[] = []
  const projects = path.join(configDir, "projects")
  let cwds: string[]
  try { cwds = await fsp.readdir(projects) } catch { return roots }
  for (const cwd of cwds) {
    let sessions: string[]
    try { sessions = await fsp.readdir(path.join(projects, cwd)) } catch { continue }
    for (const session of sessions) {
      const root = path.join(projects, cwd, session, "subagents", "workflows")
      if (fs.existsSync(root)) roots.push(root)
    }
  }
  return roots
}

/**
 * The workflow agents of one sub-chat's CLI sessions, newest first. An unfinished agent is `running` only while a
 * process of the sub-chat is alive (`alive`: a live tail or an active turn) AND its workflow wrote within
 * `WORKFLOW_RECENT_WRITE_MS`; otherwise `interrupted` (the process is gone, e.g. a restart, or the workflow is an old one).
 * Async, reads only the newest few workflow directories, and caches journals by mtime and size.
 */
export async function readWorkflowAgents(configDir: string, options: { alive: boolean; now?: number; limit?: number }): Promise<WorkflowAgentRow[]> {
  const now = options.now ?? Date.now()
  const found: Array<{ dir: string; workflowId: string; journal: string; stat: { mtimeMs: number; size: number } }> = []
  for (const root of await workflowRoots(configDir)) {
    let workflows: string[]
    try { workflows = (await fsp.readdir(root)).filter((name) => name.startsWith("wf_")) } catch { continue }
    for (const workflowId of workflows) {
      const dir = path.join(root, workflowId)
      const journal = path.join(dir, "journal.jsonl")
      try { found.push({ dir, workflowId, journal, stat: await fsp.stat(journal) }) } catch { continue }
    }
  }
  found.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs)
  const rows: WorkflowAgentRow[] = []
  for (const { dir, workflowId, journal, stat } of found.slice(0, WORKFLOWS_READ)) {
    const agents = await readJournal(journal, stat)
    if (!agents) continue
    const writes = await Promise.all(agents.map((agent) => mtime(path.join(dir, `agent-${agent.agentId}.jsonl`))))
    const lastWrite = Math.max(stat.mtimeMs, ...writes.map((write) => write ?? 0))
    const workflowAlive = options.alive && now - lastWrite < WORKFLOW_RECENT_WRITE_MS
    for (const [index, agent] of agents.entries()) {
      const meta = path.join(dir, `agent-${agent.agentId}.meta.json`)
      const startedAt = (await birth(meta)) ?? lastWrite
      const status: WorkflowAgentStatus = agent.state === "done" ? "done" : agent.state === "failed" ? "failed" : workflowAlive ? "running" : "interrupted"
      rows.push({
        agentId: agent.agentId,
        workflowId,
        label: agent.label,
        phase: agent.phase,
        status,
        startedAt,
        finishedAt: status === "running" ? null : writes[index] ?? lastWrite,
        model: await modelOf(meta),
        output: agent.output,
      })
    }
  }
  rows.sort((a, b) => b.startedAt - a.startedAt)
  return rows.slice(0, options.limit ?? 60)
}
