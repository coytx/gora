import { useAtomValue, useSetAtom } from "jotai"
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { TaskBoard, FolderOpen, MessageSquare, NotebookPen, ProjectsIcon, Search, X } from "../../../../../icons/gora"
import { useT } from "../../../../../lib/i18n"
import { trpc } from "../../../../../lib/trpc"
import { effectiveRail, isSectionOn } from "../../../../../../shared/modules"
import { selectedPersonIdAtom, type DashboardSection } from "../../../../agents/atoms"
import { documentNavigationRequestAtom } from "../../../../diary/navigation-state"
import { relationshipLabel } from "../../../../life/components/person-utils"
import { modulesConfigAtom } from "../../../../modules/modules-state"
import { RAIL_SECTION_META } from "../../../../modules/rail-sections"
import { flatResults, searchAll, type SearchGroupId, type SearchRef, type SearchResult, type SearchSources } from "../../../../search/global-search-model"
import { useWorkProjectsData } from "../../../../work-projects/use-work-projects-data"
import { listedChats } from "../../../../work-projects/work-projects-model"
import { phoneNav } from "../../phone-nav"
import { usePhoneToday } from "./use-today"
import type { PhoneScreenProps } from "../../phone-registry"
import "./home-chats.css"

const PAGES_LIMIT = 500
const GROUP_LIMIT = 8

/** The one search of the phone (magnifier in every tab header): chats, projects, people, pages, sections. */
export function SearchScreen(_props: PhoneScreenProps) {
  const t = useT()
  const work = useWorkProjectsData()
  const modules = useAtomValue(modulesConfigAtom)
  const peopleOn = isSectionOn(modules, "people")
  const pagesOn = isSectionOn(modules, "diary")
  const people = trpc.people.list.useQuery(undefined, { enabled: peopleOn, staleTime: 30_000 })
  const spaces = trpc.diary.spacesList.useQuery(undefined, { enabled: pagesOn, staleTime: 30_000 })
  const entries = trpc.diary.entriesList.useQuery({ includeHidden: true, offset: 0, limit: PAGES_LIMIT }, { enabled: pagesOn, staleTime: 30_000 })
  const setPerson = useSetAtom(selectedPersonIdAtom)
  const requestDocument = useSetAtom(documentNavigationRequestAtom)
  const [query, setQuery] = useState("")
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => { input.current?.focus() }, [])

  const sources = useMemo<SearchSources>(() => {
    const untitled = t("phoneHome.chats.untitled")
    const spaceNames = new Map((spaces.data ?? []).map((space) => [space.id, space.name]))
    const rail = effectiveRail(modules).flat().filter((id) => id !== "chat" && RAIL_SECTION_META[id]).map((id) => ({ id, title: t(RAIL_SECTION_META[id]!.labelKey) }))
    return {
      sections: [...rail, { id: "board", title: t("shell.mainSidebar.board") }, { id: "settings", title: t("shell.mainSidebar.settings") }],
      projects: work.projects.map((wp) => ({ id: wp.project.id, name: wp.project.name, project: wp.project, activity: wp.lastActivity?.getTime() ?? 0 })),
      chats: work.projects.flatMap((wp) => listedChats(wp.chats).map((chat) => ({ id: chat.id, name: chat.name || untitled, projectName: wp.project.name, activity: chat.updatedAt?.getTime() ?? 0 }))),
      people: peopleOn ? (people.data ?? []).map((person) => ({ id: person.id, name: person.name, relation: relationshipLabel(person.relationship, t) })) : [],
      pages: pagesOn ? (entries.data ?? []).map((entry) => {
        const space = spaceNames.get(entry.spaceId)
        const stamp = entry.updatedAt ?? entry.createdAt
        return { id: entry.id, spaceId: entry.spaceId, title: entry.title?.trim() || t("shell.globalSearch.untitledPage"), context: space ?? "", activity: stamp ? new Date(stamp).getTime() : 0 }
      }) : [],
      settings: [],
    }
  }, [t, work.projects, modules, spaces.data, people.data, entries.data, peopleOn, pagesOn])

  const groups = useMemo(() => searchAll(sources, query, query.trim() ? new Set<SearchGroupId>(["chats", "projects", "people", "pages", "sections"]) : new Set<SearchGroupId>(), GROUP_LIMIT), [sources, query])
  const today = usePhoneToday()
  const q = query.trim()
  const todayHits = useMemo(() => (q ? today.items.filter((item) => item.title.toLowerCase().includes(q.toLowerCase())) : []), [today.items, q])
  const [settled, setSettled] = useState("")
  useEffect(() => { const id = setTimeout(() => setSettled(q), 250); return () => clearTimeout(id) }, [q])
  const filesQuery = trpc.fileManager.search.useQuery({ query: settled, limit: 8 }, { enabled: settled.length >= 2 })
  const fileHits = settled.length >= 2 && settled === q ? (filesQuery.data ?? []).slice(0, GROUP_LIMIT) : []
  const hits = [...flatResults(groups), ...todayHits, ...fileHits]

  const open = (ref: SearchRef) => {
    switch (ref.kind) {
      case "section":
        if (ref.id === "settings") phoneNav.openView("settings")
        else if (ref.id === "board") phoneNav.openView("board")
        else phoneNav.openSection(ref.id as DashboardSection)
        return
      case "project": {
        const wp = work.projects.find((item) => item.project.id === ref.id)
        phoneNav.openProject(ref.id, { chatId: wp?.project.projectChatId ?? wp?.chats[0]?.id ?? null })
        return
      }
      case "chat": {
        const wp = work.projects.find((item) => item.chats.some((chat) => chat.id === ref.id))
        if (wp) phoneNav.openProject(wp.project.id, { chatId: ref.id })
        return
      }
      case "person": setPerson(ref.id); phoneNav.openSection("people"); return
      case "page":
        requestDocument({ spaceId: ref.spaceId, folderId: null, entryId: ref.id, view: "editor" })
        phoneNav.openSection("diary", "spaces")
        return
      case "setting": return
    }
  }

  return (
    <div className="ghc-search" data-screen="search">
      <div className="ghc-search-bar">
        <label className="ghc-field">
          <Search size={20} aria-hidden="true" />
          <input ref={input} type="search" enterKeyHint="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t("phoneHome.search.placeholder")} aria-label={t("phoneHome.search.placeholder")} autoComplete="off" autoCorrect="off" spellCheck={false} />
          {query && <button type="button" className="ghc-icon" aria-label={t("phoneHome.search.clear")} onClick={() => { setQuery(""); input.current?.focus() }}><X size={18} /></button>}
        </label>
        <button type="button" className="ghc-cancel" onClick={() => phoneNav.close()}>{t("phoneHome.search.cancel")}</button>
      </div>
      <div className="ghc-results">
        {hits.length === 0 && q ? <p className="ghc-note">{t("phoneHome.search.empty")}</p> : groups.map((group) => (
          <section key={group.id} aria-label={t(`shell.globalSearch.groups.${group.id}`)}>
            <div className="ghc-label"><h2>{t(`shell.globalSearch.groups.${group.id}`)}<small>· {group.total}</small></h2></div>
            <ul className="ghc-rows">{group.items.map((result) => <Hit key={result.key} result={result} onOpen={() => open(result.ref)} />)}</ul>
          </section>
        ))}
        {todayHits.length > 0 && (
          <section aria-label={t("phoneHome.search.today")}>
            <div className="ghc-label"><h2>{t("phoneHome.search.today")}<small>· {todayHits.length}</small></h2></div>
            <ul className="ghc-rows">{todayHits.map((item) => (
              <li key={item.key} className="ghc-row" style={{ padding: 0 }} data-result={item.key}>
                <button type="button" className="ghc-row" onClick={() => (item.kind === "task" ? phoneNav.openView("board") : phoneNav.openSection("calendar"))}>
                  <span className="ghc-ico" aria-hidden="true"><NotebookPen size={22} /></span>
                  <span className="ghc-body"><span className="ghc-title">{item.title}</span>{item.sub && <span className="ghc-sub"><span>{item.sub}</span></span>}</span>
                </button>
              </li>
            ))}</ul>
          </section>
        )}
        {fileHits.length > 0 && (
          <section aria-label={t("phoneHome.search.files")}>
            <div className="ghc-label"><h2>{t("phoneHome.search.files")}<small>· {fileHits.length}</small></h2></div>
            <ul className="ghc-rows">{fileHits.map((file) => (
              <li key={file.path} className="ghc-row" style={{ padding: 0 }} data-result={`file:${file.path}`}>
                <button type="button" className="ghc-row" onClick={() => phoneNav.openSection("files")}>
                  <span className="ghc-ico" aria-hidden="true"><FolderOpen size={22} /></span>
                  <span className="ghc-body"><span className="ghc-title">{file.name}</span><span className="ghc-sub"><span>{file.path.split("/").slice(0, -1).join("/")}</span></span></span>
                </button>
              </li>
            ))}</ul>
          </section>
        )}
      </div>
    </div>
  )
}

const SECTION_ICONS: Record<string, typeof Search> = { board: TaskBoard, projects: ProjectsIcon }

function Hit({ result, onOpen }: { result: SearchResult; onOpen: () => void }) {
  const ref = result.ref
  const Icon = ref.kind === "section" ? (SECTION_ICONS[ref.id] ?? RAIL_SECTION_META[ref.id]?.icon ?? Search) : ref.kind === "chat" ? MessageSquare : ref.kind === "page" ? NotebookPen : ref.kind === "project" ? ProjectsIcon : Search
  return (
    <li className="ghc-row" style={{ padding: 0 }} data-result={result.key}>
      <button type="button" className="ghc-row" onClick={onOpen}>
        <span className="ghc-ico" aria-hidden="true"><Icon size={22} /></span>
        <span className="ghc-body">
          <span className="ghc-title"><Marked text={result.title} ranges={result.ranges} /></span>
          {result.context && <span className="ghc-sub"><span>{result.context}</span></span>}
        </span>
      </button>
    </li>
  )
}

/** The title with the matched part in bold. */
function Marked({ text, ranges }: { text: string; ranges: [number, number][] }) {
  if (ranges.length === 0) return <>{text}</>
  const parts: ReactNode[] = []
  let at = 0
  ranges.forEach(([from, to], i) => {
    if (from > at) parts.push(text.slice(at, from))
    parts.push(<mark key={i}>{text.slice(from, to)}</mark>)
    at = to
  })
  if (at < text.length) parts.push(text.slice(at))
  return <>{parts}</>
}
