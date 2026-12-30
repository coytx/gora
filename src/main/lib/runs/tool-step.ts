/** One `tool-input-available` event as the short line task views show. */
import { isAcpDynamicToolName, parseAcpProxyInput, unwrapAcpCall } from "../../../shared/acp-tool-unwrap"

/** The newest tool call of a task: its name and a short target (file, command, pattern, address). */
export interface TaskStep {
  tool: string
  label: string | null
  /** ms since the epoch: when the call was recorded. */
  at: number
}

const STEP_LABEL_MAX_CHARS = 120

type StepFields = { file_path?: unknown; path?: unknown; command?: unknown; pattern?: unknown; url?: unknown; query?: unknown; description?: unknown }

export type ToolStepRow = StepFields & { tool: unknown; at: unknown; proxy?: unknown }

/** One line from a tool input: the first of the usual target fields, cut short. */
export function stepLabel(input: StepFields): string | null {
  for (const value of [input.file_path, input.path, input.command, input.pattern, input.url, input.query, input.description]) {
    if (typeof value !== "string") continue
    const line = value.trim().split("\n")[0]?.trim()
    if (line) return line.length > STEP_LABEL_MAX_CHARS ? `${line.slice(0, STEP_LABEL_MAX_CHARS - 1)}…` : line
  }
  return null
}

export function toolStepFromRow(row: ToolStepRow): TaskStep | null {
  if (typeof row.tool !== "string" || !row.tool) return null
  const at = typeof row.at === "number" ? row.at : 0
  let tool = row.tool
  let fields: StepFields = row
  // An ACP agent's call from before it was unwrapped: the tool is the library proxy, the facts are in its input.
  if (isAcpDynamicToolName(tool) && typeof row.proxy === "string") {
    try {
      const proxy = parseAcpProxyInput((JSON.parse(row.proxy) as { input?: unknown }).input)
      if (proxy) {
        const call = unwrapAcpCall(proxy)
        tool = call.tool ?? "Tool"
        fields = call.input
      }
    } catch { /* an unreadable payload stays as the proxy */ }
  }
  return { tool, label: stepLabel(fields), at }
}
