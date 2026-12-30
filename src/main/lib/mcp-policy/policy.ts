/**
 * Pure MCP policy resolution: scope (does a run in project X get this server)
 * and auth (shared credentials from the engine's own config, or project X's
 * own credential from Gora's encrypted store). No I/O here; the stores and
 * the engine launchers feed it.
 */
import {
  defaultMcpServerPolicy,
  mcpPolicyKey,
  type McpServerPolicy,
  type McpServerRef,
} from "../../../shared/mcp-policy"

export interface McpProjectOAuth {
  accessToken: string
  refreshToken?: string
  clientId?: string
  expiresAt?: number
}

export interface McpProjectCredential {
  oauth?: McpProjectOAuth
  headers?: Record<string, string>
  env?: Record<string, string>
  updatedAt: number
}

export interface McpPolicyFile {
  version: 1
  servers: Record<string, McpServerPolicy>
}

export interface McpCredentialFile {
  version: 1
  /** policy key → project path → credential */
  servers: Record<string, Record<string, McpProjectCredential>>
}

export const emptyPolicyFile = (): McpPolicyFile => ({ version: 1, servers: {} })
export const emptyCredentialFile = (): McpCredentialFile => ({ version: 1, servers: {} })

export function storedMcpPolicy(file: McpPolicyFile | null | undefined, ref: McpServerRef): McpServerPolicy | undefined {
  return file?.servers[mcpPolicyKey(ref)]
}

export function effectiveMcpPolicy(file: McpPolicyFile | null | undefined, ref: McpServerRef): McpServerPolicy {
  return storedMcpPolicy(file, ref) ?? defaultMcpServerPolicy(ref)
}

/** A run without a project (hub, documents) gets only servers that work everywhere. */
export function isMcpServerInScope(policy: McpServerPolicy, projectPath: string | null): boolean {
  if (policy.scope === "global") return true
  return projectPath !== null && policy.projects.includes(projectPath)
}

export function hasUsableCredential(credential: McpProjectCredential | null | undefined): credential is McpProjectCredential {
  if (!credential) return false
  return Boolean(credential.oauth?.accessToken)
    || Object.keys(credential.headers ?? {}).length > 0
    || Object.keys(credential.env ?? {}).length > 0
}

export type McpAuthResolution =
  | { mode: "shared" }
  | { mode: "per-project"; credential: McpProjectCredential | null }

export function resolveMcpAuth(
  policy: McpServerPolicy,
  credentials: McpCredentialFile | null | undefined,
  ref: McpServerRef,
  projectPath: string | null,
): McpAuthResolution {
  if (policy.auth !== "per-project") return { mode: "shared" }
  const credential = projectPath === null ? undefined : credentials?.servers[mcpPolicyKey(ref)]?.[projectPath]
  return { mode: "per-project", credential: hasUsableCredential(credential) ? credential : null }
}

/** Headers and env a project's credential contributes (OAuth becomes a bearer header). */
export function credentialOverrides(credential: McpProjectCredential): { headers: Record<string, string>; env: Record<string, string> } {
  const headers = { ...(credential.headers ?? {}) }
  if (credential.oauth?.accessToken) headers.Authorization = `Bearer ${credential.oauth.accessToken}`
  return { headers, env: { ...(credential.env ?? {}) } }
}

/**
 * A Claude-style server config (headers/env records) with a project's own
 * credential instead of the shared one: the shared OAuth tokens and bearer
 * header are dropped, the project's headers and env win.
 */
export function applyProjectCredential<T extends Record<string, unknown>>(config: T, credential: McpProjectCredential): T {
  const { headers, env } = credentialOverrides(credential)
  const next: Record<string, unknown> = { ...config }
  delete next._oauth
  const sharedHeaders = { ...((config.headers as Record<string, string> | undefined) ?? {}) }
  delete sharedHeaders.Authorization
  const mergedHeaders = { ...sharedHeaders, ...headers }
  if (Object.keys(mergedHeaders).length > 0) next.headers = mergedHeaders
  else delete next.headers
  if (Object.keys(env).length > 0) next.env = { ...((config.env as Record<string, string> | undefined) ?? {}), ...env }
  return next as T
}

export type McpSkipReason = "off" | "scope" | "no-credential"

/** Decide one server for a run in `projectPath`: skip it, or the config to launch it with. */
export function decideMcpServer<T extends Record<string, unknown>>(params: {
  ref: McpServerRef
  config: T
  projectPath: string | null
  policies: McpPolicyFile | null | undefined
  credentials: McpCredentialFile | null | undefined
}): { include: true; config: T; credential: McpProjectCredential | null } | { include: false; reason: McpSkipReason } {
  // The switch in Расширения → MCP-серверы writes `disabled` into the server's own config.
  if (params.config.disabled === true) return { include: false, reason: "off" }
  const policy = effectiveMcpPolicy(params.policies, params.ref)
  if (!isMcpServerInScope(policy, params.projectPath)) return { include: false, reason: "scope" }
  const auth = resolveMcpAuth(policy, params.credentials, params.ref, params.projectPath)
  if (auth.mode === "shared") return { include: true, config: params.config, credential: null }
  if (!auth.credential) return { include: false, reason: "no-credential" }
  return { include: true, config: applyProjectCredential(params.config, auth.credential), credential: auth.credential }
}

/**
 * Normalize a policy coming from the UI (dedupe, drop empties). The project
 * list is kept under "global" too, so switching back restores the checklist.
 */
export function normalizeMcpPolicy(policy: McpServerPolicy): McpServerPolicy {
  const projects = [...new Set(policy.projects.map((path) => path.trim()).filter(Boolean))].sort()
  return { scope: policy.scope, projects, auth: policy.auth }
}
