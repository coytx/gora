/**
 * The one line the project's main agent is told about the design: «дизайн: бренд утверждён, UX-схема утверждена, 14 экранов, 3 не построены,
 * 2 ждут приёмки, 5 нарушений». Empty when the project does not use the Схема tab or has no design files yet. Never throws: a failure here must not break a turn.
 */
import { pipelineContextLine } from "../../../shared/design-pipeline"
import { flattenFindings } from "../../../shared/design-findings"
import type { KvSqlite } from "../db/kv"
import { isStructureEnabled } from "../structure/kv-store"
import { stageStates } from "./approval"
import { runDesignChecks } from "./checks"
import { callDesign, designCtx, designSwitch } from "./native"
import { computePipeline } from "./pipeline/status"
import { loadApprovals } from "./profile-store"
import { readDesignModel, type LoadedDesign } from "./store"

/** The line for an already loaded design; "" when there are no design files. Violations are the blocking and warning findings. */
export function designContextFor(loaded: LoadedDesign, projectId: string, sqlite?: KvSqlite): string {
  if (!loaded.exists || loaded.files.length === 0) return ""
  const stages = stageStates(loaded, loadApprovals(projectId, sqlite))
  const stage = (s: "brand" | "ux") => (stages[s].files === 0 ? "none" : stages[s].status)
  const reports = runDesignChecks(loaded)
  const violations = flattenFindings(reports).filter((f) => f.severity !== "hint").length
  // «не построены»: planned and in progress; «ждут приёмки»: built, not yet accepted by the owner
  const { unbuilt, awaiting } = computePipeline({ loaded, projectId, now: Date.now(), reports, sqlite }).counts
  return pipelineContextLine({ brand: stage("brand"), ux: stage("ux"), screens: loaded.screens.length, unbuilt, awaiting, violations })
}

export async function designContextSection(projectId: string, root: string, sqlite?: KvSqlite): Promise<string> {
  try {
    if (!isStructureEnabled(projectId, sqlite)) return ""
    const typescript = async () => {
      const line = designContextFor(await readDesignModel(root), projectId, sqlite)
      return line ? `# Design\n${line}` : "" // i18n-ignore: instructions for the model
    }
    if (sqlite) return await typescript()
    return await designSwitch<string>({
      method: "context", write: false, typescript,
      native: (dry) => callDesign<string>("context", { ...designCtx({ projectId, root, projectPath: root }, true), dry }),
    })
  } catch {
    return ""
  }
}
