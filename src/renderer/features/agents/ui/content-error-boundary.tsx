import { Component, type ReactNode } from "react"
import { AlertCircle } from "../../../icons/gora"
import { Button } from "../../../components/ui/button"
import { useT } from "../../../lib/i18n"
import { noteBugReportError } from "../../bug-report/bug-report-state"
import { ReportBugButton } from "../../bug-report/report-bug-button"
import { pageUptimeMs, renderCrashGuard } from "../../../lib/crash-guard"

function ContentCrash() {
  const t = useT()
  return (
    <div role="alert" data-testid="content-crash" className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
      <AlertCircle className="h-10 w-10 text-muted-foreground" />
      <p className="font-medium text-foreground">{t("core.boot.crashTitle")}</p>
      <p className="max-w-[360px] text-body text-muted-foreground">{t("core.contentCrash.hint")}</p>
      <div className="flex gap-2">
        <Button size="sm" onClick={() => window.location.reload()}>{t("core.boot.reload")}</Button>
        <ReportBugButton />
      </div>
    </div>
  )
}

/**
 * Catches a render error in the chat area so the sidebar stays usable: another chat can be opened without
 * reloading. `resetKey` (the selected chat) clears the error when the person opens something else.
 */
export class ContentErrorBoundary extends Component<{ resetKey?: string | null; children: ReactNode }, { failed: boolean; key: string | null | undefined }> {
  state = { failed: false, key: this.props.resetKey }
  static getDerivedStateFromError() { return { failed: true } }
  static getDerivedStateFromProps(props: { resetKey?: string | null }, state: { failed: boolean; key: string | null | undefined }) {
    return props.resetKey !== state.key ? { failed: false, key: props.resetKey } : null
  }
  componentDidCatch(error: unknown) {
    renderCrashGuard.recordCrash(pageUptimeMs())
    noteBugReportError(error)
    console.error("[content-crash]", error)
  }
  render() { return this.state.failed ? <ContentCrash /> : this.props.children }
}
