/**
 * The guard of an API agent's tools. Gora runs the loop of an OpenAI-compatible model and executes every tool
 * itself, so this is the one place every tool call passes before it runs (the Claude engine gets the same rules
 * from `canUseTool` and the SDK hooks, the ACP engines from the permission request):
 *
 *   plan-mode rules (permissions/policy.ts)  ->  secrets and private-project guard (secrets/guard.ts denyReason)
 *   ->  dev-server cap for Bash  ->  the tool  ->  redaction of the result (vault values never reach the model)
 *
 * A refusal is thrown as the tool's error, so the model reads the reason like Claude does and the chat shows the
 * row as failed. `guardTools` marks what it wrapped; `assertAllGuarded` is the contract the loop checks before it
 * starts: no tool with an `execute` reaches the model unguarded.
 */
import { realpathSync } from "node:fs"
import path from "node:path"
import { devServerCapRefusal } from "../agent-processes/tools"
import { isPrivateSession } from "../engines/acp/codex-docker-mode"
import { CODE_TOOL_NAME, withCodeTool } from "../code-mode"
import { planModeDenial } from "../permissions/policy"
import { denyReason, protectedPathReason } from "../secrets/guard"
import { guardContextFor, logDeniedToolCall } from "../secrets/hooks"
import { getRedactorForChat } from "../secrets/redactor"

export const GUARDED = Symbol.for("gora.agentKit.guarded")

export type ToolDecision = (toolName: string, input: unknown) => string | null | Promise<string | null>

export interface GuardOptions {
  mode: "plan" | "agent" | undefined
  chatId: string
  /** The sub-chat the dev-server cap counts for. */
  subChatId: string
  cwd: string
  /** Replaces the default decision (tests, the contract test). */
  decide?: ToolDecision
  /** Replaces the default redaction of a tool's result (the chat's vault values). */
  redact?: <T>(value: T) => T
  onDenied?: (toolName: string, reason: string) => void
}

const FAIL_CLOSED = "Gora blocks this call: the secrets guard could not check it."

const PLAN_FILE_TOOLS = new Set(["Write", "Edit", "MultiEdit"])

/**
 * Plan mode writes one thing: the plan, a Markdown file with "plan" in its name (the plan card keys on that). The
 * real target counts, not the name given: a link `plan.md -> src/index.ts` must not open the code to a write.
 */
export function planFileDenial(cwd: string, args: Record<string, unknown>): string | null {
  const filePath = typeof args.file_path === "string" ? args.file_path : ""
  const absolute = path.resolve(cwd, filePath)
  let target = absolute
  try { target = realpathSync(absolute) } catch { /* not there yet: the name itself */ }
  const isPlanName = (file: string) => /\.md$/i.test(file) && path.basename(file).toLowerCase().includes("plan")
  if (!isPlanName(absolute)) return 'In plan mode write the plan to a Markdown file with "plan" in its name (for example plan.md). Other files cannot be changed.'
  if (target !== absolute && !/\.md$/i.test(target)) return 'Only ".md" files can be modified in plan mode.'
  return null
}

/**
 * Grep's read rule: a search walks files nobody named, so each one passes the same path rule as Read (.env files,
 * key material, private-project folders, Gora's data). Evaluated once per search; an error refuses every file.
 */
export function readFilterFor(options: Pick<GuardOptions, "chatId" | "cwd">): () => (file: string) => boolean {
  return () => {
    let context: ReturnType<typeof guardContextFor>
    try { context = guardContextFor(options.chatId, options.cwd) } catch { return () => false }
    return (file) => {
      try { return protectedPathReason(file, context, "read") === null } catch { return false }
    }
  }
}

/** The decision of the guard for one call: the reason it may not run, or null. */
export function decideToolCall(options: Pick<GuardOptions, "mode" | "chatId" | "subChatId" | "cwd">, toolName: string, input: unknown): string | null {
  const args = (input && typeof input === "object" ? input : {}) as Record<string, unknown>
  if (options.mode === "plan") {
    const plan = planModeDenial(toolName, args, { exitPlanModeIsOurs: true })
    if (plan) return plan
    if (PLAN_FILE_TOOLS.has(toolName)) {
      const own = planFileDenial(options.cwd, args)
      if (own) return own
    }
  }
  // A private project's files must not leave through a URL: no network tool in a private session, in any mode.
  if (toolName === "WebFetch" || toolName === "WebSearch") {
    try { if (isPrivateSession(options.cwd, options.chatId)) return "Gora blocks this call: a private project has no network access." } catch { return FAIL_CLOSED }
  }
  // A snippet has the rights of the shell and could fetch a URL itself, so it gets the shell's rules, and a private project has none.
  const snippet = toolName === CODE_TOOL_NAME
  if (snippet) {
    try { if (isPrivateSession(options.cwd, options.chatId)) return "Gora blocks this call: a private project has no code mode. Call the tools directly." } catch { return FAIL_CLOSED }
  }
  try {
    const why = snippet
      ? denyReason("Bash", { command: String(args.code ?? "") }, guardContextFor(options.chatId, options.cwd))
      : denyReason(toolName, input, guardContextFor(options.chatId, options.cwd))
    if (why) {
      logDeniedToolCall(options.chatId, toolName, input)
      return why
    }
  } catch (error) {
    console.warn("[agent-kit] guard error:", error instanceof Error ? error.message : error)
    return FAIL_CLOSED
  }
  if (toolName === "Bash") {
    const cap = devServerCapRefusal(options.subChatId, args.command)
    if (cap) return cap
  }
  return null
}

function redactError(error: unknown, redact: <T>(value: T) => T): unknown {
  if (!(error instanceof Error)) return error
  const message = redact(error.message)
  if (message === error.message) return error
  const next = new Error(message)
  next.name = error.name
  return next
}

/** Wrap every executable tool of `tools` in place. */
export function guardTools(tools: Record<string, any>, options: GuardOptions): void {
  const decide: ToolDecision = options.decide ?? ((name, input) => decideToolCall(options, name, input))
  const redact: <T>(value: T) => T = options.redact ?? (<T,>(value: T): T => {
    try {
      const redactor = getRedactorForChat(options.chatId)
      return redactor.size === 0 ? value : redactor.redactDeep(value)
    } catch { return value }
  })
  for (const [name, definition] of Object.entries(tools)) {
    const execute = definition?.execute
    if (typeof execute !== "function") continue
    definition.execute = async (input: unknown, toolOptions: unknown) => {
      let reason: string | null
      try { reason = await decide(name, input) } catch { reason = FAIL_CLOSED }
      if (reason) {
        options.onDenied?.(name, reason)
        throw new Error(reason)
      }
      let result: unknown
      try { result = await execute(input, toolOptions) } catch (error) { throw redactError(error, redact) }
      return redact(result)
    }
    definition[GUARDED] = true
  }
}

/**
 * Code Mode for an API agent. It is added after the other tools are wrapped (a snippet calls them through their guards and hooks),
 * so it is guarded here on its own. A private project does not get it at all.
 */
export function addGuardedCodeTool(tools: Record<string, any>, options: GuardOptions, signal?: AbortSignal): void {
  let isPrivate = true
  try { isPrivate = isPrivateSession(options.cwd, options.chatId) } catch { /* cannot be told: as private */ }
  if (isPrivate) return
  withCodeTool(tools, { cwd: options.cwd || null, signal })
  if (tools[CODE_TOOL_NAME]) guardTools({ [CODE_TOOL_NAME]: tools[CODE_TOOL_NAME] }, options)
}

/** The names of the tools that can run and are not guarded. */
export function unguardedTools(tools: Record<string, any>): string[] {
  return Object.entries(tools).filter(([, definition]) => typeof definition?.execute === "function" && definition[GUARDED] !== true).map(([name]) => name)
}

/** The contract: no tool is executed without passing the guard. Throws when one could. */
export function assertAllGuarded(tools: Record<string, any>): void {
  const bad = unguardedTools(tools)
  if (bad.length) throw new Error(`Tools without the guard: ${bad.join(", ")}`)
}
