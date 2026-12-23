"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { AlertTriangle, Check, Loader2 } from "../../../../icons/gora"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../../../../components/ui/dialog"
import { useT } from "../../../../lib/i18n"
import { trpc } from "../../../../lib/trpc"
import { cn } from "../../../../lib/utils"
import type { BuildPlanView } from "../../../../../shared/design-pipeline"
import { planView, shortScreenName, type PlanTaskLine, type PlanView } from "./build-model"
import { TaskLink } from "./build-card"

type Phase = { kind: "loading" } | { kind: "error"; message: string } | { kind: "plan"; plan: PlanView } | { kind: "creating"; plan: PlanView } | { kind: "created"; plan: PlanView }

const button = "flex h-8 items-center gap-1.5 rounded-md px-3 text-body disabled:pointer-events-none disabled:opacity-50"

function TaskRow({ line, created }: { line: PlanTaskLine; created: boolean }) {
  const t = useT()
  return (
    <li className="flex min-w-0 flex-col gap-0.5 rounded-md bg-foreground/[0.035] px-2.5 py-1.5" data-testid="build-plan-task" data-kind={line.kind} data-key={line.key}>
      <div className="flex min-w-0 items-center gap-2">
        <span className="flex-shrink-0 rounded-full bg-foreground/[0.07] px-1.5 text-[10.5px] leading-4 text-muted-foreground">{t(`structure.designBuild.plan.kind.${line.kind}`)}</span>
        <span className="min-w-0 flex-1 truncate text-body text-foreground" title={line.title}>{line.title}</span>
        {created && line.taskId ? (
          <>
            <span className="flex flex-shrink-0 items-center gap-1 text-meta text-muted-foreground" data-testid="build-plan-created" data-created={line.created === false ? "false" : "true"}>
              {line.created === false ? t("structure.designBuild.plan.existed") : <><Check className="h-3 w-3" />{t("structure.designBuild.plan.made")}</>}
            </span>
            <TaskLink task={{ id: line.taskId, status: "created" }} />
          </>
        ) : null}
      </div>
      {line.waitsFor.length > 0 ? <p className="break-words pl-0.5 text-meta text-muted-foreground" data-testid="build-plan-waits">{t("structure.designBuild.plan.waits", { list: line.waitsFor.join(", ") })}</p> : null}
      {line.error ? <p className="break-words text-meta text-red-700 dark:text-red-400" data-testid="build-plan-task-error">{line.error}</p> : null}
    </li>
  )
}

/**
 * The plan's warnings are model-facing sentences from the server (English); the ones that are known get the owner's wording here, an unknown one
 * is shown as it came.
 */
function warningText(t: ReturnType<typeof useT>, w: string): string {
  if (/no commit holds/.test(w)) return t("structure.designBuild.plan.warn.uncommitted")
  if (/Could not tell whether \.gora\/design is committed/.test(w)) return t("structure.designBuild.plan.warn.commitUnknown")
  if (/server structure is not available/.test(w)) return t("structure.designBuild.plan.warn.noServer")
  if (/brand is not approved/.test(w)) return t("structure.designBuild.plan.warn.brandNotApproved")
  const mockup = /^(screen:\S+) (is approved as a mockup|has a mockup that is not|has a mockup only partly)/.exec(w)
  if (mockup) {
    const screen = shortScreenName(mockup[1]!)
    if (mockup[2] === "is approved as a mockup") return t("structure.designBuild.plan.warn.screenNotApproved", { screen })
    if (mockup[2] === "has a mockup that is not") return t("structure.designBuild.plan.warn.mockupUnused", { screen })
    return t("structure.designBuild.plan.warn.mockupPartial", { screen })
  }
  if (/^Creating the tasks writes the code/.test(w)) return t("structure.designBuild.plan.warn.willCommit")
  const committed = /^Committed the code generated .*\((\d+) files\)/.exec(w)
  if (committed) return t("structure.designBuild.plan.warn.committed", { files: committed[1]! })
  const conflict = /^(\S+) was changed by hand/.exec(w)
  if (conflict) return t("structure.designBuild.plan.warn.handEdited", { path: conflict[1]! })
  const noSource = /^(screen:\S+) has no source file/.exec(w)
  if (noSource) return t("structure.designBuild.plan.warn.noSource", { screen: shortScreenName(noSource[1]!) })
  return w
}

/** What the dialog says about each way a screen can be left out, and the one thing that stops everything. */
function Reasons({ plan, names }: { plan: PlanView; names: ReadonlyMap<string, string> }) {
  const t = useT()
  if (plan.skippedByCode.length === 0) return null
  return (
    <section className="flex flex-col gap-1.5" data-testid="build-plan-skipped">
      <h3 className="text-meta font-medium text-foreground">{t("structure.designBuild.plan.skipped", { count: plan.skipped.length })}</h3>
      {plan.skippedByCode.map((group) => (
        <div key={group.code} className="flex min-w-0 flex-col gap-0.5" data-testid="build-plan-skip-group" data-code={group.code}>
          <p className="text-meta text-muted-foreground">{t(`structure.designBuild.plan.skip.${group.code}`)}</p>
          <ul className="flex flex-col gap-0.5">
            {group.items.map((s) => (
              <li key={`${s.screen}|${s.code}`} className="flex min-w-0 flex-col pl-2" data-testid="build-plan-skip" data-screen={s.screen}>
                <span className="truncate text-body text-foreground">{names.get(s.screen) ?? shortScreenName(s.screen)}</span>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </section>
  )
}

/**
 * «Собрать недостающее»: first the dry run of `design.buildMissing`: the build tasks that approved screens without code would
 * get, in the order they run, each with what it waits for (the base task, the server tasks of its requests); every screen that is left out with the
 * reason; and the single reason that blocks everything (the brand or the screens not approved, nothing designed, changes not committed).
 * Nothing exists until the owner confirms; confirming makes the tasks (each has a key, so a second press makes none twice) and lists them with links to their chats.
 */
export function BuildMissingDialog({ projectId, open, onOpenChange, names }: { projectId: string; open: boolean; onOpenChange: (open: boolean) => void; names: ReadonlyMap<string, string> }) {
  const t = useT()
  const utils = trpc.useUtils()
  const mutation = trpc.design.buildMissing.useMutation()
  const [phase, setPhase] = useState<Phase>({ kind: "loading" })
  const run = useRef(0)

  const plan = useCallback(async () => {
    const mine = ++run.current
    setPhase({ kind: "loading" })
    try {
      const out = (await mutation.mutateAsync({ projectId, dryRun: true })) as BuildPlanView
      if (run.current === mine) setPhase({ kind: "plan", plan: planView(out) })
    } catch (error) {
      if (run.current === mine) setPhase({ kind: "error", message: error instanceof Error ? error.message : "" })
    }
    // the mutation object changes on every render; the call is what matters
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId])
  useEffect(() => {
    if (open) void plan()
    else run.current++
    // opening is the trigger
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const create = async () => {
    if (phase.kind !== "plan") return
    setPhase({ kind: "creating", plan: phase.plan })
    try {
      const out = (await mutation.mutateAsync({ projectId, dryRun: false })) as BuildPlanView
      const made = planView(out)
      setPhase({ kind: "created", plan: made })
      const count = made.tasks.filter((x) => x.taskId && x.created !== false).length
      if (made.blocked) toast.error(made.blocked.message)
      else toast.success(t("structure.designBuild.plan.createdToast", { count }))
    } catch (error) {
      toast.error(error instanceof Error && error.message ? error.message : t("structure.designBuild.plan.failed"))
      setPhase({ kind: "plan", plan: phase.plan })
    } finally {
      void utils.design.get.invalidate()
      void utils.projectOrchestrator.overview.invalidate()
    }
  }

  const current = phase.kind === "plan" || phase.kind === "creating" || phase.kind === "created" ? phase.plan : null
  const created = phase.kind === "created"
  const make = current ? current.tasks.length : 0
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[min(720px,calc(100%-2rem))] w-[640px] flex-col gap-3 p-4" data-testid="build-missing-dialog" aria-describedby="build-missing-desc">
        <div className="flex flex-col gap-0.5 pr-6">
          <DialogTitle className="text-heading font-medium text-foreground">{t("structure.designBuild.plan.title")}</DialogTitle>
          <DialogDescription id="build-missing-desc" className="text-meta text-muted-foreground">{t(created ? "structure.designBuild.plan.descriptionDone" : "structure.designBuild.plan.description")}</DialogDescription>
        </div>
        <div className="flex min-h-[80px] min-w-0 flex-1 flex-col gap-3 overflow-y-auto">
          {phase.kind === "loading" ? <p className="flex items-center gap-2 py-6 text-meta text-muted-foreground" data-testid="build-plan-loading"><Loader2 className="h-3.5 w-3.5 animate-spin" />{t("structure.designBuild.plan.loading")}</p> : null}
          {phase.kind === "error" ? (
            <div className="flex flex-col gap-2 py-4" data-testid="build-plan-error">
              <p className="text-body text-foreground">{t("structure.designBuild.plan.failed")}</p>
              {phase.message ? <p className="break-words text-meta text-muted-foreground">{phase.message}</p> : null}
              <button type="button" onClick={() => void plan()} className={cn(button, "w-fit bg-foreground/[0.08] text-foreground hover:bg-foreground/[0.12]")} data-testid="build-plan-retry">{t("structure.designBuild.plan.retry")}</button>
            </div>
          ) : null}
          {current ? (
            <>
              {current.blocked ? (
                <div className="flex min-w-0 items-start gap-2 rounded-md bg-amber-500/[0.12] px-3 py-2" data-testid="build-plan-blocked" data-code={current.blocked.code}>
                  <AlertTriangle className="mt-0.5 h-4 w-4 flex-shrink-0 text-amber-600 dark:text-amber-400" />
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <p className="text-body font-medium text-foreground">{t(`structure.designBuild.plan.blocked.${current.blocked.code}`)}</p>
                    <p className="break-words text-meta text-muted-foreground">{t(`structure.designBuild.plan.blockedHint.${current.blocked.code}`)}</p>
                  </div>
                </div>
              ) : null}
              {current.warnings.length > 0 ? (
                <ul className="flex flex-col gap-0.5" data-testid="build-plan-warnings">
                  {current.warnings.map((w) => <li key={w} className="flex items-start gap-1.5 text-meta text-amber-700 dark:text-amber-400"><AlertTriangle className="mt-0.5 h-3 w-3 flex-shrink-0" /><span className="break-words">{warningText(t, w)}</span></li>)}
                </ul>
              ) : null}
              {current.tasks.length > 0 ? (
                <section className="flex flex-col gap-1.5">
                  <h3 className="text-meta font-medium text-foreground" data-testid="build-plan-count">{t(created ? "structure.designBuild.plan.countDone" : "structure.designBuild.plan.count", { count: current.tasks.length })}</h3>
                  <ul className="flex flex-col gap-1" data-testid="build-plan-tasks">{current.tasks.map((line) => <TaskRow key={line.key} line={line} created={created} />)}</ul>
                </section>
              ) : !current.blocked ? (
                <p className="py-3 text-body text-muted-foreground" data-testid="build-plan-nothing">{t("structure.designBuild.plan.nothing")}</p>
              ) : null}
              {current.deferred > 0 ? <p className="text-meta text-muted-foreground" data-testid="build-plan-deferred">{t("structure.designBuild.plan.deferred", { count: current.deferred })}</p> : null}
              <Reasons plan={current} names={names} />
            </>
          ) : null}
        </div>
        <div className="flex items-center justify-end gap-2">
          <button type="button" onClick={() => onOpenChange(false)} className={cn(button, "text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground")} data-testid="build-plan-close">{t(created ? "structure.designBuild.plan.done" : "structure.designBuild.plan.cancel")}</button>
          {!created ? (
            <button type="button" disabled={!current || !current.canCreate || phase.kind === "creating"} onClick={() => void create()} className={cn(button, "bg-[#0034FF] font-medium text-white hover:bg-[#0034FF]/90")} data-testid="build-plan-confirm">
              {phase.kind === "creating" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
              {make > 0 ? t("structure.designBuild.plan.confirm", { count: make }) : t("structure.designBuild.plan.confirmNone")}
            </button>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  )
}
