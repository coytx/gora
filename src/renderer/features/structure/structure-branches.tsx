import { useEffect, useState } from "react"
import { toast } from "sonner"
import { BRANCH_LIMITS, BRANCH_ROLES, MAIN_BRANCH_ID, type BranchRole, type ProjectBranch } from "../../../shared/project-branches"
import { Popover, PopoverContent, PopoverTrigger } from "../../components/ui/popover"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../components/ui/select"
import { ArrowLeftRight, ArrowUpRight, Bot, Check, ChevronDown, GitBranch, GitMerge, Loader2, ListTree, Pencil, Plus, Trash2 } from "../../icons/gora"
import { useLocale, useT } from "../../lib/i18n"
import { trpc } from "../../lib/trpc"
import { cn } from "../../lib/utils"
import { Tip } from "./structure-tip"
import { STRUCTURE_POLL, useStructurePollOptions } from "./structure-poll"
import { actionErrorKey, branchFacts, branchTitle, mergeBlock, ownerLine } from "./structure-branches-model"

/** The project's branches, polled while the tab is open. `enabled` is false until the project is known. */
export function useProjectBranches(projectId: string | null) {
  const query = trpc.projectBranches.list.useQuery({ projectId: projectId ?? "" }, { enabled: projectId !== null, ...useStructurePollOptions(STRUCTURE_POLL.branches) })
  return query.data ?? null
}

const quietButton = "flex h-7 flex-shrink-0 items-center gap-1.5 rounded-md bg-foreground/[0.06] px-2 text-meta text-foreground hover:bg-foreground/[0.09] disabled:pointer-events-none disabled:opacity-50"
const field = "h-7 w-full min-w-0 rounded-md bg-foreground/[0.05] px-2 text-body text-foreground outline-none placeholder:text-muted-foreground focus:bg-foreground/[0.08]"

/** The «from» choice for the project's own state (a select item cannot hold an empty value). */
const FROM_MAIN = "__main__"

/** A small word for the role of a branch; the main one is the only one that is not muted. */

function RoleChip({ role }: { role: BranchRole }) {
  const t = useT()
  if (role === "unknown") return null
  return (
    <span className={cn("flex-shrink-0 rounded-full px-1.5 text-meta leading-5", role === "main" ? "bg-foreground/[0.10] text-foreground" : "bg-foreground/[0.05] text-muted-foreground")} data-testid="branch-role" data-role={role}>
      {t(`structure.branches.role.${role}`)}
    </span>
  )
}

/** The facts under a branch's name: ahead/behind, last change, who works in it. */
function Facts({ branch }: { branch: ProjectBranch }) {
  const t = useT()
  const locale = useLocale()
  const facts = branchFacts(branch, t, locale, Date.now())
  const owner = ownerLine(branch, t)
  const line = [...facts, ...(owner ? [owner] : [])].join(" · ")
  return <span className="min-w-0 break-words text-meta text-muted-foreground" data-testid="branch-facts" title={line}>{line}</span>
}

/**
 * The «Ветка» picker of the header: which checkout of the project the views read. Each row says what the branch is
 * (the owner's name, its role, what it is for), how far it is from the main one, when it last changed and who works in it.
 */
export function BranchSwitch({ branches, selectedId, onSelect, onManage, compact, iconOnly, active }: { branches: readonly ProjectBranch[]; selectedId: string; onSelect: (id: string) => void; onManage: () => void; /** A narrow header shortens the name. */ compact?: boolean; /** A very narrow one shows the icon only (the name is the tooltip). */ iconOnly?: boolean; /** The list of all branches is what the tab shows now. */ active?: boolean }) {
  const t = useT()
  const [open, setOpen] = useState(false)
  // one checkout still gets the picker: it holds the way to the list of all branches
  if (branches.length < 1) return null
  const current = branches.find((b) => b.id === selectedId) ?? branches[0]!
  const row = "flex w-full min-w-0 items-start gap-2 rounded-md px-2 py-1.5 text-left hover:bg-foreground/[0.05]"
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tip label={`${t("structure.branches.pickerTitle")}: ${branchTitle(current, t)}`}>
      <PopoverTrigger asChild>
        <button type="button" className={cn("flex h-7 min-w-0 flex-shrink items-center gap-1.5 rounded-md px-2 text-meta text-foreground hover:bg-foreground/[0.06] data-[state=open]:bg-foreground/[0.06]", compact ? "max-w-[112px]" : "max-w-[200px]", active && "bg-foreground/[0.08]")} aria-label={`${t("structure.branches.pickerTitle")}: ${branchTitle(current, t)}`} data-testid="structure-branch-switch" data-picked={current.id} data-active={active ? "true" : undefined}>
          <GitBranch className="h-3.5 w-3.5 flex-shrink-0 text-muted-foreground" />
          {iconOnly ? null : <span className="min-w-0 truncate">{branchTitle(current, t)}</span>}
          <ChevronDown className="h-3 w-3 flex-shrink-0 text-muted-foreground" />
        </button>
      </PopoverTrigger>
      </Tip>
      <PopoverContent align="end" className="max-h-[60vh] w-80 overflow-y-auto p-1" data-testid="structure-branch-list">
        {branches.map((b) => (
          <button key={b.id} type="button" className={row} aria-pressed={b.id === current.id} onClick={() => { onSelect(b.id); setOpen(false) }} data-testid="structure-branch-option" data-branch={b.id}>
            <span className="mt-0.5 flex h-3.5 w-3.5 flex-shrink-0 items-center justify-center text-muted-foreground">{b.id === current.id ? <Check className="h-3.5 w-3.5" /> : null}</span>
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="flex min-w-0 items-center gap-1.5">
                <span className="min-w-0 truncate text-body text-foreground">{branchTitle(b, t)}</span>
                <RoleChip role={b.role} />
              </span>
              {b.purpose ? <span className="min-w-0 truncate text-meta text-muted-foreground" title={b.purpose}>{b.purpose}</span> : null}
              <Facts branch={b} />
            </span>
          </button>
        ))}
        <div className="mx-1 mt-1 border-t border-hairline" aria-hidden="true" />
        <button type="button" className="mt-1 flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-meta text-foreground hover:bg-foreground/[0.05]" onClick={() => { setOpen(false); onManage() }} data-testid="structure-branch-manage">
          <ListTree className="h-3.5 w-3.5 flex-shrink-0 text-muted-foreground" />
          {t("structure.branches.all")}
        </button>
      </PopoverContent>
    </Popover>
  )
}

// ---- the list ----

type PanelKind = "compare" | "assign" | "merge" | "remove" | "rename"

export interface BranchesViewProps {
  projectId: string
  branches: readonly ProjectBranch[]
  selectedId: string
  onSelect: (id: string) => void
  /** Picks the branch and goes to the map. */
  onOpen: (id: string) => void
  /** Reads the code of a branch into its own snapshot (resolves when done; rejects when it could not). */
  onRead: (id: string) => Promise<void>
  /** Sends the owner's words to the project chat. */
  onAssign: (message: string) => Promise<void>
  /** The structure of the main checkout changed (a merge): everything is read again. */
  onChanged: () => void
}

/** The branch list: one card per checkout and the few things to do with it. One panel is open at a time. */
export function BranchesView(props: BranchesViewProps) {
  const t = useT()
  const utils = trpc.useUtils()
  const [panel, setPanel] = useState<{ id: string; kind: PanelKind } | null>(null)
  const [creating, setCreating] = useState(false)
  const refresh = () => void utils.projectBranches.invalidate()
  const toggle = (id: string, kind: PanelKind) => setPanel((cur) => (cur?.id === id && cur.kind === kind ? null : { id, kind }))
  return (
    <div className="flex min-w-0 flex-col gap-2 p-1" data-testid="structure-branches">
      <div className="flex items-center justify-between gap-2">
        <p className="min-w-0 text-body font-medium text-foreground">{t("structure.branches.tab")}</p>
        <button type="button" className={quietButton} onClick={() => setCreating(!creating)} aria-pressed={creating} data-testid="branch-create-open">
          <Plus className="h-3.5 w-3.5" />
          {t("structure.branches.create.open")}
        </button>
      </div>
      {creating ? <CreateForm projectId={props.projectId} branches={props.branches} onDone={() => { setCreating(false); refresh() }} onCancel={() => setCreating(false)} /> : null}
      {props.branches.map((b) => (
        <BranchCard key={b.id} branch={b} {...props} panel={panel?.id === b.id ? panel.kind : null} onToggle={(kind) => toggle(b.id, kind)} onClose={() => setPanel(null)} onRefresh={refresh} />
      ))}
    </div>
  )
}

function BranchCard({ branch, projectId, selectedId, onSelect, onOpen, onRead, onAssign, onChanged, panel, onToggle, onClose, onRefresh }: BranchesViewProps & { branch: ProjectBranch; panel: PanelKind | null; onToggle: (kind: PanelKind) => void; onClose: () => void; onRefresh: () => void }) {
  const t = useT()
  const locale = useLocale()
  const selected = selectedId === branch.id
  const isMain = branch.isPrimary
  const action = "flex h-7 flex-shrink-0 items-center gap-1.5 rounded-md px-2 text-meta text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground aria-pressed:bg-foreground/[0.08] aria-pressed:text-foreground"
  return (
    <section className={cn("flex min-w-0 flex-col gap-2 rounded-lg p-2.5", selected ? "bg-foreground/[0.07]" : "bg-foreground/[0.04]")} data-testid="branch-card" data-branch={branch.id} data-selected={selected}>
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <GitBranch className="h-3.5 w-3.5 flex-shrink-0 text-muted-foreground" />
          <span className="min-w-0 truncate text-body font-medium text-foreground" data-testid="branch-title">{branchTitle(branch, t)}</span>
          <RoleChip role={branch.role} />
          {branch.label && branch.branch ? <span className="min-w-0 truncate font-mono text-meta text-muted-foreground">{branch.branch}</span> : null}
          {selected ? <span className="rounded-full bg-foreground/[0.10] px-1.5 text-meta leading-5 text-foreground">{t("structure.branches.selected")}</span> : null}
          {branch.applied ? <span className="text-meta text-muted-foreground">{t("structure.branches.applied")}</span> : null}
        </div>
        {branch.purpose ? <p className="min-w-0 break-words text-body text-foreground">{branch.purpose}</p> : null}
        <Facts branch={branch} />
        <p className="min-w-0 truncate text-meta text-muted-foreground" title={branch.dir}>{t("structure.branches.folder", { folder: branch.relDir && branch.relDir !== "." ? branch.relDir : t("structure.branches.rootFolder") })}</p>
        <p className="text-meta text-muted-foreground">{branch.snapshotAt ? t("structure.branches.readAt", { time: relativeText(branch.snapshotAt, locale) }) : isMain ? null : t("structure.branches.unread")}</p>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-1">
        <button type="button" className={action} onClick={() => onOpen(branch.id)} data-testid="branch-open"><ArrowUpRight className="h-3.5 w-3.5" />{t("structure.branches.actions.open")}</button>
        {!isMain ? <button type="button" className={action} aria-pressed={panel === "compare"} onClick={() => onToggle("compare")} data-testid="branch-compare"><ArrowLeftRight className="h-3.5 w-3.5" />{t("structure.branches.actions.compare")}</button> : null}
        <button type="button" className={action} aria-pressed={panel === "assign"} onClick={() => onToggle("assign")} data-testid="branch-assign"><Bot className="h-3.5 w-3.5" />{t("structure.branches.actions.assign")}</button>
        {!isMain ? <button type="button" className={action} aria-pressed={panel === "merge"} onClick={() => onToggle("merge")} data-testid="branch-merge"><GitMerge className="h-3.5 w-3.5" />{t("structure.branches.actions.merge")}</button> : null}
        <button type="button" className={action} aria-pressed={panel === "rename"} onClick={() => onToggle("rename")} data-testid="branch-rename"><Pencil className="h-3.5 w-3.5" />{t("structure.branches.actions.rename")}</button>
        {!isMain ? <button type="button" className={cn(action, "ml-auto")} aria-pressed={panel === "remove"} onClick={() => onToggle("remove")} data-testid="branch-remove"><Trash2 className="h-3.5 w-3.5" />{t("structure.branches.actions.remove")}</button> : null}
      </div>
      {panel === "compare" ? <ComparePanel projectId={projectId} branch={branch} onRead={onRead} /> : null}
      {panel === "assign" ? <AssignPanel branch={branch} onAssign={onAssign} onClose={onClose} /> : null}
      {panel === "merge" ? <MergePanel projectId={projectId} branch={branch} onClose={onClose} onDone={() => { onRefresh(); onChanged() }} /> : null}
      {panel === "remove" ? <RemovePanel projectId={projectId} branch={branch} selected={selected} onSelect={onSelect} onClose={onClose} onDone={onRefresh} /> : null}
      {panel === "rename" ? <RenamePanel projectId={projectId} branch={branch} onClose={onClose} onDone={onRefresh} /> : null}
    </section>
  )
}

function relativeText(ms: number, locale: string): string {
  const diff = Math.round((ms - Date.now()) / 1000)
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: "auto" })
  const abs = Math.abs(diff)
  if (abs < 45) return rtf.format(0, "second")
  if (abs < 3600) return rtf.format(Math.round(diff / 60), "minute")
  if (abs < 86_400) return rtf.format(Math.round(diff / 3600), "hour")
  return rtf.format(Math.round(diff / 86_400), "day")
}

const panelBox = "flex min-w-0 flex-col gap-2 rounded-md bg-foreground/[0.04] p-2.5"

function ComparePanel({ projectId, branch, onRead }: { projectId: string; branch: ProjectBranch; onRead: (id: string) => Promise<void> }) {
  const t = useT()
  const utils = trpc.useUtils()
  const query = trpc.projectBranches.compare.useQuery({ projectId, id: branch.id }, { retry: false })
  const [busy, setBusy] = useState(false)
  const result = query.data
  const read = async () => {
    setBusy(true)
    try {
      // the main checkout and the branch: both scans are needed for the counts of actions and tables
      await onRead(MAIN_BRANCH_ID)
      await onRead(branch.id)
      await utils.projectBranches.invalidate()
      await query.refetch()
    } catch {
      toast.error(t("structure.branches.compare.failed"))
    } finally {
      setBusy(false)
    }
  }
  if (!result) return <div className={panelBox}><Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" /></div>
  if (!result.ok) return <div className={panelBox}><p className="text-meta text-muted-foreground">{t("structure.branches.error.notFound")}</p></div>
  const c = result.compare
  return (
    <div className={panelBox} data-testid="branch-compare-panel">
      <p className="text-meta font-medium text-foreground">{t("structure.branches.compare.title")}</p>
      <p className="text-meta text-foreground" data-testid="branch-compare-commits">{t("structure.branches.compare.commits", { ahead: c.ahead ?? 0, behind: c.behind ?? 0 })}</p>
      <p className="text-meta text-foreground">{t("structure.summary.files", { count: c.files })}</p>
      {c.structure ? (
        <>
          <p className="text-meta text-foreground" data-testid="branch-compare-actions">{t("structure.branches.compare.actions", { ...c.structure.endpoints })}</p>
          <p className="text-meta text-foreground" data-testid="branch-compare-tables">{t("structure.branches.compare.tables", { ...c.structure.tables })}</p>
        </>
      ) : (
        <>
          <p className="text-meta text-muted-foreground" data-testid="branch-compare-unread">{t("structure.branches.compare.unread")}</p>
          <button type="button" className={cn(quietButton, "self-start")} disabled={busy} onClick={() => void read()} data-testid="branch-compare-read">
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
            {busy ? t("structure.branches.compare.reading") : t("structure.branches.compare.read")}
          </button>
        </>
      )}
    </div>
  )
}

function AssignPanel({ branch, onAssign, onClose }: { branch: ProjectBranch; onAssign: (message: string) => Promise<void>; onClose: () => void }) {
  const t = useT()
  const [text, setText] = useState("")
  const [busy, setBusy] = useState(false)
  const send = async () => {
    const words = text.trim()
    if (!words || busy) return
    setBusy(true)
    try {
      await onAssign(t("structure.branches.assign.message", { branch: branchTitle(branch, t), folder: branch.relDir && branch.relDir !== "." ? branch.relDir : t("structure.branches.rootFolder"), text: words }))
      onClose()
    } catch {
      // the tab already told the owner it was not sent; the words stay for another try
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className={panelBox} data-testid="branch-assign-panel">
      <textarea value={text} onChange={(e) => setText(e.target.value)} placeholder={t("structure.branches.assign.placeholder")} aria-label={t("structure.branches.assign.placeholder")} rows={3} className="min-h-[64px] w-full resize-y rounded-md bg-foreground/[0.05] p-2 text-body text-foreground outline-none placeholder:text-muted-foreground focus:bg-foreground/[0.08]" data-testid="branch-assign-text" />
      <div className="flex items-center gap-1.5">
        <button type="button" className={quietButton} disabled={busy || !text.trim()} onClick={() => void send()} data-testid="branch-assign-send">{t("structure.branches.assign.send")}</button>
        <button type="button" className={quietButton} onClick={onClose}>{t("structure.branches.assign.cancel")}</button>
      </div>
    </div>
  )
}

function MergePanel({ projectId, branch, onClose, onDone }: { projectId: string; branch: ProjectBranch; onClose: () => void; onDone: () => void }) {
  const t = useT()
  const query = trpc.projectBranches.mergePreview.useQuery({ projectId, id: branch.id }, { retry: false, refetchOnWindowFocus: false })
  const mutation = trpc.projectBranches.merge.useMutation()
  const [busy, setBusy] = useState(false)
  const result = query.data
  if (!result) return <div className={panelBox}><p className="flex items-center gap-1.5 text-meta text-muted-foreground"><Loader2 className="h-3.5 w-3.5 animate-spin" />{t("structure.branches.merge.checking")}</p></div>
  if (!result.ok) return <div className={panelBox}><p className="text-meta text-muted-foreground">{t("structure.branches.error.notFound")}</p></div>
  const preview = result.preview
  const block = mergeBlock(preview)
  const run = async () => {
    setBusy(true)
    try {
      const done = await mutation.mutateAsync({ projectId, id: branch.id, confirm: true })
      if (!done.ok) toast.error(t(done.code === "primary" ? "structure.branches.merge.primary" : done.code === "not-found" ? "structure.branches.error.notFound" : "structure.branches.merge.failed", { message: "" }))
      else if (done.outcome.merged) {
        const failedCheck = done.outcome.checks?.find((c) => !c.ok)
        if (failedCheck) toast.warning(t("structure.branches.merge.checkFailed", { command: failedCheck.command }))
        else toast.success(t("structure.branches.merge.done"))
        onDone(); onClose()
      }
      else if (done.outcome.reason === "conflict") toast.error(t(done.outcome.conflicts?.length ? "structure.branches.merge.conflict" : "structure.branches.merge.conflictUnknown", { files: (done.outcome.conflicts ?? []).slice(0, 5).join(", ") }))
      else if (done.outcome.reason === "main-dirty") toast.error(t("structure.branches.merge.mainDirty"))
      else if (done.outcome.reason === "nothing") toast.error(t("structure.branches.merge.nothing"))
      else toast.error(t("structure.branches.merge.failed", { message: done.outcome.message ?? "" }))
    } catch (error) {
      toast.error(t("structure.branches.error.generic"))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className={panelBox} data-testid="branch-merge-panel" data-code={preview.code}>
      <p className="text-meta font-medium text-foreground">{t("structure.branches.merge.title", { branch: branchTitle(branch, t), into: preview.into ?? t("structure.branches.role.main") })}</p>
      {block ? (
        <p className="text-meta text-muted-foreground" data-testid="branch-merge-block">{t(block.key, block.params)}</p>
      ) : (
        <>
          <p className="text-meta text-muted-foreground">{t("structure.branches.merge.explain")}</p>
          <p className="text-meta text-foreground">{t("structure.branches.merge.files", { count: preview.files.length })}</p>
          <ul className="flex max-h-28 flex-col gap-0.5 overflow-y-auto">
            {preview.files.slice(0, 20).map((file) => <li key={file} className="min-w-0 truncate font-mono text-meta text-muted-foreground">{file}</li>)}
          </ul>
          {preview.uncommitted ? <p className="text-meta text-muted-foreground">{t("structure.branches.merge.uncommitted")}</p> : null}
          <p className="text-meta text-muted-foreground" data-testid="branch-merge-checks">{preview.checks?.length ? t("structure.branches.merge.checksRun", { commands: preview.checks.join(", ") }) : t("structure.branches.merge.checksNone")}</p>
        </>
      )}
      <div className="flex items-center gap-1.5">
        {!block ? <button type="button" className={quietButton} disabled={busy} onClick={() => void run()} data-testid="branch-merge-confirm">{busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}{t("structure.branches.merge.confirm")}</button> : null}
        <button type="button" className={quietButton} onClick={onClose}>{t("structure.branches.merge.cancel")}</button>
      </div>
    </div>
  )
}

function RemovePanel({ projectId, branch, selected, onSelect, onClose, onDone }: { projectId: string; branch: ProjectBranch; selected: boolean; onSelect: (id: string) => void; onClose: () => void; onDone: () => void }) {
  const t = useT()
  const mutation = trpc.projectBranches.remove.useMutation()
  const [busy, setBusy] = useState(false)
  const run = async () => {
    setBusy(true)
    try {
      const done = await mutation.mutateAsync({ projectId, id: branch.id, confirm: true })
      if (!done.ok) { toast.error(t(actionErrorKey("remove", done.code))); return }
      toast.success(t("structure.branches.remove.done"))
      if (selected) onSelect(MAIN_BRANCH_ID)
      onDone()
      onClose()
    } catch (error) {
      toast.error(t("structure.branches.remove.failed"))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className={panelBox} data-testid="branch-remove-panel">
      <p className="text-meta font-medium text-foreground">{t("structure.branches.remove.title")}</p>
      <p className="text-meta text-muted-foreground">{t("structure.branches.remove.explain", { folder: branch.relDir || branch.dir })}</p>
      {branch.dirty ? <p className="text-meta text-muted-foreground" data-testid="branch-remove-dirty">{t("structure.branches.remove.dirty")}</p> : null}
      <div className="flex items-center gap-1.5">
        <button type="button" className={quietButton} disabled={busy} onClick={() => void run()} data-testid="branch-remove-confirm">{busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}{t("structure.branches.remove.confirm")}</button>
        <button type="button" className={quietButton} onClick={onClose}>{t("structure.branches.remove.cancel")}</button>
      </div>
    </div>
  )
}

function RenamePanel({ projectId, branch, onClose, onDone }: { projectId: string; branch: ProjectBranch; onClose: () => void; onDone: () => void }) {
  const t = useT()
  const mutation = trpc.projectBranches.setMeta.useMutation()
  const [label, setLabel] = useState(branch.label ?? "")
  const [purpose, setPurpose] = useState(branch.purpose ?? "")
  const [role, setRole] = useState<BranchRole>(branch.role)
  useEffect(() => { setRole(branch.role) }, [branch.role])
  const save = async () => {
    try {
      const done = await mutation.mutateAsync({ projectId, id: branch.id, label: label.trim() || null, purpose: purpose.trim() || null, ...(branch.isPrimary ? {} : { role }) })
      if (!done.ok) { toast.error(t("structure.branches.rename.failed")); return }
      toast.success(t("structure.branches.rename.saved"))
      onDone()
      onClose()
    } catch {
      toast.error(t("structure.branches.rename.failed"))
    }
  }
  return (
    <div className={panelBox} data-testid="branch-rename-panel">
      <label className="flex min-w-0 flex-col gap-1 text-meta text-muted-foreground">
        {t("structure.branches.rename.label")}
        <input value={label} maxLength={BRANCH_LIMITS.label} onChange={(e) => setLabel(e.target.value)} placeholder={t("structure.branches.rename.labelPlaceholder")} className={field} data-testid="branch-rename-label" />
      </label>
      <label className="flex min-w-0 flex-col gap-1 text-meta text-muted-foreground">
        {t("structure.branches.rename.purpose")}
        <input value={purpose} maxLength={BRANCH_LIMITS.purpose} onChange={(e) => setPurpose(e.target.value)} placeholder={t("structure.branches.rename.purposePlaceholder")} className={field} data-testid="branch-rename-purpose" />
      </label>
      {!branch.isPrimary ? (
        <div className="flex min-w-0 flex-wrap items-center gap-1" role="group" aria-label={t("structure.branches.rename.role")}>
          {BRANCH_ROLES.filter((r) => r !== "main").map((r) => (
            <button key={r} type="button" aria-pressed={role === r} onClick={() => setRole(r)} className={cn("rounded-full px-2 text-meta leading-5", role === r ? "bg-foreground/[0.12] text-foreground" : "bg-foreground/[0.05] text-muted-foreground hover:text-foreground")} data-testid="branch-rename-role" data-role={r}>{t(`structure.branches.role.${r}`)}</button>
          ))}
        </div>
      ) : null}
      <div className="flex items-center gap-1.5">
        <button type="button" className={quietButton} disabled={mutation.isPending} onClick={() => void save()} data-testid="branch-rename-save">{t("structure.branches.rename.save")}</button>
        <button type="button" className={quietButton} onClick={onClose}>{t("structure.branches.rename.cancel")}</button>
      </div>
    </div>
  )
}

function CreateForm({ projectId, branches, onDone, onCancel }: { projectId: string; branches: readonly ProjectBranch[]; onDone: () => void; onCancel: () => void }) {
  const t = useT()
  const mutation = trpc.projectBranches.create.useMutation()
  const [name, setName] = useState("")
  const [from, setFrom] = useState("")
  const [purpose, setPurpose] = useState("")
  const named = branches.filter((b) => b.branch)
  const submit = async () => {
    if (!name.trim()) return
    try {
      const done = await mutation.mutateAsync({ projectId, name: name.trim(), ...(from ? { from } : {}), ...(purpose.trim() ? { purpose: purpose.trim() } : {}) })
      if (!done.ok) { toast.error(t(actionErrorKey("create", done.code))); return }
      toast.success(t("structure.branches.create.done"))
      onDone()
    } catch (error) {
      toast.error(t("structure.branches.create.failed"))
    }
  }
  return (
    <div className={panelBox} data-testid="branch-create-form">
      <label className="flex min-w-0 flex-col gap-1 text-meta text-muted-foreground">
        {t("structure.branches.create.name")}
        <input value={name} maxLength={BRANCH_LIMITS.name} onChange={(e) => setName(e.target.value)} placeholder={t("structure.branches.create.namePlaceholder")} className={field} data-testid="branch-create-name" />
      </label>
      <label className="flex min-w-0 flex-col gap-1 text-meta text-muted-foreground">
        {t("structure.branches.create.from")}
        <Select value={from || FROM_MAIN} onValueChange={(value) => setFrom(value === FROM_MAIN ? "" : value)}>
          <SelectTrigger className="h-8 text-meta" data-testid="branch-create-from"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value={FROM_MAIN} className="text-meta">{t("structure.branches.role.main")}</SelectItem>
            {named.filter((b) => !b.isPrimary).map((b) => <SelectItem key={b.id} value={b.branch!} className="text-meta">{branchTitle(b, t)}</SelectItem>)}
          </SelectContent>
        </Select>
      </label>
      <label className="flex min-w-0 flex-col gap-1 text-meta text-muted-foreground">
        {t("structure.branches.create.purpose")}
        <input value={purpose} maxLength={BRANCH_LIMITS.purpose} onChange={(e) => setPurpose(e.target.value)} className={field} data-testid="branch-create-purpose" />
      </label>
      <div className="flex items-center gap-1.5">
        <button type="button" className={quietButton} disabled={mutation.isPending || !name.trim()} onClick={() => void submit()} data-testid="branch-create-submit">{t("structure.branches.create.submit")}</button>
        <button type="button" className={quietButton} onClick={onCancel}>{t("structure.branches.create.cancel")}</button>
      </div>
    </div>
  )
}

/** The body for a branch the structure scan has not read yet: say so, offer the read. */
export function BranchUnread({ reading, onRead }: { reading: boolean; onRead: () => void }) {
  const t = useT()
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center" data-testid="structure-branch-unread">
      <p className="text-heading font-medium text-foreground">{t("structure.branches.unreadTitle")}</p>
      <p className="max-w-sm text-body text-muted-foreground">{t("structure.branches.unreadHint")}</p>
      <button type="button" className="flex h-8 items-center gap-1.5 rounded-md bg-foreground/[0.08] px-3 text-body text-foreground hover:bg-foreground/[0.12] disabled:pointer-events-none disabled:opacity-50" disabled={reading} onClick={onRead} data-testid="structure-branch-read">
        {reading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
        {t("structure.branches.unreadButton")}
      </button>
    </div>
  )
}
