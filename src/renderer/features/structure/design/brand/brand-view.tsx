"use client"

import { useState } from "react"
import { toast } from "sonner"
import { Loader2, Sparkle } from "../../../../icons/gora"
import { useT } from "../../../../lib/i18n"
import { trpc } from "../../../../lib/trpc"
import { sendMessageToChat } from "../../../results/use-result-actions"
import { STRUCTURE_POLL, structurePollOptions } from "../../structure-poll"
import type { DesignModeViewProps } from "../registry"
import { useDesignScan } from "../use-design-scan"
import { BrandCard } from "./brand-card"
import { BrandHistory } from "./brand-history"
import { brandFindings, type ThemeId } from "./brand-model"
import { ThemeToggle } from "./brand-parts"
import { askPrompt, editPrompt, rationalePrompt, regeneratePrompt } from "./brand-prompts"
import { BrandFindings, RationaleBlock } from "./brand-rationale"
import { SamplePage } from "./sample-page"

/**
 * The «Бренд» view of the interface layer. There is ONE brand per project, written by the agent for this project: with none yet the view
 * explains that the agent studies the project first and offers one button to ask for it. With a brand it shows the card (summary, status, the
 * owner's actions), the rationale, what the brand checks found, the sample page, and the history of the brands that were replaced. The owner
 * approves or takes the approval back, changes the brand in words (the agent edits it) or asks for a new one (the old one goes to the history);
 * a set of variants to choose from is never shown.
 */
export function BrandView({ projectId, chatId }: DesignModeViewProps) {
  const t = useT()
  const utils = trpc.useUtils()
  const [theme, setTheme] = useState<ThemeId>("light")
  const brandQuery = trpc.design.brand.useQuery({ projectId }, structurePollOptions(STRUCTURE_POLL.get))
  const designQuery = trpc.design.get.useQuery({ projectId }, structurePollOptions(STRUCTURE_POLL.get))
  const { scan } = useDesignScan(projectId)
  const approve = trpc.design.approve.useMutation()
  const unapprove = trpc.design.unapprove.useMutation()
  const pending = approve.isPending || unapprove.isPending
  const refresh = () => { void utils.design.get.invalidate(); void utils.design.brand.invalidate() }

  const data = brandQuery.data
  const snapshot = designQuery.data
  if (!data || !snapshot) {
    return (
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

  // 1. Nothing yet: what will happen, and one button
  if (!brand) {
    return (
      <div className="flex min-h-full min-w-0 flex-col gap-6" data-testid="brand-empty-wrap">
        <div className="flex min-h-[240px] flex-1 flex-col items-center justify-center gap-3 p-6 text-center" data-testid="brand-empty">
          <p className="text-heading font-medium text-foreground">{t("structure.designBrand.empty.title")}</p>
          <p className="max-w-md text-body text-muted-foreground">{t("structure.designBrand.empty.hint")}</p>
          <button type="button" disabled={!chatId} onClick={() => ask(askPrompt(t))} className="flex h-8 items-center gap-1.5 rounded-md bg-foreground/[0.08] px-3 text-body text-foreground hover:bg-foreground/[0.12] disabled:opacity-50" data-testid="brand-ask">
            <Sparkle className="h-3.5 w-3.5" />
            {t("structure.designBrand.empty.ask")}
          </button>
        </div>
        <BrandHistory entries={history} />
      </div>
    )
  }

  // 2. The brand: card, rationale, findings, sample page, history
  const stage = snapshot.stages.brand
  const findings = brandFindings(snapshot.overview.findings).filter((f) => f.severity !== "hint")
  return (
    <div className="flex min-w-0 flex-col gap-5 pb-3" data-testid="brand-view" data-status={stage.status}>
      <div className="flex min-w-0 items-center justify-end">
        <ThemeToggle value={theme} onChange={setTheme} />
      </div>
      <BrandCard
        brand={brand} stage={stage} blocking={snapshot.overview.brand.blocking} pending={pending} canAsk={!!chatId}
        onApprove={() => void doStage(false)} onRevoke={() => void doStage(true)}
        onEdit={(words) => ask(editPrompt(t, words, brand))} onRegenerate={() => ask(regeneratePrompt(t, brand))}
      />
      <RationaleBlock brand={brand} canAsk={!!chatId} onAsk={() => ask(rationalePrompt(t, brand))} />
      <BrandFindings findings={findings} />
      <SamplePage brand={brand} components={data.components} findings={snapshot.overview.findings} scan={scan} theme={theme} />
      <BrandHistory entries={history} />
    </div>
  )
}
