"use client"

import { ReportBugButton } from "../../bug-report/report-bug-button"
import { useT } from "../../../lib/i18n"
import { useAtom } from "jotai"
import { memo, useCallback, useState } from "react"
import { X } from "../../../icons/gora"
import { SnakeAnim } from "../../../components/ui/snake"
import { cn } from "../../../lib/utils"
import { runNoticesAtom } from "../atoms/run-notices"
import { classifyProviderError, type ProviderErrorInfo } from "../../../../shared/provider-error"
import { openProviderSettings } from "../../limits/open-limits"
import { OPEN_MODEL_MENU_EVENT, type OpenModelMenuDetail } from "../lib/model-menu-event"

type Translate = (key: string, params?: Record<string, string | number>) => string

/** The one-sentence explanation of a provider failure; the raw message stays under «Подробнее». */
export function providerErrorBody(info: ProviderErrorInfo, t: Translate): string {
  switch (info.kind) {
    case "credit": {
      const name = info.provider ? ` ${info.provider}` : ""
      const amounts = info.needed && info.available ? t("chat.runStatus.creditAmounts", { needed: info.needed, available: info.available }) : ""
      return t("chat.runStatus.creditBody", { name, amounts })
    }
    case "auth": return t("chat.runStatus.authBody")
    case "rate": return t("chat.runStatus.rateBody")
    case "server": return t("chat.runStatus.serverBody")
    case "model": return t("chat.runStatus.modelBody")
    default: return t("chat.runStatus.otherBody")
  }
}

/**
 * Inline, honest status of the sub-chat's last run when it did not end on its
 * own terms (server-runtime S13): the runtime restarted while it ran
 * (`interrupted`), or recovery could not tell whether a tool's external effect
 * completed (`uncertain`) and therefore did not repeat it. Shown above the
 * input until the next turn starts or the user dismisses it.
 */
export const RunStatusNotice = memo(function RunStatusNotice({ subChatId }: { subChatId: string }) {
  const t = useT()
  const [notices, setNotices] = useAtom(runNoticesAtom)
  const notice = notices.get(subChatId)
  const [detailsOpen, setDetailsOpen] = useState(false)

  const dismiss = useCallback(() => {
    setNotices((current) => {
      if (!current.has(subChatId)) return current
      const next = new Map(current)
      next.delete(subChatId)
      return next
    })
  }, [setNotices, subChatId])

  if (!notice) return null

  const uncertain = notice.status === "uncertain"
  const failed = notice.status === "failed"
  const title = failed
    ? t("chat.runStatus.failedTitle")
    : uncertain
      ? t("chat.runStatus.uncertainTitle")
      : t("chat.runStatus.interruptedTitle")
  const explanation = failed
    ? providerErrorBody(classifyProviderError(notice.reason), t)
    : uncertain
      ? t("chat.runStatus.uncertainBody")
      : t("chat.runStatus.interruptedBody")

  return (
    <div className="px-4 relative z-20">
      <div className="w-full px-2 max-w-2xl mx-auto">
        <div
          role={failed ? "alert" : "status"}
          data-run-notice={notice.status}
          className={cn(
            "mb-2 flex items-start gap-2 rounded-lg border px-3 py-2 text-meta",
            failed
              ? "border-negative/30 bg-negative/10 text-foreground"
              : uncertain
                ? "border-warning/30 bg-warning/10 text-foreground"
                : "border-hairline bg-muted/40 text-muted-foreground",
          )}
        >
          <SnakeAnim kind="error" size={16} className="mt-0.5" />
          <div className="min-w-0 flex-1 space-y-1">
            <div className="font-medium text-foreground">{title}</div>
            <div className="text-muted-foreground">{explanation}</div>
            {failed && (
              <div className="flex flex-wrap gap-2 pt-1">
                <button
                  type="button"
                  data-run-notice-action="provider"
                  onClick={openProviderSettings}
                  className="rounded-md border border-hairline px-2 py-1 text-foreground hover:bg-accent"
                >
                  {t("chat.runStatus.openProvider")}
                </button>
                <button
                  type="button"
                  data-run-notice-action="model"
                  onClick={() => window.dispatchEvent(new CustomEvent<OpenModelMenuDetail>(OPEN_MODEL_MENU_EVENT, { detail: { subChatId } }))}
                  className="rounded-md border border-hairline px-2 py-1 text-foreground hover:bg-accent"
                >
                  {t("chat.runStatus.changeModel")}
                </button>
                <ReportBugButton error={notice.reason} className="rounded-md border border-hairline px-2 py-1 text-foreground hover:bg-accent" />
              </div>
            )}
            {/* The technical reason (tool name, call id) stays one click away */}
            {notice.reason && (
              <>
                <button
                  type="button"
                  aria-expanded={detailsOpen}
                  data-run-notice-details-toggle=""
                  onClick={() => setDetailsOpen((open) => !open)}
                  className="text-muted-foreground underline underline-offset-2 hover:text-foreground"
                >
                  {t("chat.runStatus.details")}
                </button>
                {detailsOpen && (
                  <div data-run-notice-details="" className="break-words font-mono text-muted-foreground">
                    {notice.reason}
                  </div>
                )}
              </>
            )}
          </div>
          <button
            type="button"
            aria-label={t("chat.runStatus.hide")}
            onClick={dismiss}
            className="shrink-0 rounded-sm p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <X className="size-3" />
          </button>
        </div>
      </div>
    </div>
  )
})
