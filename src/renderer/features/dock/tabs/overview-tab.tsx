"use client"

import { useAtom } from "jotai"
import { memo, useEffect, useMemo, useRef } from "react"
import { ArrowUpRight } from "../../../icons/gora"
import { CheckIcon, IconArrowRight } from "../../../components/ui/icons"
import { Button } from "../../../components/ui/button"
import { IconAction } from "../../../components/ui/icon-action"
import { Kbd } from "../../../components/ui/kbd"
import { trpc } from "../../../lib/trpc"
import { useT } from "../../../lib/i18n"
import { cn } from "../../../lib/utils"
import type { AgentMode } from "../../agents/atoms"
import { planContentCacheAtomFamily } from "../../details-sidebar/atoms"
import { SessionPanel } from "../../session-panel/session-panel"
import { PlansWidget } from "../../details-sidebar/sections/plans-widget"
import { useDock } from "../use-dock"
import { CollapsibleSection } from "./collapsible-section"
import { summarizePlan } from "./overview-model"
import { stepLabel, stepShortLabel, summarizeSteps, useSteps, type StepItem } from "./steps"
import { useFocusOnRequest } from "./use-focus-on-request"

export interface OverviewTabProps {
  /** Workspace chat id */
  chatId: string
  /** Active sub-chat: its steps and its plan */
  activeSubChatId: string | null
  planPath: string | null
  planRefetchTrigger?: number
  mode: AgentMode
  /** «Собрать по плану», offered in plan mode */
  onBuildPlan?: () => void
  /** Open the MCP settings */
  onOpenMcpSettings?: () => void
}

/**
 * «Сессия»: the session panel on top (Среда, Контекст, Коннекторы), then what changes right now (Шаги, a short План, Запуски плана).
 * The MCP line of the old «Сведения» is the panel's Коннекторы. The git section of the old Details moved to «Изменения», the terminal to the bottom dock.
 */
export const OverviewTab = memo(function OverviewTab({
  chatId,
  activeSubChatId,
  planPath,
  planRefetchTrigger,
  mode,
  onBuildPlan,
  onOpenMcpSettings,
}: OverviewTabProps) {
  const t = useT()
  const rootRef = useRef<HTMLDivElement>(null)
  useFocusOnRequest("details", rootRef, { chatId })
  return (
    <div ref={rootRef} tabIndex={-1} className="h-full overflow-y-auto outline-none">
      <SessionPanel chatId={chatId} subChatId={activeSubChatId} onOpenMcpSettings={onOpenMcpSettings} />
      <StepsSection subChatId={activeSubChatId} />
      {planPath && (
        <PlanSummarySection
          chatId={chatId}
          subChatId={activeSubChatId || chatId}
          planPath={planPath}
          refetchTrigger={planRefetchTrigger}
          mode={mode}
          onBuildPlan={onBuildPlan}
        />
      )}
      <CollapsibleSection id="plan-runs" title={t("macDock.overview.planRuns")} defaultOpen={false}>
        <PlansWidget chatId={chatId} />
      </CollapsibleSection>
    </div>
  )
})

// ============================================================================
// Шаги
// ============================================================================

function StepIcon({ status }: { status: StepItem["status"] }) {
  if (status === "completed") {
    return (
      <span className="flex size-4 shrink-0 items-center justify-center rounded-full border border-hairline bg-muted">
        <CheckIcon className="size-2 text-muted-foreground" />
      </span>
    )
  }
  if (status === "in_progress") {
    return (
      <span className="flex size-4 shrink-0 items-center justify-center rounded-full bg-foreground">
        <IconArrowRight className="size-2 text-background" />
      </span>
    )
  }
  return <span className="size-4 shrink-0 rounded-full border border-hairline-strong" />
}

export const StepsSection = memo(function StepsSection({ subChatId }: { subChatId: string | null }) {
  const t = useT()
  const steps = useSteps(subChatId)
  const summary = summarizeSteps(steps)
  if (summary.total === 0) return null

  return (
    <CollapsibleSection
      id="steps"
      title={t("macDock.steps.title")}
      meta={`${summary.completed}/${summary.total}`}
      whenCollapsed={
        <div className="truncate text-caption text-muted-foreground">
          {summary.allDone ? t("macDock.steps.allDoneShort") : summary.current ? stepShortLabel(summary.current) : null}
        </div>
      }
    >
      <ul className="-mx-3">
        {steps.map((step, index) => (
          <li key={index} className="flex h-7 items-center gap-2 px-3">
            <StepIcon status={step.status} />
            <span
              className={cn(
                "truncate text-caption",
                step.status === "completed" && "text-muted-foreground line-through",
                step.status === "pending" && "text-muted-foreground",
                step.status === "in_progress" && "text-foreground",
              )}
            >
              {stepLabel(step)}
            </span>
          </li>
        ))}
      </ul>
    </CollapsibleSection>
  )
})

// ============================================================================
// План (кратко)
// ============================================================================

const PlanSummarySection = memo(function PlanSummarySection({
  chatId,
  subChatId,
  planPath,
  refetchTrigger,
  mode,
  onBuildPlan,
}: {
  chatId: string
  subChatId: string
  planPath: string
  refetchTrigger?: number
  mode: AgentMode
  onBuildPlan?: () => void
}) {
  const t = useT()
  const { openPanel } = useDock({ chatId })
  const [cache, setCache] = useAtom(useMemo(() => planContentCacheAtomFamily(subChatId), [subChatId]))
  const { data, refetch } = trpc.files.readFile.useQuery({ filePath: planPath }, { enabled: !!planPath })

  useEffect(() => {
    if (data) setCache({ content: data, planPath, isReady: true })
  }, [data, planPath, setCache])
  useEffect(() => {
    if (refetchTrigger) refetch()
  }, [refetchTrigger, refetch])

  const content = data ?? (cache?.isReady && cache.planPath === planPath ? cache.content : null)
  const summary = useMemo(() => summarizePlan(content), [content, t])

  return (
    <CollapsibleSection
      id="plan"
      title={t("macDock.overview.plan")}
      meta={summary.sections > 0 ? t("macDock.overview.sections", { count: summary.sections }) : undefined}
    >
      {content === null ? (
        <div className="flex h-7 items-center text-meta text-muted-foreground">{t("macDock.overview.loadingPlan")}</div>
      ) : (
        <>
          <div className="truncate text-caption text-foreground">{summary.title}</div>
          {summary.excerpt && <p className="mt-1 line-clamp-3 text-meta text-muted-foreground">{summary.excerpt}</p>}
        </>
      )}
      <div className="mt-2 flex items-center gap-2">
        <IconAction label={t("macDock.overview.openPlan")} size="sm" onClick={() => openPanel("plan", { reveal: { kind: "plan", planPath } })}>
          <ArrowUpRight />
        </IconAction>
        {mode === "plan" && onBuildPlan && (
          <Button size="sm" className="h-6 px-2 text-meta font-medium" onClick={onBuildPlan}>
            {t("macDock.overview.buildFromPlan")}
            <Kbd className="ml-1 text-primary-foreground/70">⌘↵</Kbd>
          </Button>
        )}
      </div>
    </CollapsibleSection>
  )
})
