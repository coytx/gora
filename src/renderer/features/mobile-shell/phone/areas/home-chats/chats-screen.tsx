import { useMemo } from "react"
import { MessageSquarePlus, Plus, Search } from "../../../../../icons/gora"
import { Logo } from "../../../../../components/ui/logo"
import { openNewProjectDialog } from "../../../../../components/new-project-dialog"
import { currentIntlLocale, useT } from "../../../../../lib/i18n"
import { trpc } from "../../../../../lib/trpc"
import { useWorkProjectsData } from "../../../../work-projects/use-work-projects-data"
import { compareWorkProjects, type WpChat, type WpProject } from "../../../../work-projects/work-projects-model"
import { phoneNav } from "../../phone-nav"
import { openPhoneSheet } from "../../phone-sheet-host"
import { chatStamp, projectInitials, projectLine, projectStatus, recentChats } from "./format"
import "./home-chats.css"

/** One list of Чаты: Gora on top, the projects (what runs, what waits), then the recent chats of the projects. */
export function ChatsScreen() {
  const t = useT()
  const { projects, isLoading, error, refetch } = useWorkProjectsData()
  const hub = trpc.chats.hubId.useQuery(undefined, { staleTime: 30_000 })
  const locale = currentIntlLocale()
  const sorted = useMemo(() => [...projects].sort(compareWorkProjects), [projects])
  const recent = useMemo(() => recentChats(projects), [projects])
  const hubAt = useMemo(() => {
    const stamps = (hub.data?.subChats ?? []).map((sub) => (sub.updatedAt ? new Date(sub.updatedAt).getTime() : 0))
    const latest = Math.max(0, ...stamps)
    return latest > 0 ? new Date(latest) : null
  }, [hub.data])
  return (
    <div className="gora-phone-tab" data-screen="chats">
      <header className="ghc-head">
        <h1>{t("phoneHome.chats.title")}</h1>
        <button type="button" className="ghc-icon" aria-label={t("phoneHome.searchLabel")} onClick={() => phoneNav.openScreen("search")}><Search size={24} /></button>
        <button type="button" className="ghc-icon" aria-label={t("phoneHome.chats.newChat")} onClick={() => openPhoneSheet("chats-new")}><MessageSquarePlus size={24} /></button>
      </header>
      <ul className="ghc-rows">
        <li className="ghc-row ghc-chats-row" style={{ padding: 0 }}>
          <button type="button" className="ghc-row ghc-chats-row" data-row="gora" onClick={() => phoneNav.openHubChat()}>
            <span className="ghc-lead" data-round=""><Logo scale={2} fill="hsl(var(--foreground))" /></span>
            <span className="ghc-body"><span className="ghc-title">{t("phoneHome.chats.gora")}</span><span className="ghc-sub"><span>{t("phoneHome.chats.goraSub")}</span></span></span>
            <span className="ghc-meta"><span>{chatStamp(hubAt, t, locale)}</span></span>
          </button>
        </li>
      </ul>

      <div className="ghc-label">
        <h2>{t("phoneHome.chats.projects")}{sorted.length > 0 && <small>· {sorted.length}</small>}</h2>
        <button type="button" className="ghc-icon" aria-label={t("phoneHome.chats.newProject")} onClick={() => openNewProjectDialog()}><Plus size={22} /></button>
      </div>
      {error && sorted.length === 0
        ? <p className="ghc-note">{t("phoneHome.chats.loadFailed")}<button type="button" onClick={refetch}>{t("phoneHome.chats.retry")}</button></p>
        : sorted.length === 0 && !isLoading
          ? <p className="ghc-note">{t("phoneHome.chats.emptyProjects")}</p>
          : <ul className="ghc-rows">{sorted.map((wp) => <ProjectRow key={wp.project.id} wp={wp} locale={locale} />)}</ul>}

      {recent.length > 0 && (
        <>
          <div className="ghc-label"><h2>{t("phoneHome.chats.recent")}<small>· {recent.length}</small></h2></div>
          <ul className="ghc-rows">{recent.map(({ chat, project }) => <RecentRow key={chat.id} chat={chat} project={project} locale={locale} />)}</ul>
        </>
      )}
    </div>
  )
}

function ProjectRow({ wp, locale }: { wp: WpProject; locale: string }) {
  const t = useT()
  const status = projectStatus(wp)
  const line = projectLine(status, t)
  return (
    <li className="ghc-row ghc-chats-row" style={{ padding: 0 }} data-project={wp.project.id}>
      <button type="button" className="ghc-row ghc-chats-row" onClick={() => phoneNav.openProject(wp.project.id, { chatId: wp.project.projectChatId ?? wp.chats[0]?.id ?? null })}>
        <span className="ghc-lead" aria-hidden="true">{projectInitials(wp.project.name)}</span>
        <span className="ghc-body">
          <span className="ghc-title">{wp.project.name}</span>
          <span className="ghc-sub">{line.working && <i className="ghc-spin" aria-hidden="true" />}<span>{line.text}</span></span>
        </span>
        <span className="ghc-meta">
          <span>{chatStamp(wp.lastActivity, t, locale)}</span>
          {status.waiting > 0 && <span className="ghc-badge" aria-label={t("phoneHome.chats.needsAnswer")}>{status.waiting}</span>}
        </span>
      </button>
    </li>
  )
}

function RecentRow({ chat, project, locale }: { chat: WpChat; project: WpProject; locale: string }) {
  const t = useT()
  return (
    <li className="ghc-row" style={{ padding: 0 }} data-chat={chat.id}>
      <button type="button" className="ghc-row" onClick={() => phoneNav.openProject(project.project.id, { chatId: chat.id })}>
        <span className="ghc-body">
          <span className="ghc-title">{chat.name || t("phoneHome.chats.untitled")}</span>
          <span className="ghc-sub">{chat.state === "work" && <i className="ghc-spin" aria-hidden="true" />}<span>{project.project.name}{chat.state === "wait" ? ` · ${t("phoneHome.chats.needsAnswer")}` : ""}</span></span>
        </span>
        <span className="ghc-meta"><span>{chatStamp(chat.updatedAt, t, locale)}</span>{chat.state === "wait" && <span className="ghc-badge">1</span>}</span>
      </button>
    </li>
  )
}
