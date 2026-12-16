import { ModelsSettingsPane } from "../../../features/settings/models/models-settings-pane"
import { QuestionRoutingSettings } from "../../../features/settings/question-routing-settings"
import { AgentProcessSettings } from "../../../features/settings/agent-process-settings"
import { JanitorSettings } from "../../../features/settings/janitor-settings"
import { useAtom, useSetAtom } from "jotai"
import { isProfileFenced, useRuntimeTarget } from "../../../lib/runtime-target"
import { isWebBuild } from "../../../lib/utils/platform"
import {
  agentsSettingsDialogActiveTabAtom,
  autoAdvanceTargetAtom,
  ctrlTabTargetAtom,
  defaultAgentModeAtom,
  desktopNotificationsEnabledAtom,
  enableTasksAtom,
  historyEnabledAtom,
  notifyWhenFocusedAtom,
  soundNotificationsEnabledAtom,
  preferredEditorAtom,
  terminalPredictiveEchoAtom,
  showWorkspaceIconAtom,
  alwaysExpandTodoListAtom,
  type AgentMode,
  type AutoAdvanceTarget,
  type CtrlTabTarget,
} from "../../../lib/atoms"
import { APP_META, type ExternalApp } from "../../../../shared/external-apps"
import { ASK_USER_WAIT_MODES, DEFAULT_ASK_USER_WAIT_MODE, type AskUserWaitMode } from "../../../../shared/ask-user-wait"

// Editor icon imports
import cursorIcon from "../../../assets/app-icons/cursor.svg"
import vscodeIcon from "../../../assets/app-icons/vscode.svg"
import vscodeInsidersIcon from "../../../assets/app-icons/vscode-insiders.svg"
import zedIcon from "../../../assets/app-icons/zed.png"
import sublimeIcon from "../../../assets/app-icons/sublime.svg"
import xcodeIcon from "../../../assets/app-icons/xcode.svg"
import intellijIcon from "../../../assets/app-icons/intellij.svg"
import webstormIcon from "../../../assets/app-icons/webstorm.svg"
import pycharmIcon from "../../../assets/app-icons/pycharm.svg"
import phpstormIcon from "../../../assets/app-icons/phpstorm.svg"
import golandIcon from "../../../assets/app-icons/goland.svg"
import clionIcon from "../../../assets/app-icons/clion.svg"
import riderIcon from "../../../assets/app-icons/rider.svg"
import fleetIcon from "../../../assets/app-icons/fleet.svg"
import rustroverIcon from "../../../assets/app-icons/rustrover.svg"
import windsurfIcon from "../../../assets/app-icons/windsurf.svg"
import traeIcon from "../../../assets/app-icons/trae.svg"
import itermIcon from "../../../assets/app-icons/iterm.png"
import warpIcon from "../../../assets/app-icons/warp.png"
import terminalIcon from "../../../assets/app-icons/terminal.png"
import ghosttyIcon from "../../../assets/app-icons/ghostty.svg"

const EDITOR_ICONS: Partial<Record<ExternalApp, string>> = {
  cursor: cursorIcon,
  vscode: vscodeIcon,
  "vscode-insiders": vscodeInsidersIcon,
  zed: zedIcon,
  windsurf: windsurfIcon,
  sublime: sublimeIcon,
  xcode: xcodeIcon,
  trae: traeIcon,
  iterm: itermIcon,
  warp: warpIcon,
  terminal: terminalIcon,
  ghostty: ghosttyIcon,
  intellij: intellijIcon,
  webstorm: webstormIcon,
  pycharm: pycharmIcon,
  phpstorm: phpstormIcon,
  goland: golandIcon,
  clion: clionIcon,
  rider: riderIcon,
  fleet: fleetIcon,
  rustrover: rustroverIcon,
}

interface EditorOption {
  id: ExternalApp
  label: string
}

// Order matches Superset: editors, terminals, VS Code, JetBrains
const EDITORS: EditorOption[] = [
  { id: "cursor", label: "Cursor" },
  { id: "zed", label: "Zed" },
  { id: "sublime", label: "Sublime Text" },
  { id: "xcode", label: "Xcode" },
  { id: "windsurf", label: "Windsurf" },
  { id: "trae", label: "Trae" },
]

const TERMINALS: EditorOption[] = [
  { id: "iterm", label: "iTerm" },
  { id: "warp", label: "Warp" },
  { id: "terminal", label: "Terminal" },
  { id: "ghostty", label: "Ghostty" },
]

const VSCODE: EditorOption[] = [
  { id: "vscode", label: "VS Code" },
  { id: "vscode-insiders", label: "VS Code Insiders" },
]

const JETBRAINS: EditorOption[] = [
  { id: "intellij", label: "IntelliJ IDEA" },
  { id: "webstorm", label: "WebStorm" },
  { id: "pycharm", label: "PyCharm" },
  { id: "phpstorm", label: "PhpStorm" },
  { id: "goland", label: "GoLand" },
  { id: "clion", label: "CLion" },
  { id: "rider", label: "Rider" },
  { id: "fleet", label: "Fleet" },
  { id: "rustrover", label: "RustRover" },
]
import vscodeBaseIcon from "../../../assets/app-icons/vscode.svg"
import jetbrainsBaseIcon from "../../../assets/app-icons/jetbrains.svg"
import { Kbd } from "../../ui/kbd"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
} from "../../ui/select"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "../../ui/dropdown-menu"
import { ChevronDown } from "../../../icons/gora"
import { Switch } from "../../ui/switch"
import { SegmentedControl } from "../../ui/segmented-control"
import { trpc } from "../../../lib/trpc"
import { useT } from "../../../lib/i18n"

export interface AgentsPreferencesTabProps {
  section?: "all" | "general" | "defaults" | "behavior"
  embedded?: boolean
}

export function AgentsPreferencesTab({ section = "all", embedded = false }: AgentsPreferencesTabProps = {}) {
  const t = useT()
  const { target } = useRuntimeTarget()
  const setSettingsActiveTab = useSetAtom(agentsSettingsDialogActiveTabAtom)
  const profileReady = Boolean(target) && !isProfileFenced(target) && (target?.kind !== "server" || target.status === "connected")
  const profileNotice = (
    <div className="space-y-2 text-meta text-muted-foreground" role="status">
      <p>{!target ? t("settingsGeneral.preferencesTab.checkingTarget") : isProfileFenced(target) ? t("settingsGeneral.preferencesTab.profileFenced") : t("settingsGeneral.preferencesTab.serverUnavailable")}</p>
      {target && <button type="button" className="underline underline-offset-2" onClick={() => setSettingsActiveTab("server")}>{t("settingsGeneral.preferencesTab.openServerConnection")}</button>}
    </div>
  )
  return (
    <div className={embedded ? "settings-form space-y-6" : "settings-form mx-auto w-full max-w-[848px] p-6 space-y-6"}>
      {!embedded && <h3 className="text-caption font-semibold text-foreground">{t("settingsGeneral.preferencesTab.title")}</h3>}
      {(section === "all" || section === "general") && <GeneralPreferences />}
      {(section === "all" || section === "defaults") && (profileReady ? <ModelsSettingsPane /> : profileNotice)}
      {(section === "all" || section === "behavior") && (profileReady ? <BehaviorPreferences /> : section !== "all" ? profileNotice : null)}
    </div>
  )
}

function GeneralPreferences() {
  const t = useT()
  const [soundEnabled, setSoundEnabled] = useAtom(soundNotificationsEnabledAtom)
  const [desktopNotificationsEnabled, setDesktopNotificationsEnabled] = useAtom(desktopNotificationsEnabledAtom)
  const [notifyWhenFocused, setNotifyWhenFocused] = useAtom(notifyWhenFocusedAtom)
  const [ctrlTabTarget, setCtrlTabTarget] = useAtom(ctrlTabTargetAtom)
  const [autoAdvanceTarget, setAutoAdvanceTarget] = useAtom(autoAdvanceTargetAtom)
  const [preferredEditor, setPreferredEditor] = useAtom(preferredEditorAtom)
  const [terminalEcho, setTerminalEcho] = useAtom(terminalPredictiveEchoAtom)
  const [showWorkspaceIcon, setShowWorkspaceIcon] = useAtom(showWorkspaceIconAtom)
  const [alwaysExpandTodoList, setAlwaysExpandTodoList] = useAtom(alwaysExpandTodoListAtom)
  return (
    <div className="space-y-6">
      {/* Notifications */}
      <section data-settings-section="notifications" className="settings-form-section space-y-1">
        <h4 className="text-caption font-semibold">{t("settingsGeneral.preferencesTab.notifications")}</h4>
        <div className="settings-group">
        <div className="settings-row flex flex-col items-start justify-between gap-3 py-4 sm:flex-row sm:items-center">
          <div className="flex flex-col space-y-1">
            <span className="text-caption font-medium text-foreground">
              {t("settingsGeneral.preferencesTab.desktopNotifications")}
            </span>
            <span className="text-meta text-muted-foreground">
              {t("settingsGeneral.preferencesTab.desktopNotificationsHint")}
            </span>
            {desktopNotificationsEnabled && (
              <label className="mt-1 flex items-center gap-2 text-meta text-muted-foreground">
                <Switch aria-label={t("settingsGeneral.preferencesTab.focusedNotifications")} checked={notifyWhenFocused} onCheckedChange={setNotifyWhenFocused} />
                {t("settingsGeneral.preferencesTab.focusedNotificationsHint")}
              </label>
            )}
          </div>
          <Switch aria-label={t("settingsGeneral.preferencesTab.desktopNotifications")} checked={desktopNotificationsEnabled} onCheckedChange={setDesktopNotificationsEnabled} />
        </div>
        <div className="settings-row flex flex-col items-start justify-between gap-3 py-4 sm:flex-row sm:items-center">
          <div className="flex flex-col space-y-1">
            <span className="text-caption font-medium text-foreground">
              {t("settingsGeneral.preferencesTab.soundNotifications")}
            </span>
            <span className="text-meta text-muted-foreground">
              {t("settingsGeneral.preferencesTab.soundNotificationsHint")}
            </span>
          </div>
          <Switch aria-label={t("settingsGeneral.preferencesTab.soundNotifications")} checked={soundEnabled} onCheckedChange={setSoundEnabled} />
        </div>
        </div>
      </section>

      {/* Navigation */}
      <section data-settings-section="navigation" className="settings-form-section space-y-1">
        <h4 className="text-caption font-semibold">{t("settingsGeneral.preferencesTab.navigation")}</h4>
        <div className="settings-group">
        <div className="settings-row flex flex-col items-start justify-between gap-3 py-4 sm:flex-row sm:items-center">
          <div className="flex flex-col space-y-1">
            <span className="text-caption font-medium text-foreground">
              {t("settingsGeneral.preferencesTab.quickSwitch")}
            </span>
            <span className="text-meta text-muted-foreground">
              {t("settingsGeneral.preferencesTab.quickSwitchHint", { key: "\u0000" }).split("\u0000").flatMap((part, i) => i === 0 ? [part] : [<Kbd key="kbd">⌃Tab</Kbd>, part])}
            </span>
          </div>
          <Select
            value={ctrlTabTarget}
            onValueChange={(value: CtrlTabTarget) => setCtrlTabTarget(value)}
          >
            <SelectTrigger aria-label={t("settingsGeneral.preferencesTab.quickSwitch")} className="w-auto px-2">
              <span className="text-meta">
                {ctrlTabTarget === "workspaces" ? t("settingsGeneral.preferencesTab.chats") : t("settingsGeneral.preferencesTab.agents")}
              </span>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="workspaces">{t("settingsGeneral.preferencesTab.chats")}</SelectItem>
              <SelectItem value="agents">{t("settingsGeneral.preferencesTab.agents")}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="settings-row flex flex-col items-start justify-between gap-3 py-4 sm:flex-row sm:items-center">
          <div className="flex flex-col space-y-1">
            <span className="text-caption font-medium text-foreground">
              {t("settingsGeneral.preferencesTab.afterArchive")}
            </span>
            <span className="text-meta text-muted-foreground">
              {t("settingsGeneral.preferencesTab.afterArchiveHint")}
            </span>
          </div>
          <Select
            value={autoAdvanceTarget}
            onValueChange={(value: AutoAdvanceTarget) => setAutoAdvanceTarget(value)}
          >
            <SelectTrigger aria-label={t("settingsGeneral.preferencesTab.afterArchive")} className="w-auto px-2">
              <span className="text-meta">
                {autoAdvanceTarget === "next"
                  ? t("settingsGeneral.preferencesTab.nextSpace")
                  : autoAdvanceTarget === "previous"
                    ? t("settingsGeneral.preferencesTab.prevSpace")
                    : t("settingsGeneral.preferencesTab.closeSpace")}
              </span>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="next">{t("settingsGeneral.preferencesTab.nextSpace")}</SelectItem>
              <SelectItem value="previous">{t("settingsGeneral.preferencesTab.prevSpace")}</SelectItem>
              <SelectItem value="close">{t("settingsGeneral.preferencesTab.closeSpace")}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        {!isWebBuild() && (
        <div className="settings-row flex flex-col items-start justify-between gap-3 py-4 sm:flex-row sm:items-center">
          <div className="flex flex-col space-y-1">
            <span className="text-caption font-medium text-foreground">
              {t("settingsGeneral.preferencesTab.preferredEditor")}
            </span>
            <span className="text-meta text-muted-foreground">
              {t("settingsGeneral.preferencesTab.preferredEditorHint")}
            </span>
          </div>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label={t("settingsGeneral.preferencesTab.preferredEditor")}
                className="inline-flex items-center gap-2 rounded-md border border-input bg-background px-2 py-2 text-meta hover:bg-accent hover:text-accent-foreground transition-colors"
              >
                {EDITOR_ICONS[preferredEditor] && (
                  <img
                    src={EDITOR_ICONS[preferredEditor]}
                    alt=""
                    className="h-4 w-4 flex-shrink-0"
                  />
                )}
                <span className="truncate">
                  {APP_META[preferredEditor].label}
                </span>
                <ChevronDown className="h-3 w-3 text-muted-foreground" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-48">
              {EDITORS.map((editor) => (
                <DropdownMenuItem
                  key={editor.id}
                  onClick={() => setPreferredEditor(editor.id)}
                  className="flex items-center gap-2"
                >
                  {EDITOR_ICONS[editor.id] ? (
                    <img src={EDITOR_ICONS[editor.id]} alt="" className="h-4 w-4 flex-shrink-0 object-contain" />
                  ) : (
                    <div className="h-4 w-4 flex-shrink-0" />
                  )}
                  <span>{editor.label}</span>
                </DropdownMenuItem>
              ))}
              {TERMINALS.map((app) => (
                <DropdownMenuItem
                  key={app.id}
                  onClick={() => setPreferredEditor(app.id)}
                  className="flex items-center gap-2"
                >
                  {EDITOR_ICONS[app.id] ? (
                    <img src={EDITOR_ICONS[app.id]} alt="" className="h-4 w-4 flex-shrink-0 object-contain" />
                  ) : (
                    <div className="h-4 w-4 flex-shrink-0" />
                  )}
                  <span>{app.label}</span>
                </DropdownMenuItem>
              ))}
              <DropdownMenuSub>
                <DropdownMenuSubTrigger className="flex items-center gap-2">
                  <img src={vscodeBaseIcon} alt="" className="h-4 w-4 flex-shrink-0 object-contain" />
                  <span>VS Code</span>
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="w-48" sideOffset={6} alignOffset={-4}>
                  {VSCODE.map((app) => (
                    <DropdownMenuItem
                      key={app.id}
                      onClick={() => setPreferredEditor(app.id)}
                      className="flex items-center gap-2"
                    >
                      {EDITOR_ICONS[app.id] ? (
                        <img src={EDITOR_ICONS[app.id]} alt="" className="h-4 w-4 flex-shrink-0 object-contain" />
                      ) : (
                        <div className="h-4 w-4 flex-shrink-0" />
                      )}
                      <span>{app.label}</span>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
              <DropdownMenuSub>
                <DropdownMenuSubTrigger className="flex items-center gap-2">
                  <img src={jetbrainsBaseIcon} alt="" className="h-4 w-4 flex-shrink-0 object-contain" />
                  <span>JetBrains</span>
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="w-48 max-h-[300px] overflow-y-auto" sideOffset={6} alignOffset={-4}>
                  {JETBRAINS.map((app) => (
                    <DropdownMenuItem
                      key={app.id}
                      onClick={() => setPreferredEditor(app.id)}
                      className="flex items-center gap-2"
                    >
                      {EDITOR_ICONS[app.id] ? (
                        <img src={EDITOR_ICONS[app.id]} alt="" className="h-4 w-4 flex-shrink-0 object-contain" />
                      ) : (
                        <div className="h-4 w-4 flex-shrink-0" />
                      )}
                      <span>{app.label}</span>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        )}
        <div className="settings-row flex flex-col items-start justify-between gap-3 py-4 sm:flex-row sm:items-center">
          <div className="flex flex-col space-y-1">
            <span className="text-caption font-medium text-foreground">{t("settingsGeneral.appearanceTab.terminalEcho")}</span>
            <span className="text-meta text-muted-foreground">{t("settingsGeneral.appearanceTab.terminalEchoHint")}</span>
          </div>
          <SegmentedControl<"auto" | "on" | "off">
            size="sm"
            aria-label={t("settingsGeneral.appearanceTab.terminalEcho")}
            value={terminalEcho}
            onChange={setTerminalEcho}
            options={[
              { value: "auto", label: t("settingsGeneral.appearanceTab.terminalEchoAuto") },
              { value: "on", label: t("settingsGeneral.appearanceTab.terminalEchoOn") },
              { value: "off", label: t("settingsGeneral.appearanceTab.terminalEchoOff") },
            ]}
          />
        </div>
        <div className="settings-row flex flex-col items-start justify-between gap-3 py-4 sm:flex-row sm:items-center">
          <div className="flex flex-col space-y-1">
            <span className="text-caption font-medium text-foreground">{t("settingsGeneral.appearanceTab.projectIcon")}</span>
            <span className="text-meta text-muted-foreground">{t("settingsGeneral.appearanceTab.projectIconHint")}</span>
          </div>
          <Switch aria-label={t("settingsGeneral.appearanceTab.projectIcon")} checked={showWorkspaceIcon} onCheckedChange={setShowWorkspaceIcon} />
        </div>
        <div className="settings-row flex flex-col items-start justify-between gap-3 py-4 sm:flex-row sm:items-center">
          <div className="flex flex-col space-y-1">
            <span className="text-caption font-medium text-foreground">{t("settingsGeneral.appearanceTab.expandTodos")}</span>
            <span className="text-meta text-muted-foreground">{t("settingsGeneral.appearanceTab.expandTodosHint")}</span>
          </div>
          <Switch aria-label={t("settingsGeneral.appearanceTab.expandTodos")} checked={alwaysExpandTodoList} onCheckedChange={setAlwaysExpandTodoList} />
        </div>
      </div>
      </section>
    </div>
  )
}

const QUESTION_WAIT_LABELS: Record<AskUserWaitMode, string> = {
  "stop-6h": "settingsGeneral.preferencesTab.questionWaitStop6h",
  "stop-24h": "settingsGeneral.preferencesTab.questionWaitStop24h",
  unlimited: "settingsGeneral.preferencesTab.questionWaitUnlimited",
  "continue-6h": "settingsGeneral.preferencesTab.questionWaitContinue6h",
}

/** How long an agent's question waits for the owner; kept on the runtime that runs the agents. */
function QuestionWaitPreference() {
  const t = useT()
  const { data, refetch, isLoading, error } = trpc.runs.askUserWait.useQuery()
  const save = trpc.runs.setAskUserWait.useMutation({ onSuccess: () => { refetch() } })
  const mode = data?.mode ?? DEFAULT_ASK_USER_WAIT_MODE
  const failure = error || save.error
  return (
    <div className="settings-row flex flex-col items-start justify-between gap-3 py-4 sm:flex-row sm:items-center">
      <div className="flex flex-col space-y-1">
        <span className="text-caption font-medium text-foreground">
          {t("settingsGeneral.preferencesTab.questionWait")}
        </span>
        <span className="text-meta text-muted-foreground">
          {t("settingsGeneral.preferencesTab.questionWaitHint")}
        </span>
        {failure && <span role="alert" className="text-meta text-negative">{t("settingsGeneral.preferencesTab.signatureError", { message: failure.message ?? "" })} <button type="button" className="underline underline-offset-2" onClick={() => refetch()}>{t("settingsGeneral.preferencesTab.retryRead")}</button></span>}
      </div>
      <Select
        value={mode}
        onValueChange={(value: AskUserWaitMode) => save.mutate({ mode: value })}
        disabled={isLoading || Boolean(error) || save.isPending}
      >
        <SelectTrigger aria-label={t("settingsGeneral.preferencesTab.questionWait")} className="w-auto px-2">
          <span className="text-meta">{t(QUESTION_WAIT_LABELS[mode])}</span>
        </SelectTrigger>
        <SelectContent>
          {ASK_USER_WAIT_MODES.map((option) => (
            <SelectItem key={option} value={option}>{t(QUESTION_WAIT_LABELS[option])}</SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  )
}

const PARALLEL_TASK_OPTIONS = [1, 2, 3, 4, 5, 6, 8, 10, 12, 16, 20, 30, 40, 50]

/** How many tasks of a project run at once; kept on the runtime that runs the agents. */
function ParallelTasksPreference() {
  const t = useT()
  const { data, refetch, isLoading, error } = trpc.projectOrchestrator.concurrency.useQuery()
  const save = trpc.projectOrchestrator.setConcurrency.useMutation({ onSuccess: () => { refetch() } })
  const limit = data?.limit ?? 8
  const options = PARALLEL_TASK_OPTIONS.includes(limit) ? PARALLEL_TASK_OPTIONS : [...PARALLEL_TASK_OPTIONS, limit].sort((a, b) => a - b)
  const failure = error || save.error
  return (
    <div className="settings-row flex flex-col items-start justify-between gap-3 py-4 sm:flex-row sm:items-center">
      <div className="flex flex-col space-y-1">
        <span className="text-caption font-medium text-foreground">
          {t("settingsGeneral.preferencesTab.parallelTasks")}
        </span>
        <span className="text-meta text-muted-foreground">
          {t("settingsGeneral.preferencesTab.parallelTasksHint")}
        </span>
        {failure && <span role="alert" className="text-meta text-negative">{t("settingsGeneral.preferencesTab.signatureError", { message: failure.message ?? "" })} <button type="button" className="underline underline-offset-2" onClick={() => refetch()}>{t("settingsGeneral.preferencesTab.retryRead")}</button></span>}
      </div>
      <Select
        value={String(limit)}
        onValueChange={(value) => save.mutate({ limit: Number(value) })}
        disabled={isLoading || Boolean(error) || save.isPending}
      >
        <SelectTrigger aria-label={t("settingsGeneral.preferencesTab.parallelTasks")} className="w-auto px-2">
          <span className="text-meta">{limit}</span>
        </SelectTrigger>
        <SelectContent>
          {options.map((option) => (
            <SelectItem key={option} value={String(option)}>{option}</SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  )
}

function BehaviorPreferences() {
  const t = useT()
  const [enableTasks, setEnableTasks] = useAtom(enableTasksAtom)
  const [defaultAgentMode, setDefaultAgentMode] = useAtom(defaultAgentModeAtom)
  const [historyEnabled, setHistoryEnabled] = useAtom(historyEnabledAtom)
  // Co-authored-by setting from Claude settings.json
  const { data: includeCoAuthoredBy, refetch: refetchCoAuthoredBy, isLoading: signatureLoading, error: signatureError } =
    trpc.claudeSettings.getIncludeCoAuthoredBy.useQuery()
  const setCoAuthoredByMutation =
    trpc.claudeSettings.setIncludeCoAuthoredBy.useMutation({
      onSuccess: () => {
        refetchCoAuthoredBy()
      },
    })

  const handleCoAuthoredByToggle = (enabled: boolean) => {
    setCoAuthoredByMutation.mutate({ enabled })
  }

  return (
    <section data-settings-section="behavior" className="settings-form-section space-y-1">
        <div className="settings-group">
        <div className="settings-row flex flex-col items-start justify-between gap-3 py-4 sm:flex-row sm:items-center">
          <div className="flex flex-col space-y-1">
            <span className="text-caption font-medium text-foreground">
              {t("settingsGeneral.preferencesTab.agentMode")}
            </span>
            <span className="text-meta text-muted-foreground">
              {t("settingsGeneral.preferencesTab.agentModeHint")}
            </span>
          </div>
          <Select
            value={defaultAgentMode}
            onValueChange={(value: AgentMode) => setDefaultAgentMode(value)}
          >
            <SelectTrigger aria-label={t("settingsGeneral.preferencesTab.agentMode")} className="w-auto px-2">
              <span className="text-meta">
                {defaultAgentMode === "agent" ? t("settingsGeneral.preferencesTab.modeAgent") : t("settingsGeneral.preferencesTab.modePlan")}
              </span>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="agent">{t("settingsGeneral.preferencesTab.modeAgent")}</SelectItem>
              <SelectItem value="plan">{t("settingsGeneral.preferencesTab.modePlan")}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="settings-row flex flex-col items-start justify-between gap-3 py-4 sm:flex-row sm:items-center">
          <div className="flex flex-col space-y-1">
            <span className="text-caption font-medium text-foreground">
              {t("settingsGeneral.preferencesTab.commitSignature")}
            </span>
            <span className="text-meta text-muted-foreground">
              {t("settingsGeneral.preferencesTab.commitSignatureHint")}
            </span>
            {(signatureError || setCoAuthoredByMutation.error) && <span role="alert" className="text-meta text-negative">{t("settingsGeneral.preferencesTab.signatureError", { message: (signatureError || setCoAuthoredByMutation.error)?.message ?? "" })} <button type="button" className="underline underline-offset-2" onClick={() => refetchCoAuthoredBy()}>{t("settingsGeneral.preferencesTab.retryRead")}</button></span>}
          </div>
          <Switch
            aria-label={t("settingsGeneral.preferencesTab.commitSignature")} checked={includeCoAuthoredBy ?? true}
            onCheckedChange={handleCoAuthoredByToggle}
            disabled={signatureLoading || Boolean(signatureError) || setCoAuthoredByMutation.isPending}
          />
        </div>
        <div className="settings-row flex flex-col items-start justify-between gap-3 py-4 sm:flex-row sm:items-center">
          <div className="flex flex-col space-y-1">
            <span className="text-caption font-medium text-foreground">
              {t("settingsGeneral.preferencesTab.subagents")}
            </span>
            <span className="text-meta text-muted-foreground">
              {t("settingsGeneral.preferencesTab.subagentsHint")}
            </span>
          </div>
          <Switch
            aria-label={t("settingsGeneral.preferencesTab.subagents")} checked={enableTasks}
            onCheckedChange={setEnableTasks}
          />
        </div>
        <div className="settings-row flex flex-col items-start justify-between gap-3 py-4 sm:flex-row sm:items-center">
          <div className="flex flex-col space-y-1">
            <span className="text-caption font-medium text-foreground">
              {t("settingsGeneral.betaTab.rollback")}
            </span>
            <span className="text-meta text-muted-foreground">
              {t("settingsGeneral.betaTab.rollbackDescription")}
            </span>
          </div>
          <Switch aria-label={t("settingsGeneral.betaTab.rollback")} checked={historyEnabled} onCheckedChange={setHistoryEnabled} />
        </div>
        <QuestionWaitPreference />
        <ParallelTasksPreference />
        </div>
        <div className="!mt-3"><QuestionRoutingSettings /></div>
        <div className="!mt-3"><AgentProcessSettings /></div>
        <div className="!mt-3"><JanitorSettings /></div>
    </section>
  )
}
