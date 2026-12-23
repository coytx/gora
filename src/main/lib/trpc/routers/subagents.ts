import { TRPCError } from "@trpc/server"
import { observable } from "@trpc/server/observable"
import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { promisify } from "node:util"
import simpleGit from "simple-git"
import { z } from "zod"
import { eq } from "drizzle-orm"
import { getDatabase, subChats } from "../../db"
import { createWorktree, stageAllAndCommit, worktreeExists } from "../../git/worktree"
import type { UIMessageChunk } from "../../claude"
import {
  projectAgentDirs,
  scanAgentsDirectory,
  userAgentDirs,
  BUILTIN_SUBAGENTS,
  type FileAgent,
} from "./agent-utils"
import { isDemoMode, runDemoChild } from "../../demo"
import { acpAdapter } from "../../engines/acp/adapter"
import { claudeAdapter } from "../../engines/claude/adapter"
import { runOpenAICompatibleChild } from "../../openai-compatible/child"
import { isOpenAICompatibleProviderId } from "../../../../shared/openai-compatible"
import { createLogger } from "../../log"
import { publicProcedure, router } from "../index"
import { assertDevicePath } from "../../device-file-scope"
import { hasAnyLiveClaudeTail } from "../../engines/claude/background-tail"
import { claudeConfigDirFor } from "../../engines/claude/config"
import { readWorkflowAgents } from "../../subagents/workflow-agents"
import { withoutHubChats } from "../device-hub-filter"
import {
  isTerminalSubagentStatus,
  type SubagentStatus,
} from "../../../../shared/subagent-activity"
import { subagentActivityRegistry } from "../../subagents/activity-registry"
import { subagentActivityService } from "../../subagents/activity-service"
import { withParentWake } from "../../subagents/parent-wake"
import { runEngineOf, runMovedOf, toBackgroundRun } from "../../subagents/background-runs"
import { startChildRun, type EngineAdapter } from "../../runs/engine"
import {
  getRunRegistry,
  type RunAttachment,
  type RunEngineContext,
  type RunOutcome,
  type StartRunResult,
} from "../../runs/registry"
import { isManagedSubagentProviderId, type ManagedSubagentProviderId, type ManagedSubagentSelection, type LegacySubagentSnapshot } from "../../../../shared/subagent-selection"
import { subagentPreferencesProcedures } from "./subagent-preferences"

/**
 * Sub-agents orchestrator (Cursor-like, all providers).
 *
 * Exposes a tRPC router that lists available agents and runs an isolated
 * subagent turn across Claude / Cursor / Codex / OpenCode / Qwen. Each run
 * streams a small, provider-agnostic chunk protocol so the UI can render
 * progress uniformly:
 *   { type: "start", runId, agentName, provider }
 *   { type: "text-delta", text }
 *   { type: "tool-start", toolName, input? }
 *   { type: "tool-end", toolName, output? }
 *   { type: "finish", runId, success }
 *   { type: "error", message }
 *
 * Provider spawning is the engine adapters' `runChild` (lib/engines): the
 * Claude adapter (createClaudeLaunch + managed delegation) and the ACP
 * adapter (Codex, Cursor, Kimi, OpenCode, Qwen, custom acp:<id> agents).
 */

const providerSchema = z.custom<ManagedSubagentProviderId>(isManagedSubagentProviderId, "Unsupported coding-subagent provider")
export type SubagentProvider = z.infer<typeof providerSchema>

const imageAttachmentSchema = z.object({
  base64Data: z.string(),
  mediaType: z.string(),
  filename: z.string().optional(),
})

type RunStatus = "running" | "completed" | "error"

function toCompatRunStatus(status: SubagentStatus): RunStatus {
  if (status === "failed") return "error"
  if (status === "succeeded" || status === "stopped") return "completed"
  return "running"
}

const execFileAsync = promisify(execFile)

// ── Plan orchestration types ──────────────────────────────────────────────

export type PlanChunk =
  | { type: "plan-start"; planId: string; branch: string; taskCount: number }
  | { type: "prep-start" }
  | { type: "prep-finish"; commit?: string }
  | { type: "prep-error"; message: string }
  | { type: "agent-start"; taskId: string; title: string }
  | { type: "agent-finish"; taskId: string; success: boolean }
  | { type: "agent-error"; taskId: string; message: string }
  | { type: "integration-start" }
  | { type: "integration-finish"; success: boolean }
  | { type: "integration-error"; message: string }
  | {
      type: "plan-complete"
      planId: string
      branch: string
      commit?: string
      summary: { total: number; succeeded: number; failed: number }
    }
  | { type: "error"; message: string }

type PlanStatus = "running" | "completed" | "error"

type PlanState = {
  planId: string
  branch: string
  status: PlanStatus
  startedAt: number
  taskCount: number
  succeeded: number
  failed: number
  controller: AbortController
}

const activePlans = new Map<string, PlanState>()

/** Prune finished plans older than 10 minutes so the registry does not grow forever. */
function pruneStalePlans(): void {
  const cutoff = Date.now() - 10 * 60 * 1000
  for (const [planId, plan] of activePlans) {
    if (plan.status !== "running" && plan.startedAt < cutoff) {
      activePlans.delete(planId)
    }
  }
}

/**
 * List agents available to subagent runs. Mirrors agentsRouter.list (filesystem
 * scan of .cursor/.claude/.codex project + user dirs, plus built-ins) so the
 * orchestrator and the agent picker stay in sync.
 */
const listAgentsProcedure = publicProcedure
  .input(z.object({ cwd: z.string().optional() }).optional())
  .query(async ({ ctx, input }) => {
    if (input?.cwd) assertDevicePath(ctx, input.cwd)
    const dirScans: Promise<FileAgent[]>[] = []
    if (input?.cwd) {
      for (const { dir } of projectAgentDirs(input.cwd)) {
        dirScans.push(scanAgentsDirectory(dir, "project", input.cwd))
      }
    }
    for (const { dir } of userAgentDirs()) {
      dirScans.push(scanAgentsDirectory(dir, "user"))
    }
    const fileAgentsArrays = await Promise.all(dirScans)
    const fileAgents = fileAgentsArrays.flat()

    const byName = new Map<string, FileAgent & { builtin?: boolean }>()
    for (const agent of fileAgents) {
      if (!byName.has(agent.name)) byName.set(agent.name, agent)
    }
    for (const builtin of BUILTIN_SUBAGENTS) {
      if (!byName.has(builtin.name)) {
        byName.set(builtin.name, {
          ...builtin,
          builtin: true,
          source: "user",
          path: `(built-in) ${builtin.name}`,
        })
      }
    }

    const order = { project: 0, user: 1, plugin: 2 } as const
    return Array.from(byName.values()).sort((a, b) => {
      const aBuiltin = a.builtin ? 1 : 0
      const bBuiltin = b.builtin ? 1 : 0
      if (aBuiltin !== bBuiltin) return aBuiltin - bBuiltin
      return (order[a.source] ?? 2) - (order[b.source] ?? 2)
    })
  })

type OrchestratorChunk =
  | { type: "start"; runId: string; agentName: string | undefined; provider: SubagentProvider }
  | { type: "text-delta"; text: string }
  | { type: "tool-start"; toolName: string; toolCallId?: string; input?: unknown }
  | { type: "tool-end"; toolName: string; toolCallId?: string; output?: unknown; isError?: boolean }
  | { type: "finish"; runId: string; success: boolean }
  | { type: "error"; message: string }

/**
 * Map an AI SDK UIMessageChunk (the shared shape produced by both the Claude
 * transformer and ACP `toUIMessageStream`) to the orchestrator chunk protocol.
 * `toolNameById` maps toolCallId -> toolName (tool-output-available lacks the
 * name, so we look it up from the earlier tool-input-* chunks).
 */
export function mapUIMessageChunk(
  chunk: UIMessageChunk,
  ctx: { toolNameById: Map<string, string> },
): OrchestratorChunk | null {
  switch (chunk.type) {
    case "text-delta":
      return { type: "text-delta", text: chunk.delta }
    case "tool-input-start":
      ctx.toolNameById.set(chunk.toolCallId, chunk.toolName)
      // The call id travels with every chunk: one call is announced twice (input started, input complete), and
      // the activity record pairs both announcements and the result by this id.
      return { type: "tool-start", toolName: chunk.toolName, toolCallId: chunk.toolCallId }
    case "tool-input-available":
      ctx.toolNameById.set(chunk.toolCallId, chunk.toolName)
      return { type: "tool-start", toolName: chunk.toolName, toolCallId: chunk.toolCallId, input: chunk.input }
    case "tool-output-available": {
      const toolName = ctx.toolNameById.get(chunk.toolCallId) ?? "unknown"
      return { type: "tool-end", toolName, toolCallId: chunk.toolCallId, output: chunk.output }
    }
    case "tool-output-error": {
      const toolName = ctx.toolNameById.get(chunk.toolCallId) ?? "unknown"
      return { type: "tool-end", toolName, toolCallId: chunk.toolCallId, output: chunk.errorText, isError: true }
    }
    case "error":
      return { type: "error", message: chunk.errorText }
    case "auth-error":
      return { type: "error", message: chunk.errorText }
    default:
      return null
  }
}

// ── Durable subagent runs (server-runtime slice S12) ─────────────────────────
// A subagent spawned by a chat turn's Task tool is a child run in the
// RunRegistry: target "subagent", recorded under the parent's sub-chat with
// `parentRunId` = the parent run, never claiming that sub-chat (no supersede,
// no stream pointer, no user message). Its UIMessageChunks are persisted as
// run_events; the orchestrator-chunk protocol of `subagents.run` is derived
// from them for viewers and for the in-memory activity registry. Cancelling
// either the durable run or the activity-registry run aborts the attempt.

/** The chat turn that spawned a subagent (recorded as the child run's lineage). */
export interface SubagentLineage {
  subChatId: string
  chatId: string
  parentRunId?: string
}

/** Provider dispatch of one subagent attempt; tests replace it with a fake. */
type SubagentProviderRunner = (
  input: RunInput,
  signal: AbortSignal,
  ctx: StreamCtx,
  emit: EmitFn,
  raw?: RawEmitFn,
) => Promise<void>

/** Provider dispatch of one subagent attempt (exported for the demo-mode tests). */
export async function runProviderSubagent(
  input: RunInput,
  signal: AbortSignal,
  ctx: StreamCtx,
  emit: EmitFn,
  raw?: RawEmitFn,
): Promise<void> {
  // Demo mode: a canned child result, no provider spawned. Guarded here and not
  // only through the test seam: runPlan calls this function directly.
  if (isDemoMode()) {
    await runDemoChild({
      signal,
      emit: (chunk) => {
        raw?.(chunk)
        const mapped = mapUIMessageChunk(chunk, ctx)
        if (mapped) emit(mapped)
      },
    })
    return
  }
  if (input.provider === "claude-code") {
    await runClaudeSubagent(input, signal, ctx, emit, raw)
  } else if (isOpenAICompatibleProviderId(input.provider)) {
    await runApiAgentSubagent(input, signal, ctx, emit, raw)
  } else {
    await runAcpFamilySubagent(input, signal, ctx, emit, raw)
  }
}

let subagentProviderRunner: SubagentProviderRunner = runProviderSubagent

/** Tests drive `subagents.run` with a fake provider runner; `null` restores the real dispatch. */
export function setSubagentProviderRunnerForTests(runner: SubagentProviderRunner | null): void {
  subagentProviderRunner = runner ?? runProviderSubagent
}

function subagentOutcome(
  status: SubagentStatus,
  statusReason: string | undefined,
  aborted: boolean,
): RunOutcome {
  if (status === "succeeded") return { status: "completed" }
  if (status === "stopped") return { status: "cancelled", errorText: statusReason ?? null }
  if (status === "failed") return { status: "failed", errorText: statusReason ?? "Subagent failed" }
  return aborted ? { status: "cancelled" } : { status: "completed" }
}

/**
 * Engine of a durable subagent run: one attempt through the activity service
 * (so the subagents widget sees it) whose abort is linked both ways with the
 * durable run's controller.
 */
async function runSubagentEngine(
  input: RunInput,
  lineage: SubagentLineage,
  run: RunEngineContext,
): Promise<RunOutcome> {
  const snapshot = await subagentActivityService.run(
    {
      runId: input.runId,
      provider: input.provider,
      model: input.model,
      prompt: input.prompt,
      cwd: input.cwd,
      agentName: input.agentName,
      taskTitle: typeof input.requestedSelection?.description === "string" ? input.requestedSelection.description : undefined,
      mode: input.mode,
      parentRunId: lineage.parentRunId,
      parentChatId: lineage.chatId,
    },
    async ({ controller, signal, emit: registryEmit }) => {
      const onRunAbort = () => controller.abort()
      const onAttemptAbort = () => run.abortController.abort()
      if (run.signal.aborted) onRunAbort()
      else run.signal.addEventListener("abort", onRunAbort, { once: true })
      if (signal.aborted) onAttemptAbort()
      else signal.addEventListener("abort", onAttemptAbort, { once: true })

      const owned = () => subagentActivityService.isOwner(input.runId, controller)
      const emitMapped = (chunk: OrchestratorChunk) => {
        if (owned()) registryEmit(chunk)
      }
      const emitRaw = (chunk: UIMessageChunk) => {
        if (owned()) run.sink.emit(chunk)
      }
      const ctx: StreamCtx = { toolNameById: new Map<string, string>(), reportModel: (model) => run.recordResolvedModel?.(model) }

      try {
        emitMapped({
          type: "start",
          runId: input.runId,
          agentName: input.agentName,
          provider: input.provider,
        })
        await subagentProviderRunner({ ...input, managedParent: { runId: run.runId, subChatId: lineage.subChatId, chatId: lineage.chatId, ...(input.serviceJob ? { serviceJob: true as const } : {}) } }, signal, ctx, emitMapped, emitRaw)
        emitMapped({ type: "finish", runId: input.runId, success: !signal.aborted })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        console.error(`[subagents] run ${input.runId} failed:`, error)
        emitMapped({ type: "error", message })
        emitRaw({ type: "error", errorText: message })
        emitMapped({ type: "finish", runId: input.runId, success: false })
        if (!signal.aborted) throw error
      } finally {
        run.signal.removeEventListener("abort", onRunAbort)
        signal.removeEventListener("abort", onAttemptAbort)
      }
    },
  )
  return subagentOutcome(snapshot.status, snapshot.statusReason, run.signal.aborted)
}

/**
 * Accept a subagent attempt as a durable child run of `lineage.parentRunId`.
 * Synchronous: provider availability is checked by the attempt itself (as
 * before), so acceptance never waits on a provider.
 */
export function startSubagentRun(input: RunInput, lineage: SubagentLineage): StartRunResult {
  return startChildRun(input, lineage, (run) => runSubagentEngine(input, lineage, run))
}

/**
 * `subagents.run` over a durable child run: start, then attach as a viewer
 * that maps the persisted UIMessageChunks to the orchestrator-chunk protocol.
 * Unsubscribing only detaches, unless the caller owns the run (main-process
 * callers such as the subagent bridge: identity "internal").
 */
function runDurableSubagent(input: RunInput, lineage: SubagentLineage, ownsRun: boolean) {
  return observable<OrchestratorChunk>((emit) => {
    let isActive = true
    const safeEmit = (chunk: OrchestratorChunk) => {
      if (!isActive) return
      try {
        emit.next(chunk)
      } catch {
        isActive = false
      }
    }
    const safeComplete = () => {
      if (!isActive) return
      isActive = false
      try {
        emit.complete()
      } catch {
        /* ignore double completion */
      }
    }

    const registry = getRunRegistry()
    let started: StartRunResult
    try {
      started = startSubagentRun(input, lineage)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.error(`[subagents] run ${input.runId} could not start:`, error)
      safeEmit({ type: "error", message })
      safeEmit({ type: "finish", runId: input.runId, success: false })
      safeComplete()
      return () => {}
    }
    const runId = started.runId

    const ctx: StreamCtx = { toolNameById: new Map<string, string>() }
    safeEmit({
      type: "start",
      runId: input.runId,
      agentName: input.agentName,
      provider: input.provider,
    })
    let attachment: RunAttachment | null = null
    try {
      attachment = registry.attach(runId, 0, {
        next: (event) => {
          if (event.type !== "event") return
          const mapped = mapUIMessageChunk(event.event, ctx)
          if (mapped) safeEmit(mapped)
        },
        complete: () => {
          const success = registry.get(runId)?.status === "completed"
          safeEmit({ type: "finish", runId: input.runId, success })
          safeComplete()
        },
      })
    } catch (error) {
      emit.error(
        error instanceof TRPCError
          ? error
          : new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: String(error), cause: error }),
      )
    }

    return () => {
      isActive = false
      attachment?.detach()
      if (ownsRun) registry.cancel(runId, "Owner unsubscribed")
    }
  })
}

// A subagent that waits for its own children has no events of its own: the activity sweep leaves it alone while they run.
subagentActivityRegistry.setLiveChildrenProbe((runId) =>
  getRunRegistry().listChildren(runId).some((child) => child.status === "accepted" || child.status === "running"))

export const subagentsRouter = router({
  ...subagentPreferencesProcedures,
  list: listAgentsProcedure,

  activeRuns: publicProcedure.query(({ ctx }) => {
    const cutoff = Date.now() - 10 * 60 * 1000
    const recent = subagentActivityRegistry.list().filter((run) => {
      if (!isTerminalSubagentStatus(run.status)) return true
      const end = run.finishedAt ?? run.startedAt ?? run.createdAt
      return end >= cutoff
    })
    // A restricted device without the hub never sees runs of a Hub chat.
    return withoutHubChats(ctx, recent, (run) => run.parentChatId ?? getRunRegistry().get(run.runId)?.chatId)
      .map((run) => ({
        runId: run.runId,
        agentName: run.agentName,
        provider: run.provider,
        status: toCompatRunStatus(run.status),
        startedAt: run.startedAt ?? run.createdAt,
      }))
  }),

  /**
   * Subagent runs of these chats for the «Фоновые задачи» panel, newest
   * first: the durable rows (finished runs survive restarts) overlaid with
   * the live activity snapshot while it exists.
   */
  backgroundRuns: publicProcedure
    .input(
      z.object({
        chatIds: z.array(z.string()).max(500),
        limit: z.number().int().min(1).max(500).default(200),
        /** Finished runs that ended before this time are left out («Очистить» hides them anyway). */
        since: z.number().int().nonnegative().nullish(),
      }),
    )
    .query(({ input, ctx }) => {
      const registry = getRunRegistry()
      const since = input.since ?? null
      return withoutHubChats(ctx, registry.listSubagentRuns(input.chatIds, input.limit), (record) => record.chatId)
        .map((record) => toBackgroundRun(record, registry.getInput(record.id), subagentActivityRegistry.get(record.id)))
        .filter((run) => since === null || run.finishedAt === null || run.finishedAt > since)
    }),

  /**
   * The inner agents of the Claude `Workflow` runs of a chat's sub-chats (they have no run row: read from the CLI's
   * session files) and whether a CLI process of the chat is still alive in the background. Read only.
   */
  workflowAgents: publicProcedure
    .input(z.object({ chatId: z.string() }))
    .query(async ({ input, ctx }) => {
      if (withoutHubChats(ctx, [input.chatId], (id) => id).length === 0) return { agents: [], processAlive: false }
      const db = getDatabase()
      const subChatRows = db.select({ id: subChats.id }).from(subChats).where(eq(subChats.chatId, input.chatId)).all()
      const active = new Set(getRunRegistry().listActive().filter((run) => run.chatId === input.chatId).map((run) => run.subChatId))
      // `processAlive` is a live CLI tail only: another run of the chat says nothing about a shell's own process
      let processAlive = false
      const perSubChat = await Promise.all(subChatRows.map((row) => {
        const tail = hasAnyLiveClaudeTail(row.id)
        processAlive ||= tail
        // The turn counts as a sign of life too, but the workflow must also have written recently (see readWorkflowAgents)
        return readWorkflowAgents(claudeConfigDirFor(row.id), { alive: tail || active.has(row.id) })
      }))
      const agents = perSubChat.flat()
      agents.sort((a, b) => b.startedAt - a.startedAt)
      return { agents: agents.slice(0, 60), processAlive }
    }),

  /**
   * The step-by-step activity of one subagent run (text, thinking, tool calls) for the helper view in the right
   * panel. Null when the run has no live record (it ended before the last restart): the panel then shows its row only.
   */
  runActivity: publicProcedure
    .input(z.object({ runId: z.string() }))
    .query(({ input, ctx }) => {
      const snapshot = subagentActivityRegistry.get(input.runId)
      if (!snapshot) return null
      const visible = withoutHubChats(ctx, [snapshot], (run) => run.parentChatId ?? getRunRegistry().get(run.runId)?.chatId)
      if (visible.length === 0) return null
      return {
        runId: snapshot.runId,
        agentName: snapshot.agentName,
        taskTitle: snapshot.taskTitle ?? null,
        provider: snapshot.provider,
        ...runEngineOf(getRunRegistry().get(snapshot.runId) ?? { resolvedModel: null }, getRunRegistry().getInput(snapshot.runId), snapshot),
        status: snapshot.status,
        finished: isTerminalSubagentStatus(snapshot.status),
        events: snapshot.events,
      }
    }),

  /**
   * The runs of one sub-chat's Task calls, by the Task's idempotency key, with the engine each runs on: how the
   * chat row of a Task names its model. Only runs started by a Task call have a key.
   */
  taskRuns: publicProcedure
    .input(z.object({ chatId: z.string(), subChatId: z.string() }))
    .query(({ input, ctx }) => {
      const registry = getRunRegistry()
      return withoutHubChats(ctx, registry.listSubagentRuns([input.chatId], 200), (record) => record.chatId)
        .filter((record) => record.subChatId === input.subChatId)
        .flatMap((record) => {
          const runInput = registry.getInput(record.id)
          const key = runInput?.taskKey
          if (typeof key !== "string" || !key) return []
          return [{
            runId: record.id, taskKey: key, provider: record.provider, startedAt: record.startedAt ?? record.acceptedAt,
            ...runEngineOf(record, runInput, subagentActivityRegistry.get(record.id)),
            moved: runMovedOf(runInput),
          }]
        })
    }),

  cancel: publicProcedure
    .input(z.object({ runId: z.string() }))
    .mutation(({ input }) => {
      const run = getRunRegistry().get(input.runId)
      // The owner stopped it: its chat is not continued for it, even when the server is preparing an update.
      if (run) withParentWake((wake) => wake.seen(run.subChatId, [run.id]))
      return { cancelled: subagentActivityService.cancel(input.runId, "user") }
    }),

  run: publicProcedure
    .input(
      z.object({
        runId: z.string(),
        provider: providerSchema,
        model: z.string().optional(),
        prompt: z.string(),
        cwd: z.string(),
        agentName: z.string().optional(),
        images: z.array(imageAttachmentSchema).optional(),
        mode: z.enum(["plan", "agent"]).default("agent"),
        // Lineage (S12): the chat turn whose Task tool spawns this subagent.
        // With a sub-chat the attempt is a durable child run (target
        // "subagent", `parentRunId`); without one it stays an in-memory
        // activity-registry run exactly as before.
        subChatId: z.string().optional(),
        chatId: z.string().optional(),
        parentRunId: z.string().optional(),
      }),
    )
    .subscription(({ input, ctx }) => {
      assertDevicePath(ctx, input.cwd)
      const runInput: RunInput = {
        runId: input.runId,
        provider: input.provider,
        model: input.model,
        prompt: input.prompt,
        cwd: input.cwd,
        agentName: input.agentName,
        images: input.images,
        mode: input.mode,
      }
      if (input.subChatId && input.chatId) {
        return runDurableSubagent(
          runInput,
          { subChatId: input.subChatId, chatId: input.chatId, parentRunId: input.parentRunId },
          ctx.identity.kind === "internal",
        )
      }
      return observable<OrchestratorChunk>((emit) => {
        let isActive = true
        let attemptController: AbortController | undefined

        const safeEmit = (chunk: OrchestratorChunk) => {
          if (!isActive) return
          try {
            emit.next(chunk)
          } catch {
            isActive = false
          }
        }
        const safeComplete = () => {
          if (!isActive) return
          isActive = false
          try {
            emit.complete()
          } catch {
            /* ignore double completion */
          }
        }

        void subagentActivityService
          .run(
            {
              runId: input.runId,
              provider: input.provider,
              model: input.model,
              prompt: input.prompt,
              cwd: input.cwd,
              agentName: input.agentName,
              mode: input.mode,
            },
            async ({ controller, signal, emit: registryEmit }) => {
              attemptController = controller
              const dualEmit = (chunk: OrchestratorChunk) => {
                if (!subagentActivityService.isOwner(input.runId, controller)) {
                  return
                }
                registryEmit(chunk)
                safeEmit(chunk)
              }

              dualEmit({
                type: "start",
                runId: input.runId,
                agentName: input.agentName,
                provider: input.provider,
              })

              const ctx = { toolNameById: new Map<string, string>() }

              try {
                await subagentProviderRunner(runInput, signal, ctx, dualEmit)

                const success = !signal.aborted
                dualEmit({ type: "finish", runId: input.runId, success })
              } catch (error) {
                const message =
                  error instanceof Error ? error.message : String(error)
                console.error(`[subagents] run ${input.runId} failed:`, error)
                dualEmit({ type: "error", message })
                dualEmit({
                  type: "finish",
                  runId: input.runId,
                  success: false,
                })
                if (!signal.aborted) throw error
              }
            },
          )
          .finally(() => {
            safeComplete()
          })

        return () => {
          isActive = false
          if (attemptController) {
            subagentActivityService.cancelOwned(
              input.runId,
              attemptController,
              "user",
            )
          }
        }
      })
    }),

  runPlan: publicProcedure
    .input(
      z.object({
        planId: z.string(),
        cwd: z.string(),
        branch: z.string(),
        base: z.string().optional(),
        worktreePath: z.string().optional(),
        provider: providerSchema,
        model: z.string().optional(),
        mode: z.enum(["plan", "agent"]).default("agent"),
        prep: z.object({ prompt: z.string() }).optional(),
        tasks: z.array(
          z.object({
            id: z.string(),
            title: z.string(),
            prompt: z.string(),
            files: z.array(z.string()).optional(),
          }),
        ),
        integration: z
          .object({ prompt: z.string(), buildCommand: z.string().optional() })
          .optional(),
      }),
    )
    .subscription(({ ctx, input }) => {
      assertDevicePath(ctx, input.cwd)
      if (input.worktreePath !== undefined) assertDevicePath(ctx, input.worktreePath)
      return observable<PlanChunk>((emit) => {
        const controller = new AbortController()
        let isActive = true

        const safeEmit = (chunk: PlanChunk) => {
          if (!isActive) return
          try {
            emit.next(chunk)
          } catch {
            isActive = false
          }
        }
        const safeComplete = () => {
          if (!isActive) return
          isActive = false
          try {
            emit.complete()
          } catch {
            /* ignore double completion */
          }
        }

        // Supersede any existing plan with the same id (defensive).
        const existing = activePlans.get(input.planId)
        if (existing) existing.controller.abort()

        activePlans.set(input.planId, {
          planId: input.planId,
          branch: input.branch,
          status: "running",
          startedAt: Date.now(),
          taskCount: input.tasks.length,
          succeeded: 0,
          failed: 0,
          controller,
        })

        const streamCtx = { toolNameById: new Map<string, string>() }
        const agentsCwdRef = { value: input.cwd }

        const runOne = async (
          prompt: string,
          agentName?: string,
        ): Promise<{ success: boolean; message?: string }> => {
          const runInput: RunInput = {
            runId: randomUUID(),
            provider: input.provider,
            model: input.model,
            prompt,
            cwd: agentsCwdRef.value,
            agentName,
            mode: input.mode,
          }
          let success = true
          let message: string | undefined
          const wrappedEmit = (chunk: OrchestratorChunk) => {
            if (chunk.type === "error") {
              success = false
              message = chunk.message
            }
          }
          try {
            await runProviderSubagent(runInput, controller.signal, streamCtx, wrappedEmit)
          } catch (err) {
            success = false
            message = err instanceof Error ? err.message : String(err)
          }
          return { success, message }
        }

        ;(async () => {
          let succeeded = 0
          let failed = 0
          try {
            // a. Compute worktree path + create (or reuse).
            const worktreePath =
              input.worktreePath ??
              join(input.cwd, ".worktrees", input.branch.replace(/\//g, "-"))
            const base = input.base ?? "origin/main"
            try {
              await createWorktree(input.cwd, input.branch, worktreePath, base)
            } catch (err) {
              const exists = await worktreeExists(input.cwd, worktreePath).catch(
                () => false,
              )
              if (!exists) throw err
            }
            agentsCwdRef.value = worktreePath

            // b. plan-start
            safeEmit({
              type: "plan-start",
              planId: input.planId,
              branch: input.branch,
              taskCount: input.tasks.length,
            })

            // d. Prep phase
            if (input.prep) {
              safeEmit({ type: "prep-start" })
              const res = await runOne(input.prep.prompt, "prep")
              if (!res.success) {
                safeEmit({
                  type: "prep-error",
                  message: res.message ?? "prep agent failed",
                })
              } else {
                try {
                  const { head: commit } = await stageAllAndCommit(worktreePath, "prep: setup worktree + ownership")
                  safeEmit({ type: "prep-finish", commit })
                } catch (err) {
                  safeEmit({
                    type: "prep-error",
                    message: err instanceof Error ? err.message : String(err),
                  })
                }
              }
            }

            // e. Narrow agents phase (parallel)
            await Promise.allSettled(
              input.tasks.map(async (task) => {
                safeEmit({
                  type: "agent-start",
                  taskId: task.id,
                  title: task.title,
                })
                const filesHint =
                  task.files && task.files.length > 0
                    ? task.files.join(", ")
                    : "(none)"
                const augmented = `You are working in an isolated worktree. Only touch these files (advisory): ${filesHint}. Task: ${task.title}\n${task.prompt}`
                const res = await runOne(augmented, task.title)
                if (res.success) {
                  succeeded++
                  safeEmit({
                    type: "agent-finish",
                    taskId: task.id,
                    success: true,
                  })
                } else {
                  failed++
                  safeEmit({
                    type: "agent-error",
                    taskId: task.id,
                    message: res.message ?? "agent failed",
                  })
                }
              }),
            )

            // f. Snapshot commit of narrow agent work
            try {
              await stageAllAndCommit(worktreePath, "wip: narrow agents snapshot")
            } catch (err) {
              console.error("[subagents] snapshot commit failed:", err)
            }

            // g. Integration phase
            if (input.integration) {
              safeEmit({ type: "integration-start" })
              const taskList = input.tasks
                .map((t) => `- ${t.title}`)
                .join("\n")
              const allFiles = Array.from(
                new Set(input.tasks.flatMap((t) => t.files ?? [])),
              ).join(", ")
              const integrationPrompt = `Integration phase. Tasks completed:\n${taskList}\nFiles touched (advisory): ${allFiles || "(none)"}\nResolve conflicts and ensure the project builds.\n${input.integration.prompt}`
              const res = await runOne(integrationPrompt, "integration")

              let integrationError: string | undefined
              if (!res.success) {
                integrationError = res.message ?? "integration agent failed"
              }
              if (input.integration.buildCommand) {
                try {
                  await execFileAsync(
                    input.integration.buildCommand,
                    [],
                    {
                      cwd: worktreePath,
                      shell: true,
                      timeout: 600_000,
                    },
                  )
                } catch (err) {
                  integrationError = `build failed: ${err instanceof Error ? err.message : String(err)}`
                }
              }
              try {
                await stageAllAndCommit(worktreePath, "integrate: merge narrow agents")
              } catch (err) {
                console.error("[subagents] integration commit failed:", err)
              }
              if (integrationError) {
                safeEmit({ type: "integration-error", message: integrationError })
              } else {
                safeEmit({ type: "integration-finish", success: true })
              }
            }

            // h. Final commit revparse
            let finalCommit: string | undefined
            try {
              const git = simpleGit(worktreePath)
              finalCommit = (await git.revparse("HEAD")).trim()
            } catch {
              /* ignore */
            }

            const planState = activePlans.get(input.planId)
            if (planState) {
              planState.status = "completed"
              planState.succeeded = succeeded
              planState.failed = failed
            }

            safeEmit({
              type: "plan-complete",
              planId: input.planId,
              branch: input.branch,
              commit: finalCommit,
              summary: {
                total: input.tasks.length,
                succeeded,
                failed,
              },
            })
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err)
            console.error(`[subagents] plan ${input.planId} failed:`, err)
            safeEmit({ type: "error", message })
            const planState = activePlans.get(input.planId)
            if (planState) {
              planState.status = "error"
              planState.succeeded = succeeded
              planState.failed = failed
            }
            safeEmit({
              type: "plan-complete",
              planId: input.planId,
              branch: input.branch,
              summary: {
                total: input.tasks.length,
                succeeded,
                failed,
              },
            })
          } finally {
            safeComplete()
          }
        })()

        return () => {
          isActive = false
          controller.abort()
        }
      })
    }),

  cancelPlan: publicProcedure
    .input(z.object({ planId: z.string() }))
    .mutation(({ input }) => {
      const plan = activePlans.get(input.planId)
      if (!plan) return { cancelled: false }
      plan.controller.abort()
      return { cancelled: true }
    }),

  activePlans: publicProcedure.query(() => {
    pruneStalePlans()
    return Array.from(activePlans.values()).map((plan) => ({
      planId: plan.planId,
      branch: plan.branch,
      status: plan.status,
      startedAt: plan.startedAt,
      taskCount: plan.taskCount,
      succeeded: plan.succeeded,
      failed: plan.failed,
    }))
  }),
})

// ── Provider runners ──────────────────────────────────────────────────────

type RunInput = {
  runId: string
  provider: SubagentProvider
  model?: string
  /** A managed Task's own level (validated by the selection resolver). */
  effort?: string
  prompt: string
  cwd: string
  agentName?: string
  images?: Array<{ base64Data: string; mediaType: string; filename?: string }>
  mode: "plan" | "agent"
  clientMessageId?: string
  requestHash?: string
  selection?: ManagedSubagentSelection
  legacySubagentSelection?: LegacySubagentSnapshot
  requestedSelection?: Record<string, unknown>
  taskKey?: string
  /** A service job's helper (src/main/lib/service-jobs): it gets the project tools its feature registered. */
  serviceJob?: { kind: string; title: string }
  managedParent?: { runId: string; subChatId: string; chatId: string; serviceJob?: true }
}

type EmitFn = (chunk: OrchestratorChunk) => void
/** Receives every UIMessageChunk before orchestrator mapping (durable runs persist them). */
type RawEmitFn = (chunk: UIMessageChunk) => void
type StreamCtx = { toolNameById: Map<string, string>; reportModel?: (model: string) => void }

/** One provider child run (Claude or the ACP family), its raw chunks mapped to the orchestrator protocol. */
function runChildOn(adapter: EngineAdapter<any, any>) {
  return async (input: RunInput, signal: AbortSignal, ctx: StreamCtx, emit: EmitFn, raw?: RawEmitFn): Promise<void> => {
    await adapter.runChild!({
      input,
      signal,
      log: createLogger(`subagent:${input.runId.slice(-8)}`),
      ...(ctx.reportModel ? { reportModel: ctx.reportModel } : {}),
      emit: (chunk) => {
        raw?.(chunk)
        const mapped = mapUIMessageChunk(chunk, ctx)
        if (mapped) emit(mapped)
      },
    })
  }
}

/** Claude Code subagent: the Claude adapter's child run (createClaudeLaunch + managed delegation). */
const runClaudeSubagent = runChildOn(claudeAdapter)

/** An OpenAI-compatible endpoint (`openai:<id>`): Gora's own agent loop with workspace tools. */
const runApiAgentSubagent = runChildOn({ runChild: runOpenAICompatibleChild } as EngineAdapter<any, any>)

/** Codex, Cursor, Kimi, OpenCode, Qwen and custom ACP agents: the ACP adapter's child run. */
const runAcpFamilySubagent = runChildOn(acpAdapter)
