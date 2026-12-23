import { useState } from "react"
import type { StructureView } from "../../../shared/structure"
import { Layers3, Loader2, X } from "../../icons/gora"
import { useT } from "../../lib/i18n"
import { cn } from "../../lib/utils"

/** Above this many endpoints a map grouped by URL segment gets long; the tab then offers the grouping by meaning. */
export const GROUPS_HINT_MIN_ENDPOINTS = 40

/** The suggestion shows for a big backend that has no AI groups yet. */
export function shouldHintGroups(view: Pick<StructureView, "items" | "aiGroups">): boolean {
  if (view.aiGroups) return false
  let endpoints = 0
  for (const item of view.items) if (item.kind === "endpoint") endpoints++
  return endpoints > GROUPS_HINT_MIN_ENDPOINTS
}

const laterKey = (projectId: string) => `gora:structure:parts-later:${projectId}`
/** «Не сейчас» is remembered per project: the suggestion is made once, the action stays in «…» by the parts count. */
export function partsSuggestionDismissed(projectId: string): boolean {
  try {
    return window.localStorage.getItem(laterKey(projectId)) === "1"
  } catch {
    return false
  }
}
export function dismissPartsSuggestion(projectId: string): void {
  try {
    window.localStorage.setItem(laterKey(projectId), "1")
  } catch {
    // storage unavailable: the suggestion simply shows again next time
  }
}

/**
 * The one suggestion to sort the backend by meaning: what it gives, one short «Запустить» (the tooltip says who does it and how long it
 * takes) and a cross that puts it away for good. While the AI works the same place says so; afterwards the parts simply exist.
 */
export function PartsSuggestion({ waiting, busy, compact, onAsk, onLater, onOpenHelper }: { waiting: boolean; busy: boolean; /** A narrow tab shows an icon button (the sentence is its tooltip). */ compact?: boolean; onAsk: () => void; onLater: () => void; /** Shows the background helper that sorts the parts. */ onOpenHelper?: () => void }) {
  const t = useT()
  const icon = "h-5 w-5 flex-shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground"
  if (waiting) {
    return (
      <p className="flex min-w-0 flex-shrink-0 items-center gap-1.5 rounded-md bg-foreground/[0.04] px-2 py-0.5 text-[11px] leading-4 text-muted-foreground" title={t("structure.parts.waiting")} data-testid="structure-parts-waiting">
        <Loader2 className="h-3 w-3 flex-shrink-0 animate-spin" />
        {compact ? null : <span className="min-w-0 truncate">{t("structure.parts.waiting")}</span>}
        {onOpenHelper ? <button type="button" className="flex-shrink-0 text-[11px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline" onClick={onOpenHelper} data-testid="structure-parts-open">{t("structure.job.open")}</button> : null}
      </p>
    )
  }
  const hint = `${t("structure.parts.hint")} ${t("structure.parts.runHint")}`
  return (
    <div className={cn("flex min-w-0 flex-shrink-0 items-center gap-1.5 rounded-md bg-foreground/[0.04] py-px pl-2 pr-px", compact && "w-fit gap-0.5 pl-px")} data-testid="structure-parts-suggestion">
      {compact ? (
        <button type="button" className={cn("flex", icon, "text-foreground disabled:pointer-events-none disabled:opacity-50")} disabled={busy} onClick={onAsk} title={hint} aria-label={hint} data-testid="structure-parts-ask">
          <Layers3 className="h-3 w-3" />
        </button>
      ) : (
        <>
          <Layers3 className="h-3 w-3 flex-shrink-0 text-muted-foreground" />
          <p className="min-w-0 flex-1 truncate text-[11px] leading-5 text-muted-foreground" title={t("structure.parts.hint")}>{t("structure.parts.hint")}</p>
          <button type="button" className="flex h-5 flex-shrink-0 items-center rounded-md border border-border px-1.5 text-[11px] text-foreground hover:bg-foreground/[0.06] disabled:pointer-events-none disabled:opacity-50" disabled={busy} onClick={onAsk} title={t("structure.parts.runHint")} data-testid="structure-parts-ask">
            {t("structure.parts.run")}
          </button>
        </>
      )}
      <button type="button" className={cn("flex", icon)} onClick={onLater} title={t("structure.parts.hide")} aria-label={t("structure.parts.hide")} data-testid="structure-parts-later">
        <X className="h-3 w-3" />
      </button>
    </div>
  )
}
