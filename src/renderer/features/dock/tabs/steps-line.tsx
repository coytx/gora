"use client"

import { memo } from "react"
import { useT } from "../../../lib/i18n"
import { stepShortLabel, stepsLineText, summarizeSteps, useSteps } from "./steps"

/**
 * «Шаги 3/7 · Пишу тесты»: one quiet line above the composer. It is only a status, so it takes no clicks;
 * the full list is the «Шаги» section of the Details tab.
 */
export const StepsLine = memo(function StepsLine({ subChatId }: { subChatId: string }) {
  const t = useT()
  const summary = summarizeSteps(useSteps(subChatId))
  const text = stepsLineText(summary)
  if (!text) return null
  const label = summary.current && !summary.allDone ? stepShortLabel(summary.current) : null
  return (
    <div
      data-testid="steps-line"
      title={text}
      className="mb-0.5 flex h-6 min-w-0 items-center gap-2 px-3 text-meta text-muted-foreground"
    >
      <span className="shrink-0 tabular-nums text-ink-secondary">
        {t("macDock.steps.line", { completed: summary.completed, total: summary.total })}
      </span>
      {summary.allDone ? (
        <span className="truncate">{t("macDock.steps.allDone")}</span>
      ) : (
        label && <span className="truncate">· {label}</span>
      )}
    </div>
  )
})
