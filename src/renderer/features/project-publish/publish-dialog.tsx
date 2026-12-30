/**
 * «Опубликовать на GitHub» / «GitHub проекта»: one window for a project and its repository, opened from the project's menu, its settings and
 * «Изменения» (`openProjectPublish(projectId)`), mounted once in App.tsx.
 *
 *   not signed in      the sign-in opens right here and the window goes on by itself
 *   no repository yet  name, who can see it (private unless chosen otherwise), what will leave the server → «Опубликовать»
 *   has a repository   what is not sent, what is new there → «Отправить» / «Получить и отправить»
 *
 * The work runs on the server (`projectPublish`): the window may be closed, a toast tells how it ended. Files with keys are listed before
 * anything is sent; a refusal is a sentence with the one action that helps, git's own words are under «Подробнее».
 */
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"
import { AlertTriangle, Check, ExternalLink, Loader2 } from "../../icons/gora"
import { GitHubLogo } from "../../components/ui/icons"
import { Button } from "../../components/ui/button"
import { Dialog, DialogContent, DialogTitle } from "../../components/ui/dialog"
import { IconAction } from "../../components/ui/icon-action"
import { Input } from "../../components/ui/input"
import { SegmentedControl } from "../../components/ui/segmented-control"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../components/ui/select"
import { Switch } from "../../components/ui/switch"
import { cleanRepoName, isValidRepoName, outgoingTotals, type OutgoingReport, type ProjectRepoState, type PublishErrorCode, type PublishJob } from "../../../shared/project-publish"
import { translate, useT } from "../../lib/i18n"
import { trpc } from "../../lib/trpc"
import { GithubSignIn } from "../github/github-sign-in"
import { useGithubSignIn } from "../github/use-github-sign-in"
import { formatBytes } from "../settings/local-models/format"
import { errorAction, outgoingView, secretKindLabel, serviceName, type PublishAction } from "./publish-model"
import { closeProjectPublish, openProjectPublish, useProjectPublishRequest } from "./publish-state"

/** Mounted once beside the app. Keeps watching a running job after the window is closed. */
export function ProjectPublishDialog() {
  const { projectId, open } = useProjectPublishRequest()
  return projectId ? <PublishWindow key={projectId} projectId={projectId} open={open} /> : null
}

function PublishWindow({ projectId, open }: { projectId: string; open: boolean }) {
  const t = useT()
  const utils = trpc.useUtils()
  const queryClient = useQueryClient()
  const [watching, setWatching] = useState(false)
  const project = trpc.projects.get.useQuery({ id: projectId }, { enabled: open })
  const state = trpc.projectPublish.state.useQuery({ projectId }, {
    enabled: open || watching, retry: false, refetchOnWindowFocus: false,
    refetchInterval: (query: { state: { data: ProjectRepoState | undefined } }) => (query.state.data?.job?.status === "running" ? 700 : false),
    refetchIntervalInBackground: true,
  })
  const data = state.data as ProjectRepoState | undefined
  const forget = trpc.projectPublish.forget.useMutation()
  const job = data?.job ?? null
  const name = project.data?.name ?? ""

  // The end of a job: the lists learn the repository, and a closed window speaks through a toast.
  const previous = useRef<PublishJob["status"] | null>(null)
  useEffect(() => {
    const before = previous.current
    previous.current = job?.status ?? null
    setWatching(job?.status === "running")
    if (before !== "running" || !job || job.status === "running") return
    void utils.projects.get.invalidate({ id: projectId })
    void utils.projects.list.invalidate()
    void utils.projectOrchestrator.overview.invalidate()
    void queryClient.invalidateQueries({ queryKey: [["changes"]] })
    void utils.projectPublish.outgoing.invalidate({ projectId })
    if (open) return
    const action = { label: translate("common.open"), onClick: () => openProjectPublish(projectId) }
    if (job.status === "done") toast.success(translate(job.kind === "publish" ? "publish.toast.published" : job.kind === "receive" ? "publish.done.receive" : "publish.toast.sent", { name }), { action })
    else toast.error(translate("publish.toast.stopped", { name }), { description: translate(`publish.error.${job.code}`, { service: serviceName(data?.remote ?? null) }), action, duration: 15_000 })
  }, [job?.status]) // eslint-disable-line react-hooks/exhaustive-deps -- only the end of a job matters here

  const reload = () => utils.projectPublish.state.invalidate({ projectId })
  const clearJob = async () => {
    if (!job || job.status === "running") return
    await forget.mutateAsync({ projectId }).catch(() => {})
    await reload()
  }
  const close = () => { closeProjectPublish(); void clearJob() }

  const linked = data?.kind === "linked"
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) close() }}>
      <DialogContent
        showCloseButton={false}
        aria-describedby={undefined}
        data-project-publish={data?.kind ?? "loading"}
        className="w-[460px] gap-0 overflow-y-auto rounded-[18px] border-0 bg-raised p-0 text-foreground shadow-none"
      >
        <DialogTitle className="flex items-baseline gap-2 px-5 pb-3 pt-4 text-body font-medium">
          <span className="shrink-0">{t(linked ? "publish.titleLinked" : "publish.titleNew")}</span>
          <span className="min-w-0 truncate text-meta font-normal text-muted-foreground" title={name}>{name}</span>
        </DialogTitle>
        {data
          ? <PublishBody projectId={projectId} data={data} onClose={close} clearJob={clearJob} reload={reload} />
          : <Quiet className="px-5 pb-5">{state.isError ? t("publish.error.failed") : t("publish.loading")}</Quiet>}
      </DialogContent>
    </Dialog>
  )
}

interface BodyProps { projectId: string; data: ProjectRepoState; onClose: () => void; clearJob: () => Promise<void>; reload: () => Promise<unknown> }

function PublishBody({ projectId, data, onClose, clearJob, reload }: BodyProps) {
  const t = useT()
  const utils = trpc.useUtils()
  const linked = data.kind === "linked"
  const github = !linked || data.remote?.service === "github"
  const service = serviceName(linked ? data.remote : null)
  const signIn = useGithubSignIn(github)
  const signedIn = signIn.view?.phase === "signedIn"
  const running = data.job?.status === "running"

  // A stopped publication opens with the name and the account it was sent to: its refusal is about them.
  const stopped = data.job?.status === "failed" ? data.job.target : undefined
  const [name, setName] = useState(() => stopped?.name || cleanRepoName(data.suggestedName))
  const [owner, setOwner] = useState<string | null>(() => stopped?.owner || null)
  const [visibility, setVisibility] = useState<"private" | "public">("private")
  const [withUnsaved, setWithUnsaved] = useState(true)
  const [allowed, setAllowed] = useState<ReadonlySet<string>>(() => new Set())
  const nameRef = useRef<HTMLInputElement>(null)
  const nameId = useId()

  const usable = data.kind !== "nested"
  const outgoing = trpc.projectPublish.outgoing.useQuery({ projectId }, { enabled: usable && !running, retry: false, staleTime: 0, refetchOnWindowFocus: false })
  const report = outgoing.data as OutgoingReport | undefined
  const owners = trpc.githubAuth.owners.useQuery(undefined, { enabled: !linked && usable && signedIn, retry: false, staleTime: 5 * 60_000 })
  const ownerList = (owners.data as string[] | undefined) ?? []
  const login = signIn.view?.login ?? null
  const place = owner ?? login

  const onStarted = (job: PublishJob) => { utils.projectPublish.state.setData({ projectId }, (old) => (old ? { ...(old as ProjectRepoState), job } : old)); void reload() }
  const failed = () => { toast.error(t("publish.error.failed")) }
  const publish = trpc.projectPublish.publish.useMutation({ onSuccess: onStarted, onError: failed })
  const send = trpc.projectPublish.send.useMutation({ onSuccess: onStarted, onError: failed })
  const refresh = trpc.projectPublish.refresh.useMutation({
    onSuccess: (answer: { state: ProjectRepoState }) => { utils.projectPublish.state.setData({ projectId }, answer.state) },
  })
  // A linked project asks the service once per opening: what is new there decides between «Отправить» and «Получить и отправить».
  useEffect(() => { if (linked && !running) refresh.mutate({ projectId }) }, [linked, signedIn]) // eslint-disable-line react-hooks/exhaustive-deps

  // Everything unsaved goes with a first publication: a version has to exist, and it is the project as it is now.
  const firstVersion = data.kind === "none" || (data.ahead === 0 && !data.sent && !linked)
  const includeUnsaved = firstVersion || withUnsaved
  const view = useMemo(() => (report ? outgoingView(report, includeUnsaved, allowed) : null), [report, includeUnsaved, allowed])
  const totals = useMemo(() => (report ? outgoingTotals(report, includeUnsaved, allowed) : null), [report, includeUnsaved, allowed])
  const nothing = totals ? totals.files === 0 : false
  const nothingNew = linked && data.ahead === 0 && data.sent && !(includeUnsaved && (totals?.unsaved ?? data.unsaved) > 0)
  const nameOk = isValidRepoName(name)

  const allow = [...allowed]
  const doPublish = (useExisting = false) => publish.mutate({ projectId, owner: place ?? undefined, name, visibility, includeUnsaved, allow, useExisting })
  const doSend = (receiveFirst: boolean) => send.mutate({ projectId, includeUnsaved, allow, receiveFirst })
  const act = async (action: PublishAction) => {
    await clearJob()
    if (action === "signIn") signIn.start()
    else if (action === "rename") requestAnimationFrame(() => { nameRef.current?.focus(); nameRef.current?.select() })
    else if (action === "useExisting") doPublish(true)
    else if (action === "receive") doSend(true)
    else if (action === "open") { if (data.remote?.webUrl) window.open(data.remote.webUrl, "_blank") }
    else if (linked) doSend(data.behind > 0)
    else doPublish()
  }

  if (running && data.job?.status === "running") {
    return (
      <Body plain footer={<Button variant="ghost" size="sm" onClick={onClose}>{t("publish.hide")}</Button>}>
        <Progress job={data.job} />
      </Body>
    )
  }
  if (data.job?.status === "done") {
    const url = data.job.url ?? data.remote?.webUrl ?? null
    return (
      <Body plain footer={<>
        {url && <Button variant="ghost" size="sm" asChild><a href={url} target="_blank" rel="noopener noreferrer" className="gap-2"><ExternalLink aria-hidden="true" className="h-4 w-4" />{t(github ? "publish.open" : "publish.openOther")}</a></Button>}
        <Button size="sm" onClick={onClose}>{t("common.done")}</Button>
      </>}>
        <div className="flex items-start gap-3" data-publish-done>
          <Check aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-positive" />
          <div className="min-w-0">
            <p role="status" className="text-body">{t(`publish.done.${data.job.kind}`)}</p>
            {url && <a href={url} target="_blank" rel="noopener noreferrer" className="block truncate text-meta text-muted-foreground underline-offset-2 hover:underline">{url.replace(/^https?:\/\//, "")}</a>}
          </div>
        </div>
      </Body>
    )
  }
  if (!usable) {
    return <Body plain footer={<Button size="sm" variant="ghost" onClick={onClose}>{t("common.close")}</Button>}><p className="text-body text-ink-secondary">{t("publish.error.nested")}</p></Body>
  }

  const problem = data.job?.status === "failed" ? data.job : null
  /** Another name or account: a refusal of the previous one is no longer true. */
  const changePlace = () => { if (problem && ["nameTaken", "nameTakenEmpty", "badName"].includes(problem.code)) void clearJob() }
  // «Вы вошли как …» next to «вход истёк» would say two opposite things.
  const account = github && signedIn && login && problem?.code !== "signIn" && (
    <span className="flex min-w-0 items-center gap-1 text-meta text-muted-foreground" data-publish-account>
      <span className="truncate">{t("githubAuth.signedInAs", { login })}</span>
      <button type="button" disabled={signIn.busy} onClick={signIn.signOut} className="shrink-0 rounded-full px-2 py-1 transition-colors hover:bg-foreground/[.06] hover:text-foreground">{t("githubAuth.signOut")}</button>
    </span>
  )
  const needSignIn = github && !signedIn

  // A repository on GitHub without a sign-in, or a first publication: nothing else can be done before the sign-in.
  if (needSignIn && !linked) {
    return (
      <Body plain footer={<Button size="sm" variant="ghost" onClick={onClose}>{t("common.cancel")}</Button>}>
        <GithubSignIn signIn={signIn} reason={t("publish.signInFirst")} />
      </Body>
    )
  }

  const canSend = Boolean(report && view && !view.blocked && !nothing) && !publish.isPending && !send.isPending
  return (
    <form onSubmit={(event) => {
      event.preventDefault()
      if (!canSend) return
      void clearJob().then(() => { if (linked) doSend(data.behind > 0); else if (nameOk) doPublish() })
    }}>
      <Body
        left={account}
        footer={<>
          <Button type="button" size="sm" variant="ghost" onClick={onClose}>{t(linked && nothingNew ? "common.close" : "common.cancel")}</Button>
          {linked
            ? !(nothingNew && data.behind === 0) && <Button type="submit" size="sm" disabled={!canSend || needSignIn} data-publish-send>{t(data.behind === 0 ? "publish.send" : nothingNew ? "publish.receive" : "publish.receiveAndSend")}</Button>
            : <Button type="submit" size="sm" disabled={!canSend || !nameOk || !place} data-publish-submit>{t("publish.publish")}</Button>}
        </>}
      >
        {linked && data.remote && (
          <Group>
            <div className="flex min-h-[44px] items-center gap-3 px-3 py-2" data-publish-remote>
              {data.remote.service === "github" && <GitHubLogo className="h-4 w-4 shrink-0" />}
              <div className="min-w-0 flex-1">
                <p className="truncate text-body">{data.remote.fullName ?? data.remote.host}</p>
                <p role="status" className="text-meta text-muted-foreground" data-publish-status>{refresh.isPending ? t("publish.state.checking", { service }) : <LinkedStatus data={data} service={service} />}</p>
              </div>
              {data.remote.webUrl && <IconAction label={t(github ? "publish.open" : "publish.openOther")} onClick={() => window.open(data.remote!.webUrl!, "_blank")}><ExternalLink /></IconAction>}
            </div>
          </Group>
        )}
        {linked && !github && <p className="px-2 text-meta text-muted-foreground">{t("publish.otherService", { service })}</p>}
        {linked && needSignIn && <Group><div className="px-3 py-2"><GithubSignIn signIn={signIn} reason={t("publish.signInToSend")} /></div></Group>}
        {problem
          ? <Problem code={problem.code} detail={problem.detail} service={service} action={errorAction(problem.code, github)} onAction={(action) => void act(action)} />
          : refresh.data?.error && !needSignIn && <Problem code={refresh.data.error} detail="" service={service} action={errorAction(refresh.data.error, github) === "signIn" ? "signIn" : null} onAction={(action) => void act(action)} />}

        {!linked && (
          <Group>
            {ownerList.length > 1 && (
              <FieldRow label={t("publish.owner")}>
                <Select value={place ?? undefined} onValueChange={(next) => { setOwner(next); changePlace() }}>
                  <SelectTrigger aria-label={t("publish.owner")} className="h-7 w-auto max-w-[220px]"><SelectValue /></SelectTrigger>
                  <SelectContent>{ownerList.map((item) => <SelectItem key={item} value={item}>{item}</SelectItem>)}</SelectContent>
                </Select>
              </FieldRow>
            )}
            <div className="flex flex-col gap-1.5 px-3 py-2">
              <label htmlFor={nameId} className="text-caption">{t("publish.name")}</label>
              <Input id={nameId} ref={nameRef} value={name} spellCheck={false} autoCapitalize="off" autoCorrect="off" maxLength={100} aria-invalid={!nameOk}
                onChange={(event) => { setName(event.target.value.replace(/\s/g, "-")); changePlace() }} data-publish-name />
              <p className="truncate text-meta text-muted-foreground" data-publish-place>{name && !nameOk ? t("publish.nameBad") : `github.com/${place ?? "…"}/${name}`}</p>
            </div>
            <FieldRow label={t("publish.visibility")} hint={t(visibility === "private" ? "publish.privateHint" : "publish.publicHint")}>
              <SegmentedControl size="sm" className="w-auto shrink-0" aria-label={t("publish.visibility")} value={visibility} onChange={setVisibility}
                options={[{ value: "private", label: t("publish.private") }, { value: "public", label: t("publish.public") }]} />
            </FieldRow>
          </Group>
        )}

        {outgoing.isLoading && <Quiet className="px-2">{t("publish.loading")}</Quiet>}
        {outgoing.isError && <Problem code="failed" detail="" service={service} action="retry" onAction={() => void outgoing.refetch()} />}
        {report && view && totals && !(linked && nothingNew && view.secrets.length === 0 && report.unsaved === 0) && (
          <Group data-publish-outgoing>
            <div className="px-3 py-2">
              <p className="text-caption">{t("publish.what")}</p>
              <p className="text-meta text-muted-foreground" data-publish-summary>{nothing ? t("publish.nothingToSend") : [
                !linked && t("publish.files", { count: totals.files }),
                !linked && totals.bytes >= 1024 && formatBytes(t, totals.bytes),
                report.versions > 0 && t("publish.versions", { count: report.versions }),
                linked && report.versions === 0 && includeUnsaved && totals.unsaved > 0 && t("publish.state.unsaved", { count: totals.unsaved }),
              ].filter(Boolean).join(" · ")}</p>
              {firstVersion && !nothing && totals.unsaved > 0 && report.versions > 0 && <p className="text-meta text-muted-foreground">{t("publish.unsavedAll", { count: totals.unsaved })}</p>}
              {report.partial && <p className="text-meta text-muted-foreground">{t("publish.partial")}</p>}
            </div>
            {!firstVersion && totals.unsaved > 0 && (
              <FieldRow label={t("publish.unsavedSwitch", { count: totals.unsaved })}>
                {(id) => <Switch id={id} checked={withUnsaved} onCheckedChange={setWithUnsaved} data-publish-unsaved />}
              </FieldRow>
            )}
          </Group>
        )}
        {view && view.secrets.length > 0 && <SecretList view={view} allowed={allowed} setAllowed={setAllowed} />}
        {view && (view.bigStay.length > 0 || view.bigBlocked.length > 0) && (
          <Notice title={t("publish.big.title")} hint={t(view.bigBlocked.length ? "publish.big.hintBlocked" : "publish.big.hintStay")}>
            {[...view.bigBlocked, ...view.bigStay].map((path) => <li key={path} className="truncate font-mono text-meta text-ink-secondary" title={path}>{path}</li>)}
          </Notice>
        )}
      </Body>
    </form>
  )
}

function LinkedStatus({ data, service }: { data: ProjectRepoState; service: string }) {
  const t = useT()
  const parts = [
    data.behind > 0 && t("publish.state.behind", { count: data.behind, service }),
    data.ahead > 0 && t("publish.state.ahead", { count: data.ahead }),
    data.unsaved > 0 && t("publish.state.unsaved", { count: data.unsaved }),
  ].filter(Boolean)
  return <>{parts.length ? parts.join(" · ") : t("publish.state.synced")}</>
}

function SecretList({ view, allowed, setAllowed }: { view: ReturnType<typeof outgoingView>; allowed: ReadonlySet<string>; setAllowed: (next: ReadonlySet<string>) => void }) {
  const t = useT()
  const inVersions = view.secrets.some((secret) => secret.where !== "unsaved")
  return (
    <Notice title={t("publish.secrets.title", { count: view.secrets.length })} hint={t(inVersions ? "publish.secrets.hintBlocked" : "publish.secrets.hintStay")} data-publish-secrets>
      {view.secrets.map((secret) => {
        const on = allowed.has(secret.path)
        const where = on ? null : t(secret.where === "unsaved" ? "publish.secrets.stay" : secret.where === "saved" ? "publish.secrets.saved" : "publish.secrets.history")
        return (
          <li key={secret.path} className="flex items-center gap-3">
            <span className="min-w-0 flex-1">
              <span className="block truncate font-mono text-meta text-foreground" title={secret.path}>{secret.path}</span>
              <span className="block truncate text-meta text-muted-foreground">{[secretKindLabel(t, secret.kind), where].filter(Boolean).join(" · ")}</span>
            </span>
            <span aria-hidden="true" className="shrink-0 text-meta text-muted-foreground">{t("publish.secrets.send")}</span>
            <Switch aria-label={t("publish.secrets.sendOne", { path: secret.path })} checked={on} onCheckedChange={(next) => {
              const set = new Set(allowed)
              if (next) set.add(secret.path); else set.delete(secret.path)
              setAllowed(set)
            }} />
          </li>
        )
      })}
    </Notice>
  )
}

function Problem({ code, detail, service, action, onAction }: { code: PublishErrorCode; detail: string; service: string; action: PublishAction | null; onAction: (action: PublishAction) => void }) {
  const t = useT()
  return (
    <div role="alert" className="flex flex-col items-start gap-2 rounded-[14px] bg-negative/[.08] px-3 py-2.5" data-publish-error={code}>
      <p className="text-body">{t(`publish.error.${code}`, { service })}</p>
      {detail && (
        <details className="w-full text-meta text-muted-foreground">
          <summary className="cursor-pointer select-none">{t("publish.details")}</summary>
          <pre className="mt-1 max-h-32 select-text overflow-auto whitespace-pre-wrap break-words font-mono text-meta">{detail}</pre>
        </details>
      )}
      {action && <Button type="button" size="sm" variant="secondary" onClick={() => onAction(action)} data-publish-action={action}>{t(`publish.action.${action}`)}</Button>}
    </div>
  )
}

function Progress({ job }: { job: Extract<PublishJob, { status: "running" }> }) {
  const t = useT()
  return (
    <div role="status" className="space-y-2" data-publish-progress={job.stage}>
      <div className="h-1 overflow-hidden rounded-full bg-foreground/10">
        <div className="h-full rounded-full bg-foreground/60 transition-[width] duration-150 ease-[cubic-bezier(0.2,0,0,1)]" style={{ width: `${job.percent ?? { saving: 8, creating: 18, receiving: 22, sending: 30 }[job.stage]}%` }} />
      </div>
      <p className="text-meta text-muted-foreground">{t(`publish.stage.${job.stage}`)}{job.percent !== null ? ` · ${job.percent}%` : ""}</p>
    </div>
  )
}

/** `plain`: text and buttons without cards stand under the title; cards are 8 px wider on both sides. */
function Body({ children, left, footer, plain = false }: { children: ReactNode; left?: ReactNode; footer: ReactNode; plain?: boolean }) {
  return (
    <>
      <div className={`flex flex-col gap-2.5 pb-1 ${plain ? "px-5" : "px-3"}`}>{children}</div>
      <div className="flex flex-wrap items-center gap-2 px-3 pb-3 pt-2.5">
        {left && <div className="min-w-0 pl-2">{left}</div>}
        {/* Together: a long button goes to the next line with its neighbour, still on the right. */}
        <div className="ml-auto flex items-center gap-2">{footer}</div>
      </div>
    </>
  )
}

function Group({ children, ...rest }: { children: ReactNode } & React.HTMLAttributes<HTMLDivElement>) {
  return <div className="flex flex-col rounded-[14px] bg-foreground/[.04] py-1" {...rest}>{children}</div>
}

function Notice({ title, hint, children, ...rest }: { title: string; hint: string; children: ReactNode } & Omit<React.HTMLAttributes<HTMLDivElement>, "title">) {
  return (
    <div className="flex flex-col gap-2 rounded-[14px] bg-warning/[.1] px-3 py-2.5" {...rest}>
      <p className="flex items-center gap-2 text-caption"><AlertTriangle aria-hidden="true" className="h-4 w-4 shrink-0 text-warning" />{title}</p>
      <ul className="flex max-h-44 flex-col gap-2 overflow-y-auto">{children}</ul>
      <p className="text-meta text-muted-foreground">{hint}</p>
    </div>
  )
}

function FieldRow({ label, hint, children }: { label: string; hint?: string; children: ReactNode | ((id: string) => ReactNode) }) {
  const id = useId()
  return (
    <div className="flex min-h-[44px] items-center gap-3 px-3 py-2">
      <div className="min-w-0 flex-1">
        {typeof children === "function" ? <label htmlFor={id} className="block text-caption">{label}</label> : <p className="text-caption">{label}</p>}
        {hint && <p className="text-meta text-muted-foreground">{hint}</p>}
      </div>
      {typeof children === "function" ? children(id) : children}
    </div>
  )
}

function Quiet({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <p role="status" className={`flex items-center gap-2 text-meta text-muted-foreground ${className}`}><Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />{children}</p>
}
