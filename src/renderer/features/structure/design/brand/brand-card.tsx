import { useState } from "react"
import { AlertTriangle, Check, Loader2, Pencil, RefreshCw, Send } from "../../../../icons/gora"
import { formatDate, useT } from "../../../../lib/i18n"
import { cn } from "../../../../lib/utils"
import type { DesignBrand } from "../../../../../shared/design"

export interface BrandStage { status: "approved" | "proposed"; changedSinceApproval: boolean; files: number; approvedAt?: number }

type Panel = "edit" | "regenerate" | null

/**
 * The head of the Brand view: the summary phrase of the ONE brand, its status, and the owner's actions: approve or take the approval back,
 * change it in words (the agent edits it, it does not replace it) and generate it again (the agent writes a new, different brand; the old one
 * goes to the history). Nothing here writes a file: the two agent actions send a message to the project's chat, approval is the core procedure.
 */
export function BrandCard({ brand, stage, blocking, pending, canAsk, onApprove, onRevoke, onEdit, onRegenerate }: {
  brand: DesignBrand
  stage: BrandStage
  blocking: number
  pending: boolean
  /** The project has a chat to send to. */
  canAsk: boolean
  onApprove: () => void
  onRevoke: () => void
  onEdit: (words: string) => void
  onRegenerate: () => void
}) {
  const t = useT()
  const [panel, setPanel] = useState<Panel>(null)
  const [words, setWords] = useState("")
  const approved = stage.status === "approved"
  const statusKey = approved ? "approved" : stage.changedSinceApproval ? "changed" : "proposed"
  const close = () => { setPanel(null); setWords("") }
  const toggle = (next: Exclude<Panel, null>) => setPanel((cur) => (cur === next ? null : next))
  const blocked = blocking > 0
  return (
    <section className="flex min-w-0 flex-col gap-2.5" data-testid="brand-card" data-status={stage.status}>
      <p className="break-words text-body font-medium leading-snug text-foreground" data-testid="brand-summary">{brand.summary ?? brand.essence}</p>
      <div className="flex min-w-0 items-center gap-1">
        {approved ? (
          <button type="button" disabled={pending} onClick={onRevoke} title={t("structure.designBrand.approval.revoke")} className="flex h-7 min-w-0 items-center gap-1.5 rounded-md bg-foreground/[0.08] px-2.5 text-caption text-foreground hover:bg-foreground/[0.12] disabled:pointer-events-none disabled:opacity-50" data-testid="brand-revoke">
            {pending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5 flex-shrink-0 text-emerald-600 dark:text-emerald-400" strokeWidth={2.25} />}
            <span className="truncate" data-testid="brand-status">{stage.approvedAt ? t("structure.design.approvedAt", { date: formatDate(stage.approvedAt, { day: "numeric", month: "short" }) }) : t(`structure.design.status.${statusKey}`)}</span>
          </button>
        ) : (
          <>
            <button type="button" disabled={pending || stage.files === 0 || blocked} title={blocked ? t("structure.designBrand.approval.blockedHint") : undefined} onClick={onApprove} className="flex h-7 items-center gap-1.5 rounded-md bg-[#0034FF] px-3 text-caption font-medium text-white hover:bg-[#0034FF]/90 disabled:pointer-events-none disabled:opacity-50" data-testid="brand-approve">
              {pending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
              {t("structure.designBrand.approval.approve")}
            </button>
            <span className={cn("truncate px-1 text-meta", statusKey === "changed" ? "text-amber-700 dark:text-amber-400" : "text-muted-foreground")} data-testid="brand-status">{t(`structure.design.status.${statusKey}`)}</span>
          </>
        )}
        <span className="min-w-0 flex-1" />
        <button type="button" disabled={!canAsk} aria-expanded={panel === "edit"} onClick={() => toggle("edit")} title={t("structure.designBrand.brand.edit")} aria-label={t("structure.designBrand.brand.edit")} className={cn("flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-md text-foreground/80 hover:bg-foreground/[0.08] hover:text-foreground disabled:pointer-events-none disabled:opacity-50", panel === "edit" && "bg-foreground/[0.1]")} data-testid="brand-edit"><Pencil className="h-3.5 w-3.5" /></button>
        <button type="button" disabled={!canAsk} aria-expanded={panel === "regenerate"} onClick={() => toggle("regenerate")} title={t("structure.designBrand.brand.regenerate")} aria-label={t("structure.designBrand.brand.regenerate")} className={cn("flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-md text-foreground/80 hover:bg-foreground/[0.08] hover:text-foreground disabled:pointer-events-none disabled:opacity-50", panel === "regenerate" && "bg-foreground/[0.1]")} data-testid="brand-regenerate"><RefreshCw className="h-3.5 w-3.5" /></button>
      </div>

      {blocked && !approved ? (
        <p className="flex items-start gap-1.5 text-meta text-amber-700 dark:text-amber-400" data-testid="brand-blocking">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
          {t("structure.designBrand.approval.blocking", { count: blocking })}
        </p>
      ) : null}

      {panel === "edit" ? (
        <form
          className="flex min-w-0 flex-col gap-2 rounded-md bg-foreground/[0.05] p-2.5"
          data-testid="brand-edit-panel"
          onSubmit={(event) => { event.preventDefault(); if (words.trim()) { onEdit(words); close() } }}
        >
          <label className="text-meta font-medium text-foreground" htmlFor="brand-edit-words">{t("structure.designBrand.edit.label")}</label>
          <textarea
            id="brand-edit-words"
            value={words}
            onChange={(event) => setWords(event.target.value)}
            rows={2}
            maxLength={1000}
            placeholder={t("structure.designBrand.edit.placeholder")}
            className="min-h-[52px] w-full resize-y rounded-md border border-foreground/[0.12] bg-background px-2 py-1.5 text-body text-foreground placeholder:text-muted-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-[#0034FF]/40"
            data-testid="brand-edit-words"
          />
          <p className="text-meta text-muted-foreground">{t("structure.designBrand.edit.hint")}</p>
          <div className="flex gap-1.5">
            <button type="submit" disabled={!words.trim()} className="flex h-7 items-center gap-1 rounded-md bg-[#0034FF] px-3 text-meta font-medium text-white hover:bg-[#0034FF]/90 disabled:pointer-events-none disabled:opacity-50" data-testid="brand-edit-send">
              <Send className="h-3 w-3" />
              {t("structure.designBrand.edit.send")}
            </button>
            <button type="button" onClick={close} className="flex h-7 items-center rounded-md px-3 text-meta text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground" data-testid="brand-edit-cancel">
              {t("structure.designBrand.edit.cancel")}
            </button>
          </div>
        </form>
      ) : null}

      {panel === "regenerate" ? (
        <div className="flex min-w-0 flex-col gap-1.5 rounded-md bg-foreground/[0.05] p-2.5" data-testid="brand-regenerate-panel">
          <p className="text-meta text-foreground">{t("structure.designBrand.regenerate.hint")}</p>
          <div className="flex gap-1.5">
            <button type="button" onClick={() => { onRegenerate(); close() }} className="flex h-7 items-center gap-1 rounded-md bg-[#0034FF] px-3 text-meta font-medium text-white hover:bg-[#0034FF]/90" data-testid="brand-regenerate-yes">
              {t("structure.designBrand.regenerate.confirm")}
            </button>
            <button type="button" onClick={close} className="flex h-7 items-center rounded-md px-3 text-meta text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground" data-testid="brand-regenerate-no">
              {t("structure.designBrand.regenerate.cancel")}
            </button>
          </div>
        </div>
      ) : null}
    </section>
  )
}
