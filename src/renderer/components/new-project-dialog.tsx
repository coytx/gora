/**
 * «Новый проект»: the one place a project is made or added, opened from the
 * sidebar «+», the empty projects list, the composer's project menu and
 * Settings → Проекты (`openNewProjectDialog()`), mounted once in App.tsx.
 *
 *   Пустой            projects.createNew {kind: empty}   folder + README + git with a first commit
 *   Из Git            projects.createNew {kind: git}     git clone on the server
 *   Из GitHub         githubAuth.repos → createNew {git} the owner's repositories, private ones too (GitHub sign-in)
 *   С этого Mac       projects.importFromMac             pack, upload, unpack (server mode);
 *                                                       on the local target: pick and add the folder
 *   Папка на сервере  ServerDirectoryBrowser → projects.openFolder {path}
 *
 * Every path ends the same way: lists refreshed, the project selected and its
 * main chat opened. Long work (clone, upload) keeps running if the dialog is
 * closed; a toast offers to open the project when it is ready. An error is
 * shown inside the dialog while it is open, and as a toast only once it was
 * closed.
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react"
import { useAtom, useSetAtom } from "jotai"
import { toast } from "sonner"
import { trpc } from "../lib/trpc"
import { translate, useT } from "../lib/i18n"
import { useRuntimeTarget } from "../lib/runtime-target"
import { isWebBuild } from "../lib/utils/platform"
import { desktopViewAtom, rootViewAtom, selectedAgentChatIdAtom, selectedProjectAtom, showNewChatFormAtom } from "../features/agents/atoms"
import { useDefaultOrchestratorEngine } from "../features/project-orchestrator/hooks"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "./ui/dialog"
import { Button } from "./ui/button"
import { Input } from "./ui/input"
import { Label } from "./ui/label"
import { Switch } from "./ui/switch"
import { Lock } from "../icons/gora"
import { SegmentedControl } from "./ui/segmented-control"
import { GithubRepoPicker } from "./github-repo-picker"
import { repoCloneUrl, type GithubRepo } from "../../shared/github-auth"
import { prefetchServerDirectories, ServerDirectoryBrowser, useServerConnected } from "./server-project-directory-dialog"

export type NewProjectTab = "empty" | "git" | "github" | "mac" | "server"

interface DialogRequest { open: boolean; tab: NewProjectTab; nonce: number }
let request: DialogRequest = { open: false, tab: "empty", nonce: 0 }
const listeners = new Set<() => void>()
const getRequest = () => request
function subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } }
function setRequest(next: DialogRequest) { request = next; for (const listener of listeners) listener() }

/** Open «Новый проект» on `tab` (default «Пустой»). */
export function openNewProjectDialog(tab: NewProjectTab = "empty") {
  setRequest({ open: true, tab, nonce: request.nonce + 1 })
}
export function closeNewProjectDialog() {
  if (request.open) setRequest({ ...request, open: false })
}

interface ProjectLike {
  id: string
  name: string
  path: string
  gitRemoteUrl?: string | null
  gitProvider?: string | null
  gitOwner?: string | null
  gitRepo?: string | null
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const messageOf = (error: unknown) => (error instanceof Error && error.message ? error.message : translate("core.newProject.genericError"))

/** Shared success path: refresh the lists, select the project, open its main chat. */
export function useOpenProjectMainChat() {
  const utils = trpc.useUtils()
  const ensure = trpc.projectOrchestrator.ensure.useMutation()
  const engine = useDefaultOrchestratorEngine()
  const [selectedChatId, setSelectedChatId] = useAtom(selectedAgentChatIdAtom)
  const setShowNewChatForm = useSetAtom(showNewChatFormAtom)
  const setDesktopView = useSetAtom(desktopViewAtom)
  const setRootView = useSetAtom(rootViewAtom)
  const setSelectedProject = useSetAtom(selectedProjectAtom)
  return useCallback(async (project: ProjectLike) => {
    const result = await ensure.mutateAsync({ projectId: project.id, provider: engine.provider, model: engine.model })
    await Promise.all([
      utils.projects.list.invalidate(),
      utils.projectOrchestrator.overview.invalidate(),
      utils.chats.list.invalidate(),
      utils.projects.missingPaths.invalidate(),
      utils.projects.listServerDirectories.invalidate(),
    ])
    setSelectedProject({
      id: project.id,
      name: project.name,
      path: project.path,
      gitRemoteUrl: project.gitRemoteUrl ?? null,
      gitProvider: (project.gitProvider ?? null) as "github" | "gitlab" | "bitbucket" | null,
      gitOwner: project.gitOwner ?? null,
      gitRepo: project.gitRepo ?? null,
    })
    if (window.desktopApi?.claimChat) {
      const claim = await window.desktopApi.claimChat(result.chatId)
      if (!claim.ok) {
        toast.info(translate("core.newProject.chatOpenElsewhere"), { description: translate("core.newProject.switchingWindow"), duration: 3000 })
        await window.desktopApi.focusChatOwner(result.chatId)
        return
      }
      if (selectedChatId && selectedChatId !== result.chatId) await window.desktopApi.releaseChat(selectedChatId)
    }
    setSelectedChatId(result.chatId)
    setShowNewChatForm(false)
    setDesktopView(null)
    setRootView("workspace")
  }, [ensure, engine.provider, engine.model, utils, selectedChatId, setSelectedChatId, setShowNewChatForm, setDesktopView, setRootView, setSelectedProject])
}

function useDebounced<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value)
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), ms)
    return () => clearTimeout(timer)
  }, [value, ms])
  return debounced
}

interface Busy { label: string; percent: number | null }

function Progress({ busy }: { busy: Busy }) {
  return (
    <div role="status" className="space-y-1.5">
      <div className="h-1 overflow-hidden rounded-sm bg-foreground/10">
        <div className="h-full rounded-sm bg-foreground/60 transition-[width] duration-150 ease-[cubic-bezier(0.2,0,0,1)]" style={{ width: `${busy.percent ?? 12}%` }} />
      </div>
      <p className="text-meta text-muted-foreground">{busy.label}{busy.percent !== null ? ` · ${busy.percent}%` : ""}</p>
    </div>
  )
}

/** «Приватный»: the project is hidden from the main agent and from other projects (stage 1 of private projects). */
function PrivateSwitch({ checked, onChange, disabled }: { checked: boolean; onChange: (value: boolean) => void; disabled: boolean }) {
  const t = useT()
  return (
    <div className="flex items-center gap-3 rounded-md border border-hairline px-3 py-2">
      <Lock className="h-4 w-4 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1">
        <Label htmlFor="new-project-private" className="text-body">{t("core.newProject.private")}</Label>
        <p className="text-meta text-muted-foreground">{t("core.newProject.privateHint")}</p>
      </div>
      <Switch id="new-project-private" checked={checked} onCheckedChange={onChange} disabled={disabled} />
    </div>
  )
}

export function NewProjectDialog() {
  const t = useT()
  const current = useSyncExternalStore(subscribe, getRequest, getRequest)
  const { target } = useRuntimeTarget()
  const isServer = target?.kind === "server"
  const connected = useServerConnected()
  const ready = target?.kind === "local" || connected
  const utils = trpc.useUtils()
  const openProject = useOpenProjectMainChat()
  const createNew = trpc.projects.createNew.useMutation()
  const importFromMac = trpc.projects.importFromMac.useMutation()
  const openFolder = trpc.projects.openFolder.useMutation()

  const [tab, setTab] = useState<NewProjectTab>(current.tab)
  const [name, setName] = useState("")
  const [gitUrl, setGitUrl] = useState("")
  const [gitName, setGitName] = useState("")
  const [macName, setMacName] = useState("")
  const [isPrivate, setIsPrivate] = useState(false)
  const [busy, setBusy] = useState<Busy | null>(null)
  const [error, setError] = useState<string | null>(null)
  const openRef = useRef(current.open)
  openRef.current = current.open

  // «Папка на сервере» opens with the top-level folders already in the cache.
  useEffect(() => {
    if (current.open && isServer && connected) prefetchServerDirectories(utils)
  }, [current.open, isServer, connected, current.nonce]) // eslint-disable-line react-hooks/exhaustive-deps

  // A fresh request resets the form (unless work is still running).
  useEffect(() => {
    if (!current.open || busy) return
    setTab((current.tab === "server" && !isServer) || (current.tab === "mac" && isWebBuild()) ? "empty" : current.tab)
    setError(null)
  }, [current.nonce]) // eslint-disable-line react-hooks/exhaustive-deps

  const debouncedName = useDebounced(name.trim(), 250)
  const target_ = trpc.projects.newProjectTarget.useQuery({ name: debouncedName }, { enabled: current.open && tab === "empty" && ready && debouncedName.length > 0, retry: false })
  const debouncedMacName = useDebounced(macName.trim(), 250)
  const macTarget = trpc.projects.newProjectTarget.useQuery({ name: debouncedMacName }, { enabled: current.open && tab === "mac" && isServer && ready && debouncedMacName.length > 0, retry: false })

  const finish = useCallback(async (project: ProjectLike) => {
    setName(""); setGitUrl(""); setGitName(""); setMacName(""); setIsPrivate(false)
    if (openRef.current) {
      closeNewProjectDialog()
      try {
        await openProject(project)
      } catch (failure) {
        toast.error(t("core.newProject.chatNotOpened"), { description: messageOf(failure) })
      }
    } else {
      await Promise.all([utils.projects.list.invalidate(), utils.projectOrchestrator.overview.invalidate(), utils.chats.list.invalidate()])
      toast.success(t("core.newProject.ready", { name: project.name }), { action: { label: t("common.open"), onClick: () => { void openProject(project) } } })
    }
  }, [openProject, utils, t])

  const run = useCallback(async (first: Busy, task: () => Promise<ProjectLike | null>) => {
    if (busy) return
    setError(null)
    setBusy(first)
    try {
      const project = await task()
      if (project) await finish(project)
    } catch (failure) {
      const message = messageOf(failure)
      setError(message)
      // Open dialog: the inline message is enough; closed: nobody sees it, so toast.
      if (!openRef.current) toast.error(t("core.newProject.createFailed"), { description: message })
    } finally {
      setBusy(null)
    }
  }, [busy, finish, t])

  /** createNew, then poll createStatus while the server is still working. */
  const createOnServer = useCallback(async (input: Parameters<typeof createNew.mutateAsync>[0]) => {
    let status = await createNew.mutateAsync(input)
    while (status.status === "running") {
      setBusy({ label: status.message, percent: status.percent })
      await sleep(1_000)
      status = await utils.client.projects.createStatus.query({ opId: status.opId })
    }
    if (status.status === "failed") throw new Error(status.error)
    return status.project
  }, [createNew, utils])

  const createEmpty = () => void run({ label: t("core.newProject.creating"), percent: null }, () => createOnServer({ name: name.trim(), source: { kind: "empty" }, ...(isPrivate ? { visibility: "private" as const } : {}) }))
  const cloneGit = () => void run({ label: t("core.newProject.cloningRepo"), percent: null }, () =>
    // waitMs 0: answer at once and poll, so a long clone never holds a request open.
    createOnServer({ name: gitName.trim() || undefined, source: { kind: "git", url: gitUrl.trim() }, waitMs: 0, ...(isPrivate ? { visibility: "private" as const } : {}) }))
  const cloneGithub = (repo: GithubRepo) => void run({ label: t("core.newProject.cloningRepo"), percent: null }, () =>
    createOnServer({ source: { kind: "git", url: repoCloneUrl(repo.nameWithOwner) }, waitMs: 0, ...(isPrivate ? { visibility: "private" as const } : {}) }))
  const importMac = () => void run({ label: isServer ? t("core.newProject.pickFolderMac") : t("core.newProject.pickFolder"), percent: null }, async () => {
    const key = crypto.randomUUID()
    let polling = true
    const poll = async () => {
      while (polling) {
        await sleep(400)
        if (!polling) break
        try {
          const progress = await utils.client.projects.importProgress.query({ key })
          if (progress && polling) setBusy({ label: progress.message, percent: progress.percent })
        } catch { /* keep the last label */ }
      }
    }
    if (isServer) void poll()
    try {
      const result = await importFromMac.mutateAsync({ key, name: macName.trim() || undefined })
      return result.canceled ? null : result.project
    } finally {
      polling = false
    }
  })
  const addServerFolder = (path: string) => void run({ label: t("core.newProject.addingFolder"), percent: null }, async () => openFolder.mutateAsync({ path }))

  const tabs = [
    { value: "empty" as const, label: t("core.newProject.tabEmpty") },
    { value: "git" as const, label: t("core.newProject.tabGit") },
    { value: "github" as const, label: t("githubAuth.repos.tab") },
    // A browser has no folder of «this computer» to pack: it adds a folder that is already on the server.
    ...(isWebBuild() ? [] : [{ value: "mac" as const, label: isServer ? t("core.newProject.tabFromMac") : t("core.newProject.tabFolderMac") }]),
    ...(isServer ? [{ value: "server" as const, label: t("core.newProject.tabServerFolder") }] : []),
  ]
  // Only for the name as typed now (the debounced query may still answer for an older one).
  const preview = debouncedName && debouncedName === name.trim() ? target_.data : undefined
  const emptyBlocked = !name.trim() || Boolean(preview?.exists) || Boolean(preview?.error)
  const macPreview = isServer && debouncedMacName && debouncedMacName === macName.trim() ? macTarget.data : undefined
  const macBlocked = Boolean(macPreview?.exists) || Boolean(macPreview?.error)

  return (
    <Dialog open={current.open} onOpenChange={(open) => { if (!open) closeNewProjectDialog() }}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{t("core.newProject.title")}</DialogTitle>
          <DialogDescription>{isServer ? t("core.newProject.descriptionServer") : t("core.newProject.descriptionLocal")}</DialogDescription>
        </DialogHeader>
        <SegmentedControl aria-label={t("core.newProject.sourceLabel")} fullWidth options={tabs.map((option) => ({ ...option, disabled: Boolean(busy) && option.value !== tab }))} value={tab} onChange={(value) => { setTab(value); setError(null) }} />
        {!ready && <p role="status" className="text-body text-muted-foreground">{t("core.newProject.waitForServer")}</p>}

        {tab === "empty" && (
          <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); if (!emptyBlocked && ready) createEmpty() }}>
            <div className="space-y-1.5">
              <Label htmlFor="new-project-name">{t("core.newProject.name")}</Label>
              <Input id="new-project-name" autoFocus value={name} onChange={(event) => setName(event.target.value)} placeholder={t("core.newProject.namePlaceholder")} maxLength={120} disabled={Boolean(busy)} />
              {preview?.folderName && !preview.exists && <p className="text-meta text-muted-foreground">{t("core.newProject.folderPath", { path: `${preview.rootLabel}/${preview.folderName}` })}</p>}
              {preview?.exists && <p className="text-meta text-muted-foreground">{t(isServer ? "core.newProject.existsServer" : "core.newProject.existsLocal", { name: preview.folderName })}</p>}
              {preview?.error && <p className="text-meta text-muted-foreground">{preview.error}</p>}
            </div>
            <p className="text-meta text-muted-foreground">{t("core.newProject.emptyHint")}</p>
            <PrivateSwitch checked={isPrivate} onChange={setIsPrivate} disabled={Boolean(busy)} />
            {busy && <Progress busy={busy} />}
            {error && <p role="alert" className="text-body text-foreground">{error}</p>}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" onClick={closeNewProjectDialog}>{busy ? t("core.newProject.hide") : t("common.cancel")}</Button>
              <Button type="submit" disabled={!ready || emptyBlocked || Boolean(busy)}>{busy ? t("core.newProject.creatingShort") : t("core.newProject.createProject")}</Button>
            </div>
          </form>
        )}

        {tab === "git" && (
          <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); if (gitUrl.trim() && ready) cloneGit() }}>
            <div className="space-y-1.5">
              <Label htmlFor="new-project-git-url">{t("core.newProject.repoUrl")}</Label>
              <Input id="new-project-git-url" autoFocus value={gitUrl} onChange={(event) => setGitUrl(event.target.value)} placeholder={t("core.newProject.repoUrlPlaceholder")} spellCheck={false} autoCapitalize="off" autoCorrect="off" maxLength={2048} disabled={Boolean(busy)} />
              <p className="text-meta text-muted-foreground">{t(isServer ? "core.newProject.repoHintServer" : "core.newProject.repoHintLocal")}</p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="new-project-git-name">{t("core.newProject.name")}</Label>
              <Input id="new-project-git-name" value={gitName} onChange={(event) => setGitName(event.target.value)} placeholder={t("core.newProject.nameLikeRepo")} maxLength={120} disabled={Boolean(busy)} />
            </div>
            <PrivateSwitch checked={isPrivate} onChange={setIsPrivate} disabled={Boolean(busy)} />
            {busy && <Progress busy={busy} />}
            {error && <p role="alert" className="text-body text-foreground">{error}</p>}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" onClick={closeNewProjectDialog}>{busy ? t("core.newProject.hide") : t("common.cancel")}</Button>
              <Button type="submit" disabled={!ready || !gitUrl.trim() || Boolean(busy)}>{busy ? t("core.newProject.cloningShort") : t("core.newProject.clone")}</Button>
            </div>
          </form>
        )}

        {tab === "github" && (
          <div className="space-y-4">
            <GithubRepoPicker active={current.open && tab === "github" && ready} disabled={Boolean(busy)} onClone={cloneGithub} />
            <PrivateSwitch checked={isPrivate} onChange={setIsPrivate} disabled={Boolean(busy)} />
            {busy && <Progress busy={busy} />}
            {error && <p role="alert" className="text-body text-foreground">{error}</p>}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" onClick={closeNewProjectDialog}>{busy ? t("core.newProject.hide") : t("common.cancel")}</Button>
            </div>
          </div>
        )}

        {tab === "mac" && (
          <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); if (ready && !macBlocked) importMac() }}>
            {isServer
              ? (
                <div className="space-y-1.5">
                  <p className="text-body text-ink-secondary">{t("core.newProject.macPackHint")}</p>
                  <p className="text-meta text-muted-foreground">{t("core.newProject.macTransferHint")}</p>
                </div>
              )
              : <p className="text-body text-ink-secondary">{t("core.newProject.macLocalHint")}</p>}
            <div className="space-y-1.5">
              <Label htmlFor="new-project-mac-name">{t("core.newProject.name")}</Label>
              <Input id="new-project-mac-name" value={macName} onChange={(event) => setMacName(event.target.value)} placeholder={t("core.newProject.nameLikeFolder")} maxLength={120} disabled={Boolean(busy)} />
              {macPreview?.folderName && !macPreview.exists && <p className="text-meta text-muted-foreground">{t("core.newProject.folderPath", { path: `${macPreview.rootLabel}/${macPreview.folderName}` })}</p>}
              {macPreview?.exists && <p className="text-meta text-muted-foreground">{t("core.newProject.macExists", { name: macPreview.folderName })}</p>}
              {macPreview?.error && <p className="text-meta text-muted-foreground">{macPreview.error}</p>}
            </div>
            {busy && <Progress busy={busy} />}
            {error && <p role="alert" className="text-body text-foreground">{error}</p>}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" onClick={closeNewProjectDialog}>{busy ? t("core.newProject.hide") : t("common.cancel")}</Button>
              <Button type="submit" disabled={!ready || macBlocked || Boolean(busy)}>{busy ? t("core.newProject.transferring") : isServer ? t("core.newProject.pickAndTransfer") : t("core.newProject.pickFolder")}</Button>
            </div>
          </form>
        )}

        {tab === "server" && isServer && (
          <div className="space-y-3">
            <ServerDirectoryBrowser connected={connected} busy={Boolean(busy)} chooseLabel={t("core.newProject.addThisFolder")} onChoose={addServerFolder} onCancel={closeNewProjectDialog} />
            {error && <p role="alert" className="text-body text-foreground">{error}</p>}
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
