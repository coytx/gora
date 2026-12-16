import { openNewProjectDialog } from "../../new-project-dialog"
import { CollectionDetail, CollectionEmpty, hydrateCollectionDraft, focusCollectionSection, useCollectionGuard, useGuardedCollectionSelection, useSettingsDraft, collectionRuntimeAccess, SettingsRuntimeBoundary, type CollectionSelection } from "../../../features/settings/settings-collection"
import { SettingsGroup, SettingsRow, SettingsSection, SettingsStatus } from "../../../features/settings/settings-layout"
import { SubagentRouting } from "../../../features/settings/routing-policy"
import { QuestionRoutingSettings } from "../../../features/settings/question-routing-settings"
import { ProjectPicker } from "../../../features/settings/settings-project-picker"
import { useRuntimeTarget } from "../../../lib/runtime-target"
import { ProjectServersPane } from "../../../features/servers/project-servers-pane"
import { SecretsPane } from "../../../features/secrets/secrets-pane"
import { PassportForm } from "../../../features/results/passport-form"
import { useState, useEffect, useCallback, useRef } from "react"
import { useAtomValue, useSetAtom } from "jotai"
import { trpc } from "../../../lib/trpc"
import { Button, buttonVariants } from "../../ui/button"
import { Input } from "../../ui/input"
import { Switch } from "../../ui/switch"
import { IconAction } from "../../ui/icon-action"
import { Plus, Trash2, FolderOpen, RotateCcw } from "../../../icons/gora"
import { AIPenIcon, ExternalLinkIcon, ImageIcon } from "../../ui/icons"
import { invalidateProjectIcon, useProjectIcon } from "../../../lib/hooks/use-project-icon"
import { ProjectIcon } from "../../ui/project-icon"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
} from "../../ui/select"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "../../ui/alert-dialog"
import { toast } from "sonner"
import { COMMAND_PROMPTS } from "../../../features/agents/commands"
import { rememberCreatedInitialTurn } from "../../../features/agents/lib/initial-chat-turn"
import {
  agentsSettingsDialogOpenAtom,
  selectedAgentChatIdAtom,
  selectedProjectAtom,
} from "../../../lib/atoms"
import { useT } from "../../../lib/i18n"
import { useStructureMode, useSystemAgentsMode } from "../../../features/work-projects/project-settings-hooks"
import { SegmentedControl } from "../../ui/segmented-control"
import { AGENT_PROJECT_MODES } from "../../../../shared/gora-agents"
import { PrivateLockSettings } from "../../../features/work-projects/private-lock-settings"

/** «Системные агенты»: whether the project's main agent may give work to the owner's agents. Off by default. */
function SystemAgentsModeRow({ projectId }: { projectId: string }) {
  const t = useT()
  const agents = useSystemAgentsMode(projectId)
  return (
    <SettingsGroup>
      <SettingsRow label={t("goraAgents.mode.title")}>
        <SegmentedControl
          size="sm"
          className="w-auto shrink-0"
          aria-label={t("goraAgents.mode.title")}
          value={agents.mode}
          onChange={agents.set}
          options={AGENT_PROJECT_MODES.map((value) => ({ value, label: t(`goraAgents.mode.${value}`), title: t(`goraAgents.mode.hint${value === "off" ? "Off" : value === "auto" ? "Auto" : "Manual"}`), disabled: agents.busy }))}
        />
      </SettingsRow>
    </SettingsGroup>
  )
}

/** Who answers a task agent's questions in this project: the project's own choice, or the global one. */
function ProjectQuestionRouting({ projectId }: { projectId: string }) {
  const overview = trpc.projectOrchestrator.overview.useQuery(undefined, { staleTime: 5_000 })
  const chatId = overview.data?.find((project) => project.id === projectId)?.projectChatId ?? undefined
  // A project that has no main chat yet follows the global choice; its own is saved once the chat exists.
  return <QuestionRoutingSettings key={chatId ?? "none"} chatId={chatId} />
}

/** «Структура бэкенда»: the project gets the «Структура» tab and agents draft the plan before backend code. Off by default. */
function StructureModeRow({ projectId }: { projectId: string }) {
  const t = useT()
  const mode = useStructureMode(projectId)
  return (
    <SettingsGroup>
      <SettingsRow label={t("structure.settings.toggle")} description={t("structure.settings.toggleHint")}>
        <Switch
          aria-label={t("structure.settings.toggle")}
          checked={mode.on}
          disabled={mode.busy}
          onCheckedChange={mode.set}
          data-testid="structure-mode-switch"
        />
      </SettingsRow>
    </SettingsGroup>
  )
}

// --- Detail Panel ---
function ProjectDetail({ projectId, section }: { projectId: string; section?: string }) {
  const t = useT()
  const detailRef = useRef<HTMLDivElement>(null)
  const focusedSectionRef = useRef("")
  const { target } = useRuntimeTarget()
  const isLocal = target?.kind === "local"
  const runtimeReady = collectionRuntimeAccess(target) === "ready"
  // Get config for selected project
  const { data: configData, refetch: refetchConfig } =
    trpc.worktreeConfig.get.useQuery(
      { projectId },
      { enabled: runtimeReady && !!projectId },
    )

  // Save mutation (auto-save, no toast on success — only on error)
  const saveMutation = trpc.worktreeConfig.save.useMutation({
    onError: (err) => {
      toast.error(t("settingsSystem.worktree.saveFailed", { message: err.message }))
    },
  })

  // For "Заполнить с помощью ИИ" - create chat and close settings
  const setSettingsDialogOpen = useSetAtom(agentsSettingsDialogOpenAtom)
  const setSelectedChatId = useSetAtom(selectedAgentChatIdAtom)
  const setSelectedProject = useSetAtom(selectedProjectAtom)
  const createChatMutation = trpc.chats.create.useMutation({
    onSuccess: (data) => {
      rememberCreatedInitialTurn(data.subChats?.[0])
      setSettingsDialogOpen(false)
      setSelectedChatId(data.id)
    },
  })

  // Get project info
  const { data: project, refetch: refetchProject } = trpc.projects.get.useQuery(
    { id: projectId },
    { enabled: runtimeReady && !!projectId },
  )

  useEffect(() => {
    if (!project?.id || !section || !detailRef.current?.getClientRects().length) return
    const request = `${projectId}:${section}`
    if (focusedSectionRef.current === request) return
    if (focusCollectionSection(detailRef.current, section)) focusedSectionRef.current = request
  }, [projectId, project?.id, section])

  // Cached project icon
  const { src: iconSrc } = useProjectIcon(project)

  // Rename mutation
  const renameMutation = trpc.projects.rename.useMutation({
    onSuccess: () => {
      refetchProject()
      toast.success(t("settingsSystem.worktree.renamed"))
    },
    onError: (err) => {
      toast.error(t("settingsSystem.worktree.renameFailed", { message: err.message }))
    },
  })

  // Delete project mutation
  const deleteMutation = trpc.projects.delete.useMutation({
    onSuccess: () => {
      toast.success(t("settingsSystem.worktree.removed"))
      setSelectedProject((current) => {
        if (current?.id === projectId) {
          return null
        }
        return current
      })
    },
    onError: (err) => {
      toast.error(t("settingsSystem.worktree.removeFailed", { message: err.message }))
    },
  })

  // Icon mutations
  const uploadIconMutation = trpc.projects.uploadIcon.useMutation({
    onSuccess: (data) => {
      if (!data) return // User cancelled file picker
      invalidateProjectIcon(projectId)
      refetchProject()
      toast.success(t("settingsSystem.worktree.iconUpdated"))
    },
    onError: (err) => {
      toast.error(t("settingsSystem.worktree.iconUploadFailed", { message: err.message }))
    },
  })

  const removeIconMutation = trpc.projects.removeIcon.useMutation({
    onSuccess: () => {
      invalidateProjectIcon(projectId)
      refetchProject()
      toast.success(t("settingsSystem.worktree.iconRemoved"))
    },
  })

  const [showDeleteDialog, setShowDeleteDialog] = useState(false)

  // Project name editing
  const [projectName, setProjectName] = useState("")
  const savedNameRef = useRef("")
  const [persistedName, setPersistedName] = useState("")

  useEffect(() => {
    if (project?.name) {
      const saved = savedNameRef.current
      setProjectName((current) => hydrateCollectionDraft(current, saved, project.name))
      savedNameRef.current = project.name
      setPersistedName(project.name)
    }
  }, [project?.name])

  const handleNameBlur = useCallback(async () => {
    const trimmed = projectName.trim()
    if (!trimmed || trimmed === savedNameRef.current) {
      setProjectName(savedNameRef.current)
      return
    }
    renameMutation.mutate({ id: projectId, name: trimmed }, { onSuccess: () => {
      savedNameRef.current = trimmed
      setPersistedName(trimmed)
    } })
  }, [projectName, projectId, renameMutation])

  // Local state
  const [saveTarget, setSaveTarget] = useState<"cursor" | "sphere">("sphere")
  const [commands, setCommands] = useState<string[]>([""])
  const [unixCommands, setUnixCommands] = useState<string[]>([])
  const [windowsCommands, setWindowsCommands] = useState<string[]>([])
  const [showPlatformSpecific, setShowPlatformSpecific] = useState(false)

  // Ref to track last saved state for dirty checking
  const savedConfigRef = useRef<string>("")
  const configReadyRef = useRef(false)
  const [persistedConfig, setPersistedConfig] = useState("")
  const currentConfig = JSON.stringify({ commands, unixCommands, windowsCommands, saveTarget })
  const dirty = projectName !== persistedName || (configReadyRef.current && currentConfig !== persistedConfig)
  useSettingsDraft(`project:${projectId}`, dirty)

  // Sync from server data
  useEffect(() => {
    if (configData) {
      if (configReadyRef.current && currentConfig !== savedConfigRef.current) return
      const newSaveTarget = configData.source === "cursor" ? "cursor" : "sphere"
      setSaveTarget(newSaveTarget)

      let newCommands: string[] = [""]
      let newUnix: string[] = []
      let newWin: string[] = []

      if (configData.config) {
        const isComment = (s: string) => s.trimStart().startsWith("#")
        const filterComments = (arr: string[]) => arr.filter((s) => !isComment(s))

        const generic = configData.config["setup-worktree"]
        const genericArr = Array.isArray(generic)
          ? filterComments(generic)
          : generic && !isComment(generic)
            ? [generic]
            : []
        newCommands = genericArr.length > 0 ? [...genericArr, ""] : [""]

        const unix = configData.config["setup-worktree-unix"]
        const win = configData.config["setup-worktree-windows"]

        newUnix = Array.isArray(unix) ? filterComments(unix) : unix && !isComment(unix) ? [unix] : []
        newWin = Array.isArray(win) ? filterComments(win) : win && !isComment(win) ? [win] : []

        if (unix || win) {
          setShowPlatformSpecific(true)
        }
      }

      setCommands(newCommands)
      setUnixCommands(newUnix)
      setWindowsCommands(newWin)

      // Snapshot the initial state so doSave won't fire on first render
      savedConfigRef.current = JSON.stringify({
        commands: newCommands,
        unixCommands: newUnix,
        windowsCommands: newWin,
        saveTarget: newSaveTarget,
      })
      setPersistedConfig(savedConfigRef.current)
      configReadyRef.current = true
    }
  }, [configData])

  const doSave = useCallback(() => {
    if (!projectId || !configReadyRef.current) return

    const currentState = JSON.stringify({ commands, unixCommands, windowsCommands, saveTarget })
    if (currentState === savedConfigRef.current) return

    const config: Record<string, string[]> = {}
    const filteredCommands = commands.filter((c) => c.trim())
    const filteredUnix = unixCommands.filter((c) => c.trim())
    const filteredWin = windowsCommands.filter((c) => c.trim())

    if (filteredCommands.length > 0) config["setup-worktree"] = filteredCommands
    if (filteredUnix.length > 0) config["setup-worktree-unix"] = filteredUnix
    if (filteredWin.length > 0) config["setup-worktree-windows"] = filteredWin

    saveMutation.mutate({ projectId, config, target: saveTarget }, { onSuccess: () => {
      savedConfigRef.current = currentState
      setPersistedConfig(currentState)
    } })
  }, [projectId, commands, unixCommands, windowsCommands, saveTarget, saveMutation])

  const updateCommand = (index: number, value: string, list: string[], setter: (v: string[]) => void) => {
    const newList = [...list]
    newList[index] = value
    setter(newList)
  }

  const pendingSaveRef = useRef(false)

  const removeCommand = (index: number, list: string[], setter: (v: string[]) => void, allowEmpty = false) => {
    if (!allowEmpty && list.length <= 1) return
    setter(list.filter((_, i) => i !== index))
    pendingSaveRef.current = true
  }

  // Save after state updates from remove or saveTarget change
  useEffect(() => {
    if (pendingSaveRef.current) {
      pendingSaveRef.current = false
      doSave()
    }
  }, [commands, unixCommands, windowsCommands, saveTarget, doSave])

  const addCommand = (list: string[], setter: (v: string[]) => void) => {
    setter([...list, ""])
  }


  const cursorExists = configData?.available?.cursor?.exists ?? false

  const openInFinderMutation = trpc.external.openInFinder.useMutation()

  const handleOpenInFinder = () => {
    if (project?.path) {
      openInFinderMutation.mutate(project.path)
    }
  }

  // Helper to render a command list with add/remove
  const renderCommandList = (list: string[], setter: (v: string[]) => void, placeholder: string, label: string, allowEmpty = false) => (
    <div className="settings-collection-command-list">
      {list.map((cmd, i) => (
        <div key={i}>
          <Input aria-label={t("settingsSystem.worktree.commandLabel", { label, n: i + 1 })} value={cmd} onChange={(e) => updateCommand(i, e.target.value, list, setter)} onBlur={doSave} placeholder={placeholder} className="flex-1" />
          {(allowEmpty || list.length > 1) && (
            <Button type="button" variant="ghost" size="icon" className="text-muted-foreground hover:text-destructive" aria-label={t("settingsSystem.worktree.deleteCommand")} onClick={() => removeCommand(i, list, setter, allowEmpty)}><Trash2 className="h-4 w-4" /></Button>
          )}
        </div>
      ))}
      <div><IconAction label={t("settingsSystem.worktree.addCommand")} onClick={() => addCommand(list, setter)}><Plus aria-hidden="true" className="h-4 w-4" /></IconAction></div>
    </div>
  )

  const [hintBefore, hintAfter] = t("settingsSystem.worktree.setupCommandsHint", { variable: "\u0000" }).split("\u0000")
  const hasGit = Boolean(project?.gitOwner && project?.gitRepo)

  return (
    <CollectionDetail dirty={dirty} detailRef={detailRef} title={project?.name ?? t("settingsSystem.worktree.project")} description={hasGit ? <span className="settings-collection-mono">{project!.gitOwner}/{project!.gitRepo}</span> : isLocal ? t("settingsSystem.worktree.folderThisMac") : t("settingsSystem.worktree.folderServer")}>
      <SettingsSection id="project" title={t("settingsSystem.worktree.properties")}>
        <SettingsGroup>
          <SettingsRow label={t("settingsSystem.worktree.name")} description={t("settingsSystem.worktree.nameHint")} htmlFor="project-name">
            <Input id="project-name" aria-label={t("settingsSystem.worktree.projectName")} value={projectName} onChange={(e) => setProjectName(e.target.value)} onBlur={handleNameBlur} placeholder={t("settingsSystem.worktree.projectName")} />
          </SettingsRow>
          <SettingsRow label={t("settingsSystem.worktree.icon")} description={isLocal ? t("settingsSystem.worktree.iconHint") : t("settingsSystem.worktree.iconRemoteUnavailable")}>
            {(project?.iconAssetId || project?.iconPath) && <IconAction label={t("settingsSystem.worktree.resetIcon")} onClick={() => removeIconMutation.mutate({ id: projectId })}><RotateCcw className="h-4 w-4" /></IconAction>}
            <button type="button" className="settings-collection-icon-button" onClick={() => uploadIconMutation.mutate({ id: projectId })} disabled={!isLocal} aria-label={t("settingsSystem.worktree.changeIcon")} title={isLocal ? t("settingsSystem.worktree.changeIcon") : t("settingsSystem.worktree.iconRemoteUnavailable")}>
              {iconSrc ? <img src={iconSrc} alt="" /> : <ProjectIcon project={project} className="h-[18px] w-[18px]" />}
              <span><ImageIcon /></span>
            </button>
          </SettingsRow>
          <SettingsRow label={t("settingsSystem.worktree.folder")} description={<span className="settings-collection-mono">{project?.path || "—"}</span>}>
            {isLocal && <IconAction label={t("settingsSystem.worktree.showInFinder")} onClick={handleOpenInFinder} disabled={!project?.path}>
              <FolderOpen aria-hidden="true" className="h-4 w-4" />
            </IconAction>}
          </SettingsRow>
        </SettingsGroup>
      </SettingsSection>

      <SettingsSection id="git" title={t("settingsSystem.worktree.gitTitle")}>
        <SettingsGroup>
          {hasGit ? (
            <SettingsRow label={t("settingsSystem.worktree.repository")} description={<span className="settings-collection-mono">{project!.gitOwner}/{project!.gitRepo}</span>}>
              {project!.gitProvider === "github" && (
                <IconAction label={t("settingsSystem.worktree.openOnGithub")} onClick={() => { window.open(`https://github.com/${project!.gitOwner}/${project!.gitRepo}`, "_blank") }}>
                  <ExternalLinkIcon aria-hidden="true" className="h-4 w-4" />
                </IconAction>
              )}
            </SettingsRow>
          ) : (
            <SettingsStatus tone="neutral">{t("settingsSystem.worktree.noRepo")}</SettingsStatus>
          )}
        </SettingsGroup>
      </SettingsSection>

      <SettingsSection
        id="worktree"
        title={t("settingsSystem.worktree.copiesTitle")}
        description={t("settingsSystem.worktree.worktreeHint")}
        actions={
          <Button variant="outline" size="sm" onClick={() => {
            const prompt = COMMAND_PROMPTS["worktree-setup"]
            if (prompt && projectId) createChatMutation.mutate({ projectId, name: "Worktree Setup", initialMessageParts: [{ type: "text", text: prompt }], useWorktree: false, mode: "agent" })
          }} disabled={!projectId || createChatMutation.isPending}>
            <AIPenIcon aria-hidden="true" className="h-4 w-4 mr-2" />{t("settingsSystem.worktree.fillWithAi")}
          </Button>
        }
      >
        <SettingsGroup>
          <SettingsRow label={t("settingsSystem.worktree.configFile")} description={t("settingsSystem.worktree.configFileHint")}>
            <Select value={saveTarget} onValueChange={(v) => { setSaveTarget(v as "cursor" | "sphere"); pendingSaveRef.current = true }}>
              <SelectTrigger aria-label={t("settingsSystem.worktree.configFileAria")}><span className="settings-collection-mono">{saveTarget === "cursor" ? ".cursor/worktrees.json" : ".sphere/worktree.json"}</span></SelectTrigger>
              <SelectContent>
                <SelectItem value="sphere">.sphere/worktree.json</SelectItem>
                {cursorExists && <SelectItem value="cursor">.cursor/worktrees.json</SelectItem>}
              </SelectContent>
            </Select>
          </SettingsRow>
          <SettingsRow stacked label={t("settingsSystem.worktree.setupCommands")} description={<>
            {hintBefore}
            <button type="button" className="settings-collection-mono rounded-sm bg-muted px-1 hover:text-foreground" onClick={() => { navigator.clipboard.writeText("$ROOT_WORKTREE_PATH"); toast.success(t("common.copied")) }} title={t("common.copy")}>$ROOT_WORKTREE_PATH</button>
            {hintAfter}
          </>}>
            {renderCommandList(commands, setCommands, "bun install && cp $ROOT_WORKTREE_PATH/.env .env", t("settingsSystem.worktree.setupCommands"))}
          </SettingsRow>
          {(unixCommands.length > 0 || showPlatformSpecific) && (
            <SettingsRow stacked label={t("settingsSystem.worktree.unixLabel")} description={unixCommands.length === 0 ? t("settingsSystem.worktree.usingCommon") : t("settingsSystem.worktree.replaceUnix")}>
              {renderCommandList(unixCommands, setUnixCommands, "brew install deps", t("settingsSystem.worktree.unixLabel"), true)}
            </SettingsRow>
          )}
          {(windowsCommands.length > 0 || showPlatformSpecific) && (
            <SettingsRow stacked label="Windows" description={windowsCommands.length === 0 ? t("settingsSystem.worktree.usingCommon") : t("settingsSystem.worktree.replaceWindows")}>
              {renderCommandList(windowsCommands, setWindowsCommands, "npm ci", "Windows", true)}
            </SettingsRow>
          )}
          {!showPlatformSpecific && unixCommands.length === 0 && windowsCommands.length === 0 && (
            <SettingsRow label={t("settingsSystem.worktree.platformCommands")} description={t("settingsSystem.worktree.platformCommandsHint")}>
              <IconAction label={t("settingsSystem.worktree.addPlatformCommands")} onClick={() => setShowPlatformSpecific(true)}><Plus aria-hidden="true" className="h-4 w-4" /></IconAction>
            </SettingsRow>
          )}
        </SettingsGroup>
      </SettingsSection>

      <SettingsSection id="passport" title={t("chat.preview.passport.title")} description={t("chat.preview.passport.subtitle")}>
        <PassportForm projectId={projectId} />
      </SettingsSection>

      <SettingsSection id="servers" title={t("settingsSystem.worktree.servers")} description={t("settingsSystem.worktree.serversHint")}>
        <ProjectServersPane projectId={projectId} embedded />
      </SettingsSection>

      <SettingsSection id="secrets" title={t("settings.secrets.project.title")} description={t("settings.secrets.project.description")}>
        <SecretsPane projectId={projectId} embedded />
      </SettingsSection>
      <SettingsSection id="system-agents" title={t("goraAgents.mode.title")} description={t("goraAgents.mode.hint")}>
        <SystemAgentsModeRow projectId={projectId} />
      </SettingsSection>
      <SettingsSection id="question-routing" title={t("settingsAgents.questionRouting.title")}>
        <ProjectQuestionRouting projectId={projectId} />
      </SettingsSection>
      <SettingsSection id="structure" title={t("structure.settings.title")} description={t("structure.settings.hint")}>
        <StructureModeRow projectId={projectId} />
      </SettingsSection>
      <SettingsSection id="routing">
        <SubagentRouting key={projectId} projectId={projectId} />
      </SettingsSection>

      <SettingsSection title={t("settingsSystem.worktree.deletion")}>
        <SettingsGroup>
          <SettingsRow label={t("settingsSystem.worktree.deleteProject")} description={t("settingsSystem.worktree.deleteProjectHint")}>
            <AlertDialog open={showDeleteDialog} onOpenChange={setShowDeleteDialog}>
              <AlertDialogTrigger asChild>
                <IconAction label={t("settingsSystem.worktree.deleteProjectEllipsis")} danger><Trash2 aria-hidden="true" className="h-4 w-4" /></IconAction>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>{t("settingsSystem.worktree.deleteTitle")}</AlertDialogTitle>
                  <AlertDialogDescription>{t("settingsSystem.worktree.deleteDesc", { name: project?.name ?? "" })}</AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
                  <AlertDialogAction onClick={() => deleteMutation.mutate({ id: projectId })} disabled={deleteMutation.isPending} className={buttonVariants({ variant: "destructive" })}>{deleteMutation.isPending ? t("settingsSystem.worktree.deleting") : t("common.delete")}</AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </SettingsRow>
        </SettingsGroup>
      </SettingsSection>
    </CollectionDetail>
  )
}

// --- Page: a project picker on top, the project form on the full column ---
export function AgentsProjectsTab(props: { embedded?: boolean; initialSelection?: CollectionSelection; section?: string } = {}) {
  const { target } = useRuntimeTarget()
  const access = collectionRuntimeAccess(target)
  return <SettingsRuntimeBoundary access={access}><AgentsProjectsTabContent {...props} /></SettingsRuntimeBoundary>
}

function AgentsProjectsTabContent({ initialSelection: requestedSelection, section }: { embedded?: boolean; initialSelection?: CollectionSelection; section?: string }) {
  const t = useT()
  const { rootRef, confirmDiscard } = useCollectionGuard()
  const initialSelection = useGuardedCollectionSelection(requestedSelection, confirmDiscard)
  const { target } = useRuntimeTarget()
  const runtimeReady = collectionRuntimeAccess(target) === "ready"
  const isLocal = target?.kind === "local"
  const selectedProject = useAtomValue(selectedProjectAtom)
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null)
  const selectItem = useCallback(async (id: string) => {
    if (id === selectedProjectId || await confirmDiscard()) { setSelectedProjectId(id) }
  }, [selectedProjectId, confirmDiscard])

  const { data: projects, isLoading } = trpc.projects.list.useQuery(undefined, { enabled: runtimeReady })

  // The routed project, else the one open in the app, else the first: the page always shows a form.
  const selectionRequest = JSON.stringify(initialSelection ?? {})
  const appliedSelection = useRef<string | null>(null)
  useEffect(() => {
    if (isLoading || appliedSelection.current === selectionRequest) return
    const id = initialSelection?.projectId ?? initialSelection?.itemId ?? selectedProject?.id
    setSelectedProjectId(id && projects?.some((project) => project.id === id) ? id : projects?.[0]?.id ?? null)
    appliedSelection.current = selectionRequest
  }, [projects, isLoading, selectionRequest, initialSelection, selectedProject?.id, confirmDiscard])

  // A project removed from the list hands the page to the first remaining one.
  const activeProjectId = selectedProjectId && projects?.some((project) => project.id === selectedProjectId) ? selectedProjectId : null
  useEffect(() => {
    if (isLoading || !projects?.length || activeProjectId || appliedSelection.current === null) return
    setSelectedProjectId(projects[0]!.id)
  }, [projects, isLoading, activeProjectId])

  // «Новый проект» creates or adds the folder and opens the project's main chat (same path as the sidebar).
  const addProject = () => openNewProjectDialog()
  const hasProjects = !!projects && projects.length > 0

  return (
    <div ref={rootRef} className="settings-project-page">
      {isLoading ? (
        <SettingsStatus tone="busy">{t("settingsSystem.worktree.loading")}</SettingsStatus>
      ) : hasProjects ? (
        <div className="settings-project-bar">
          <ProjectPicker projects={projects} selectedId={activeProjectId} onSelect={(id) => void selectItem(id)} onCreate={addProject} disabled={!runtimeReady} />
        </div>
      ) : null}
      <PrivateLockSettings />
      {activeProjectId ? (
        <ProjectDetail key={activeProjectId} projectId={activeProjectId} section={section} />
      ) : !isLoading && !hasProjects ? (
        <CollectionEmpty title={t("settingsSystem.worktree.noProjectsYet")} description={isLocal ? t("settingsSystem.worktree.noProjectsLocal") : t("settingsSystem.worktree.noProjectsServer")}>
          <Button variant="outline" size="sm" disabled={!runtimeReady} onClick={addProject}><Plus aria-hidden="true" className="h-4 w-4 mr-2" />{t("settingsSystem.worktree.newProject")}</Button>
        </CollectionEmpty>
      ) : null}
    </div>
  )
}

// Keep legacy export for backward compatibility
export const AgentsProjectWorktreeTab = AgentsProjectsTab
