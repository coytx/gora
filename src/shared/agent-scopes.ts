/**
 * Scopes of agent tokens (the `gora` CLI, `packages/gora-cli`).
 *
 * An agent token is a server-issued, revocable bearer credential for
 * automation (other agent sessions driving the server). Unlike a device token
 * it never reaches the full procedure surface: every call is checked against
 * this allowlist by `requireIdentity` (`src/main/lib/trpc/index.ts`), so the
 * same rule covers HTTP batches and WebSocket subscriptions. Paths not listed
 * under any granted scope are FORBIDDEN, as are the authenticated non-tRPC
 * paths (assets, uploads, transfer, executor, finder).
 *
 * Keep this map narrow: adding a path here grants it to every token that
 * holds the scope.
 */
export const AGENT_SCOPES = {
  /** Start turns: a sub-chat run, or a message to a project task. */
  "runs:start": ["runs.start", "runs.queue", "projectOrchestrator.sendToTask"],
  /** Cancel runs and project tasks. */
  "runs:cancel": ["runs.cancel", "projectOrchestrator.cancelTask"],
  /** Read run state and stream run events (final text included). */
  "runs:read": ["runs.get", "runs.attach", "runs.listActive", "runs.latestForSubChat", "runs.queuedStatus"],
  /** Read projects and project tasks. */
  "tasks:read": [
    "projectOrchestrator.overview",
    "projectOrchestrator.tasks",
    "projectOrchestrator.taskForChat",
    "projectOrchestrator.headlessRuns",
  ],
  /** Read chats and sub-chat transcripts (needed to address a run by chat id). */
  "chats:read": ["chats.get", "chats.getSubChat"],
  /** Deploy drain: tasks save their work and stop, new turns are held (deploy/server/deploy.sh). */
  "runtime:drain": ["projectOrchestrator.drainStart", "projectOrchestrator.drainEnd", "projectOrchestrator.drainStatus"],
  /** Model catalogues, to validate `--model` before starting a run. */
  "models:read": ["codex.models"],
  /** A model API key (`src/server/model-api-http.ts`): `/v1/chat/completions` only, so no procedure at all. */
  "models:use": [],
} as const satisfies Record<string, readonly string[]>

export type AgentScope = keyof typeof AGENT_SCOPES

export const AGENT_SCOPE_NAMES = Object.keys(AGENT_SCOPES) as AgentScope[]

/** Scopes a token gets when its creator names none: read + start, no cancel. */
export const DEFAULT_AGENT_SCOPES: readonly AgentScope[] = [
  "runs:start",
  "runs:read",
  "tasks:read",
  "chats:read",
  "models:read",
]

/** Procedures every agent token may call regardless of scopes. */
export const AGENT_ALWAYS_ALLOWED: readonly string[] = ["runtime.whoami"]

export function isAgentScope(value: string): value is AgentScope {
  return Object.prototype.hasOwnProperty.call(AGENT_SCOPES, value)
}

/**
 * Scope of a locked-assistant token (`src/server/locked-assistant-tokens.ts`):
 * a phone's lock-screen credential. Deliberately NOT in `AGENT_SCOPES`, so an
 * ordinary agent token can never be created with it. On top of this list the
 * procedures themselves confine the token to its one sub-chat and to locked
 * turns (`assertLockedAssistantSubChat` in `src/main/lib/trpc/locked-assistant.ts`).
 */
export const LOCKED_ASSISTANT_SCOPE = "assistant:locked"
export const LOCKED_ASSISTANT_PROCEDURES: readonly string[] = [
  "runs.start",
  "runs.attach",
  "runs.get",
  "runs.cancel",
  "runs.latestForSubChat",
  "deviceActions.report",
  "chats.getSubChat",
]

/** True when a token holding `scopes` may call procedure `path`. */
export function isProcedureAllowedForScopes(path: string, scopes: readonly string[]): boolean {
  if (AGENT_ALWAYS_ALLOWED.includes(path)) return true
  if (scopes.includes(LOCKED_ASSISTANT_SCOPE)) return LOCKED_ASSISTANT_PROCEDURES.includes(path)
  for (const scope of scopes) {
    if (!isAgentScope(scope)) continue
    if ((AGENT_SCOPES[scope] as readonly string[]).includes(path)) return true
  }
  return false
}

/** Discovery file the desktop writes next to its data (`<userData>/data`). */
export const SERVER_ENDPOINT_FILE = "server-endpoint.json"

/** Contents of `server-endpoint.json` (version 1). No secrets. */
export interface ServerEndpointDocument {
  version: 1
  /** "up" while the desktop's tunnel/client reaches the server. */
  status: "up" | "down"
  /** Loopback base URL, e.g. `http://127.0.0.1:58566`; null when never up. */
  baseUrl: string | null
  port: number | null
  serverId: string
  profileId: string
  protocolVersion: number
  sshHost: string | null
  /** PID of the desktop process that owns the tunnel. */
  desktopPid: number
  updatedAt: string
}
