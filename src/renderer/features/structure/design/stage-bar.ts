import type { DesignOverview } from "../../../../shared/design-findings"

export type StageId = "brand" | "screens" | "layout"
export type StageState = "done" | "review" | "changed" | "todo" | "progress"
export interface StageStatus { status: "approved" | "proposed"; changedSinceApproval: boolean; files: number }
export interface StageStep { id: StageId; state: StageState; progress?: { built: number; total: number } }

function approvalState(stage: StageStatus | undefined): StageState {
  if (!stage) return "todo"
  if (stage.changedSinceApproval) return "changed"
  if (stage.status === "approved") return "done"
  return stage.files > 0 ? "review" : "todo"
}

/** The three steps of the interface layer (Бренд → Экраны → Вёрстка) and where each stands (the last counts accepted screens of all); pure, so it is testable without React. */
export function stageBarModel(stages: Record<"brand" | "ux", StageStatus>, overview: DesignOverview, pipeline?: { accepted: number; total: number }): StageStep[] {
  // the layout pipeline counts a screen done when the owner accepted it; without the pipeline's answer, when its code exists
  const total = pipeline ? pipeline.total : overview.screens.length
  const built = pipeline ? pipeline.accepted : overview.screens.filter((s) => s.built).length
  const layout: StageStep = total === 0
    ? { id: "layout", state: "todo" }
    : { id: "layout", state: built === total ? "done" : "progress", progress: { built, total } }
  return [{ id: "brand", state: approvalState(stages.brand) }, { id: "screens", state: approvalState(stages.ux) }, layout]
}
