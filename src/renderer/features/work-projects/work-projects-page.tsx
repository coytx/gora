/**
 * «Рабочие проекты»: what the owner sees at the workspace root, after «Все проекты». Projects on the left, one
 * compact row each (mark, name, a quiet state, last activity); the picked project's chats on the right, grouped by
 * what they wait for. No strokes, no shadows: a fill only for hover; the picked row is in full colour with a short
 * bar beside it that slides from row to row on a spring.
 */
import { motion, useReducedMotion } from "motion/react"
import { useAtomValue } from "jotai"
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react"
import { Archive, ChevronRight, ListChecks, Lock, LockOpen, Pin, Plus, ProjectsIcon, RotateCcw, Search, Trash2 } from "../../icons/gora"
import { openNewProjectDialog } from "../../components/new-project-dialog"
import { Button } from "../../components/ui/button"
import { Checkbox } from "../../components/ui/checkbox"
import { Input } from "../../components/ui/input"
import { ProjectIcon } from "../../components/ui/project-icon"
import { TrashIcon } from "../../components/ui/icons"
import { cn } from "../../lib/utils"
import { trpc } from "../../lib/trpc"
import { useT } from "../../lib/i18n"
import { selectedProjectAtom } from "../agents/atoms"
import { ArchivePopover } from "../agents/ui/archive-popover"
import { ListRowsSkeleton } from "../agents/ui/chat-messages-skeleton"
import { deleteNewChatDraft, useNewChatDrafts } from "../agents/lib/drafts"
import { EntityActionsButton, EntityContextMenu } from "../dashboard/entity-actions"
import { isPrivateProject } from "../project-orchestrator/project-visibility"
import { OwnerQuestionCard, useOwnerQuestions, type OwnerQuestionRow } from "../project-orchestrator/owner-question-card"
import { usePrivateGate } from "./private-lock"
import { UnfoldSidebarButton } from "../sidebar/unfold-sidebar-button"
import { StateLabel } from "./state-label"
import { useProjectActions } from "./use-project-actions"
import { useProjectNavigation } from "./use-project-navigation"
import { useWorkProjectsData } from "./use-work-projects-data"
import { filterCounts, filterProjects, formatAgo, groupChats, listedChats, type ChatState, type ProjectFilter, type WpChat, type WpProject } from "./work-projects-model"

const FILTERS: ProjectFilter[] = ["all", "wait", "work"]
const FILTER_KEY: Record<ProjectFilter, string> = { all: "macDock.workProjects.filterAll", wait: "macDock.workProjects.filterWaiting", work: "macDock.workProjects.filterWorking" }
const GROUPS: { state: ChatState; key: string }[] = [
  { state: "wait", key: "macDock.workProjects.groupWaiting" },
  { state: "work", key: "macDock.workProjects.groupWorking" },
  { state: "idle", key: "macDock.workProjects.groupRest" },
]

const pillSecondary = "h-7 rounded-full border-0 bg-foreground/[.09] px-3 text-caption font-medium text-foreground shadow-none hover:bg-foreground/[.14]"
const pillPrimary = "h-7 rounded-full px-3 text-caption font-medium"

export function WorkProjectsPage() {
  const t = useT()
  const reducedMotion = useReducedMotion()
  const data = useWorkProjectsData()
  const actions = useProjectActions()
  const { openChat, openDraft, newChatIn } = useProjectNavigation()
  const drafts = useNewChatDrafts()
  const lastProject = useAtomValue(selectedProjectAtom)
  const archived = trpc.chats.listArchived.useQuery({})
  const archivedChatCount = archived.data?.length ?? 0
  const [query, setQuery] = useState("")
  const [filter, setFilter] = useState<ProjectFilter>("all")
  const [pickedId, setPickedId] = useState<string | null>(null)
  const [archiveOpen, setArchiveOpen] = useState(false)
  // The «Архив N» chip: only the archived projects, in a plain list
  const [archiveOnly, setArchiveOnly] = useState(false)
  const [privateOpen, setPrivateOpen] = useState(false)
  // Select mode: checkboxes on the rows and a bar with «Архивировать» / «Удалить навсегда…» for the checked ones
  const [selecting, setSelecting] = useState(false)
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set())
  // The private section is behind the code: nothing of it is listed (or asked about) until the code was entered
  const gate = usePrivateGate()
  const privateAccess = gate.lock.access
  const utils = trpc.useUtils()
  const lockNow = trpc.projects.privateLockLock.useMutation({ onSuccess: () => { setPrivateOpen(false); void utils.invalidate() } })
  // The owner's open questions, next to their project's row; the ones of private projects only while they are open
  const ownerQuestions = useOwnerQuestions()
  const hiddenQuestions = trpc.projects.privateHiddenQuestionCount.useQuery(undefined, { enabled: gate.lock.locked, staleTime: 15_000, retry: false })
  const [openQuestions, setOpenQuestions] = useState<ReadonlySet<string>>(new Set())
  const listRef = useRef<HTMLDivElement>(null)
  const searching = query.trim().length > 0

  const visible = useMemo(() => data.projects.filter((wp) => !actions.hiddenProjectIds.has(wp.project.id)), [data.projects, actions.hiddenProjectIds])
  // Searching looks through archived projects too; otherwise they sit under «Архив проектов». Private ones are apart.
  const groups = useMemo(() => {
    const normal = visible.filter((wp) => !isPrivateProject(wp.project))
    return {
      active: searching ? normal : normal.filter((wp) => !actions.archivedProjectIds.has(wp.project.id)),
      archived: searching ? [] : normal.filter((wp) => actions.archivedProjectIds.has(wp.project.id)),
      private: privateAccess ? visible.filter((wp) => isPrivateProject(wp.project)) : [],
    }
  }, [visible, searching, actions.archivedProjectIds, privateAccess])
  const privateIds = useMemo(() => new Set(data.projects.filter((wp) => isPrivateProject(wp.project)).map((wp) => wp.project.id)), [data.projects])
  const questionsByProject = useMemo(() => {
    const map = new Map<string, OwnerQuestionRow[]>()
    for (const row of ownerQuestions.data ?? []) {
      if (!privateAccess && privateIds.has(row.projectId)) continue
      map.set(row.projectId, [...(map.get(row.projectId) ?? []), row as OwnerQuestionRow])
    }
    return map
  }, [ownerQuestions.data, privateAccess, privateIds])
  // «Есть вопрос в приватном проекте»: only that there is one. A locked runtime counts them itself; before a code exists the page does.
  const hiddenQuestionCount = privateAccess ? 0 : gate.lock.locked ? hiddenQuestions.data?.count ?? 0 : (ownerQuestions.data ?? []).filter((row) => privateIds.has(row.projectId)).length
  // The section shows (locked) while there is something behind it
  const privateBehindCode = !privateAccess && (gate.lock.hasPrivate || privateIds.size > 0)
  // Archived normal projects, searching or not (the chip and its count do not depend on the search)
  const archivedAll = useMemo(() => visible.filter((wp) => !isPrivateProject(wp.project) && actions.archivedProjectIds.has(wp.project.id)), [visible, actions.archivedProjectIds])
  const onlyArchived = archiveOnly && archivedAll.length > 0
  // The chip's latch must not outlive its count: once the last archived project is restored, the next archive starts unpressed
  useEffect(() => { if (archivedAll.length === 0 && archiveOnly) setArchiveOnly(false) }, [archivedAll.length, archiveOnly])
  const counts = useMemo(() => filterCounts(groups.active), [groups.active])
  // Pinned projects lead the list (in pin order), as in the sidebar
  const rows = useMemo(() => onlyArchived ? [] : filterProjects(groups.active, filter, query, actions.pinnedProjectIds), [onlyArchived, groups.active, filter, query, actions.pinnedProjectIds])
  const archivedRows = useMemo(() => onlyArchived ? filterProjects(archivedAll, "all", query) : filterProjects(groups.archived, filter, query), [onlyArchived, archivedAll, groups.archived, filter, query])
  const privateRows = useMemo(() => onlyArchived ? [] : filterProjects(groups.private, filter, query), [onlyArchived, groups.private, filter, query])
  const showArchived = (archiveOpen || onlyArchived) && archivedRows.length > 0
  const showPrivate = (privateOpen || searching) && privateRows.length > 0
  const shown = useMemo(() => [...rows, ...(showArchived ? archivedRows : []), ...(showPrivate ? privateRows : [])], [rows, archivedRows, privateRows, showArchived, showPrivate])

  // Only projects that exist and are listed can stay checked (a filter or an archive can drop one from the list)
  const checkedList = useMemo(() => shown.filter((wp) => checked.has(wp.project.id)), [shown, checked])
  const checkedHasActive = checkedList.some((wp) => !actions.archivedProjectIds.has(wp.project.id))
  const toggleChecked = (projectId: string) => setChecked((previous) => {
    const next = new Set(previous)
    if (next.has(projectId)) next.delete(projectId); else next.add(projectId)
    return next
  })
  const endSelecting = () => { setSelecting(false); setChecked(new Set()) }

  const picked = shown.find((wp) => wp.project.id === pickedId)
    ?? shown.find((wp) => wp.project.id === lastProject?.id)
    ?? shown[0]
    ?? null

  const onListKeyDown = (event: ReactKeyboardEvent) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return
    const index = shown.findIndex((wp) => wp.project.id === picked?.project.id)
    const next = shown[index + (event.key === "ArrowDown" ? 1 : -1)]
    if (!next) return
    event.preventDefault()
    setPickedId(next.project.id)
    listRef.current?.querySelector<HTMLElement>(`[data-wp-project="${next.project.id}"]`)?.focus()
  }

  if (data.isLoading) return <div className="px-6 py-4"><ListRowsSkeleton rows={6} /></div>
  if (data.error) {
    return (
      <div className="px-6 py-4 text-caption text-muted-foreground" role="alert">
        {t("macDock.projects.loadFailed")} <Button variant="link" size="sm" onClick={data.refetch}>{t("common.retry")}</Button>
      </div>
    )
  }

  const header = (
    <div className="flex h-[52px] flex-none items-center gap-1 pl-[18px] pr-3">
      <UnfoldSidebarButton />
      <h1 className="truncate text-lead font-medium text-foreground">{t("macDock.workProjects.title")}</h1>
      <span className="min-w-0 flex-1" />
      {data.projects.length > 0 && (
        <Button
          variant="ghost"
          data-wp-select-toggle=""
          title={t("macDock.workProjects.selectMode.toggle")}
          aria-label={t("macDock.workProjects.selectMode.toggle")}
          className={cn("h-7 gap-1.5 rounded-full px-3 text-caption font-normal hover:bg-foreground/5 hover:text-foreground", selecting ? "bg-foreground/[.09] text-foreground" : "text-muted-foreground")}
          onClick={() => (selecting ? endSelecting() : setSelecting(true))}
        >
          <ListChecks className="h-4 w-4" />{selecting ? t("macDock.workProjects.selectMode.done") : null}
        </Button>
      )}
      {archivedChatCount > 0 && (
        <ArchivePopover trigger={<Button variant="ghost" className="h-7 gap-1.5 rounded-full px-3 text-caption font-normal text-muted-foreground hover:bg-foreground/5 hover:text-foreground"><Archive className="h-4 w-4" />{t("macDock.workProjects.archive")}</Button>} />
      )}
      <Button variant="ghost" className="h-7 gap-1.5 rounded-full px-3 text-caption font-normal text-muted-foreground hover:bg-foreground/5 hover:text-foreground" onClick={() => openNewProjectDialog()}>
        <Plus className="h-4 w-4" />{t("macDock.projects.newProject")}
      </Button>
    </div>
  )

  if (data.projects.length === 0) {
    return (
      <section className="flex h-full min-h-0 flex-col" aria-label={t("macDock.workProjects.title")}>
        {header}
        <div className="flex flex-1 flex-col items-center justify-center gap-2 px-4 pb-16 text-center">
          <ProjectsIcon className="h-6 w-6 text-muted-foreground" />
          <h2 className="text-body font-medium">{t("macDock.projects.emptyTitle")}</h2>
          <p className="max-w-sm text-caption text-muted-foreground">{t("macDock.projects.emptyDescription")}</p>
          <Button className={cn(pillPrimary, "mt-2")} onClick={() => openNewProjectDialog()}>{t("macDock.projects.newProject")}</Button>
        </div>
        {actions.dialogs}
      </section>
    )
  }

  const markTransition = reducedMotion ? { duration: 0 } : { type: "spring" as const, stiffness: 380, damping: 28 }
  const toggleQuestions = (projectId: string) => setOpenQuestions((previous) => {
    const next = new Set(previous)
    if (next.has(projectId)) next.delete(projectId); else next.add(projectId)
    return next
  })
  const projectRow = (wp: WpProject) => {
    const { project } = wp
    const on = project.id === picked?.project.id
    const ago = formatAgo(wp.lastActivity, t)
    const asked = questionsByProject.get(project.id) ?? []
    const isChecked = checked.has(project.id)
    const askedOpen = asked.length > 0 && openQuestions.has(project.id)
    return (
      <div key={project.id} className="flex flex-col">
      <EntityContextMenu actions={actions.projectActions(wp)}>
        <div className="group relative flex h-[30px] items-center">
          {selecting && (
            <Checkbox
              tone="quiet"
              checked={isChecked}
              onCheckedChange={() => toggleChecked(project.id)}
              aria-label={t("macDock.workProjects.selectMode.selectProject", { name: project.name })}
              data-wp-check={project.id}
              className="mr-2 shrink-0"
            />
          )}
          {on && !selecting && <motion.span layoutId="work-projects-mark" aria-hidden transition={markTransition} className="absolute -left-2.5 top-[9px] h-3 w-0.5 rounded-[1px] bg-foreground" />}
          <button
            type="button"
            data-wp-project={project.id}
            aria-current={on && !selecting ? "true" : undefined}
            aria-pressed={selecting ? isChecked : undefined}
            title={project.path}
            onClick={() => (selecting ? toggleChecked(project.id) : setPickedId(project.id))}
            onDoubleClick={() => { if (!selecting) void actions.openProject(project.id) }}
            className={cn("flex h-full min-w-0 flex-1 items-center gap-2.5 text-left text-caption transition-colors duration-150", on ? "text-foreground" : "text-ink-secondary hover:text-foreground")}
          >
            <ProjectIcon project={project} className="h-4 w-4" />
            <span className="min-w-0 truncate">{project.name}</span>
            {actions.pinnedProjectIds.includes(project.id) && <Pin data-wp-pinned="" className="h-3 w-3 shrink-0 text-muted-foreground" aria-label={t("shell.mainSidebar.pinned")} />}
            {actions.missingProjectIds.has(project.id) && <span className="shrink-0 text-meta text-muted-foreground">{actions.missingLabel}</span>}
            <StateLabel state={wp.state} />
            <span className="ml-auto shrink-0 whitespace-nowrap text-meta tabular-nums text-muted-foreground group-hover:hidden group-focus-within:hidden">{ago}</span>
          </button>
          {asked.length > 0 && (
            <button
              type="button"
              data-wp-questions={project.id}
              aria-expanded={askedOpen}
              aria-label={t("macDock.workProjects.questions", { count: asked.length })}
              title={t("macDock.workProjects.questions", { count: asked.length })}
              onClick={() => toggleQuestions(project.id)}
              className={cn("ml-1.5 inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full px-1 text-meta tabular-nums transition-colors duration-150", askedOpen ? "bg-foreground text-background" : "bg-foreground/[.09] text-foreground hover:bg-foreground/[.14]")}
            >{asked.length}</button>
          )}
          <EntityActionsButton actions={actions.projectActions(wp)} label={t("macDock.projects.projectActions", { name: project.name })} className="hidden size-5 group-hover:inline-flex group-focus-within:inline-flex data-[state=open]:inline-flex" />
        </div>
      </EntityContextMenu>
      {askedOpen && (
        <div className="mb-1.5 ml-[26px] mt-1 flex flex-col gap-1.5" data-wp-question-list={project.id}>
          {asked.map((row) => <OwnerQuestionCard key={row.id} row={row} onOpenMain={() => void actions.openProject(project.id)} />)}
        </div>
      )}
      </div>
    )
  }

  const fold = (open: boolean, label: string, count: number, toggle: () => void, icon?: ReactNode) => (
    <button type="button" aria-expanded={open} onClick={toggle} className="mt-3 flex h-7 w-full items-center gap-2 text-left text-meta text-muted-foreground transition-colors duration-150 hover:text-foreground">
      <ChevronRight className={cn("h-3.5 w-3.5 transition-transform", open && "rotate-90")} />{icon}<span>{label}</span><span className="ml-auto tabular-nums">{count}</span>
    </button>
  )

  const projectDrafts = picked ? drafts.filter((draft) => draft.project?.id === picked.project.id) : []
  const pickedQuestions = picked ? questionsByProject.get(picked.project.id) ?? [] : []
  const chatGroups = picked ? groupChats(picked.chats, actions.pinnedChatIds) : null
  const chatRow = (chat: WpChat, wp: WpProject) => {
    const name = chat.name || t("macDock.chatRow.newChat")
    return (
      <EntityContextMenu key={chat.id} actions={actions.chatActions(chat, wp)}>
        <div className="group flex h-[30px] items-center">
          <button type="button" data-wp-chat={chat.id} onClick={() => void openChat(chat.id)} className="flex h-full min-w-0 flex-1 items-center gap-2.5 text-left text-caption text-ink-secondary transition-colors duration-150 hover:text-foreground">
            <span className="min-w-0 truncate">{name}</span>
            <span className="ml-auto shrink-0 whitespace-nowrap text-meta tabular-nums text-muted-foreground group-hover:hidden group-focus-within:hidden">{formatAgo(chat.updatedAt, t)}</span>
          </button>
          <EntityActionsButton actions={actions.chatActions(chat, wp)} label={t("macDock.chatRow.chatActions", { name })} className="hidden size-5 group-hover:inline-flex group-focus-within:inline-flex data-[state=open]:inline-flex" />
        </div>
      </EntityContextMenu>
    )
  }

  return (
    <section className="flex h-full min-h-0 flex-col" aria-label={t("macDock.workProjects.title")}>
      {header}
      <div className="gora-wp-split flex min-h-0 flex-1 gap-10 pb-6 pl-[18px] pr-6 pt-1">
        <div className="gora-wp-list flex min-h-0 w-[400px] flex-none flex-col">
          <div className="relative mb-2.5">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t("macDock.workProjects.searchPlaceholder")}
              aria-label={t("macDock.workProjects.searchPlaceholder")}
              className="h-8 w-full rounded-lg border-0 bg-foreground/5 py-0 pl-8 pr-2 text-caption placeholder:text-muted-foreground hover:bg-foreground/[.07]"
            />
          </div>
          <div className="-ml-2.5 mb-3.5 flex gap-0.5" role="group" aria-label={t("macDock.workProjects.filtersLabel")}>
            {FILTERS.map((id) => (
              <button
                key={id}
                type="button"
                aria-pressed={!onlyArchived && filter === id}
                onClick={() => { setFilter(id); setArchiveOnly(false) }}
                className={cn("inline-flex h-[26px] items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 text-caption transition-colors duration-150", !onlyArchived && filter === id ? "bg-foreground/[.09] text-foreground" : "text-ink-secondary hover:text-foreground")}
              >
                {t(FILTER_KEY[id])} <span className="text-muted-foreground">{id === "all" ? counts.all : counts[id]}</span>
              </button>
            ))}
            {archivedAll.length > 0 && (
              <button
                type="button"
                data-wp-filter="archive"
                aria-pressed={onlyArchived}
                onClick={() => setArchiveOnly((value) => !value)}
                className={cn("inline-flex h-[26px] items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 text-caption transition-colors duration-150", onlyArchived ? "bg-foreground/[.09] text-foreground" : "text-ink-secondary hover:text-foreground")}
              >
                {t("macDock.workProjects.filterArchive")} <span className="text-muted-foreground">{archivedAll.length}</span>
              </button>
            )}
          </div>
          <div ref={listRef} onKeyDown={onListKeyDown} className="relative min-h-0 flex-1 overflow-y-auto pl-2.5 scrollbar-thin scrollbar-thumb-muted-foreground/20 scrollbar-track-transparent" role="list" aria-label={t("macDock.workProjects.listLabel")}>
            {rows.length === 0 && archivedRows.length === 0 && privateRows.length === 0 && !privateBehindCode
              ? <p className="py-1.5 text-caption text-muted-foreground">{t("macDock.workProjects.noMatches")}</p>
              : rows.length > 0 && <div className="flex flex-col gap-0.5">{rows.map(projectRow)}</div>}
            {archivedRows.length > 0 && !onlyArchived && fold(archiveOpen, t("macDock.projects.archiveToggle"), archivedRows.length, () => setArchiveOpen((value) => !value), <Archive className="h-3.5 w-3.5" />)}
            {showArchived && <div className={cn("flex flex-col gap-0.5", onlyArchived && "mt-0")}>{archivedRows.map(projectRow)}</div>}
            {privateRows.length > 0 && (
              <div className="flex items-center">
                <div className="min-w-0 flex-1">{fold(privateOpen || searching, t("macDock.projects.private.sectionLabel"), privateRows.length, () => setPrivateOpen((value) => !value), <LockOpen className="h-3.5 w-3.5" />)}</div>
                <button type="button" data-wp-lock-now="" aria-label={t("macDock.privateLock.lockNow")} title={t("macDock.privateLock.lockNow")} disabled={lockNow.isPending} onClick={() => lockNow.mutate()}
                  className="ml-2 mt-3 inline-flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors duration-150 hover:bg-foreground/5 hover:text-foreground">
                  <Lock className="h-3.5 w-3.5" />
                </button>
              </div>
            )}
            {showPrivate && <div className="flex flex-col gap-0.5">{privateRows.map(projectRow)}</div>}
            {privateBehindCode && (
              <div className="mt-3" data-wp-private-locked="">
                <button type="button" onClick={() => gate.request(() => setPrivateOpen(true))} className="flex h-7 w-full items-center gap-2 text-left text-meta text-muted-foreground transition-colors duration-150 hover:text-foreground">
                  <Lock className="h-3.5 w-3.5" /><span>{t("macDock.projects.private.sectionLabel")}</span>
                  <span className="ml-auto">{t(gate.lock.configured ? "macDock.privateLock.enterCode" : "macDock.privateLock.createCode")}</span>
                </button>
                {hiddenQuestionCount > 0 && <p className="pl-[22px] text-meta text-muted-foreground">{t("macDock.privateLock.hiddenQuestion", { count: hiddenQuestionCount })}</p>}
              </div>
            )}
          </div>
          {selecting && (
            <div className="mt-2 flex flex-none flex-wrap items-center gap-x-1.5 gap-y-1 rounded-lg bg-foreground/5 px-2 py-1.5" role="toolbar" aria-label={t("macDock.workProjects.selectMode.toggle")} data-wp-select-bar="">
              <span className="min-w-[96px] flex-1 truncate pl-1 text-caption tabular-nums text-foreground" aria-live="polite">{t("macDock.workProjects.selectMode.count", { count: checkedList.length })}</span>
              <Button variant="ghost" className="h-7 rounded-full px-2.5 text-caption font-normal text-muted-foreground hover:bg-foreground/5 hover:text-foreground" disabled={shown.length === 0} onClick={() => setChecked(checkedList.length === shown.length ? new Set() : new Set(shown.map((wp) => wp.project.id)))}>
                {t("macDock.workProjects.selectMode.selectAll")}
              </Button>
              <Button
                variant="secondary"
                data-wp-bulk="archive"
                className={cn(pillSecondary, "gap-1.5")}
                disabled={checkedList.length === 0}
                onClick={() => {
                  const ids = checkedList.map((wp) => wp.project.id)
                  if (checkedHasActive) actions.archiveProjects(ids); else actions.restoreProjects(ids)
                  endSelecting()
                }}
              >
                {checkedHasActive ? <Archive className="h-3.5 w-3.5" /> : <RotateCcw className="h-3.5 w-3.5" />}
                {checkedHasActive ? t("macDock.workProjects.selectMode.archive") : t("macDock.workProjects.selectMode.restore")}
              </Button>
              <Button
                data-wp-bulk="purge"
                className="h-7 gap-1.5 rounded-full bg-destructive px-3 text-caption font-medium text-destructive-foreground shadow-none hover:bg-destructive/90"
                disabled={checkedList.length === 0}
                onClick={() => actions.purgeProjects(checkedList.map((wp) => ({ id: wp.project.id, name: wp.project.name, path: wp.project.path })), endSelecting)}
              >
                <Trash2 className="h-3.5 w-3.5" />{t("macDock.workProjects.selectMode.purge")}
              </Button>
            </div>
          )}
        </div>

        <div className="gora-wp-detail flex min-h-0 min-w-0 max-w-[560px] flex-1 flex-col" aria-live="polite">
          {picked && chatGroups && (
            <>
              <div className="mb-2.5 flex h-8 flex-none items-center gap-2.5">
                <h2 className="min-w-0 truncate text-lead font-medium text-foreground">{picked.project.name}</h2>
                <span className="min-w-0 flex-1" />
                <Button variant="secondary" className={pillSecondary} disabled={actions.opening} onClick={() => void actions.openProject(picked.project.id)}>{t("macDock.workProjects.openProject")}</Button>
                <Button className={pillPrimary} onClick={() => newChatIn(picked.project)}>{t("macDock.workProjects.newChat")}</Button>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto scrollbar-thin scrollbar-thumb-muted-foreground/20 scrollbar-track-transparent">
                {pickedQuestions.length > 0 && (
                  <div className="mb-3 flex flex-col gap-1.5" data-wp-detail-questions={picked.project.id}>
                    {pickedQuestions.map((row) => <OwnerQuestionCard key={row.id} row={row} onOpenMain={() => void actions.openProject(picked.project.id)} />)}
                  </div>
                )}
                {listedChats(picked.chats).length === 0 && projectDrafts.length === 0 && <p className="py-1.5 text-caption text-muted-foreground">{t("macDock.workProjects.noChats")}</p>}
                {GROUPS.map(({ state, key }) => {
                  const chats = chatGroups[state]
                  const own = state === "idle" ? projectDrafts : []
                  if (chats.length === 0 && own.length === 0) return null
                  const first = GROUPS.findIndex((group) => chatGroups[group.state].length > 0 || (group.state === "idle" && projectDrafts.length > 0)) === GROUPS.findIndex((group) => group.state === state)
                  return (
                    <div key={state}>
                      <h3 className={cn("mb-1 flex h-[18px] items-center text-meta font-normal text-muted-foreground", first ? "mt-0" : "mt-4")}>{t(key)}</h3>
                      {chats.map((chat) => chatRow(chat, picked))}
                      {own.map((draft) => (
                        <div key={draft.id} className="group flex h-[30px] items-center">
                          <button type="button" onClick={() => openDraft(draft.id)} className="flex h-full min-w-0 flex-1 items-center text-left text-caption text-ink-secondary transition-colors duration-150 hover:text-foreground">
                            <span className="min-w-0 truncate">{draft.text.trim() ? t("macDock.projects.draftWithText", { text: draft.text.trim().slice(0, 120) }) : t("macDock.projects.draft")}</span>
                          </button>
                          <button type="button" aria-label={t("macDock.projects.deleteDraft")} onClick={() => deleteNewChatDraft(draft.id)} className="hidden size-5 items-center justify-center text-muted-foreground hover:text-foreground group-hover:inline-flex group-focus-within:inline-flex">
                            <TrashIcon className="h-4 w-4" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )
                })}
              </div>
            </>
          )}
        </div>
      </div>
      {actions.dialogs}
      {gate.dialog}
    </section>
  )
}
