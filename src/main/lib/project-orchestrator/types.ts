import { z } from "zod"
import {
  AGENT_PROVIDER_IDS,
  isAgentProviderId,
  type AgentProviderId,
} from "../../../shared/provider-policy"
import {
  isCustomAcpProviderId,
  type CustomAcpProviderId,
} from "../../../shared/custom-acp"
import type { ProjectTaskStatus } from "../db/schema"

/**
 * Built-in agent provider or an ACP agent (`acp:<id>`): a user-defined one, or
 * a local model connection's Qwen Code wrapper (`acp:local-<connection>`).
 */
export type ProjectTaskProvider = AgentProviderId | CustomAcpProviderId

export function isProjectTaskProvider(value: unknown): value is ProjectTaskProvider {
  return isAgentProviderId(value) || isCustomAcpProviderId(value)
}

export const CHAT_KIND_PROJECT = "project"

/** Structured worker brief (adapted from kimi-swarm's worker-brief). */
export const taskBriefSchema = z.object({
  objective: z.string().min(1).max(4_000),
  context: z.string().max(8_000).optional(),
  inputFiles: z.array(z.string().max(500)).max(100).default([]),
  constraints: z.array(z.string().max(1_000)).max(50).default([]),
  successCriteria: z.array(z.string().max(1_000)).max(50).default([]),
  expectedOutput: z.string().max(2_000).optional(),
})
export type TaskBrief = z.infer<typeof taskBriefSchema>

export const taskTestResultSchema = z.object({
  command: z.string().max(500),
  result: z.enum(["pass", "fail", "skipped"]),
  notes: z.string().max(2_000).optional(),
})

export const taskVerificationSchema = z.object({
  checkId: z.string().min(1).max(200),
  runId: z.string().max(100).optional(),
  decision: z.string().max(40).optional(),
  evidence: z.string().max(500).optional(),
})
export type TaskVerification = z.infer<typeof taskVerificationSchema>

/** Structured worker report (adapted from kimi-swarm's worker-report). */
export const taskReportSchema = z.object({
  /** `waiting`: the task is not finished and not blocked, it waits for `wake` (see waiting.ts); never counts as done. */
  status: z.enum(["completed", "partial", "blocked", "waiting"]),
  summary: z.string().min(1).max(8_000),
  filesChanged: z.array(z.string().max(500)).max(500).default([]),
  tests: z.array(taskTestResultSchema).max(50).default([]),
  nextSteps: z.array(z.string().max(1_000)).max(50).default([]),
  /** What a `waiting` report waits for: Gora wakes the task with a message when any holds. */
  wake: z.object({
    tasks: z.array(z.string().min(1).max(200)).max(50).optional(),
    afterMinutes: z.number().int().min(1).max(24 * 60).optional(),
    untilFile: z.string().min(1).max(500).optional(),
    untilPid: z.number().int().min(1).optional(),
    subagents: z.boolean().optional(),
    backgroundJob: z.boolean().optional(),
    /** A release lock target the task queued for (release-lock.ts): woken when the lock is its turn. */
    releaseLock: z.string().min(1).max(80).optional(),
    /** The result is ready and only the owner has to look: the main chat is told, the owner is reminded (waiting.ts isOwnerReviewWait). */
    owner: z.boolean().optional(),
  }).optional(),
  /** The checks the report rests on, as `verify` answered them (cached or ran) with the evidence log: the orchestrator reads these instead of re-running. */
  verification: z.array(taskVerificationSchema).max(50).optional(),
  /** True when Gora built the report because the agent did not submit one. */
  generated: z.boolean().optional(),
  /** Server-owned identity of the turn that submitted this report. */
  runId: z.string().min(1).optional(),
})
export type TaskReport = z.infer<typeof taskReportSchema>

export const projectTaskProviderSchema = z.enum(AGENT_PROVIDER_IDS)

/** A task another task waits for. `implicit`: ordered after it only because their scope paths overlap (its failure does not fail this task). */
export interface TaskDependency {
  taskId: string
  implicit?: boolean
}

export interface ProjectTaskView {
  id: string
  projectId: string
  orchestratorChatId: string
  taskChatId: string
  taskSubChatId: string | null
  title: string
  brief: TaskBrief
  scopePaths: string[]
  /** Tasks that must be done before this one starts (empty = no prerequisites). */
  dependsOn: TaskDependency[]
  provider: ProjectTaskProvider
  model: string | null
  /** The system agent (`gora_agents.id`) the task runs as; null = a plain model. */
  agentId?: string | null
  /** Reasoning level chosen for the task (see shared/task-effort.ts); null = default. */
  effort?: string | null
  mode: "plan" | "agent"
  status: ProjectTaskStatus
  report: TaskReport | null
  lastError: string | null
  revision: number
  createdAt: number
  updatedAt: number
  startedAt: number | null
  finishedAt: number | null
  lastActivityAt: number | null
  branch?: string | null
  worktreePath?: string | null
  /** Read-only current execution, distinct from the persisted task decision. */
  execution?: {
    currentRunId: string | null
    activeRunIds: string[]
    reportIsCurrent: boolean
    provider?: string | null
    model?: string | null
    /** The model the provider reported for the current turn (`runs.resolved_model`). */
    resolvedModel?: string | null
  }
  previousReport?: TaskReport
}

export const ACTIVE_TASK_STATUSES: readonly ProjectTaskStatus[] = [
  "queued",
  "running",
  "needs_input",
  "stalled",
]

export const TERMINAL_TASK_STATUSES: readonly ProjectTaskStatus[] = [
  "done",
  "failed",
  "cancelled",
]
