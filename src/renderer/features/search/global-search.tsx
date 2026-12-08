import { useAtom, useAtomValue, useSetAtom } from "jotai"
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react"
import { createPortal } from "react-dom"
import { AlertCircle, BackgroundTasks, MessageSquare, NotebookPen, ProjectsIcon, Search, Settings2 } from "../../icons/gora"
import { ProjectIcon } from "../../components/ui/project-icon"
import { devToolsUnlockedAtom } from "../../lib/atoms"
import { trpc } from "../../lib/trpc"
import { useT } from "../../lib/i18n"
import { cn } from "../../lib/utils"
import { effectiveRail, isSectionOn } from "../../../shared/modules"
import { dashboardSectionAtom, desktopViewAtom, rootViewAtom, selectedAgentChatIdAtom, selectedDraftIdAtom, selectedPersonIdAtom, showNewChatFormAtom, type DashboardSection } from "../agents/atoms"
import { documentNavigationRequestAtom } from "../diary/navigation-state"
import { initials, relationshipLabel } from "../life/components/person-utils"
import { modulesConfigAtom } from "../modules/modules-state"
import { RAIL_SECTION_META } from "../modules/rail-sections"
import { ARCHIVED_PROJECTS_KEY, useIdSet } from "../project-orchestrator/project-prefs"
import { SETTINGS_SECTIONS } from "../settings/settings-model"
import { requestSettingsExit } from "../settings/settings-editing"
import { openSettingsRouteAtom } from "../settings/settings-state"
import { useOpenChat } from "../sidebar/use-open-chat"
import { useOpenProjectChat } from "../sidebar/use-open-project-chat"
import { useWorkProjectsData } from "../work-projects/use-work-projects-data"
import { listedChats } from "../work-projects/work-projects-model"
import { flatResults, searchAll, stepIndex, type SearchGroup, type SearchGroupId, type SearchRef, type SearchResult, type SearchSources } from "./global-search-model"
import { openBugReport } from "../bug-report/bug-report-state"
import { globalSearchOpenAtom } from "./global-search-state"

/** The global search, mounted once by the layout: nothing is read while it is closed. */
export function GlobalSearch() {
  const open = useAtomValue(globalSearchOpenAtom)
  return open ? <GlobalSearchDialog /> : null
}

type Entry = { type: "result"; result: SearchResult } | { type: "more"; group: SearchGroupId }

const SECTION_ICONS: Record<string, typeof Search> = { board: BackgroundTasks, projects: ProjectsIcon, settings: Settings2 }

/** The sources of the search: what the app already loads, read only while the search is open. */
function useSearchSources(): { sources: SearchSources; projects: ReturnType<typeof useWorkProjectsData>["projects"] } {
  const t = useT()
  const work = useWorkProjectsData()
  const [archived] = useIdSet(ARCHIVED_PROJECTS_KEY)
  const modules = useAtomValue(modulesConfigAtom)
  const unlocked = useAtomValue(devToolsUnlockedAtom)
  const showDebug = import.meta.env.DEV || unlocked
  const peopleOn = isSectionOn(modules, "people")
  const pagesOn = isSectionOn(modules, "diary")
  const people = trpc.people.list.useQuery(undefined, { enabled: peopleOn, staleTime: 30_000 })
  const spaces = trpc.diary.spacesList.useQuery(undefined, { enabled: pagesOn, staleTime: 30_000 })
  // One list of the latest pages of every space (titles only, no bodies); older ones are left out
  const entries = trpc.diary.entriesList.useQuery({ includeHidden: true, offset: 0, limit: PAGES_LIMIT }, { enabled: pagesOn, staleTime: 30_000 })

  const sources = useMemo<SearchSources>(() => {
    const untitledChat = t("shell.globalSearch.untitledChat")
    const live = work.projects.filter((wp) => !archived.has(wp.project.id))
    // Archived projects are found by name too (marked «в архиве», after the live ones); their chats stay out
    const away = work.projects.filter((wp) => archived.has(wp.project.id))
    const spaceNames = new Map((spaces.data ?? []).map((space) => [space.id, space.name]))
    const rail = effectiveRail(modules).flat().filter((id) => RAIL_SECTION_META[id]).map((id) => ({ id, title: t(RAIL_SECTION_META[id]!.labelKey) }))
    return {
      sections: [
        ...rail,
        { id: "board", title: t("shell.mainSidebar.board") },
        { id: "projects", title: t("shell.mainSidebar.allProjects") },
        { id: "settings", title: t("shell.mainSidebar.settings") },
      ],
      projects: [...live, ...away].map((wp) => ({ id: wp.project.id, name: wp.project.name, project: wp.project, activity: wp.lastActivity?.getTime() ?? 0, archived: archived.has(wp.project.id) })),
      archivedLabel: t("shell.globalSearch.inArchive"),
      chats: live.flatMap((wp) => listedChats(wp.chats).map((chat) => ({ id: chat.id, name: chat.name || untitledChat, projectName: wp.project.name, activity: chat.updatedAt?.getTime() ?? 0 }))),
      people: peopleOn ? (people.data ?? []).map((person) => ({ id: person.id, name: person.name, relation: relationshipLabel(person.relationship, t) })) : [],
      pages: pagesOn ? (entries.data ?? []).map((entry) => {
        const space = spaceNames.get(entry.spaceId)
        const stamp = entry.updatedAt ?? entry.createdAt
        return { id: entry.id, spaceId: entry.spaceId, title: entry.title?.trim() || t("shell.globalSearch.untitledPage"), context: space ? t("shell.globalSearch.pageContext", { name: space }) : "", activity: stamp ? new Date(stamp).getTime() : 0 }
      }) : [],
      commands: [{ id: "report-bug", title: t("uiMisc.bugReport.action"), keywords: t("uiMisc.bugReport.keywords") }],
      settings: SETTINGS_SECTIONS.filter((page) => !page.debug || showDebug).flatMap((page) => [
        { group: page.group, section: page.section, title: page.label, context: t("shell.globalSearch.settingsContext"), keywords: `${page.keywords} ${page.description}` },
        ...page.anchors.map((anchor) => ({ group: page.group, section: page.section, anchor: anchor.id, title: anchor.label, context: t("shell.globalSearch.settingsPageContext", { page: page.label }), keywords: `${anchor.keywords} ${page.label}` })),
      ]),
    }
  }, [t, work.projects, archived, modules, spaces.data, people.data, entries.data, peopleOn, pagesOn, showDebug])
  return { sources, projects: work.projects }
}

/** How many of the latest pages the search reads (titles only). */
const PAGES_LIMIT = 500

/** Every move of the search: the existing navigation, and a move out of Settings passes its unsaved-changes guard. */
function useOpenResult(projects: ReturnType<typeof useWorkProjectsData>["projects"], close: () => void) {
  const [desktop, setDesktop] = useAtom(desktopViewAtom)
  const setRoot = useSetAtom(rootViewAtom)
  const setSection = useSetAtom(dashboardSectionAtom)
  const setSelectedChatId = useSetAtom(selectedAgentChatIdAtom)
  const setSelectedDraftId = useSetAtom(selectedDraftIdAtom)
  const setShowNewChatForm = useSetAtom(showNewChatFormAtom)
  const setPerson = useSetAtom(selectedPersonIdAtom)
  const requestDocument = useSetAtom(documentNavigationRequestAtom)
  const openSettingsRoute = useSetAtom(openSettingsRouteAtom)
  const openChat = useOpenChat()
  const openProject = useOpenProjectChat(projects)
  return (ref: SearchRef) => {
    // Moving between Settings pages is not leaving Settings
    if (desktop === "settings" && ref.kind !== "setting" && !requestSettingsExit()) return
    close()
    switch (ref.kind) {
      case "section":
        if (ref.id === "settings") setDesktop("settings")
        else if (ref.id === "board") setDesktop("board")
        else if (ref.id === "projects") { setDesktop(null); setRoot("workspace"); setSelectedChatId(null); setSelectedDraftId(null); setShowNewChatForm(false) }
        else { setDesktop(null); setRoot("dashboard"); setSection(ref.id as DashboardSection) }
        return
      case "project": openProject(ref.id); return
      case "chat": void openChat(ref.id); return
      case "person": setDesktop(null); setRoot("dashboard"); setSection("people"); setPerson(ref.id); return
      case "page":
        requestDocument({ spaceId: ref.spaceId, folderId: null, entryId: ref.id, view: "editor" })
        setDesktop(null); setRoot("dashboard"); setSection("diary")
        return
      case "command": if (ref.id === "report-bug") openBugReport(); return
      case "setting": openSettingsRoute({ group: ref.group as never, section: ref.section, ...(ref.anchor ? { anchor: ref.anchor } : {}) }); return
    }
  }
}

function GlobalSearchDialog() {
  const t = useT()
  const [, setOpen] = useAtom(globalSearchOpenAtom)
  const close = () => setOpen(false)
  const { sources, projects } = useSearchSources()
  const openResult = useOpenResult(projects, close)
  const [query, setQuery] = useState("")
  const [expanded, setExpanded] = useState<ReadonlySet<SearchGroupId>>(new Set())
  const [active, setActive] = useState(0)
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)

  const groups = useMemo(() => searchAll(sources, query, expanded), [sources, query, expanded])
  const entries = useMemo<Entry[]>(() => groups.flatMap((group): Entry[] => [
    ...group.items.map((result): Entry => ({ type: "result", result })),
    ...(group.total > group.items.length ? [{ type: "more", group: group.id } as Entry] : []),
  ]), [groups])
  const index = Math.min(active, Math.max(entries.length - 1, 0))

  // Focus goes to the field and, on close, back to where it was
  useLayoutEffect(() => {
    const before = document.activeElement as HTMLElement | null
    input.current?.focus()
    return () => { if (before && document.contains(before)) before.focus() }
  }, [])
  useEffect(() => { setActive(0); setExpanded(new Set()) }, [query])
  useEffect(() => { list.current?.querySelector<HTMLElement>(`#gs-opt-${index}`)?.scrollIntoView?.({ block: "nearest" }) }, [index, entries.length])

  const choose = (entry: Entry | undefined) => {
    if (!entry) return
    if (entry.type === "more") { setExpanded((previous) => new Set(previous).add(entry.group)); return }
    openResult(entry.result.ref)
  }
  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); return }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); setActive(stepIndex(index, event.key === "ArrowDown" ? 1 : -1, entries.length)); return }
    if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); choose(entries[index]) }
  }

  const label = (id: SearchGroupId) => t(`shell.globalSearch.groups.${id}`)
  let position = 0
  const renderGroup = (group: SearchGroup) => (
    <div key={group.id} role="group" aria-label={label(group.id)}>
      <h3 className="px-3 pb-1 pt-3 text-meta font-normal text-muted-foreground">{label(group.id)}</h3>
      {group.items.map((result) => {
        const at = position++
        return <ResultRow key={result.key} id={`gs-opt-${at}`} result={result} active={at === index} onHover={() => setActive(at)} onPick={() => choose({ type: "result", result })} />
      })}
      {group.total > group.items.length && (() => {
        const at = position++
        return (
          <button
            type="button"
            id={`gs-opt-${at}`}
            role="option"
            aria-selected={at === index}
            onMouseMove={() => setActive(at)}
            onClick={() => choose({ type: "more", group: group.id })}
            className={cn("flex h-8 w-full items-center rounded-[12px] px-2.5 text-left text-meta text-muted-foreground transition-colors duration-150", at === index && "bg-fill-2 text-foreground")}
          >
            {t("shell.globalSearch.showAll", { count: group.total })}
          </button>
        )
      })()}
    </div>
  )

  return createPortal(
    <div
      data-global-search=""
      className="fixed inset-0 z-[100] bg-black/50"
      onMouseDown={(event) => { if (event.target === event.currentTarget) close() }}
      onKeyDown={onKeyDown}
    >
      <div role="dialog" aria-modal="true" aria-label={t("shell.globalSearch.label")} className="mx-auto mt-[12vh] w-[640px] max-w-[calc(100vw-32px)] overflow-hidden rounded-[18px] bg-raised text-foreground">
        <div className="flex h-[52px] items-center gap-3 px-4">
          <Search size={18} className="shrink-0 text-muted-foreground" aria-hidden="true" />
          <input
            ref={input}
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls="gs-listbox"
            aria-activedescendant={entries.length ? `gs-opt-${index}` : undefined}
            aria-label={t("shell.globalSearch.label")}
            placeholder={t("shell.globalSearch.placeholder")}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            autoComplete="off"
            spellCheck={false}
            className="h-full min-w-0 flex-1 bg-transparent text-[15px] text-foreground outline-none placeholder:text-muted-foreground"
          />
        </div>
        <div ref={list} id="gs-listbox" role="listbox" aria-label={t("shell.globalSearch.results")} className="max-h-[min(440px,calc(88vh-120px))] overflow-y-auto px-2 pb-2 scrollbar-thin scrollbar-thumb-muted-foreground/20 scrollbar-track-transparent">
          {groups.length === 0 ? <p className="px-3 py-6 text-caption text-muted-foreground">{t("shell.globalSearch.empty")}</p> : groups.map(renderGroup)}
        </div>
      </div>
    </div>,
    document.body,
  )
}

function Leading({ result }: { result: SearchResult }) {
  const ref = result.ref
  let node: ReactNode
  if (ref.kind === "project") node = <ProjectIcon project={ref.project} className="h-4 w-4" />
  else if (ref.kind === "person") node = <span className="flex h-6 w-6 items-center justify-center rounded-[8px] bg-fill-3 text-[10px] font-medium text-foreground">{initials(ref.name)}</span>
  else {
    const Icon = ref.kind === "section" ? (SECTION_ICONS[ref.id] ?? RAIL_SECTION_META[ref.id]?.icon ?? Search) : ref.kind === "chat" ? MessageSquare : ref.kind === "page" ? NotebookPen : ref.kind === "command" ? AlertCircle : Settings2
    node = <Icon size={16} className="text-muted-foreground" />
  }
  return <span className="flex h-6 w-6 shrink-0 items-center justify-center" aria-hidden="true">{node}</span>
}

/** The title with the matched parts in full colour and the rest quieter. */
function Title({ text, ranges }: { text: string; ranges: [number, number][] }) {
  if (ranges.length === 0) return <>{text}</>
  const parts: ReactNode[] = []
  let at = 0
  ranges.forEach(([from, to], i) => {
    if (from > at) parts.push(<span key={`r${i}`} className="text-ink-secondary">{text.slice(at, from)}</span>)
    parts.push(<span key={`m${i}`} className="text-foreground">{text.slice(from, to)}</span>)
    at = to
  })
  if (at < text.length) parts.push(<span key="tail" className="text-ink-secondary">{text.slice(at)}</span>)
  return <>{parts}</>
}

function ResultRow({ id, result, active, onHover, onPick }: { id: string; result: SearchResult; active: boolean; onHover: () => void; onPick: () => void }) {
  return (
    <button
      type="button"
      id={id}
      role="option"
      aria-selected={active}
      data-result={result.key}
      onMouseMove={onHover}
      onClick={onPick}
      className={cn("flex h-9 w-full items-center gap-2.5 rounded-[12px] px-2.5 text-left text-caption text-foreground transition-colors duration-150", active && "bg-fill-2")}
    >
      <Leading result={result} />
      <span className="min-w-0 flex-1 truncate"><Title text={result.title} ranges={result.ranges} /></span>
      {result.context && <span className="max-w-[45%] shrink-0 truncate text-meta text-muted-foreground">{result.context}</span>}
    </button>
  )
}
