/**
 * Repair of a malformed tool call (`experimental_repairToolCall`). Weak and local models write the call almost
 * right: the name in another case or an old alias (`bash`, `read_file`), the arguments wrapped in a code fence or
 * a think block, JSON encoded twice, a number or a boolean as a string. A fixable call is rewritten and runs; any
 * other keeps the SDK's own error, which the model reads as the tool's result and corrects itself.
 */

const TOOL_ALIASES: Record<string, string> = {
  bash: "Bash", shell: "Bash", run_command: "Bash", execute_command: "Bash", run_shell_command: "Bash", terminal: "Bash",
  read: "Read", read_file: "Read", readfile: "Read", view: "Read", cat: "Read",
  write: "Write", write_file: "Write", writefile: "Write", create_file: "Write",
  edit: "Edit", edit_file: "Edit", str_replace: "Edit", str_replace_editor: "Edit", replace_in_file: "Edit",
  multiedit: "MultiEdit", multi_edit: "MultiEdit",
  glob: "Glob", find_files: "Glob", list_files: "Glob", ls: "Glob",
  grep: "Grep", search: "Grep", search_files: "Grep", ripgrep: "Grep", rg: "Grep",
  todowrite: "TodoWrite", todo_write: "TodoWrite", update_todos: "TodoWrite",
  askuserquestion: "AskUserQuestion", ask_user_question: "AskUserQuestion", ask_user: "AskUserQuestion",
  exitplanmode: "ExitPlanMode", exit_plan_mode: "ExitPlanMode",
}

/** The tool a model meant by `name`, among `available`; null when it names none of them. */
export function resolveToolName(name: string, available: string[]): string | null {
  if (available.includes(name)) return name
  const lower = name.trim().toLowerCase()
  const byCase = available.find((tool) => tool.toLowerCase() === lower)
  if (byCase) return byCase
  const squashed = lower.replace(/[\s_-]+/g, "")
  const bySquash = available.find((tool) => tool.toLowerCase().replace(/[\s_-]+/g, "") === squashed)
  if (bySquash) return bySquash
  const alias = TOOL_ALIASES[lower] ?? TOOL_ALIASES[squashed]
  if (alias && available.includes(alias)) return alias
  // `functions.Bash`, `tools/Bash`, `default_api:Bash`
  const tail = lower.split(/[.:/]/).pop()
  if (tail && tail !== lower) return resolveToolName(tail, available)
  return null
}

/** The JSON object a model wrote as the arguments, whatever it wrapped around it; undefined when there is none. */
export function parseArguments(raw: string): Record<string, unknown> | undefined {
  let text = raw.trim()
  if (!text) return {}
  text = text.replace(/<think>[\s\S]*?<\/think>/g, "").trim()
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text)
  if (fence) text = fence[1]!.trim()
  for (let attempt = 0; attempt < 3; attempt++) {
    let value: unknown
    try { value = JSON.parse(text) } catch {
      // `{...}` somewhere inside prose, or a trailing comma.
      const start = text.indexOf("{")
      const end = text.lastIndexOf("}")
      if (start === -1 || end <= start) return undefined
      const inner = text.slice(start, end + 1).replace(/,\s*([}\]])/g, "$1")
      try { value = JSON.parse(inner) } catch { return undefined }
    }
    if (typeof value === "string") { text = value.trim(); continue }
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined
  }
  return undefined
}

function coerceValue(value: unknown): unknown {
  if (typeof value !== "string") return value
  const text = value.trim()
  if (text === "true") return true
  if (text === "false") return false
  if (text !== "" && /^-?\d+(?:\.\d+)?$/.test(text)) return Number(text)
  if ((text.startsWith("[") && text.endsWith("]")) || (text.startsWith("{") && text.endsWith("}"))) {
    try { return JSON.parse(text) } catch { return value }
  }
  return value
}

type Validate = (input: unknown) => { success: true; data: unknown } | { success: false; keys: string[] }

/** The validator of a tool's input schema (zod's safeParse); null when the schema offers none (a JSON-schema MCP tool). */
export function validatorOf(tool: any): Validate | null {
  const schema = tool?.inputSchema
  if (!schema || typeof schema.safeParse !== "function") return null
  return (input) => {
    const result = schema.safeParse(input)
    if (result.success) return { success: true, data: result.data }
    const keys = [...new Set((result.error?.issues ?? []).map((issue: any) => issue.path?.[0]).filter((key: unknown): key is string => typeof key === "string"))] as string[]
    return { success: false, keys }
  }
}

/** Arguments the tool accepts, made from `args` by coercing the values it complained about; undefined when none work. */
export function repairArguments(args: Record<string, unknown>, validate: Validate): Record<string, unknown> | undefined {
  const first = validate(args)
  if (first.success) return args
  // Only the keys named by the validator, then every string value.
  const named = { ...args }
  for (const key of first.keys) named[key] = coerceValue(args[key])
  if (validate(named).success) return named
  const all = Object.fromEntries(Object.entries(args).map(([key, value]) => [key, coerceValue(value)]))
  return validate(all).success ? all : undefined
}

/** `experimental_repairToolCall` for streamText. */
export function createToolCallRepair(onRepair?: (info: { tool: string; reason: string }) => void) {
  return async ({ toolCall, tools }: { toolCall: { type: "tool-call"; toolCallId: string; toolName: string; input: string; [key: string]: unknown }; tools: Record<string, any> }) => {
    const available = Object.keys(tools)
    const name = resolveToolName(toolCall.toolName, available)
    if (!name) return null
    const args = parseArguments(toolCall.input)
    if (!args) return null
    const validate = validatorOf(tools[name])
    const fixed = validate ? repairArguments(args, validate) : args
    if (!fixed) return null
    const changed = name !== toolCall.toolName || JSON.stringify(fixed) !== toolCall.input
    if (changed) onRepair?.({ tool: name, reason: name !== toolCall.toolName ? "name" : "arguments" })
    return { ...toolCall, toolName: name, input: JSON.stringify(fixed) }
  }
}
