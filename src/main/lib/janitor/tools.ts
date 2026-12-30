/**
 * `janitor`: the self-cleaning agent's tool. Only a chat that runs as that agent gets it (managed-tools.ts). Model-facing
 * text, English.
 *
 *  - report: the last pass and the last few lines of the log;
 *  - plan: a dry run now (nothing is changed) and the numbered list of things NO rule covers (`askFirst`);
 *  - run: the real pass, the rules only (the same one the nightly schedule runs);
 *  - delete: remove items of the latest plan by number, ONLY after the owner said yes to exactly those items through a question card.
 */
import { z } from "zod"
import { applyApprovedAsks, readJanitorLog, readLastJanitorReport, runJanitorNow } from "./job"
import { formatGb } from "./policy"
import type { JanitorReport } from "./service"

export const JANITOR_TOOL_NAME = "janitor"

export const janitorToolDefinition = {
  description:
    "Gora's server cleanup. action report: what the last cleanup freed (and the log). action plan: a dry run, nothing changes; returns what the rules would clean and `askFirst`, the numbered things no rule covers (unowned containers). action run: do the cleanup by the rules (stop containers of ended or idle tasks, remove old worktrees of finished archived chats (other finished ones lose only regenerable folders), old task artifacts, build caches, over-cap agent caches). action delete (needs items, the numbers from the latest plan's askFirst): ONLY after the owner approved exactly those items on a question card; services, kept and pinned things are refused anyway. Never delete anything outside this tool.",
  schema: z.object({
    action: z.enum(["report", "plan", "run", "delete"]),
    items: z.array(z.number().int().min(0).max(500)).max(50).optional().describe("delete only: indexes into the latest plan's askFirst."),
  }).strict(),
}

function brief(report: JanitorReport) {
  return {
    dryRun: report.dryRun,
    summary: `${report.dryRun ? "would free" : "freed"} ${formatGb(report.freedBytes)} GB, ${report.containersStopped} containers stopped, ${report.containersRemoved} removed, ${report.worktreesRemoved} worktrees removed, ${report.worktreesStripped} stripped, ${report.artifactsRemoved} artifact folders`,
    line: report.line,
    errors: report.errors,
    byArea: report.actions.reduce<Record<string, number>>((acc, a) => ({ ...acc, [a.area]: (acc[a.area] ?? 0) + 1 }), {}),
    askFirst: report.askFirst.map((a, index) => ({ index, what: a.target, why: a.reason, ...(a.owner ? { owner: a.owner } : {}) })),
    firstActions: report.actions.filter((a) => a.kind !== "ask").slice(0, 25).map((a) => ({ area: a.area, kind: a.kind, target: a.target, gb: Number((a.bytes / 1024 ** 3).toFixed(2)), reason: a.reason, ...(a.error ? { error: a.error } : {}) })),
  }
}

export async function executeJanitorTool(raw: unknown): Promise<Record<string, unknown>> {
  const input = janitorToolDefinition.schema.parse(raw)
  if (input.action === "report") {
    const last = readLastJanitorReport()
    return { ok: true, last: last ? brief(last) : null, log: readJanitorLog().slice(-7).map((e) => ({ at: new Date(e.finishedAt).toISOString(), line: e.line, trigger: e.trigger })) }
  }
  if (input.action === "delete") {
    if (!input.items?.length) return { ok: false, error: "delete needs items (numbers from the latest plan's askFirst)." }
    return { ok: true, results: await applyApprovedAsks(input.items) }
  }
  const report = await runJanitorNow({ dryRun: input.action === "plan", trigger: "on-demand" })
  return { ok: true, ...brief(report) }
}
