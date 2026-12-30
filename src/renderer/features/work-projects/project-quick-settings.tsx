/**
 * «Настройки проекта»: a compact panel with the settings the owner changes most, opened in place from the sidebar's
 * project menu and from the header's «Проект ⌄» list, without a trip to Settings. Name and icon, pinned, finished work
 * straight into the site, «Структура бэкенда», private, GitHub, and the project's automations. Every control is the one the full settings use (the same
 * queries and mutations); «Открыть все настройки» leads to the rest.
 */
import { useAtom, useAtomValue, useSetAtom } from "jotai"
import { useEffect, useId, useRef, useState, type ReactNode } from "react"
import { toast } from "sonner"
import { Dialog, DialogContent, DialogTitle } from "../../components/ui/dialog"
import { ProjectIcon } from "../../components/ui/project-icon"
import { Switch } from "../../components/ui/switch"
import { ChevronRight } from "../../icons/gora"
import { invalidateProjectIcon } from "../../lib/hooks/use-project-icon"
import { useT } from "../../lib/i18n"
import { useRuntimeTarget } from "../../lib/runtime-target"
import { trpc } from "../../lib/trpc"
import { desktopViewAtom } from "../agents/atoms"
import { ProjectAutomationsRow } from "../automations/project-automations-row"
import { MacMirrorBadge, mirrorTitle } from "../mac-mirror/mac-mirror-badge"
import { useMirrorProject } from "../mac-mirror/use-mirror-projects"
import { isPrivateProject } from "../project-orchestrator/project-visibility"
import { requestSettingsExit } from "../settings/settings-editing"
import { openSettingsRouteAtom } from "../settings/settings-state"
import { openProjectPublish } from "../project-publish/publish-state"
import { useProjectRepo } from "../project-publish/use-project-repo"
import { useIsOwner } from "../structure/design/build/use-owner"
import { useProjectPins } from "./project-pins"
import { projectQuickSettingsAtom } from "./project-quick-settings-state"
import { useAutoApply, useChangeProjectVisibility, useStructureMode, useSystemAgentsMode } from "./project-settings-hooks"
import { SegmentedControl } from "../../components/ui/segmented-control"
import { AGENT_PROJECT_MODES } from "../../../shared/gora-agents"

/** Mounted once beside the app: it shows whichever project `projectQuickSettingsAtom` names. */
export function ProjectQuickSettings() {
  const t = useT()
  const [projectId, setProjectId] = useAtom(projectQuickSettingsAtom)
  // The panel keeps its project while it fades out
  const shown = useRef<string | null>(projectId)
  if (projectId) shown.current = projectId
  const close = () => setProjectId(null)
  return (
    <Dialog open={projectId !== null} onOpenChange={(open) => { if (!open) close() }}>
      <DialogContent
        showCloseButton={false}
        aria-describedby={undefined}
        data-testid="project-quick-settings"
        className="w-[420px] gap-0 rounded-[18px] border-0 bg-raised p-0 text-foreground shadow-none"
      >
        <DialogTitle className="px-5 pb-2.5 pt-4 text-meta font-normal text-muted-foreground">{t("shell.projectQuick.title")}</DialogTitle>
        {shown.current && <QuickSettingsBody key={shown.current} projectId={shown.current} onClose={close} />}
      </DialogContent>
    </Dialog>
  )
}

function Row({ label, hint, children }: { label: string; hint?: string; children: (id: string) => ReactNode }) {
  const id = useId()
  return (
    <div className="flex min-h-[44px] items-center gap-3 px-3 py-2">
      <div className="min-w-0 flex-1">
        <label htmlFor={id} className="block text-caption text-foreground">{label}</label>
        {hint && <p className="text-meta text-muted-foreground">{hint}</p>}
      </div>
      {children(id)}
    </div>
  )
}

function QuickSettingsBody({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const t = useT()
  const utils = trpc.useUtils()
  const { target } = useRuntimeTarget()
  const isLocal = target?.kind === "local"
  const inSettings = useAtomValue(desktopViewAtom) === "settings"
  const openSettingsRoute = useSetAtom(openSettingsRouteAtom)
  const project = trpc.projects.get.useQuery({ id: projectId })
  const pins = useProjectPins()
  const structure = useStructureMode(projectId)
  const autoApply = useAutoApply(projectId)
  const agents = useSystemAgentsMode(projectId)
  const changeVisibility = useChangeProjectVisibility()
  const isOwner = useIsOwner()
  const record = project.data?.gitOwner && project.data.gitRepo ? `${project.data.gitOwner}/${project.data.gitRepo}` : null
  const repo = useProjectRepo(projectId, { fullName: record, service: null, webUrl: null }, isOwner)
  const mirror = useMirrorProject(projectId)
  const rename = trpc.projects.rename.useMutation()
  const uploadIcon = trpc.projects.uploadIcon.useMutation()

  const savedName = project.data?.name ?? ""
  const [name, setName] = useState(savedName)
  // The saved name arrives (or changes elsewhere): the field follows unless the owner is typing something else
  const lastSaved = useRef(savedName)
  useEffect(() => {
    setName((current) => (current === lastSaved.current ? savedName : current))
    lastSaved.current = savedName
  }, [savedName])

  const refreshProject = () => Promise.all([utils.projects.get.invalidate({ id: projectId }), utils.projects.list.invalidate(), utils.projectOrchestrator.overview.invalidate()])
  const saveName = async () => {
    const trimmed = name.trim()
    if (!trimmed || trimmed === savedName) { setName(savedName); return }
    try {
      await rename.mutateAsync({ id: projectId, name: trimmed })
      await refreshProject()
    } catch (error) {
      setName(savedName)
      toast.error(t("settingsSystem.worktree.renameFailed", { message: error instanceof Error ? error.message : String(error) }))
    }
  }
  const changeIcon = async () => {
    try {
      // The file picker; nothing comes back when it is cancelled
      if (!(await uploadIcon.mutateAsync({ id: projectId }))) return
      invalidateProjectIcon(projectId)
      await refreshProject()
    } catch (error) {
      toast.error(t("settingsSystem.worktree.iconUploadFailed", { message: error instanceof Error ? error.message : String(error) }))
    }
  }
  const openAll = () => {
    if (inSettings && !requestSettingsExit()) return
    onClose()
    openSettingsRoute({ group: "tools", section: "projects", projectId })
  }

  const pinned = pins.ids.includes(projectId)
  const isPrivate = !!project.data && isPrivateProject(project.data)
  const iconHint = isLocal ? t("settingsSystem.worktree.changeIcon") : t("settingsSystem.worktree.iconRemoteUnavailable")

  return (
    <>
      <div className="flex items-center gap-2.5 px-5 pb-4">
        <button
          type="button"
          aria-label={t("settingsSystem.worktree.changeIcon")}
          title={iconHint}
          disabled={!isLocal || uploadIcon.isPending}
          onClick={() => void changeIcon()}
          className="flex size-9 flex-none items-center justify-center rounded-[10px] bg-foreground/5 transition-colors duration-150 enabled:hover:bg-foreground/[.09] focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring"
        >
          <ProjectIcon project={project.data ?? { id: projectId }} className="h-5 w-5 rounded-[5px]" />
        </button>
        <input
          value={name}
          data-testid="quick-project-name"
          aria-label={t("settingsSystem.worktree.projectName")}
          placeholder={t("settingsSystem.worktree.projectName")}
          onChange={(event) => setName(event.target.value)}
          onBlur={() => void saveName()}
          onKeyDown={(event) => {
            if (event.key === "Enter") { event.preventDefault(); event.currentTarget.blur() }
            // Escape first gives the saved name back; a second one closes the panel
            else if (event.key === "Escape" && name !== savedName) { event.stopPropagation(); setName(savedName) }
          }}
          className="h-9 min-w-0 flex-1 rounded-[10px] bg-foreground/5 px-3 text-body font-medium text-foreground outline-none transition-colors duration-150 placeholder:text-muted-foreground focus:bg-foreground/[.08]"
        />
      </div>
      <div className="mx-3 flex flex-col rounded-[14px] bg-foreground/[.04] py-1">
        <Row label={t("shell.projectQuick.pinned")} hint={t("shell.projectQuick.pinnedHint")}>
          {(id) => <Switch id={id} data-testid="quick-pin-switch" checked={pinned} onCheckedChange={(on) => pins.setPinned(projectId, on)} />}
        </Row>
        <Row label={t("shell.projectQuick.autoApply")} hint={t("shell.projectQuick.autoApplyHint")}>
          {(id) => <Switch id={id} data-testid="quick-auto-apply-switch" checked={autoApply.on ?? false} disabled={autoApply.busy} onCheckedChange={(on) => void autoApply.set(on)} />}
        </Row>
        <Row label={t("structure.settings.title")} hint={t("shell.projectQuick.structureHint")}>
          {(id) => <Switch id={id} data-testid="quick-structure-switch" checked={structure.on} disabled={structure.busy} onCheckedChange={structure.set} />}
        </Row>
        <Row label={t("goraAgents.mode.title")}>
          {() => <SegmentedControl size="sm" className="w-auto shrink-0" aria-label={t("goraAgents.mode.title")} value={agents.mode} onChange={agents.set} options={AGENT_PROJECT_MODES.map((value) => ({ value, label: t(`goraAgents.mode.${value}`), title: t(`goraAgents.mode.hint${value === "off" ? "Off" : value === "auto" ? "Auto" : "Manual"}`), disabled: agents.busy }))} />}
        </Row>
        <Row label={t("shell.projectQuick.private")} hint={t("shell.projectQuick.privateHint")}>
          {(id) => (
            <Switch
              id={id}
              data-testid="quick-private-switch"
              checked={isPrivate}
              disabled={!project.data}
              onCheckedChange={(on) => { if (project.data) void changeVisibility({ id: projectId, name: project.data.name }, on ? "private" : "normal") }}
            />
          )}
        </Row>
      </div>
      {mirror ? (
        <div className="mx-3 mt-2 flex min-h-[44px] items-center gap-3 rounded-[14px] bg-foreground/[.04] px-3 py-2" data-testid="quick-mac-mirror">
          <div className="min-w-0 flex-1">
            <span className="block truncate text-caption text-foreground" title={mirror.macRoot}>{mirror.macRoot}</span>
            <p className="text-meta text-muted-foreground">{mirrorTitle(mirror, t).split("\n")[1]}</p>
          </div>
          <MacMirrorBadge projectId={projectId} />
        </div>
      ) : null}
      {isOwner && project.data && (
        <button
          type="button"
          data-testid="quick-github"
          onClick={() => { onClose(); openProjectPublish(projectId) }}
          className="mx-3 mt-2 flex min-h-[44px] items-center gap-3 rounded-[14px] bg-foreground/[.04] px-3 py-2 text-left transition-colors duration-150 hover:bg-foreground/[.07] focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring"
        >
          <span className="min-w-0 flex-1">
            <span className="block text-caption text-foreground">{t("githubAuth.title")}</span>
            <span className="block truncate text-meta text-muted-foreground">{repo.fullName ?? t("publish.entry.notPublished")}</span>
          </span>
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        </button>
      )}
      <ProjectAutomationsRow projectId={projectId} onOpen={onClose} />
      <div className="flex items-center gap-2 px-3 pb-3 pt-2.5">
        <button
          type="button"
          data-testid="quick-open-all"
          onClick={openAll}
          className="inline-flex h-7 items-center gap-1 rounded-full px-2.5 text-caption text-ink-secondary transition-colors duration-150 hover:bg-foreground/5 hover:text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring"
        >
          {t("shell.mainSidebar.allSettings")}<ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
        <span className="min-w-0 flex-1" />
        <button
          type="button"
          onClick={onClose}
          className="inline-flex h-7 items-center rounded-full bg-foreground/[.09] px-3 text-caption font-medium text-foreground transition-colors duration-150 hover:bg-foreground/[.14] focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring"
        >
          {t("common.done")}
        </button>
      </div>
    </>
  )
}
