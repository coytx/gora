"use client"

import { useState, type ReactNode } from "react"
import { toast } from "sonner"
import { ChevronRight, LayoutGrid, Loader2, Sparkle, X } from "../../../../icons/gora"
import { useT } from "../../../../lib/i18n"
import { trpc } from "../../../../lib/trpc"
import { sendMessageToChat } from "../../../results/use-result-actions"
import { STRUCTURE_POLL, useStructurePollOptions } from "../../structure-poll"
import { useDesignSnapshot } from "../../use-design-snapshot"
import { BrandCard } from "./brand-card"
import { BrandColors } from "./brand-colors"
import { BrandHistory } from "./brand-history"
import { brandFindings, brandPalettes, type ThemeId } from "./brand-model"
import { FontSpecimen, ThemeToggle } from "./brand-parts"
import { askPrompt, editPrompt, rationalePrompt, regeneratePrompt } from "./brand-prompts"
import { BrandFindings, RationaleBlock } from "./brand-rationale"

/**
 * The brand of the project as a panel beside the mockups: what is looked at and changed every day (its phrase and approval, the colours, the
 * fonts, the way to the UI kit) in one column, the rest (why it is so, what the checks found, the brands before it) in one fold that opens by
 * itself only when a finding blocks the approval. There is ONE brand per project, written by the agent; with none yet the panel offers one
 * button that asks for it. The owner approves it, changes it in words or asks for a new one (the old one goes to the history).
 */
export function BrandView({ projectId, chatId, onClose, onOpenKit }: { projectId: string; chatId: string | null; onClose?: () => void; /** Turns the canvas to the page of the UI kit. */ onOpenKit?: () => void }) {
  const t = useT()
  const utils = trpc.useUtils()
  const [theme, setTheme] = useState<ThemeId>("light")
  const brandQuery = trpc.design.brand.useQuery({ projectId }, useStructurePollOptions(STRUCTURE_POLL.get))
  const designQuery = useDesignSnapshot(projectId)
  const approve = trpc.design.approve.useMutation()
  const unapprove = trpc.design.unapprove.useMutation()
  const setColor = trpc.design.brandColor.useMutation()
  const removeColor = trpc.design.brandColorRemove.useMutation()
  const pending = approve.isPending || unapprove.isPending
  const refresh = () => { void utils.design.get.invalidate(); void utils.design.brand.invalidate(); void utils.design.canvasRev.invalidate() }

  const shell = (children: ReactNode, extra?: ReactNode) => (
    <div className="flex h-full min-h-0 min-w-0 flex-col bg-background" data-testid="brand-panel">
      <div className="flex h-10 flex-shrink-0 items-center gap-1 border-b border-hairline pl-3 pr-1.5">
        <p className="min-w-0 flex-1 truncate text-caption font-medium text-foreground">{t("structure.designBrand.brand.title")}</p>
        {extra}
        {onClose ? <button type="button" onClick={onClose} title={t("structure.designBrand.close")} aria-label={t("structure.designBrand.close")} className="flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-md text-foreground/80 hover:bg-foreground/[0.08]" data-testid="brand-close"><X className="h-4 w-4" /></button> : null}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-3">{children}</div>
    </div>
  )
  const data = brandQuery.data
  const snapshot = designQuery.data
  if (!data || !snapshot) {
    return shell(
      <div className="flex h-full items-center justify-center p-6" data-testid="brand-loading">
        {brandQuery.isError || designQuery.isError ? <p className="text-meta text-muted-foreground">{t("structure.design.loadFailed")}</p> : <p className="flex items-center gap-2 text-meta text-muted-foreground"><Loader2 className="h-3.5 w-3.5 animate-spin" />{t("structure.design.loading")}</p>}
      </div>
    )
  }

  const { brand, history } = data
  const ask = (text: string) => {
    if (!chatId) return
    void sendMessageToChat(chatId, text).then(
      (sent) => { if (sent) toast.success(t("structure.panel.assignSent")); else toast.error(t("structure.panel.assignFailed")) },
      () => toast.error(t("structure.panel.assignFailed")),
    )
  }
  const failed = (error: unknown) => toast.error(error instanceof Error ? error.message : t("structure.designBrand.failed"))
  const doStage = async (revoke: boolean) => {
    try { if (revoke) await unapprove.mutateAsync({ projectId, stage: "brand" }); else await approve.mutateAsync({ projectId, stage: "brand" }) } catch (error) { failed(error) } finally { refresh() }
  }

  const saveColor = async (c: { name: string; light: string; dark: string }) => {
    try { await setColor.mutateAsync({ projectId, ...c }); return true } catch (error) { failed(error); return false } finally { refresh() }
  }
  const dropColor = async (name: string) => {
    try { await removeColor.mutateAsync({ projectId, name }); return true } catch (error) {
      if (error instanceof Error && error.message.startsWith("$")) toast.error(t("structure.designBrand.colors.inUse"))
      else failed(error)
      return false
    } finally { refresh() }
  }

  // 1. Nothing yet: what will happen, and one button
  if (!brand) {
    return shell(
      <div className="flex min-h-full min-w-0 flex-col gap-6" data-testid="brand-empty-wrap">
        <div className="flex min-h-[240px] flex-1 flex-col items-center justify-center gap-3 p-2 text-center" data-testid="brand-empty">
          <p className="text-heading font-medium text-foreground">{t("structure.designBrand.empty.title")}</p>
          <p className="max-w-md text-meta text-muted-foreground">{t("structure.designBrand.empty.hint")}</p>
          <button type="button" disabled={!chatId} onClick={() => ask(askPrompt(t))} className="flex min-h-8 items-center gap-1.5 rounded-md bg-foreground/[0.08] px-3 py-1 text-caption text-foreground hover:bg-foreground/[0.12] disabled:opacity-50" data-testid="brand-ask">
            <Sparkle className="h-3.5 w-3.5" />
            {t("structure.designBrand.empty.ask")}
          </button>
        </div>
        <BrandHistory entries={history} />
      </div>
    )
  }

  // 2. The brand
  const stage = snapshot.stages.brand
  const findings = brandFindings(snapshot.overview.findings).filter((f) => f.severity !== "hint")
  const blocking = snapshot.overview.brand.blocking
  const palettes = brandPalettes(brand)
  const shown = theme === "dark" && palettes?.dark ? palettes.dark : palettes?.light
  return shell(
    <div className="flex min-w-0 flex-col gap-4" data-testid="brand-view" data-status={stage.status}>
      <BrandCard
        brand={brand} stage={stage} blocking={blocking} pending={pending} canAsk={!!chatId}
        onApprove={() => void doStage(false)} onRevoke={() => void doStage(true)}
        onEdit={(words) => ask(editPrompt(t, words, brand))} onRegenerate={() => ask(regeneratePrompt(t, brand))}
      />
      <BrandColors brand={brand} theme={theme} pending={setColor.isPending || removeColor.isPending} onSave={saveColor} onRemove={dropColor} />
      {brand.fonts ? <FontSpecimen fonts={brand.fonts} color={shown?.fg} background={shown?.bg} /> : null}
      {onOpenKit ? (
        <button type="button" onClick={onOpenKit} className="flex h-9 w-full min-w-0 items-center gap-2 rounded-md bg-foreground/[0.05] px-2.5 text-left text-body text-foreground hover:bg-foreground/[0.09]" data-testid="brand-open-kit">
          <LayoutGrid className="h-4 w-4 flex-shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate">{t("structure.designCanvasEditor.uiKit")}</span>
          <ChevronRight className="h-3.5 w-3.5 flex-shrink-0 text-muted-foreground" />
        </button>
      ) : null}
      <details className="group min-w-0" open={blocking > 0 || undefined} data-testid="brand-more">
        <summary className="flex h-7 cursor-pointer list-none items-center gap-1 text-meta text-muted-foreground hover:text-foreground"><ChevronRight className="h-3.5 w-3.5 transition-transform group-open:rotate-90" />{t("structure.designBrand.more")}</summary>
        <div className="mt-2 flex min-w-0 flex-col gap-5">
          <BrandFindings findings={findings} />
          {brand.mood || brand.tone || (brand.summary && brand.essence) ? (
            <div className="flex min-w-0 flex-col gap-1.5 text-meta text-muted-foreground" data-testid="brand-mood">
              {brand.summary && brand.essence ? <p className="break-words">{brand.essence}</p> : null}
              {brand.mood ? <p className="break-words"><span className="font-medium text-foreground">{t("structure.designBrand.brand.mood")}</span>{" · "}{brand.mood}</p> : null}
              {brand.tone ? <p className="break-words"><span className="font-medium text-foreground">{t("structure.designBrand.sample.tone")}</span>{" · "}{brand.tone}</p> : null}
            </div>
          ) : null}
          <RationaleBlock brand={brand} canAsk={!!chatId} onAsk={() => ask(rationalePrompt(t, brand))} />
          <BrandHistory entries={history} />
        </div>
      </details>
    </div>,
    <ThemeToggle value={theme} onChange={setTheme} />,
  )
}
