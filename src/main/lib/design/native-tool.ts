/** The `design` tool behind the switch `design`: the same answer from `design.tool` of gora-core. */
import { isEnabledFor, resolveChatInfo, type ProjectToolContextLike } from "../structure/tool-run"
import { callDesign, designCtx, DesignUnknownOutcome, designSwitch, inDesignTurn, withoutRunTimes } from "./native"
import type { DesignRole } from "./tool-definitions"

type Answer = Record<string, unknown>

const FILE_WRITES = new Set(["set_brand", "set_component", "set_screen", "set_journey", "bind", "remove"])
export async function switchedDesignTool(raw: unknown, context: ProjectToolContextLike, role: DesignRole, short: boolean, typescript: () => Promise<Answer>): Promise<Answer> {
  const args = (raw ?? {}) as { action?: unknown; adopt?: unknown; create?: unknown }
  const action = String(args.action)
  const reads = action === "get" || action === "check" || action === "impact" || (action === "plan_build" && args.create !== true)
  const files = FILE_WRITES.has(action) || (action === "extract" && args.adopt === true)
  try {
    return await designSwitch<Answer>({
      method: "tool", write: !reads, comparable: withoutRunTimes,
      native: (dry) => {
        const info = resolveChatInfo(context.chatId)
        const ctx = { ...designCtx(info, info ? isEnabledFor(info.projectId) : false), dry }
        const call = () => callDesign<Answer>("tool", ctx, { args: raw ?? {}, chatId: context.chatId, role, short })
        return info && files && !dry ? inDesignTurn(info.root, call) : call()
      },
      typescript,
    })
  } catch (error) {
    // the tool never throws
    if (error instanceof DesignUnknownOutcome) return { ok: false, error: error.message }
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}
