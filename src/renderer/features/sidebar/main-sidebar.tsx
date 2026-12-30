"use client"

import { readableChatName } from "../../../shared/mention-title"
import { memo, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent, type MutableRefObject, type ReactNode } from "react"
import "./dashboard-rail.css"
import "./main-sidebar.css"
import { Tooltip, TooltipTrigger, TooltipContent } from "../../components/ui/tooltip"
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "../../components/ui/context-menu"
import { ProjectIcon } from "../../components/ui/project-icon"
import { useAtom, useAtomValue, useSetAtom } from "jotai"
import { toast } from "sonner"
import { Archive, Check, ChevronLeft, ChevronsUpDown, Clock, ChevronRight, Lock, MeIcon, Pencil, Pin, Plus, ProjectsIcon, RotateCcw, Search, Settings2, TaskBoard, Upload } from "../../icons/gora"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../components/ui/dropdown-menu"
import { openNewProjectDialog } from "../../components/new-project-dialog"
import { sidebarIconsAtom } from "../../lib/atoms"
import { dashboardSectionAtom, rootViewAtom, desktopViewAtom, selectedAgentChatIdAtom, selectedDraftIdAtom, showNewChatFormAtom, type DashboardSection } from "../agents/atoms"
import { requestSettingsExit } from "../settings/settings-editing"
import { openSettingsRouteAtom } from "../settings/settings-state"
import { DEFAULT_RAIL_GROUPS, effectiveRail } from "../../../shared/modules"
import { modulesConfigAtom } from "../modules/modules-state"
import { RAIL_SECTION_META } from "../modules/rail-sections"
import { useT } from "../../lib/i18n"
import { profileStorage } from "../../lib/profile-storage"
import { useSprings, type Spring } from "../../lib/hooks/use-spring"
import { RailBrand, type RailBrandUser } from "./rail-brand"
import { UpdateIndicator } from "../updates/update-indicator"
import { WindowControls, useMacLights } from "../layout/window-chrome"
import { chatSwitcherOpenAtom } from "../layout/sidebar-atoms"
import { globalSearchOpenAtom } from "../search/global-search-state"
import { useSidebarFold } from "../mobile-shell/state"
import { AgentsRenameSubChatDialog } from "../agents/components/agents-rename-subchat-dialog"
import { EntityActionsButton, EntityContextMenu, type EntityAction } from "../dashboard/entity-actions"
import { openProjectPublish } from "../project-publish/publish-state"
import { useIsOwner } from "../structure/design/build/use-owner"
import { projectQuickSettingsAtom } from "../work-projects/project-quick-settings-state"
import { automationsProjectFilterAtom } from "../automations/automations-state"
import { useSidebarProjects } from "./use-sidebar-projects"
import type { Translate } from "../../../shared/i18n"
import type { SettingsRoute } from "../settings/settings-model"
import { filterSidebarProjects, type SidebarProjectRow } from "./sidebar-model"
import { RailChats, type RailPeek } from "./rail-chats"
import type { SidebarProjects } from "./use-sidebar-projects"

/** Widths of the sidebar: expanded and folded to the icon rail (72 holds the three window buttons in one row). */
export const SIDEBAR_OPEN_WIDTH = 208
export const SIDEBAR_FOLDED_WIDTH = 72
const GROUP_KEYS = ["shell.mainSidebar.groups.main", "shell.mainSidebar.groups.personal", "shell.mainSidebar.groups.work"] as const

/**
 * The header of each group of the rail. Only Gora's own groups have names: a group takes the name of the default group
 * all its sections come from (each name once); a group the owner built from sections of several, or a second piece of one,
 * has no name and gets a quiet spacer instead.
 */
export function groupHeaders(groups: readonly (readonly string[])[]): (string | null)[] {
  const used = new Set<number>()
  return groups.map((group) => {
    const index = DEFAULT_RAIL_GROUPS.findIndex((known) => group.every((id) => known.includes(id)))
    if (index < 0 || used.has(index)) return null
    used.add(index)
    return GROUP_KEYS[index] ?? null
  })
}

/** Whether the «Архив» row at the end of the projects is open: remembered per profile, closed by default. */
const ARCHIVE_OPEN_KEY = "sidebar:archive-open"
const readArchiveOpen = (): boolean => { try { return profileStorage.getItem(ARCHIVE_OPEN_KEY) === "1" } catch { return false } }

const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v))

interface SidebarRowOptions { id: string; label: string; icon: ReactNode; active: boolean; onClick: (event: ReactMouseEvent<HTMLButtonElement>) => void; extra?: ReactNode; className?: string; describedAs?: string; expanded?: boolean; noTip?: boolean }

/** One row of the rail: icon, label (its `--i` is the step of the names coming in one after another), optional extra. */
function renderSidebarRow(o: SidebarRowOptions, folded: boolean, stepIndex: number) {
  return (
    <Tooltip key={o.id}>
      <TooltipTrigger asChild>
        <button type="button" className={`gora-sb-row${o.className ? ` ${o.className}` : ""}`} data-id={o.id} data-active-row={o.active || undefined} aria-label={o.describedAs ?? o.label} aria-current={o.active ? "page" : undefined} aria-expanded={o.expanded} onClick={o.onClick}>
          <span className="gora-sb-ic" aria-hidden="true">{o.icon}</span>
          <span className="gora-sb-lb" style={{ "--i": stepIndex } as CSSProperties} title={folded ? undefined : o.label}>{o.label}</span>
          {o.extra}
        </button>
      </TooltipTrigger>
      {folded && !o.noTip && <TooltipContent side="right" sideOffset={8}>{o.label}</TooltipContent>}
    </Tooltip>
  )
}

const dot = (label: string) => <i className="gora-sb-dot" role="img" aria-label={label} title={label} />
const cornerDot = <i className="gora-sb-dot gora-sb-dot-corner" aria-hidden="true" />
const NO_CHATS: SidebarProjects["chats"] = []

/** What a project row calls: always the latest handlers of the sidebar (read at call time, so the row itself can stay memoised). */
interface ProjectBranchActions {
  go: (action: () => void) => () => void
  openProject: SidebarProjects["openProject"]
  newChat: SidebarProjects["newChat"]
  openChat: SidebarProjects["openChat"]
  pinProject: SidebarProjects["pinProject"]
  reorder: SidebarProjects["reorder"]
  restoreProject: SidebarProjects["restoreProject"]
  archiveProject: (project: SidebarProjectRow) => void
  openQuickSettings: (projectId: string) => void
  rename: (project: { id: string; name: string }) => void
  openSettings: (route: SettingsRoute) => void
  openChatSwitcher: () => void
  /** The folded rail: the pointer came to a project's icon (null: left it). */
  hoverRail: (projectId: string | null, row: HTMLElement | null) => void
  /** Show the project's chats beside its icon now, or put them away. */
  peekRail: (peek: RailPeek | null) => void
}

interface ProjectBranchProps {
  project: SidebarProjectRow
  archived: boolean
  /** The project row itself is the active one. */
  active: boolean
  /** The project is open: its chats show under it. */
  open: boolean
  folded: boolean
  /** Only the owner publishes to GitHub: the sign-in on the server is theirs. */
  isOwner: boolean
  stepIndex: number
  t: Translate
  chats: SidebarProjects["chats"]
  moreCount: number
  /** Only the open project gets it: a chat switch leaves the other rows alone. */
  selectedChatId: string | null
  actionsRef: MutableRefObject<ProjectBranchActions>
}

const sameProject = (a: SidebarProjectRow, b: SidebarProjectRow) =>
  a === b || (a.id === b.id && a.name === b.name && a.waiting === b.waiting && a.working === b.working && a.pinned === b.pinned && a.private === b.private && a.locked === b.locked
    && a.project.iconAssetId === b.project.iconAssetId && a.project.iconPath === b.project.iconPath && String(a.project.updatedAt) === String(b.project.updatedAt))
const sameChats = (a: SidebarProjects["chats"], b: SidebarProjects["chats"]) =>
  a === b || (a.length === b.length && a.every((chat, index) => chat.id === b[index]!.id && chat.name === b[index]!.name && chat.waiting === b[index]!.waiting))

/** One project of the rail: its row, the «…» menu and, when it is open, its chats. Re-renders only when its own props change. */
const ProjectBranch = memo(function ProjectBranch({ project, archived, active, open, folded, isOwner, stepIndex, t, chats, moreCount, selectedChatId, actionsRef }: ProjectBranchProps) {
  const act = () => actionsRef.current
  // Dragging a row: the line shows where it would land (before or after this row)
  const [drop, setDrop] = useState<"before" | "after" | null>(null)
  const dragType = "application/x-gora-project"
  // The folded rail: the pointer on the icon shows the project's chats beside it. A finger has no hover: the first tap opens
  // the project, a tap on the one already open shows its chats.
  const rail = folded && !project.locked
  const touched = useRef(false)
  const canStart = !archived && !project.locked
  // An archived project's menu starts with «Вернуть из архива» and has no pin; a private project cannot be archived from here (as on «Все проекты»).
  const actions: EntityAction[] = project.locked ? [
    // A private project pinned while the code lock is closed: nothing of it is known here but its name
    { id: "unlock", label: t("macDock.privateLock.unlock"), icon: <Lock className="h-4 w-4" />, onSelect: () => act().openProject(project.id) },
  ] : [
    { id: "chat", label: t("macDock.projects.menu.newChat"), icon: <Plus className="h-4 w-4" />, hidden: !canStart, onSelect: act().go(() => act().newChat(project.id)) },
    { id: "restore", label: t("macDock.projects.menu.restore"), icon: <RotateCcw className="h-4 w-4" />, hidden: !archived, onSelect: () => act().restoreProject(project.id) },
    { id: "pin", label: t(project.pinned ? "shell.mainSidebar.unpin" : "shell.mainSidebar.pin"), icon: <Pin className="h-4 w-4" />, hidden: archived, separatorBefore: true, onSelect: () => act().pinProject(project.id, !project.pinned) },
    { id: "quick", label: t("shell.mainSidebar.projectSettings"), icon: <Settings2 className="h-4 w-4" />, separatorBefore: !archived, onSelect: () => act().openQuickSettings(project.id) },
    { id: "publish", label: t("publish.entry.menu"), icon: <Upload className="h-4 w-4" />, hidden: archived || !isOwner, onSelect: () => openProjectPublish(project.id) },
    { id: "rename", label: t("shell.mainSidebar.renameProject"), icon: <Pencil className="h-4 w-4" />, onSelect: () => act().rename({ id: project.id, name: project.name }) },
    { id: "archive", label: t("macDock.projects.menu.archive"), icon: <Archive className="h-4 w-4" />, hidden: archived || !!project.private, separatorBefore: true, onSelect: () => act().archiveProject(project) },
    { id: "all", label: t("shell.mainSidebar.allSettings"), icon: <ChevronRight className="h-4 w-4" />, separatorBefore: true, onSelect: act().go(() => act().openSettings({ group: "tools", section: "projects", projectId: project.id })) },
  ]
  return (
    <div
      className="gora-sb-project" data-pinned={project.pinned || undefined} data-drop={drop ?? undefined}
      draggable={!archived}
      onDragStart={(event) => { if (archived) return; act().peekRail(null); event.dataTransfer.setData(dragType, project.id); event.dataTransfer.effectAllowed = "move" }}
      onDragOver={(event) => {
        if (archived || !event.dataTransfer.types.includes(dragType)) return
        event.preventDefault()
        const box = (event.currentTarget.querySelector(".gora-sb-prow") ?? event.currentTarget).getBoundingClientRect()
        setDrop(event.clientY - box.top > box.height / 2 ? "after" : "before")
      }}
      onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDrop(null) }}
      onDrop={(event) => {
        const dragged = event.dataTransfer.getData(dragType)
        const edge = drop
        setDrop(null)
        if (!dragged || archived) return
        event.preventDefault()
        act().reorder(dragged, project.id, edge === "after")
      }}
      onDragEnd={() => setDrop(null)}
    >
      <EntityContextMenu actions={actions}>
        {/* At the right end of the row «…» and «+» (a new chat in this project): both on hover, «+» of the open project always.
            The right click stops here: the sidebar's own menu («Настроить панель…») is for the rest of the panel. */}
        <div
          className="gora-sb-prow" data-open={open && canStart || undefined}
          onContextMenu={(event) => { event.stopPropagation(); act().peekRail(null) }}
          onPointerEnter={rail ? (event) => { if (event.pointerType !== "touch") act().hoverRail(project.id, event.currentTarget) } : undefined}
          onPointerLeave={rail ? (event) => { if (event.pointerType !== "touch") act().hoverRail(null, null) } : undefined}
          onPointerDown={rail ? (event) => { touched.current = event.pointerType === "touch" } : undefined}
          onKeyDown={rail ? (event) => {
            if (event.key !== "ArrowRight") return
            event.preventDefault()
            act().peekRail({ projectId: project.id, row: event.currentTarget, focus: true })
          } : undefined}
        >
          {renderSidebarRow({
            id: `project:${project.id}`,
            label: project.name,
            icon: <ProjectIcon project={project.project} className="gora-sb-glyph" />,
            active,
            className: archived ? "gora-sb-archived" : undefined,
            describedAs: [project.name, archived ? t("shell.mainSidebar.archivedProject") : null, project.pinned ? t("shell.mainSidebar.pinnedMark") : null, project.waiting ? t("shell.mainSidebar.waiting") : null].filter(Boolean).join(", "),
            noTip: rail,
            onClick: (event) => {
              const row = event.currentTarget.parentElement
              if (rail && touched.current && open && row) { act().peekRail({ projectId: project.id, row, focus: false }); return }
              act().go(() => act().openProject(project.id))()
            },
            // a pinned project stands first in the list and carries a small pin after its name
            extra: project.pinned || project.waiting || project.private ? (
              <>
                {project.private ? <Lock className="gora-sb-pin" aria-hidden="true" /> : null}
                {project.pinned ? <Pin className="gora-sb-pin" aria-hidden="true" /> : null}
                {project.waiting ? <>{dot(t("shell.mainSidebar.waiting"))}{cornerDot}</> : null}
              </>
            ) : null,
          }, folded, stepIndex)}
          <EntityActionsButton actions={actions} label={t("macDock.projects.projectActions", { name: project.name })} className="gora-sb-pmenu" />
          {canStart && (
            <button type="button" className="gora-sb-new" aria-label={t("macDock.projects.newChatIn", { name: project.name })} title={t("macDock.projects.menu.newChat")} tabIndex={folded ? -1 : undefined} onClick={() => act().go(() => act().newChat(project.id))()}>
              <Plus size={14} aria-hidden="true" />
            </button>
          )}
        </div>
      </EntityContextMenu>
      {open && chats.length > 0 && (
        <div className="gora-sb-sub" role="group" aria-label={t("shell.mainSidebar.projectChats", { name: project.name })}>
          {chats.map((chat) => {
            const on = chat.id === selectedChatId
            const name = readableChatName(chat.name) || t("shell.subChats.untitled")
            return (
              <button key={chat.id} type="button" className="gora-sb-chat" data-active-chat={on || undefined} aria-current={on ? "page" : undefined} onClick={() => act().go(() => act().openChat(chat.id))()}>
                <span className="gora-sb-chat-name" title={name}>{name}</span>
                {chat.waiting && dot(t("shell.mainSidebar.waiting"))}
              </button>
            )
          })}
          {moreCount > 0 && (
            <button type="button" className="gora-sb-chat gora-sb-more" aria-haspopup="dialog" onClick={() => act().openChatSwitcher()}>
              <span className="gora-sb-chat-name">{t("shell.mainSidebar.moreChats", { count: moreCount })}</span>
            </button>
          )}
        </div>
      )}
    </div>
  )
}, (a, b) => sameProject(a.project, b.project) && sameChats(a.chats, b.chats)
  && a.archived === b.archived && a.active === b.active && a.open === b.open && a.folded === b.folded && a.isOwner === b.isOwner && a.stepIndex === b.stepIndex
  && a.t === b.t && a.moreCount === b.moreCount && a.selectedChatId === b.selectedChatId)

/**
 * The one main sidebar: window buttons, the logo with the small Me / Work switch, then one of two menus: Me, the sections
 * of the dashboard, or Work, the work projects (pinned ones first, each with a «…» menu) and the open project's chats. The
 * mode is the root view (dashboard = Me, workspace = Work), never stored twice.
 */
export function MainSidebar({ user = null }: { user?: RailBrandUser } = {}) {
  const t = useT()
  const [section, setSection] = useAtom(dashboardSectionAtom)
  const [root, setRoot] = useAtom(rootViewAtom)
  const [desktop, setDesktop] = useAtom(desktopViewAtom)
  // Folded to the rail: the persisted choice on desktop, always the rail on a tablet, never on a phone (there it is a drawer)
  const { folded, toggle: toggleFold } = useSidebarFold()
  const icons = useAtomValue(sidebarIconsAtom)
  const setSelectedChatId = useSetAtom(selectedAgentChatIdAtom)
  const setSelectedDraftId = useSetAtom(selectedDraftIdAtom)
  const setShowNewChatForm = useSetAtom(showNewChatFormAtom)
  const setChatSwitcherOpen = useSetAtom(chatSwitcherOpenAtom)
  const openSettingsRoute = useSetAtom(openSettingsRouteAtom)
  const macLights = useMacLights()
  const setSearchOpen = useSetAtom(globalSearchOpenAtom)
  const sidebar = useSidebarProjects()
  const openQuickSettings = useSetAtom(projectQuickSettingsAtom)
  const isOwner = useIsOwner()
  const setAutomationsProject = useSetAtom(automationsProjectFilterAtom)
  const [query, setQuery] = useState("")
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null)
  const [renameBusy, setRenameBusy] = useState(false)
  const [archiveOpen, setArchiveOpen] = useState(readArchiveOpen)
  const archiveRef = useRef<HTMLDivElement>(null)
  // Opened by hand, the archived projects must come into view: the row sits at the end of a long list, so without this the click looks dead
  const revealArchive = useRef(false)
  const toggleArchive = () => setArchiveOpen((value) => { try { profileStorage.setItem(ARCHIVE_OPEN_KEY, value ? "0" : "1") } catch { /* kept in memory */ } revealArchive.current = !value; return !value })
  useEffect(() => {
    if (!archiveOpen || !revealArchive.current) return
    revealArchive.current = false
    archiveRef.current?.scrollIntoView?.({ block: "nearest", behavior: "smooth" })
  }, [archiveOpen])
  // The rail is the owner's: their order, without hidden sections and without modules that are off.
  const groups = effectiveRail(useAtomValue(modulesConfigAtom))
  const headers = groupHeaders(groups)
  // «Привычки» merged into «Рост» (section id "goals"); old links keep working.
  useEffect(() => { if (section === "habits") setSection("goals") }, [section, setSection])

  const inSettings = desktop === "settings"
  const inBoard = desktop === "board"
  const inAutomations = desktop === "automations"
  // Settings and the task board keep whichever mode was showing
  const mode: "space" | "code" = root === "workspace" ? "code" : "space"
  const inView = desktop !== null
  const inWorkspace = root === "workspace" && !inView
  const visibleProjects = filterSidebarProjects(sidebar.projects, query)
  const visibleArchived = filterSidebarProjects(sidebar.archivedProjects, query)
  const selectedChatId = useAtomValue(selectedAgentChatIdAtom)
  // Leaving Settings with unsaved changes asks first; a refusal cancels the move
  const go = (action: () => void) => () => { if (inSettings && !requestSettingsExit()) return; action() }

  // ---- motion: the width, the fold progress and the mark beside the picked row run on springs, written straight to the DOM ----
  const aside = useRef<HTMLElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const mark = useRef<HTMLSpanElement>(null)
  const markReady = useRef(false)
  const initial = useRef({ width: folded ? SIDEBAR_FOLDED_WIDTH : SIDEBAR_OPEN_WIDTH, r: folded ? 1 : 0 })
  const apply = () => {
    const el = aside.current
    if (!el) return
    const r = clamp(R.current!.x, 0, 1)
    el.style.width = `${W.current!.x.toFixed(2)}px`
    el.style.setProperty("--r", r.toFixed(3))
    const bar = mark.current
    const nav = list.current
    if (!bar || !nav) return
    const on = nav.querySelector<HTMLElement>('[data-active-row="true"]')
    if (!on) { bar.style.opacity = "0"; markReady.current = false; return }
    const rect = on.getBoundingClientRect()
    const target = rect.top - nav.getBoundingClientRect().top + (rect.height - 12) / 2
    // A row scrolled out of the project list takes the mark with it
    const scroller = on.closest(".gora-sb-scroll")?.getBoundingClientRect()
    const clipped = !!scroller && rect.height > 0 && (rect.bottom <= scroller.top || rect.top >= scroller.bottom)
    bar.style.opacity = clipped ? "0" : "1"
    if (!markReady.current) { Y.current!.x = Y.current!.t = target; Y.current!.v = 0; markReady.current = true }
    else if (Math.abs(target - Y.current!.t) > 0.5) springs.to(Y.current!, target)
    bar.style.transform = `translateY(${Y.current!.x.toFixed(2)}px)`
  }
  const springs = useSprings(apply)
  const W = useRef<Spring | null>(null)
  const R = useRef<Spring | null>(null)
  const Y = useRef<Spring | null>(null)
  if (!W.current) {
    W.current = springs.add(initial.current.width, 260, 24)
    R.current = springs.add(initial.current.r, 300, 22)
    Y.current = springs.add(0, 380, 28)
  }
  useEffect(() => {
    springs.to(W.current!, folded ? SIDEBAR_FOLDED_WIDTH : SIDEBAR_OPEN_WIDTH)
    springs.to(R.current!, folded ? 1 : 0)
  }, [folded, springs])
  // Rows move when the lists change: keep the mark on the picked one
  // (the geometry reads force a layout, so a burst of renders measures once per frame; the first draw measures at once)
  const markFrame = useRef(0)
  useLayoutEffect(() => {
    if (!markReady.current) { apply(); return }
    if (markFrame.current) return
    markFrame.current = requestAnimationFrame(() => { markFrame.current = 0; apply() })
  })
  useEffect(() => () => { if (markFrame.current) cancelAnimationFrame(markFrame.current) }, [])
  // Scrolling the project list moves the rows under the mark: it follows at once, no spring
  const onListScroll = () => { markReady.current = false; apply() }
  // Only a change of mode brings the names in one after another; the first draw is plain
  const entering = useRef(false)
  useEffect(() => { entering.current = true }, [])

  // ---- rows ----
  let order = 0
  const step = (): CSSProperties => ({ "--i": order++ } as CSSProperties)
  const enter = entering.current || undefined
  const row = (o: SidebarRowOptions) => renderSidebarRow(o, folded, order++)

  const projectsLabel = t("shell.mainSidebar.projects")
  const allProjectsActive = inWorkspace && !selectedChatId && !sidebar.openProjectId

  // ---- the mode: Space = the dashboard, Code = the workspace. Going to Code resumes the last chat / project (they are kept while
  // Space shows) or shows «Рабочие проекты»; going to Space resumes the last section. Nothing is stored for it. ----
  const pickMode = (next: "space" | "code") => go(() => {
    if (next === mode && !inView) return
    setDesktop(null)
    setRoot(next === "code" ? "workspace" : "dashboard")
  })
  const modeName = (m: "space" | "code") => t(m === "code" ? "shell.mainSidebar.modeCode" : "shell.mainSidebar.modeSpace")
  const modes = ["space", "code"] as const

  // ---- a project's menu: the «…» button on its row and the right click show the same actions (see ProjectBranch). ----
  const showAllProjects = () => { setDesktop(null); setRoot("workspace"); setSelectedChatId(null); setSelectedDraftId(null); setShowNewChatForm(false) }
  const archiveProject = (project: SidebarProjectRow) => {
    const wasOpen = inWorkspace && sidebar.openProjectId === project.id
    sidebar.archiveProject(project.id)
    // The open project leaves the list: the sidebar moves to «Все проекты», never to a project that is no longer listed
    if (wasOpen) showAllProjects()
  }
  // ---- the folded rail: a project's chats beside its icon. The first one waits a moment so a passing pointer opens nothing;
  // from an open one to the next icon it follows at once, and leaving gives time to reach the card. ----
  const [peek, setPeek] = useState<RailPeek | null>(null)
  const peekTimer = useRef<number | undefined>(undefined)
  const peekRail = (next: RailPeek | null) => { window.clearTimeout(peekTimer.current); setPeek(next) }
  const hoverRail = (projectId: string | null, row: HTMLElement | null) => {
    window.clearTimeout(peekTimer.current)
    if (projectId && row && peek?.projectId === projectId) return
    peekTimer.current = window.setTimeout(() => setPeek(projectId && row ? { projectId, row, focus: false } : null), projectId ? (peek ? 60 : 140) : 200)
  }
  useEffect(() => () => window.clearTimeout(peekTimer.current), [])
  useEffect(() => { if (!folded || mode !== "code") peekRail(null) }, [folded, mode]) // eslint-disable-line react-hooks/exhaustive-deps
  const peeked = peek && folded ? [...sidebar.projects, ...sidebar.archivedProjects].find((project) => project.id === peek.projectId) : undefined
  const peekedChats = peeked ? sidebar.chatsOf(peeked.id) : null

  // The project rows are memoised: they read the latest handlers from here, so a chat switch re-renders only the rows whose own props changed
  const actionsRef = useRef<ProjectBranchActions>(null!)
  actionsRef.current = {
    go,
    openProject: sidebar.openProject,
    newChat: sidebar.newChat,
    openChat: sidebar.openChat,
    pinProject: sidebar.pinProject,
    reorder: sidebar.reorder,
    restoreProject: sidebar.restoreProject,
    archiveProject,
    openQuickSettings,
    rename: setRenaming,
    openSettings: openSettingsRoute,
    openChatSwitcher: () => setChatSwitcherOpen(true),
    hoverRail,
    peekRail,
  }
  const saveProjectName = async (value: string) => {
    if (!renaming) return
    const name = value.trim()
    if (!name || name === renaming.name) { setRenaming(null); return }
    setRenameBusy(true)
    try {
      await sidebar.renameProject(renaming.id, name)
      setRenaming(null)
    } catch (error) {
      toast.error(t("shell.mainSidebar.renameFailed"), { description: error instanceof Error ? error.message : String(error) })
    } finally { setRenameBusy(false) }
  }

  const allProjectsRow = () => row({
    id: "projects",
    label: t("shell.mainSidebar.allProjects"),
    icon: <ProjectsIcon size={16} />,
    active: allProjectsActive,
    onClick: go(showAllProjects),
  })
  const boardRow = () => row({ id: "board", label: t("shell.mainSidebar.board"), icon: <TaskBoard size={16} />, active: inBoard, onClick: go(() => setDesktop("board")) })
  // «Автоматизации» is the same place in Space and in Code: it keeps whichever mode was showing, like the board,
  // and the row always shows every automation (a project's own list opens from its quick settings)
  const automationsRow = () => row({ id: "automations", label: t("automations.nav"), icon: <Clock size={16} />, active: inAutomations, onClick: go(() => { setAutomationsProject(null); setDesktop("automations") }) })
  const settingsRow = () => row({ id: "settings", label: t("shell.mainSidebar.settings"), icon: <Settings2 size={16} />, active: inSettings, onClick: () => setDesktop("settings") })

  const spaceList = () => (
    <div className="gora-sb-scroll" onScroll={onListScroll}>
      {groups.map((group, index) => (
        <div className="gora-sb-group" key={group.join(",")}>
          {headers[index] ? <span className="gora-sb-lb gora-sb-gh" style={step()}>{t(headers[index]!)}</span> : index > 0 ? <span className="gora-sb-gap" aria-hidden="true" /> : null}
          {group.map((id) => {
            const meta = RAIL_SECTION_META[id]
            if (!meta) return null
            const Icon = meta.icon
            const label = t(meta.labelKey)
            return row({ id, label, icon: <Icon size={16} />, active: root === "dashboard" && !inView && section === id, onClick: go(() => { setDesktop(null); setRoot("dashboard"); setSection(id as DashboardSection) }) })
          })}
        </div>
      ))}
    </div>
  )

  const projectRows = (projects: readonly SidebarProjectRow[], archived = false) => projects.map((project) => {
    const open = !archived && inWorkspace && sidebar.openProjectId === project.id
    // The project row is the main chat: it reads active unless one of the listed chats is the open one (folded, the icon stands for them all)
    const onProject = archived ? inWorkspace && sidebar.openProjectId === project.id : open && (folded || !sidebar.chats.some((chat) => chat.id === selectedChatId))
    return (
      <ProjectBranch key={project.id} project={project} archived={archived} active={onProject} open={open} folded={folded} isOwner={isOwner} stepIndex={order++} t={t}
        chats={open ? sidebar.chats : NO_CHATS} moreCount={open ? sidebar.moreCount : 0} selectedChatId={open ? selectedChatId : null} actionsRef={actionsRef} />
    )
  })

  // The quiet «Архив» row at the end of the projects: one line, the count, closed until opened (remembered per profile). While the
  // sidebar search is typed it lists the archived projects that match, so a project put away by mistake is found here too.
  const archiveSection = () => {
    if (visibleArchived.length === 0) return null
    const searching = query.trim().length > 0
    const open = archiveOpen || searching
    return (
      <div className="gora-sb-group" data-group="archive" ref={archiveRef}>
        {row({
          id: "archive",
          label: t("shell.mainSidebar.archive"),
          icon: <Archive size={16} />,
          active: false,
          expanded: open,
          className: "gora-sb-arch",
          describedAs: `${t("shell.mainSidebar.archive")}, ${visibleArchived.length}`,
          // While searching the section is held open: a click would only flip the remembered state behind the screen
          onClick: searching ? () => {} : toggleArchive,
          extra: <span className="gora-sb-lb gora-sb-count" aria-hidden="true">{visibleArchived.length}</span>,
        })}
        {open && projectRows(visibleArchived, true)}
      </div>
    )
  }

  // Code: the projects fill the space above the bottom rows and scroll on their own; the pinned ones come first in the
  // same list (the model orders them), each with a small pin
  const codeList = () => (
    <div className="gora-sb-scroll" onScroll={onListScroll}>
      {(
        <div className="gora-sb-group" data-group="projects">
          <span className="gora-sb-lb gora-sb-gh" style={step()}>
            {projectsLabel}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button type="button" className="gora-sb-sort" aria-label={t("macDock.sidebarOrder.label")} title={t("macDock.sidebarOrder.label")}><ChevronsUpDown size={12} aria-hidden="true" /></button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-[200px]">
                {(["activity", "recent", "manual"] as const).map((sort) => (
                  <DropdownMenuItem key={sort} className="gap-2" onSelect={() => sidebar.setSort(sort)} disabled={sort === "manual" && sidebar.order.sort !== "manual" && sidebar.order.ids.length === 0}>
                    <Check className={`h-4 w-4 ${sidebar.order.sort === sort ? "" : "opacity-0"}`} aria-hidden="true" />{t(`macDock.sidebarOrder.${sort}`)}
                  </DropdownMenuItem>
                ))}
                <p className="px-2 pb-1 pt-1.5 text-meta text-muted-foreground">{t("macDock.sidebarOrder.dragHint")}</p>
              </DropdownMenuContent>
            </DropdownMenu>
          </span>
          {projectRows(visibleProjects)}
          {visibleProjects.length === 0 && visibleArchived.length === 0 && query.trim() && <span className="gora-sb-lb gora-sb-none" style={step()}>{t("shell.mainSidebar.noMatches")}</span>}
          {archiveSection()}
        </div>
      )}
    </div>
  )
  const newProjectLabel = t("shell.mainSidebar.newProject")

  const body = (
    <aside
      ref={aside}
      className="gora-main-sidebar"
      aria-label={t("shell.dashboardRail.sections")}
      data-folded={folded || undefined}
      data-lights={macLights || undefined}
      data-mode={mode}
      style={{ width: initial.current.width, "--r": initial.current.r, "--icons": icons ? 1 : 0 } as CSSProperties}
    >
      <div className="gora-sb-head">
        {macLights && <WindowControls />}
        <div className="gora-sb-top">
          <RailBrand user={user} />
          {/* Beside the logo: the name and, under it, the small switch. Folded, both fade out and the mini switch below takes over. */}
          <div className="gora-sb-brandbox" data-hidden={folded || undefined}>
            <span className="gora-sb-brand">Gora</span>
            <div className="gora-sb-mode" role="group" aria-label={t("shell.mainSidebar.modeLabel")}>
              {modes.map((m) => (
                <button key={m} type="button" data-mode={m} aria-pressed={mode === m} tabIndex={folded ? -1 : undefined} onClick={pickMode(m)}>{modeName(m)}</button>
              ))}
            </div>
          </div>
        </div>
        {/* With the window buttons the toggle rides in their row and drops into the logo row when folded; search (the global one, a modal) sits at the right end of the logo row and fades out folded */}
        <button type="button" className="gora-sb-search" aria-label={t("shell.globalSearch.label")} tabIndex={folded ? -1 : undefined} onClick={() => setSearchOpen(true)}>
          <Search size={16} />
        </button>
        <button type="button" className="gora-sb-fold" aria-expanded={!folded} aria-label={t(folded ? "shell.mainSidebar.unfold" : "shell.mainSidebar.fold")} tabIndex={folded ? -1 : undefined} onClick={toggleFold}>
          <ChevronLeft size={16} />
        </button>
      </div>
      <div className="gora-sb-mini" role="group" aria-label={t("shell.mainSidebar.modeLabel")}>
        {modes.map((m) => {
          const Icon = m === "code" ? ProjectsIcon : MeIcon
          return (
            <Tooltip key={m}>
              <TooltipTrigger asChild>
                <button type="button" data-mode={m} aria-pressed={mode === m} aria-label={modeName(m)} tabIndex={folded ? undefined : -1} onClick={pickMode(m)}><Icon size={14} /></button>
              </TooltipTrigger>
              {folded && <TooltipContent side="right" sideOffset={8}>{modeName(m)}</TooltipContent>}
            </Tooltip>
          )
        })}
      </div>
      {mode === "code" && (
        // The projects filter and, beside it at the same height, «Новый проект». Folded, the field closes and the button stays.
        <div className="gora-sb-find">
        <label className="gora-sb-field">
          <Search size={14} aria-hidden="true" />
          <input
            type="search"
            data-sidebar-search
            value={query}
            placeholder={t("shell.mainSidebar.searchShort")}
            aria-label={t("shell.mainSidebar.search")}
            tabIndex={folded ? -1 : undefined}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => { if (event.key === "Escape" && query) { event.stopPropagation(); setQuery("") } }}
          />
        </label>
        <Tooltip>
          <TooltipTrigger asChild>
            <button type="button" className="gora-sb-add" data-id="new-project" aria-label={newProjectLabel} onClick={go(() => openNewProjectDialog())}>
              <Plus size={16} />
            </button>
          </TooltipTrigger>
          <TooltipContent side={folded ? "right" : "bottom"} sideOffset={8}>{newProjectLabel}</TooltipContent>
        </Tooltip>
        </div>
      )}
      <nav ref={list} className="gora-sb-list" aria-label={t(mode === "code" ? "shell.mainSidebar.projects" : "shell.dashboardRail.sections")}>
        <span ref={mark} className="gora-sb-mark" aria-hidden="true" />
        {/* A change of mode makes the list anew: its names come in one after another */}
        <div className="gora-sb-body" key={mode} data-enter={enter}>
          {mode === "code" ? codeList() : spaceList()}
        </div>
        <div className="gora-sb-end">
          <UpdateIndicator />
          <div className="gora-sb-endrows" key={mode} data-enter={enter}>
            {/* The bottom group: «Все проекты» (Code), the automations, the board and the settings, one under another with the same step */}
            {mode === "code" && allProjectsRow()}
            {automationsRow()}
            {boardRow()}
            {settingsRow()}
          </div>
        </div>
      </nav>
    </aside>
  )
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{body}</ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem onSelect={() => { if (inSettings && !requestSettingsExit()) return; openSettingsRoute({ group: "general", section: "modules" }) }}>{t("shell.dashboardRail.customize")}</ContextMenuItem>
      </ContextMenuContent>
      {sidebar.lockDialog}
      {peek && peeked && peekedChats && (
        <RailChats
          peek={peek} name={peeked.name} chats={peekedChats.chats} t={t}
          selectedChatId={inWorkspace ? selectedChatId : null} mainActive={inWorkspace && !!selectedChatId && peekedChats.mainChatId === selectedChatId}
          onOpenProject={go(() => sidebar.openProject(peeked.id))} onOpenChat={(chatId) => go(() => sidebar.openChat(chatId))()} onNewChat={go(() => sidebar.newChat(peeked.id))}
          onClose={() => peekRail(null)}
          onHover={(inside) => { if (inside) window.clearTimeout(peekTimer.current); else hoverRail(null, null) }}
        />
      )}
      <AgentsRenameSubChatDialog isOpen={renaming !== null} onClose={() => setRenaming(null)} onSave={saveProjectName} currentName={renaming?.name ?? ""} isLoading={renameBusy} />
    </ContextMenu>
  )
}
