/**
 * Claude Agent SDK hooks (SDK 0.2.45):
 *  - PreToolUse denies the naive secret reads of built-in tools (guard.ts). A hook cannot REWRITE a built-in
 *    tool's output, so what a built-in tool already printed is not recoverable: denial is the only lever.
 *  - PostToolUse redacts the output of MCP tools (updatedMCPToolOutput works for mcp__* tools only).
 */
import { dirname, join, resolve } from "node:path"
import { eq } from "drizzle-orm"
import { getRuntime } from "../../runtime"
import { getDatabase, subChats } from "../db"
import { projectIdForChat } from "../servers/scope"
import { artifactsRoot, projectArtifactsPath } from "../project-workspace/artifacts"
import { guardScopeForChat, hasPrivateProjects } from "../project-visibility"
import { denyReason, type GuardContext } from "./guard"
import { getRedactorForChat } from "./redactor"
import { recordUsage, visibleSecrets } from "./store"

export interface SecretHookContext {
  chatId: string
  cwd: string
  /** The sub-chat whose isolated Claude config dir this session runs in (own memory and tool results stay open). */
  subChatId?: string
}

const ALLOWED_SUBDIRS = ["assets", "file-thumbnails", "models"]

/**
 * The chat's own folders inside the session directory: what the owner pasted into it and the conversation handed
 * over to a new session (<claudeSessions>/<subChatId>/pasted: files.writePastedText, engines/handoff.ts). The
 * agent is pointed at these files, so it must be able to read them; other chats' folders stay closed.
 */
function ownPastedDirs(chatId: string, claudeSessions: string): string[] {
  if (!claudeSessions) return []
  try {
    return getDatabase().select({ id: subChats.id }).from(subChats).where(eq(subChats.chatId, chatId)).all()
      .map(row => row.id)
      .filter(id => /^[A-Za-z0-9_-]{1,128}$/.test(id))
      .map(id => join(claudeSessions, id, "pasted"))
  } catch {
    return []
  }
}

function safeArtifactsRoot(): string {
  try { return artifactsRoot() } catch { return "" }
}

/** The calling chat's own project evidence folder, resolved server-side from the chat (never from tool input). */
function ownArtifactsDirs(chatId: string): string[] {
  try {
    const projectId = projectIdForChat(chatId)
    return projectId ? [projectArtifactsPath(projectId)] : []
  } catch {
    return []
  }
}

/**
 * Where all projects of a server live: nothing may search it as a whole (wide-search.ts). The same folder as `filesRootPath()`. On the
 * owner's own computer there is no such storage.
 */
function storageRoots(): string[] {
  const { host } = getRuntime()
  if (host.kind !== "node-server") return []
  const files = resolve(process.env.GORA_FILES_ROOT ?? join(dirname(host.paths.profileRoot), "files"))
  return [join(files, "workspaces"), files, host.paths.profileRoot]
}

export function guardContextFor(chatId: string, cwd: string, subChatId?: string): GuardContext {
  const paths = getRuntime().host.paths
  let names: string[] = []
  try { names = visibleSecrets(projectIdForChat(chatId)).map(s => s.name) } catch { /* no vault: no names */ }
  // Private projects: a normal agent may not touch their folders, a private project's agent only its own and
  // the granted ones. A scope that cannot be computed refuses every call.
  let scope: GuardContext["scope"] = null
  let scopeFailed = false
  try { scope = guardScopeForChat(chatId) } catch {
    // Fail closed only when a private project exists (or that cannot be told); with none there is nothing to protect.
    try { scopeFailed = hasPrivateProjects() } catch { scopeFailed = true }
  }
  return {
    scope,
    scopeFailed,
    cwd,
    wideRoots: storageRoots(),
    protectedDirs: [paths.data, paths.claudeSessions, paths.logs, safeArtifactsRoot()].filter(Boolean),
    allowedSubdirs: ALLOWED_SUBDIRS,
    ownDirs: ownPastedDirs(chatId, paths.claudeSessions),
    ownWritableDirs: ownArtifactsDirs(chatId),
    ownSessionDir: subChatId && paths.claudeSessions && /^[A-Za-z0-9_-]{1,128}$/.test(subChatId) ? join(paths.claudeSessions, subChatId) : undefined,
    secretNames: names,
    home: process.env.HOME,
  }
}

/** Secrets whose name a denied call mentions get a `denied` usage row. */
export function logDeniedToolCall(chatId: string, toolName: string, input: unknown): void {
  try {
    const text = JSON.stringify(input) ?? ""
    for (const s of visibleSecrets(projectIdForChat(chatId))) {
      if (text.includes(s.name)) recordUsage(s.id, "denied", { chatId, tool: toolName })
    }
  } catch { /* best effort */ }
  console.warn(`[secrets] denied ${toolName} in chat ${chatId.slice(0, 8)}`)
}

export function createSecretHooks(ctx: SecretHookContext): Record<string, { matcher?: string; hooks: ((input: any, toolUseID: string | undefined, options: { signal: AbortSignal }) => Promise<Record<string, unknown>>)[] }[]> {
  return {
    PreToolUse: [{
      hooks: [async (input) => {
        try {
          if (input.hook_event_name !== "PreToolUse") return {}
          const why = denyReason(String(input.tool_name), input.tool_input, guardContextFor(ctx.chatId, input.cwd || ctx.cwd, ctx.subChatId))
          if (!why) return {}
          logDeniedToolCall(ctx.chatId, String(input.tool_name), input.tool_input)
          return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: why } }
        } catch (error) {
          console.warn("[secrets] guard error, using the plain path and command checks:", error instanceof Error ? error.message : error)
          // The full context failed (database, scope): the plain checks still decide, so a harmless call is not refused for it.
          // A private project cannot be told here, so with one present (or unknown) the call stays refused.
          try {
            let privateAround = true
            try { privateAround = hasPrivateProjects() } catch { /* unknown: refuse */ }
            if (!privateAround) {
              const paths = getRuntime().host.paths
              const plain: GuardContext = {
                scope: null, scopeFailed: false, cwd: input.cwd || ctx.cwd,
                protectedDirs: [paths.data, paths.claudeSessions, paths.logs, safeArtifactsRoot()].filter(Boolean),
                allowedSubdirs: ALLOWED_SUBDIRS, secretNames: [], home: process.env.HOME,
              }
              const why = denyReason(String(input.tool_name), input.tool_input, plain)
              if (!why) return {}
              return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: why } }
            }
          } catch { /* fall through to the refusal */ }
          // Fail closed: a guard that cannot decide must not wave a call through.
          return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "Gora blocks this call: the secrets guard could not check it." } }
        }
      }],
    }],
    PostToolUse: [{
      matcher: "mcp__.*",
      hooks: [async (input) => {
        try {
          if (input.hook_event_name !== "PostToolUse" || !String(input.tool_name).startsWith("mcp__")) return {}
          const redactor = getRedactorForChat(ctx.chatId)
          if (redactor.size === 0) return {}
          const before = JSON.stringify(input.tool_response)
          const redacted = redactor.redactDeep(input.tool_response)
          if (JSON.stringify(redacted) === before) return {}
          return { hookSpecificOutput: { hookEventName: "PostToolUse", updatedMCPToolOutput: redacted } }
        } catch {
          return {}
        }
      }],
    }],
  }
}
