import { useAtom } from "jotai"
import { useEffect, useMemo, useState } from "react"
import { Button } from "../../components/ui/button"
import { Checkbox } from "../../components/ui/checkbox"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../components/ui/dialog"
import { Input } from "../../components/ui/input"
import { Textarea } from "../../components/ui/textarea"
import { useT } from "../../lib/i18n"
import { trpc } from "../../lib/trpc"
import { buildIssue, isReportReady, type BugEnvironment } from "../../../shared/bug-report"
import { bugReportRequestAtom, installBugReportErrorCapture, lastBugReportError, openBugReport } from "./bug-report-state"
import { collectEnvironment, issuesBaseUrl, openIssueUrl } from "./bug-report-env"

/** Mounted once by the App: the dialog, the Mac menu item and the capture of the latest uncaught error. */
export function BugReportHost() {
  const [request] = useAtom(bugReportRequestAtom)
  useEffect(() => {
    installBugReportErrorCapture()
    return window.desktopApi?.onShortcutReportBug?.(() => openBugReport())
  }, [])
  return request ? <BugReportDialog /> : null
}

function BugReportDialog() {
  const t = useT()
  const [request, setRequest] = useAtom(bugReportRequestAtom)
  const close = () => setRequest(null)
  // The server version is readable by the owner; for any other role the line says «unknown»
  const updates = trpc.updates.list.useQuery(undefined, { retry: false, staleTime: 60_000 })
  const serverVersion = updates.data?.serverVersion ?? null
  const [env, setEnv] = useState<BugEnvironment | null>(null)
  useEffect(() => { void collectEnvironment(serverVersion).then(setEnv) }, [serverVersion])

  const [title, setTitle] = useState("")
  const [whatHappened, setWhatHappened] = useState("")
  const [steps, setSteps] = useState("")
  const [attach, setAttach] = useState(false)
  const errorText = request?.error ?? lastBugReportError()

  const built = useMemo(() => env ? buildIssue({ title, whatHappened, steps, env, errorText: attach ? errorText : null }, issuesBaseUrl()) : null, [env, title, whatHappened, steps, attach, errorText])
  const ready = !!built && isReportReady({ title, whatHappened })

  const submit = () => {
    if (!built || !ready) return
    void openIssueUrl(built.url)
    close()
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) close() }}>
      <DialogContent className="max-h-[90vh] max-w-[560px] overflow-y-auto" data-bug-report="">
        <DialogHeader>
          <DialogTitle>{t("uiMisc.bugReport.title")}</DialogTitle>
          <DialogDescription>{t("uiMisc.bugReport.description")}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          <label className="flex flex-col gap-1 text-meta text-muted-foreground">
            {t("uiMisc.bugReport.titleLabel")}
            <Input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={140} placeholder={t("uiMisc.bugReport.titlePlaceholder")} autoFocus />
          </label>
          <label className="flex flex-col gap-1 text-meta text-muted-foreground">
            {t("uiMisc.bugReport.whatLabel")}
            <Textarea value={whatHappened} onChange={(e) => setWhatHappened(e.target.value)} rows={3} placeholder={t("uiMisc.bugReport.whatPlaceholder")} />
          </label>
          <label className="flex flex-col gap-1 text-meta text-muted-foreground">
            {t("uiMisc.bugReport.stepsLabel")}
            <Textarea value={steps} onChange={(e) => setSteps(e.target.value)} rows={3} placeholder={t("uiMisc.bugReport.stepsPlaceholder")} />
          </label>
          <div className="rounded-sm border border-input bg-fill-1 p-3 text-meta" data-bug-env="">
            <div className="mb-1 text-muted-foreground">{t("uiMisc.bugReport.envLabel")}</div>
            {env ? (
              <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-foreground">
                <dt className="text-muted-foreground">{t("uiMisc.bugReport.envApp")}</dt><dd>{env.appVersion}</dd>
                <dt className="text-muted-foreground">{t("uiMisc.bugReport.envServer")}</dt><dd>{env.serverVersion}</dd>
                <dt className="text-muted-foreground">{t("uiMisc.bugReport.envOs")}</dt><dd>{env.os} ({env.arch})</dd>
                <dt className="text-muted-foreground">{t("uiMisc.bugReport.envSurface")}</dt><dd>{t(`uiMisc.bugReport.surface.${env.surface}`)}</dd>
                <dt className="text-muted-foreground">{t("uiMisc.bugReport.envLanguage")}</dt><dd>{env.language}</dd>
              </dl>
            ) : <div className="text-muted-foreground">…</div>}
          </div>
          <label className="flex items-start gap-2 text-meta text-foreground">
            <Checkbox checked={attach} disabled={!errorText} onCheckedChange={(value) => setAttach(value === true)} className="mt-0.5" aria-label={t("uiMisc.bugReport.attach")} />
            <span>
              {t("uiMisc.bugReport.attach")}
              <span className="block text-muted-foreground">{errorText ? t("uiMisc.bugReport.attachHint") : t("uiMisc.bugReport.attachNone")}</span>
            </span>
          </label>
          {attach && built && built.fields.logs && (
            <div>
              <div className="mb-1 text-meta text-muted-foreground">{t("uiMisc.bugReport.errorPreview")}</div>
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-sm border border-input bg-fill-1 p-2 font-mono text-meta text-foreground" data-bug-error-preview="">{built.fields.logs}</pre>
            </div>
          )}
          {built?.truncated && <p className="text-meta text-muted-foreground">{t("uiMisc.bugReport.truncated")}</p>}
          <p className="text-meta text-muted-foreground">{t("uiMisc.bugReport.privacy")}</p>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={close}>{t("common.cancel")}</Button>
          <Button onClick={submit} disabled={!ready}>{t("uiMisc.bugReport.submit")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
