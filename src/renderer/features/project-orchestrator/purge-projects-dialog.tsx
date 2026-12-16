import { useEffect, useMemo, useState } from "react"
import { toast } from "sonner"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogBody,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../../components/ui/alert-dialog"
import { Input } from "../../components/ui/input"
import { trpc } from "../../lib/trpc"
import { useT } from "../../lib/i18n"
import { cn } from "../../lib/utils"
import type { DeleteDialogProject } from "./delete-projects-dialog"
import { isPurgeConfirmed, purgeBlockKey, summarizePurgeJob, type PurgeJobLike, type PurgePlanLike } from "./purge-model"

/**
 * «Удалить навсегда» for one or several projects: lists them and everything that goes with them (chats, tasks, runs,
 * worktrees, artifacts, automations, the folder with its git history), names the ones that cannot go (a task or run is
 * active, a protected project), and asks to type the number of projects or «удалить». Nothing is hidden or deferred:
 * it is not undoable, so there is no undo window. The server runs a job (projects.purgeMany); this watches it.
 */
export function PurgeProjectsDialog({ projects, onClose, onStarted }: {
  /** null: closed */
  projects: DeleteDialogProject[] | null
  onClose: () => void
  /** The job began for these project ids (the caller clears its selection) */
  onStarted?: (ids: string[]) => void
}) {
  const t = useT()
  const utils = trpc.useUtils()
  const open = projects !== null && projects.length > 0
  const ids = useMemo(() => (projects ?? []).map((project) => project.id), [projects])
  const [typed, setTyped] = useState("")
  const [busy, setBusy] = useState(false)
  useEffect(() => { if (open) { setTyped(""); setBusy(false) } }, [open, projects])
  const plan = trpc.projects.purgePlan.useQuery({ ids }, { enabled: open && ids.length > 0, staleTime: 0, retry: false })
  const purge = trpc.projects.purgeMany.useMutation()
  const items = new Map(((plan.data ?? []) as PurgePlanLike[]).map((item) => [item.id, item]))
  const removable = ((plan.data ?? []) as PurgePlanLike[]).filter((item) => !item.blocked)
  const blocked = ((plan.data ?? []) as PurgePlanLike[]).filter((item) => item.blocked)
  const confirmed = isPurgeConfirmed(typed, removable.length)

  const refresh = () => Promise.all([
    utils.projects.list.invalidate(), utils.projectOrchestrator.overview.invalidate(), utils.chats.list.invalidate(),
    utils.chats.listArchived.invalidate(), utils.projects.missingPaths.invalidate(),
  ])

  // The server job runs on after the dialog is gone: watch it until it ends, then say what happened
  const watch = async (jobId: string) => {
    for (let attempt = 0; attempt < 600; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, attempt < 5 ? 600 : 2000))
      try {
        const [job] = (await utils.projects.purgeJobs.fetch({ id: jobId })) as PurgeJobLike[]
        void refresh()
        if (!job || job.finishedAt === null) continue
        const summary = summarizePurgeJob(job)
        const text = summary.failed.length > 0
          ? t("macDock.projects.purge.doneFailed", { count: summary.done, names: summary.failed.join(", ") })
          : t("macDock.projects.purge.done", { count: summary.done })
        ;(summary.failed.length > 0 ? toast.warning : toast.success)(text, { duration: 8000 })
        return
      } catch { /* the server may be restarting: keep asking */ }
    }
  }

  const confirm = async () => {
    if (!confirmed || busy) return
    setBusy(true)
    try {
      const result = await purge.mutateAsync({ ids: removable.map((item) => item.id), confirm: typed })
      const refused = result.projects.filter((item) => item.status !== "started")
      if (refused.length > 0) toast.warning(t("macDock.projects.purge.refused", { names: refused.map((item) => item.name ?? item.id).join(", ") }))
      if (result.jobId) {
        onStarted?.(result.projects.filter((item) => item.status === "started").map((item) => item.id))
        toast(t("macDock.projects.purge.started", { count: result.projects.filter((item) => item.status === "started").length }), { duration: 4000 })
        void refresh()
        void watch(result.jobId)
      }
      onClose()
    } catch (error) {
      toast.error(t("macDock.projects.purge.failed"), { description: error instanceof Error ? error.message : String(error) })
      setBusy(false)
    }
  }

  const count = projects?.length ?? 0
  const title = count === 1 ? t("macDock.projects.purge.titleOne", { name: projects![0]!.name }) : t("macDock.projects.purge.titleMany", { count })
  const countsLine = (item: PurgePlanLike): string => [
    t("macDock.projects.purge.chats", { count: item.counts.chats }),
    item.counts.tasks > 0 && t("macDock.projects.purge.tasks", { count: item.counts.tasks }),
    item.counts.worktrees > 0 && t("macDock.projects.purge.worktrees", { count: item.counts.worktrees }),
    item.counts.automations > 0 && t("macDock.projects.purge.automations", { count: item.counts.automations }),
    item.counts.artifacts && t("macDock.projects.purge.artifacts"),
    item.folderExists && !item.folderKept && t("macDock.projects.purge.folder"),
  ].filter(Boolean).join(" · ")

  return (
    <AlertDialog open={open} onOpenChange={(next) => { if (!next && !busy) onClose() }}>
      <AlertDialogContent data-testid="purge-projects-dialog">
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription className="mt-2">{t("macDock.projects.purge.description")}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogBody className="space-y-3">
          <ul className="max-h-56 space-y-1.5 overflow-y-auto rounded-md border border-hairline p-2" aria-label={title} data-testid="purge-projects-list">
            {(projects ?? []).map((project) => {
              const item = items.get(project.id)
              return (
                <li key={project.id} data-project={project.id} className="min-w-0 text-caption">
                  <div className="truncate font-medium text-foreground">{project.name}</div>
                  <div className="truncate text-meta text-muted-foreground" title={project.path}>{project.path}</div>
                  {item && !item.blocked && <div data-note className="text-meta text-muted-foreground">{countsLine(item)}</div>}
                  {item?.folderKept && <div data-note className="text-meta text-warning">{t("macDock.projects.purge.folderKept")}</div>}
                  {item?.blocked && (
                    <div data-blocked={item.blocked} role="alert" className="text-meta text-negative">
                      {item.blocked === "busy"
                        ? t("macDock.projects.purge.busy", { items: [...item.busy.tasks, ...item.busy.chats].join(", ") })
                        : t(purgeBlockKey(item.blocked))}
                    </div>
                  )}
                </li>
              )
            })}
          </ul>
          {plan.isLoading && <p className="text-meta text-muted-foreground" role="status">{t("macDock.projects.deleteDialog.checking")}</p>}
          {plan.error && <p className="text-meta text-negative" role="alert">{t("macDock.projects.deleteDialog.checkFailed", { message: plan.error.message })}</p>}
          {blocked.length > 0 && removable.length > 0 && <p className="text-meta text-warning">{t("macDock.projects.purge.someBlocked", { count: blocked.length })}</p>}
          {removable.length > 0 && (
            <label className="block space-y-1">
              <span className="block text-caption text-foreground">{t("macDock.projects.purge.typeToConfirm", { count: removable.length })}</span>
              <Input
                value={typed}
                onChange={(event) => setTyped(event.target.value)}
                onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); void confirm() } }}
                placeholder={String(removable.length)}
                aria-label={t("macDock.projects.purge.typeToConfirm", { count: removable.length })}
                data-testid="purge-confirm-input"
                autoComplete="off"
                className="h-8 text-caption"
              />
            </label>
          )}
        </AlertDialogBody>
        <AlertDialogFooter>
          <AlertDialogCancel onClick={onClose} disabled={busy}>{t("common.cancel")}</AlertDialogCancel>
          <AlertDialogAction
            disabled={!confirmed || busy || removable.length === 0}
            onClick={(event) => { event.preventDefault(); void confirm() }}
            className={cn("bg-destructive text-destructive-foreground shadow-none hover:bg-destructive/90")}
          >
            {t("macDock.projects.purge.confirm", { count: removable.length })}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
