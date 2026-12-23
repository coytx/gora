/**
 * How an automation's turn really starts (the runner's `start` on the server).
 *
 *  - Hub: one turn in the canonical Hub chat, through `runs.start` with
 *    `provider: "auto"` — the same path a reminder's scheduled task takes
 *    (reminders/agent-runs.ts `startHubAgentTurn`), so the owner's model
 *    settings route it.
 *  - Project: a chat of the project (a new one per run, or the automation's
 *    one chat) and a headless durable turn (`startEngineTurn`, as project
 *    tasks run), on the engine `chooseAutomationEngine` picks: the wished one
 *    exactly (refused when it cannot take work), or with none wished the
 *    settings default, moved to the next usable one at its usage limit.
 *
 * A chat that is in a turn is never taken over: the answer is "busy".
 */
import { isEngineAnswer } from "../../../shared/service-jobs"
import { eq } from "drizzle-orm"
import { getDatabase } from "../db"
import { chats, projects, subChats } from "../db/schema"
import { tm } from "../i18n"
import type { AutomationRun } from "../db/schema"
import type { RunOutcome, StartRequest, StartedRun } from "./runner"
import { chooseAutomationEngine, type EngineWish } from "./engine-choice"
import { isDraining } from "../project-orchestrator/drain"

/** The text of the last assistant message of a sub-chat: what the history shows as the result. */
export function lastAnswer(subChatId: string): string | null {
  const row = getDatabase().select({ messages: subChats.messages }).from(subChats).where(eq(subChats.id, subChatId)).get()
  if (!row?.messages) return null
  try {
    const messages = JSON.parse(row.messages) as Array<{ role?: string; parts?: Array<{ type?: string; text?: string }> }>
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i]!
      if (!isEngineAnswer(message)) continue
      const texts = (message.parts ?? []).filter((part) => part?.type === "text" && typeof part.text === "string" && part.text.trim()).map((part) => part.text!)
      // The closing words of the turn, without markdown marks.
      const last = texts.at(-1)
      return last ? last.replace(/^[#>*\-\s]+/gm, "").trim() : null
    }
  } catch { /* unreadable transcript: no result line */ }
  return null
}

async function outcomeOf(runId: string, subChatId: string): Promise<RunOutcome> {
  const { getRunRegistry } = await import("../runs/registry")
  const record = await getRunRegistry().whenFinished(runId)
  if (record.status === "completed") return { status: "done", result: lastAnswer(subChatId) }
  if (record.status === "cancelled") return { status: "cancelled", result: tm("automations.run.cancelled") }
  return { status: "failed", result: record.errorText ?? tm("automations.run.failed") }
}

/** After a restart: the outcome of a run row whose durable run is still known, else null. */
export function reattachRun(run: AutomationRun): Promise<RunOutcome> | null {
  if (!run.runId || !run.subChatId) return null
  const { runId, subChatId } = run
  return (async () => {
    try { return await outcomeOf(runId, subChatId) } catch { return { status: "failed" as const, result: tm("automations.run.interrupted") } }
  })()
}

async function startInHub({ automation, prompt, occurrence }: StartRequest): Promise<{ kind: "started"; run: StartedRun } | { kind: "busy" }> {
  const { startHubAgentTurn } = await import("../reminders/agent-runs")
  const started = await startHubAgentTurn({
    source: "automation",
    clientMessageId: `automation:${occurrence}`,
    from: automation.name,
    // i18n-ignore: prompt sent to the model
    prompt: `Автоматизация «${automation.name}»: ${prompt}`,
  })
  if (started.kind === "busy") return started
  const { runId, subChatId } = started
  return {
    kind: "started",
    run: {
      chatId: started.chatId, subChatId, projectId: null, runId, provider: started.provider, model: started.model,
      // A retry that found the occurrence already running has no run id to wait on.
      done: runId ? outcomeOf(runId, subChatId) : Promise.resolve({ status: "done", result: null }),
      cancel: () => { if (runId) void import("../runs/registry").then(({ getRunRegistry }) => getRunRegistry().cancel(runId, "Cancelled")).catch(() => {}) },
    },
  }
}

/** The settings default for work in a project (Settings → Модели, «Задачи»). */
async function settingsEngine(): Promise<EngineWish | null> {
  try {
    const [{ resolvePurpose }, { settingsTaskEffort }] = await Promise.all([import("../models/config"), import("../project-orchestrator/tools")])
    const resolved = await resolvePurpose("tasks")
    if (!resolved) return null
    return { provider: resolved.provider, model: resolved.modelId ?? null, effort: settingsTaskEffort(resolved.provider, resolved) }
  } catch {
    return null
  }
}

async function startInProject({ automation, prompt }: StartRequest): Promise<{ kind: "started"; run: StartedRun } | { kind: "busy" }> {
  const db = getDatabase()
  const project = automation.projectId ? db.select().from(projects).where(eq(projects.id, automation.projectId)).get() : null
  if (!project) throw new Error(tm("automations.errors.project"))
  const [{ getSubagentCatalog }, { getRunRegistry }, { startEngineTurn }, { createWorkspaceChat }, { resolveMainChatId }] = await Promise.all([
    import("../subagents/catalog"), import("../runs/registry"), import("../project-orchestrator/runner"), import("../workspace-creation"), import("../project-orchestrator/repository"),
  ])
  const wish: EngineWish = { provider: automation.provider, model: automation.model, effort: automation.effort }
  const { getEffectiveRoutingPolicy } = await import("../subagents/routing-store")
  const engine = chooseAutomationEngine(wish, await getSubagentCatalog(), wish.provider ? null : await settingsEngine(), { policy: getEffectiveRoutingPolicy(project.id), projectId: project.id })
  if (engine.movedFrom) console.log(`[automations] «${automation.id}» moved from ${engine.movedFrom} to ${engine.provider} (limit-aware routing)`)
  if (engine.note) console.log(`[automations] «${automation.id}»: ${engine.note}`)

  // «Один чат»: the chat an earlier run made, while it is still there.
  let chatId: string | null = null
  let subChatId: string | null = null
  if (automation.chatMode === "single" && automation.chatId) {
    const chat = db.select().from(chats).where(eq(chats.id, automation.chatId)).get()
    const sub = chat && !chat.archivedAt && !chat.deletedAt ? db.select().from(subChats).where(eq(subChats.chatId, chat.id)).orderBy(subChats.createdAt).get() : null
    if (chat && sub) {
      if (getRunRegistry().isActive(sub.id)) return { kind: "busy" }
      chatId = chat.id
      subChatId = sub.id
    }
  }
  if (!chatId || !subChatId) {
    const created = await createWorkspaceChat(
      { projectId: project.id, name: automation.name, provider: engine.provider as never, ...(engine.model ? { model: engine.model } : {}), useWorktree: false, mode: "agent", parentChatId: resolveMainChatId(project.id) },
      { actor: "system" },
    )
    chatId = created.id
    subChatId = created.subChats[0]!.id
  }
  const handle = await startEngineTurn({
    chatId, subChatId, prompt, provider: engine.provider as never, model: engine.model, effort: engine.effort,
    mode: "agent", cwd: project.path, projectPath: project.path, onlyIfIdle: true,
    origin: { kind: "agent", from: automation.name, status: "info" },
  })
  const answerOf = subChatId
  return {
    kind: "started",
    run: {
      chatId, subChatId, projectId: project.id, runId: handle.runId ?? null, provider: engine.provider, model: engine.model,
      done: handle.done.then((result): RunOutcome => result.cancelled
        ? { status: "cancelled", result: tm("automations.run.cancelled") }
        : result.failed ? { status: "failed", result: result.errorText ?? tm("automations.run.failed") } : { status: "done", result: lastAnswer(answerOf) }),
      cancel: () => handle.cancel(),
    },
  }
}

export async function startAutomationRun(request: StartRequest): Promise<{ kind: "started"; run: StartedRun } | { kind: "busy" }> {
  // A server drain (a deploy) starts nothing: "busy", and the next pass tries again.
  if (isDraining()) return { kind: "busy" }
  try {
    // The self-cleaning agent's automation runs the janitor itself: no model turn.
    if (request.automation.templateId === "system:janitor") return await (await import("../janitor/system-agent")).startJanitorRun(request)
    return request.automation.targetKind === "project" ? await startInProject(request) : await startInHub(request)
  } catch (error) {
    // A system start never takes a chat from a turn in progress.
    if (error instanceof Error && error.name === "SubChatBusyError") return { kind: "busy" }
    throw error
  }
}
