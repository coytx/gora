/**
 * `janitor.*`: Settings → Агенты → «Уборка»: the knobs, the last pass and «Убрать сейчас». The passes themselves run on
 * the server (janitor/job.ts); nothing here scans on a timer.
 */
import { TRPCError } from "@trpc/server"
import { z } from "zod"
import { publicProcedure, router } from "../index"
import { JANITOR_OPTIONS, readJanitorSettings, writeJanitorSettings } from "../../janitor/settings"
import { readJanitorLog, readLastJanitorReport, runJanitorNow } from "../../janitor/job"
import { ensureJanitorSystemAgent } from "../../janitor/system-agent"

const owner = publicProcedure.use(({ ctx, next }) => {
  if (ctx.identity?.kind === "agent") throw new TRPCError({ code: "FORBIDDEN", message: "Owner only" })
  return next()
})

const patchSchema = z.object({
  nightly: z.boolean(), nightlyHour: z.number().int().min(0).max(23),
  taskResources: z.boolean(), taskIdleHours: z.number().int().min(0).max(168), stoppedRemoveHours: z.number().int().min(1).max(720),
  localModelIdleMinutes: z.number().int().min(0).max(1440),
  worktrees: z.boolean(), worktreeIdleDays: z.number().int().min(1).max(365),
  artifacts: z.boolean(), artifactDays: z.number().int().min(1).max(365),
  dockerPrune: z.boolean(), dockerKeepHours: z.number().int().min(1).max(2160),
  caches: z.boolean(), cacheCapGb: z.number().int().min(1).max(500),
  zombies: z.boolean(),
}).partial().strict()

export const janitorRouter = router({
  settings: owner.query(() => ({ settings: readJanitorSettings(), options: JANITOR_OPTIONS })),
  setSettings: owner.input(patchSchema).mutation(({ input }) => {
    const next = writeJanitorSettings(input)
    // The agent's schedule follows nightly on/off and the hour.
    try { ensureJanitorSystemAgent(next) } catch (error) { console.warn("[janitor] automation not synced:", error instanceof Error ? error.message : error) }
    return next
  }),
  status: owner.query(() => {
    const last = readLastJanitorReport()
    return {
      last: last ? { dryRun: last.dryRun, at: last.finishedAt, line: last.line, freedBytes: last.freedBytes, containersStopped: last.containersStopped, askFirst: last.askFirst.length, errors: last.errors.length } : null,
      log: readJanitorLog().slice(-5).reverse().map((entry) => ({ at: entry.finishedAt, line: entry.line, trigger: entry.trigger })),
    }
  }),
  run: owner.input(z.object({ dryRun: z.boolean().default(false) }).strict()).mutation(async ({ input }) => {
    const report = await runJanitorNow({ dryRun: input.dryRun, trigger: "on-demand" })
    return { dryRun: report.dryRun, line: report.line, freedBytes: report.freedBytes, containersStopped: report.containersStopped, askFirst: report.askFirst.length, errors: report.errors.length }
  }),
})
