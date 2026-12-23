/**
 * Connected Servers — shared contract (openspec/changes/add-connected-servers/design.md §1, §2.3, §3).
 * Owned by workstream A. B/C/D/E/F code against this file; do not overwrite, request additions.
 * Nothing here ever carries private key material.
 */

export type ServerStatus =
  | "unknown"
  | "reachable"
  | "unreachable"
  | "auth-failed"
  | "host-key-changed"
  | "host-key-unpinned"
  | "secret-unavailable"

export const SERVER_STATUSES: readonly ServerStatus[] = [
  "unknown",
  "reachable",
  "unreachable",
  "auth-failed",
  "host-key-changed",
  "host-key-unpinned",
  "secret-unavailable",
]

export type ServerAuthKind = "key"
export type ServerSecretKind = "ssh-private-key"

/** A registered server as exposed to the owner UI and tools. No secrets, ever. */
export interface ServerRecord {
  id: string
  name: string
  host: string | null
  sshPort: number
  username: string
  authKind: ServerAuthKind
  /** OpenSSH one-liner; safe to display. */
  publicKey: string | null
  /** SHA256:… of publicKey. */
  keyFingerprint: string | null
  /** known_hosts lines (newline-joined); null = not pinned yet. */
  hostKeys: string | null
  /** Parsed `host_key_fingerprints` JSON for the UI. */
  hostKeyFingerprints: string[]
  viaServerId: string | null
  status: ServerStatus
  statusDetail: string | null
  lastCheckedAt: number | null
  createdBy: string
  createdAt: number
  updatedAt: number
  /** True when an "ssh-private-key" secret row exists (never the key itself). */
  hasPrivateKey: boolean
}

export interface ServerCreateInput {
  name: string
  host?: string | null
  sshPort?: number
  username: string
  viaServerId?: string | null
  status?: ServerStatus
  createdBy?: string
}

export type ServerUpdateInput = Partial<Omit<ServerCreateInput, "createdBy" | "status">>

/** Runtime event channel + payload (published via getRuntime().events). */
export const SERVERS_CHANGED_CHANNEL = "servers:changed"
export interface ServersChangedPayload {
  serverId: string | null
  reason: "created" | "updated" | "removed" | "status" | "attached" | "detached" | "secret"
  projectId?: string
}

/** Optional per-exec activity line channel (design §7). */
export const SERVERS_ACTIVITY_CHANNEL = "servers:activity"

// ---------------------------------------------------------------- SSH layer (§2.3)

export interface ExecRequest {
  serverId: string
  command: string
  cwd?: string
  env?: Record<string, string>
  stdin?: string
  /** default 120_000, max 3_600_000 */
  timeoutMs?: number
  /** default 200_000 per stream */
  maxOutputBytes?: number
  signal?: AbortSignal
  onChunk?: (stream: "stdout" | "stderr", chunk: Buffer) => void
}

export interface ExecResult {
  exitCode: number | null
  signal: string | null
  stdout: string
  stderr: string
  stdoutTruncated: boolean
  stderrTruncated: boolean
  timedOut: boolean
  durationMs: number
}

export type ServerTestResult =
  | { ok: true; uname: string; latencyMs: number }
  | { ok: false; status: ServerStatus; detail: string }

export interface FileOps {
  /** maxBytes default 5 MiB */
  readFile(serverId: string, path: string, opts?: { maxBytes?: number; signal?: AbortSignal }): Promise<Buffer>
  writeFile(serverId: string, path: string, data: Buffer, opts?: { mode?: string; append?: boolean; mkdirp?: boolean }): Promise<void>
  upload(serverId: string, localPath: string, remotePath: string, opts?: { recursive?: boolean }): Promise<void>
  download(serverId: string, remotePath: string, localPath: string, opts?: { recursive?: boolean }): Promise<void>
}

export interface SshPool extends FileOps {
  exec(req: ExecRequest): Promise<ExecResult>
  forward(serverId: string, target: { host: string; port: number }): Promise<{ localPort: number; release: () => Promise<void> }>
  test(serverId: string): Promise<ServerTestResult>
  status(serverId: string): ServerStatus
  close(serverId: string): Promise<void>
  closeAll(): Promise<void>
}

/** What the SSH layer needs to reach one server (resolved from ServerRecord; no key material). */
export interface ConnectionTarget {
  serverId: string
  host: string
  sshPort: number
  username: string
  /** Pinned known_hosts lines; null = not pinned yet. */
  hostKeys: string | null
  /** Jump host (ProxyCommand through its ControlMaster). */
  via: ConnectionTarget | null
}

// ---------------------------------------------------------------- Secrets (A)

export type ServerSecretReadResult =
  | { ok: true; value: string }
  | { ok: false; reason: "missing" | "backend-mismatch" | "decrypt-failed" }

export interface ServerSecretsApi {
  put(serverId: string, kind: ServerSecretKind, plaintext: string): void
  /** For the SSH pool only. Never call from a router or tool. */
  get(serverId: string, kind: ServerSecretKind): ServerSecretReadResult
  has(serverId: string, kind: ServerSecretKind): boolean
  delete(serverId: string, kind: ServerSecretKind): void
}

// ---------------------------------------------------------------- Agent tools (C, §3)

export type ServerToolAction = "list" | "exec" | "read_file" | "write_file" | "upload" | "download" | "logs"

/** Row returned by the `server` tool's list action; never contains publicKey/key material. */
export interface AttachedServerSummary {
  id: string
  name: string
  host: string | null
  user: string
  status: ServerStatus
  viaServer: string | null
}

export type ResolveAttachedResult = { server: ServerRecord } | { error: string }
/** Scope queries workstream C builds on (implemented in registry.ts, exposed by getServersService()). */
export interface ServerScopeApi {
  attachedServers(projectId: string): ServerRecord[]
  /** ref = id or name; projectId null => "no project" refusal. */
  resolveAttached(projectId: string | null, ref: string): ResolveAttachedResult
}

/** Tool refusal strings (design §3), verbatim. */
export const SERVER_REFUSALS = {
  noProject: "This chat has no project; server tools are unavailable.",
  noneAttached: "No servers are attached to this project. The owner attaches servers in Settings → Серверы. This says nothing about your own working folder: work there with your own shell and file tools.", // i18n-ignore: tool refusal read by the model; names the Settings section as the UI shows it
  unknown: (ref: string) => `Unknown server "${ref}". Use action=list to see the servers this project may use; the owner gives a project access in Settings → Серверы.`,
  notReachable: (name: string, status: string, detail: string) =>
    `Server "${name}" is ${status}: ${detail}. The owner can test and fix it in Settings → Серверы.`, // i18n-ignore: tool refusal read by the model; names the Settings section as the UI shows it
} as const

// ---------------------------------------------------------------- Backend hooks (A <-> B)

/** B registers this once at startup via registerServersBackend() (index.ts); the router and tools use it. */
export interface ServersBackend {
  pool: SshPool
  /** ssh-keygen -t ed25519; the private half goes to secrets.ts only. */
  generateKeyPair(serverName: string): Promise<{ privateKey: string; publicKey: string; keyFingerprint: string }>
  /** Validates a pasted key (rejects passphrase-protected/malformed); returns the derived public half. */
  validatePrivateKey(privateKey: string): Promise<{ publicKey: string; keyFingerprint: string }>
  /** ssh-keyscan (via the jump server when the record has viaServerId). */
  scanHostKeys(server: ServerRecord): Promise<{ lines: string[]; fingerprints: string[] }>
  /** Write the pinned known_hosts file after a pin. */
  writeKnownHosts(serverId: string, lines: string[]): Promise<void>
}
