/**
 * The self-cleaning agent («агент самоочистки»): a Gora system agent (`cleaner`, seeded with the other built-ins) and its
 * automation, visible in «Автоматизации». The automation carries `templateId = system:janitor`; the automation runner
 * starts it natively (start-run.ts → `startJanitorRun`): no model turn, no tokens, the janitor job runs and its result is
 * the run's result line. «почисти» in a chat with the agent uses the `janitor` tool (tools.ts).
 */
import { eq } from "drizzle-orm"
import { chats, getDatabase } from "../db"
import { tm } from "../i18n"
import { findAgentRow } from "../gora-agents/store"
import { getAutomationStore } from "../automations/store"
import type { RunOutcome, StartRequest, StartedRun } from "../automations/runner"
import { readJanitorSettings, type JanitorSettings } from "./settings"
import { runJanitorNow } from "./job"

export const JANITOR_TEMPLATE_ID = "system:janitor"
export const CLEANER_AGENT_KEY = "cleaner"

const pad = (n: number) => String(n).padStart(2, "0")

/** Is this chat a conversation with the self-cleaning agent? (the `janitor` tool exists only there) */
export function isCleanerChat(chatId: string | null | undefined): boolean {
  if (!chatId) return false
  try {
    const agentId = getDatabase().select({ agentId: chats.agentId }).from(chats).where(eq(chats.id, chatId)).get()?.agentId
    return Boolean(agentId && findAgentRow(agentId)?.builtinKey === CLEANER_AGENT_KEY)
  } catch { return false }
}

/** The automation's schedule follows the settings: nightly on/off and the hour. Idempotent; creates it once. */
export function ensureJanitorSystemAgent(settings: JanitorSettings = readJanitorSettings()): void {
  const store = getAutomationStore()
  const schedule = { kind: "daily" as const, time: `${pad(settings.nightlyHour)}:30` }
  const existing = store.list().find((a) => a.templateId === JANITOR_TEMPLATE_ID)
  if (!existing) {
    store.create({
      name: tm("srvMisc.janitor.name"),
      prompt: "system:janitor",
      target: { kind: "hub" },
      trigger: { kind: "schedule", schedule },
      delivery: { desktop: false, mobile: false },
      status: settings.nightly ? "active" : "paused",
      templateId: JANITOR_TEMPLATE_ID,
      maxRunsPerDay: 4,
    })
    return
  }
  const trigger = existing.trigger
  const sameTime = trigger.kind === "schedule" && trigger.schedule.kind === "daily" && trigger.schedule.time === schedule.time
  if (!sameTime) {
    store.update(existing.id, { name: existing.name, prompt: existing.prompt, target: existing.target, trigger: { kind: "schedule", schedule }, delivery: existing.delivery, status: existing.status, templateId: JANITOR_TEMPLATE_ID, maxRunsPerDay: existing.maxRunsPerDay })
  }
  const want = settings.nightly ? "active" : "paused"
  if (existing.status !== want) store.setStatus(existing.id, want)
}

/** The automation runner's start for the janitor's automation: a native pass in the hub's name, no model turn. */
export async function startJanitorRun(request: StartRequest): Promise<{ kind: "started"; run: StartedRun }> {
  const [{ chatsRouter }, { createHeadlessContext }] = await Promise.all([import("../trpc/routers/chats"), import("../trpc")])
  const hub = await chatsRouter.createCaller(createHeadlessContext("automation")).ensureMain()
  const subChatId = hub.canonicalSubChatId
  if (!subChatId) throw new Error("Hub chat has no sub-chat")
  const done: Promise<RunOutcome> = runJanitorNow({ dryRun: false, trigger: request.reason === "schedule" || request.reason === "catchup" ? "nightly" : "on-demand" })
    .then((report): RunOutcome => ({ status: report.errors.length > 0 && report.actions.every((a) => !a.done) ? "failed" : "done", result: report.line }))
    .catch((error): RunOutcome => ({ status: "failed", result: error instanceof Error ? error.message : String(error) }))
  return { kind: "started", run: { chatId: hub.id, subChatId, projectId: null, runId: null, provider: null, model: null, done } }
}
