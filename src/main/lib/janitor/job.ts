/**
 * The janitor on the server: the real wiring of service.ts, the two schedules and the report store.
 *
 *  - every 5 minutes the cheap task-resource sweep (containers of ended or idle tasks, the idle local model);
 *  - nightly and on demand the whole pass, started by the self-cleaning agent's automation (system-agent.ts) or by its
 *    tool; the settings page's «Убрать сейчас» runs it too.
 * One pass at a time. Every real pass is logged (what it freed): that is read in Settings and Automations. The hub chat
 * hears of a pass only when it found something new that the owner has to decide.
 */
import { randomUUID } from "node:crypto"
import { getSqlite } from "../db"
import { getJson, setJson } from "../db/kv"
import { tm } from "../i18n"
import { artifactsRoot } from "../project-workspace/artifacts"
import { readPinnedChats } from "../kanban/auto-archive"
import { stopIdleLocalModels } from "../local-models/idle"
import { getRunRegistry } from "../runs/registry"
import { chatResultStates } from "../preview-results"
import { realDeps, runJanitor, type JanitorAction, type JanitorArea, type JanitorDeps, type JanitorReport } from "./service"
import { readJanitorSettings } from "./settings"

const LAST_KEY = "janitor.last"
const LOG_KEY = "janitor.log"
const SWEEP_MS = 5 * 60_000
const LOG_KEEP = 30
const ACTIONS_KEPT = 200

export function serverDeps(): JanitorDeps {
  return realDeps({
    sqlite: () => getSqlite(),
    artifactsRoot: artifactsRoot(),
    pinnedChatIds: () => { try { return readPinnedChats().ids } catch { return new Set() } },
    activeChatIds: () => {
      try { return new Set(getRunRegistry().listActive().map((run) => run.chatId)) } catch { return new Set() }
    },
    waitingResultChatIds: () => {
      try { return new Set(chatResultStates().filter((entry) => entry.state === "waiting").map((entry) => entry.chatId)) } catch { return new Set() }
    },
    idleLocalModels: async (settings, dryRun) => (await stopIdleLocalModels({ idleMinutes: settings.localModelIdleMinutes, dryRun })).map((c) => ({ name: c.record.name, idleMs: c.idleMs })),
  })
}

/** What is kept of a report: the numbers and the first actions, so the log stays small. */
function compact(report: JanitorReport): JanitorReport {
  return { ...report, actions: report.actions.slice(0, ACTIONS_KEPT), askFirst: report.askFirst.slice(0, 50) }
}

export interface LoggedReport extends Pick<JanitorReport, "dryRun" | "trigger" | "startedAt" | "finishedAt" | "freedBytes" | "containersStopped" | "containersRemoved" | "worktreesRemoved" | "worktreesStripped" | "artifactsRemoved" | "zombies" | "line" | "errors"> {
  id: string
}

export function readJanitorLog(): LoggedReport[] {
  try { return getJson<LoggedReport[]>(LOG_KEY) ?? [] } catch { return [] }
}

export function readLastJanitorReport(): JanitorReport | null {
  try { return getJson<JanitorReport>(LAST_KEY) } catch { return null }
}

let tail: Promise<unknown> = Promise.resolve()

/** One pass (dry or real), one at a time: a request while another runs waits for it. */
export function runJanitorNow(options: { dryRun: boolean; trigger: JanitorReport["trigger"]; areas?: readonly JanitorArea[]; deps?: JanitorDeps }): Promise<JanitorReport> {
  const job = tail.catch(() => undefined).then(async () => {
    const report = await runJanitor(options.deps ?? serverDeps(), { dryRun: options.dryRun, trigger: options.trigger, areas: options.areas })
    const before = readLastJanitorReport()
    try {
      // The 5-minute sweep is not a «last pass»: it would replace the plan whose `ask` items the owner still has to approve.
      if (options.trigger !== "sweep") setJson(LAST_KEY, compact(report))
      const meaningful = !options.dryRun && options.trigger !== "sweep"
      if (!options.dryRun && (options.trigger !== "sweep" || report.actions.some((a) => a.done))) {
        const { actions: _actions, askFirst: _ask, ...entry } = report
        setJson(LOG_KEY, [...readJanitorLog(), { ...entry, id: randomUUID() }].slice(-LOG_KEEP))
      }
      if (meaningful && hasNewQuestion(report, before)) await postHubLine(report)
    } catch (error) {
      console.warn("[janitor] report not stored:", error instanceof Error ? error.message : error)
    }
    return report
  })
  tail = job
  return job
}

/** The owner approved these `ask` items of the last plan (by index): stop and remove exactly those containers, nothing else. */
export async function applyApprovedAsks(indexes: readonly number[], deps: JanitorDeps = serverDeps()): Promise<Array<{ target: string; ok: boolean; error?: string }>> {
  const plan = readLastJanitorReport()
  const results: Array<{ target: string; ok: boolean; error?: string }> = []
  if (!plan || !plan.dryRun) return [{ target: "plan", ok: false, error: "Run a plan first (action plan): only items of the latest plan can be approved." }]
  const { listJContainers } = await import("./service")
  const { isProtectedContainer } = await import("./policy")
  for (const index of indexes) {
    const item = plan.askFirst[index]
    if (!item?.ref) { results.push({ target: String(index), ok: false, error: "No such item in the latest plan." }); continue }
    try {
      const daemon = deps.daemons().find((d) => d.label === item.ref!.daemon && d.agents)
      if (!daemon) throw new Error("daemon not available")
      const container = (await listJContainers(deps, daemon)).find((c) => c.id === item.ref!.id)
      if (!container) { results.push({ target: item.target, ok: true }); continue }
      // Re-checked at the moment of deletion: a keep label or a service never goes, whatever the plan said.
      if (isProtectedContainer(container)) throw new Error("protected container")
      await deps.docker(daemon, ["rm", "-f", container.id])
      results.push({ target: item.target, ok: true })
    } catch (error) {
      results.push({ target: item.target, ok: false, error: error instanceof Error ? error.message : String(error) })
    }
  }
  return results
}

/** Something the owner has to decide that the pass before did not name yet: a nightly «0 GB freed» is no news for a chat. */
export function hasNewQuestion(report: Pick<JanitorReport, "askFirst">, before: Pick<JanitorReport, "askFirst"> | null): boolean {
  const known = new Set((before?.askFirst ?? []).map((ask) => ask.target))
  return report.askFirst.some((ask) => !known.has(ask.target))
}

/** The one short line for the hub: written straight into the hub chat (no model turn). */
export function hubLineText(report: Pick<JanitorReport, "freedBytes" | "containersStopped" | "worktreesRemoved" | "askFirst">): string {
  const gb = (report.freedBytes / 1024 ** 3).toFixed(report.freedBytes >= 10 * 1024 ** 3 ? 0 : 1)
  const base = tm("srvMisc.janitor.line", { gb, containers: tm("srvMisc.janitor.containers", { count: report.containersStopped }) })
  return report.askFirst.length > 0 ? `${base} ${tm("srvMisc.janitor.asks", { count: report.askFirst.length })}` : base
}

async function postHubLine(report: JanitorReport): Promise<void> {
  try {
    const [{ chatsRouter }, { createHeadlessContext }, { transcripts }] = await Promise.all([
      import("../trpc/routers/chats"), import("../trpc"), import("../transcripts/store"),
    ])
    const hub = await chatsRouter.createCaller(createHeadlessContext("janitor")).ensureMain()
    if (!hub.canonicalSubChatId) return
    await transcripts(getSqlite()).append({
      subChatId: hub.canonicalSubChatId,
      messages: [{ id: randomUUID(), role: "assistant", parts: [{ type: "text", text: hubLineText(report) }], metadata: { gora: "status", origin: { kind: "agent", from: tm("srvMisc.janitor.name"), status: "info" } } }],
    })
  } catch (error) {
    console.warn("[janitor] hub line not written:", error instanceof Error ? error.message : error)
  }
}

let started = false

/** Server start: the 5-minute task-resource sweep and the self-cleaning agent's seed. */
export function startJanitor(): void {
  if (started) return
  started = true
  const sweep = () => {
    if (!readJanitorSettings().taskResources) return
    void runJanitorNow({ dryRun: false, trigger: "sweep", areas: ["containers", "localModel"] }).catch((error) => console.warn("[janitor] sweep failed:", error))
  }
  setTimeout(sweep, 90_000).unref?.()
  setInterval(sweep, SWEEP_MS).unref?.()
  setTimeout(() => void import("./system-agent").then(({ ensureJanitorSystemAgent }) => ensureJanitorSystemAgent()).catch((error) => console.warn("[janitor] system agent not seeded:", error)), 20_000).unref?.()
}

export type { JanitorAction }
