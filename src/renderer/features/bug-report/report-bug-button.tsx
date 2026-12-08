import { useT } from "../../lib/i18n"
import { openBugReport } from "./bug-report-state"

/** «Сообщить об ошибке» on a screen that shows an error: opens the dialog with that error offered for attaching. */
export function ReportBugButton({ error, className }: { error?: string | null; className?: string }) {
  const t = useT()
  return (
    <button type="button" onClick={() => openBugReport(error)} data-report-bug="" className={className ?? "h-8 px-3 rounded-md border border-input text-body text-foreground"}>
      {t("uiMisc.bugReport.action")}
    </button>
  )
}
