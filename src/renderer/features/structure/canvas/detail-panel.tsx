import type { ReactNode } from "react"
import { X } from "../../../icons/gora"
import { useT } from "../../../lib/i18n"
import { cn } from "../../../lib/utils"
import { PinList, type Pin } from "./pins"

/**
 * The frame of the panel beside the content (under it in a narrow tab): the inspector of the tab's shell, 320 px wide at the
 * side behind a hairline, at most half the height below. What stands in it is the layer's: the server's `StructureDetail`, or a `DetailPanel` below.
 */
export function DetailPanelFrame({ stacked, children, testId = "structure-detail-wrap" }: { stacked: boolean; children: ReactNode; testId?: string }) {
  return (
    <div className={cn("flex min-h-0 min-w-0 flex-col overflow-hidden border-border", stacked ? "max-h-[50%] min-h-[160px] border-t" : "w-[320px] flex-shrink-0 border-l")} data-testid={testId}>
      {children}
    </div>
  )
}

export interface DetailSection {
  id: string
  title: string
  /** Shown beside the title (a count, a button). */
  action?: ReactNode
  body: ReactNode
}

/**
 * The shell every layer's detail panel shares: a header (the title, the small line under it, a badge, the close button),
 * the sections that follow it, and the numbered pins when the panel speaks of places on a drawing. Read-only; what a
 * section holds is the layer's own. It has no frame of its own: the tab puts it in a `DetailPanelFrame`.
 */
export function DetailPanel({
  title,
  subtitle,
  badge,
  onClose,
  sections = [],
  pins,
  activePin,
  onPickPin,
  pinsTitle,
  header,
  footer,
  testId = "canvas-detail",
}: {
  title: string
  subtitle?: string
  badge?: ReactNode
  onClose: () => void
  sections?: readonly DetailSection[]
  pins?: readonly Pin[]
  activePin?: string | null
  onPickPin?: (id: string) => void
  pinsTitle?: string
  /** More under the title (a status, a button). */
  header?: ReactNode
  footer?: ReactNode
  testId?: string
}) {
  const t = useT()
  // the frame around it is the tab's (DetailPanelFrame): a second one here would nest two 360 px boxes
  return (
    <aside className="flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-y-auto p-3" data-testid={testId}>
      <header className="flex min-w-0 flex-col gap-2">
        <div className="flex min-w-0 items-start gap-2">
          <div className="min-w-0 flex-1">
            <p className="break-words text-[15px] font-semibold leading-6 text-foreground" data-testid="canvas-detail-title">{title}</p>
            {subtitle || badge ? (
              <p className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-meta text-muted-foreground" data-testid="canvas-detail-meta">
                {subtitle ? <span className="min-w-0 break-words">{subtitle}</span> : null}
                {subtitle && badge ? <span aria-hidden="true">·</span> : null}
                {badge}
              </p>
            ) : null}
          </div>
          <button type="button" aria-label={t("structure.detail.close")} title={t("structure.detail.close")} onClick={onClose} className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground" data-testid="canvas-detail-close">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
        {header}
      </header>
      {sections.map((s) => (
        <section key={s.id} className="flex min-w-0 flex-col gap-1" data-testid="canvas-detail-section" data-section={s.id}>
          <div className="flex min-w-0 items-center gap-1">
            <h4 className="min-w-0 flex-1 text-meta font-medium text-muted-foreground">{s.title}</h4>
            {s.action}
          </div>
          {s.body}
        </section>
      ))}
      {pins && pins.length > 0 ? (
        <section className="flex min-w-0 flex-col gap-1" data-testid="canvas-detail-pins">
          {pinsTitle ? <h4 className="text-meta font-medium text-muted-foreground">{pinsTitle}</h4> : null}
          <PinList pins={pins} activeId={activePin} onPick={onPickPin} />
        </section>
      ) : null}
      {footer}
    </aside>
  )
}
