/**
 * Gora headless server entry (Node only; server-runtime slice S6, plan §3.2).
 *
 *   node server-dist/server.cjs --profile /srv/gora/profile --listen 127.0.0.1:4820
 *
 * Startup: install the Node runtime for the profile → open and migrate the
 * database → acquire the single-instance lease (another live owner → exit 3)
 * → start the shared domain runtime → listen on loopback.
 *
 * Transport (S7, src/server/http.ts): `/health` is the only unauthenticated
 * endpoint; `POST /bootstrap` turns the one-time code written to
 * `${profile}/bootstrap-code` into a device token; `/trpc/*` and the
 * `/trpc-ws` WebSocket require that token and run only the procedures the
 * server publishes (src/server/router.ts).
 *
 * Agent tokens: `node server.cjs agent-token create|list|revoke` manages the
 * scoped tokens of the `gora` CLI (src/server/agent-token-cli.ts).
 *
 * Shutdown: SIGTERM/SIGINT, a `Lifecycle.requestShutdown`, or losing the
 * lease stops accepting connections, runs the domain teardown with the same
 * ordering as the desktop, releases the lease and closes the database.
 */
import { markServerStopping } from "../main/lib/project-orchestrator/drain"
import { randomUUID, sign, createPublicKey } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import type { Server } from "node:http"
import { join } from "node:path"
import {
  openProfileDatabase,
  startDomainRuntime,
  stopDomainRuntime,
} from "../main/bootstrap/domain-runtime"
import { getAssetStore } from "../main/lib/assets/service"
import { closeDatabase, getSqlite } from "../main/lib/db"
import { startCheckpointer } from "../main/lib/db/checkpointer"
import { kv } from "../main/lib/db/kv"
import { recoverRunsOnStartup } from "../main/lib/runs/recovery"
import { installNativeRunEvents } from "../main/lib/runs/event-log-native"
import { startNativeTranscripts } from "../main/lib/transcripts/moved"
import { startDayAnalyticsRunner } from "../main/lib/life/day-analytics"
import { startWaitingPush } from "../main/lib/push"
import { startReminderAgentRunner, stopReminderAgentRunner } from "../main/lib/reminders/agent-runs"
import { createServerAutomationWebhook, startAutomations, stopAutomations } from "../main/lib/automations"
import { getTelegramService, startTelegramIfEnabled } from "../main/lib/telegram/service"
import { createTelegramWebhookHandler } from "./telegram-http"
import { createPluginOAuthHandler } from "./plugin-oauth-http"
import { createWhatsAppWebhookHandler } from "./whatsapp-http"
import { getRunRegistry, RunRegistry, setRunRegistry } from "../main/lib/runs/registry"
import { sealEngineAdmission } from "../main/lib/runs/engine"
import { installRuntime } from "../main/runtime"
import {
  acquireRuntimeLease,
  LeaseHeldError,
  type LeaseLostError,
  type RuntimeLease,
} from "../main/runtime/lease"
import { createNodeRuntime, type NodeRuntime } from "../main/runtime/node"
import {
  DEFAULT_SERVER_LISTEN,
  DEFAULT_SERVER_PROFILE,
  SERVER_EXIT_CODES,
  SERVER_PROTOCOL_VERSION,
  type ServerHealth,
} from "../shared/server-protocol"
import { createAssetsHandler } from "./assets"
import { DeviceRegistry } from "./auth"
import { decideDeviceProcedure } from "../shared/device-roles"
import { runAgentTokenCommand } from "./agent-token-cli"
import { AgentTokenRegistry } from "./agent-tokens"
import { LockedAssistantTokenRegistry } from "./locked-assistant-tokens"
import { BootstrapCodeIssuer, createBootstrapHandler } from "./bootstrap"
import { MemberStore } from "./members"
import { createInviteExchangeHandler } from "./invites"
import { startEventLoopDelayLog } from "./event-loop-delay"
import { startHeapWatchdog } from "./heap-watchdog"
import { registerMemoryProbe } from "./memory-probes"
import { nativeCore, stopNativeCore, warmNativeCore } from "../main/lib/native"
import { getAgentProcessSupervisor, startAgentProcessJanitor } from "../main/lib/agent-processes/service"
import { activeOperations } from "../main/lib/active-ops"
import { keepSdkDebugOffDisk, releaseOwnNodeEnv } from "./child-env"
import { initEgressProxy } from "../main/lib/egress-proxy/service"
import { createServerHttp } from "./http"
import { webConfigFromEnv } from "./web/web-config"
import { WebAuthService } from "./web/web-auth"
import { createWebTransport } from "./web/web-http"
import { PairCodeIssuer, PairingService, createPairConsumeHandler, remoteIsLocalOrPrivate, type PairConnectionInfo } from "./pairing"
import { configurePairing } from "../main/lib/trpc/routers/pairing"
import { createServerRouter } from "./router"
import { createUploadsHandler } from "./uploads"
import { createFileManager } from "./file-manager/core"
import { createIndexNoteCommit } from "./file-manager/index-commit"
import { createModelsHandler } from "./models"
import { createUpdatesHandler } from "./updates-http"
import { createServerImageHandler } from "./server-image-http"
import { createScannerGapsHandler } from "./scanner-gaps-http"
import { createModelApiHandler } from "./model-api-http"
import { acceptsScannerGaps } from "../main/lib/structure/scanner-gaps-receiver"
import { startScannerGapsSender } from "../main/lib/structure/scanner-gaps-upstream"
import { configureUpdates } from "../main/lib/updates/service"
import { createVoiceHandler } from "./voice-http"
import { createVoiceStreamHandler } from "./voice-transcribe-stream"
import { getVoiceService } from "../main/lib/voice/service"
import { readVoiceSettings, withDeploymentDefaults } from "../main/lib/voice/settings"
import { createFilesHandler, findFfmpeg } from "./file-manager/http"
import { fileMarks } from "../main/lib/trpc/routers/file-manager"
import { SqliteVaultStore } from "./vault/store"
import { configureVaultStore } from "../main/lib/trpc/routers/vault-store"
import { attachExecutorEndpoint } from "./mac-executor/endpoint"
import { createExecutorPairingsHandler } from "./mac-executor-http"
import { SHARED_FILES_IGNORED_DIRECTORIES } from "./shared-files-runtime"
import { startSharedFiles } from "./shared-files-switch"
import { withNativeDrive } from "./file-manager/native-drive"
import { createVaultDisclosureService } from "./vault-disclosure/service"
import { configureVaultDisclosure } from "../main/lib/trpc/routers/vault-disclosure"
import { createTrustedCapabilityRunResolver } from "../main/lib/runtime-capability-tools/trusted-run"
import { createRuntimeCapabilityService, configureRuntimeCapabilityTools } from "../main/lib/runtime-capability-tools/service"
import { configurePreviewBridge } from "./preview-bridge"
import { configureIosTransport } from "../main/lib/mobile-preview/ios"
import { createDefaultPreviewBridge } from "./preview-bridge-default"
import { privateDisclosureExecutionAdmitted } from "../main/lib/runs/private-tool-results"
import { initializePrivateExecutionRuntime } from "./private-execution-runtime"
import { configurePrivateExecution } from "../main/lib/trpc/routers/private-execution"
import { configurePrivateExecutionTools } from "../main/lib/private-execution/tools"
import { createVaultObjectsHandler } from "./vault-objects-http"
import { canSeeProject } from "../main/lib/project-visibility"
import { createPreviewHandler, localhostAliases } from "./preview-http"
import { createWebTickets } from "./web-tickets"
import { agentDockerPreviewFromEnv, configurePreviewPorts } from "../main/lib/preview"
import { configurePreviewRunner } from "../main/lib/preview-runner"
import { reservedPortsFromEnv } from "../main/lib/preview/preview-ports"
import { getFileManager, getServerExecutorEndpoint, setFileManager, setServerExecutorEndpoint, setSharedFileIndex } from "../main/lib/trpc/routers/runtime-services"
import { tm } from "../main/lib/i18n"

const SHUTDOWN_DEADLINE_MS = 4_000
/** How long, inside that deadline, the chat turns get to save what they streamed. */
const ENGINE_SAVE_WAIT_MS = 2_500
const PROFILE_ID_KEY = "runtime:profile_id"
/** hub_runtime key of the verified transfer that created this profile (written once, on 2026-10-16). */
const TRANSFER_ID_KEY = "transfer:id"

interface ListenAddress {
  host: string
  port: number
}

interface ServerArgs {
  profile: string
  listen: ListenAddress
  /** Where the one-time device bootstrap code is written (default `${profile}/bootstrap-code`). */
  bootstrapCodeFile: string | null
  /** Issue a fresh bootstrap code on start even though devices already exist. */
  issueBootstrapCode: boolean
}

/** The name in the profile's `profile.json` (written by the desktop's AuthManager), or null. */
function readProfileName(userData: string): string | null {
  try {
    const parsed = JSON.parse(readFileSync(join(userData, "profile.json"), "utf8")) as { name?: unknown }
    return typeof parsed.name === "string" ? parsed.name : null
  } catch {
    return null
  }
}

const USAGE = `usage: gora-server [--profile <dir>] [--listen <host:port>] [--bootstrap-code-file <path>] [--issue-bootstrap-code]

  --profile                profile directory (default: $GORA_PROFILE or ${DEFAULT_SERVER_PROFILE})
  --listen                 bind address (default: ${DEFAULT_SERVER_LISTEN}; loopback only — forward it over SSH)
  --bootstrap-code-file    where the one-time device bootstrap code is written (default: <profile>/bootstrap-code)
  --issue-bootstrap-code   write a new one-time code on start (always done when no device exists yet)
`

const BOOLEAN_FLAGS = new Set(["--issue-bootstrap-code"])

class UsageError extends Error {}

function parseListen(value: string): ListenAddress {
  // host:port, with IPv6 in brackets: [::1]:4820
  const match = /^(?:\[([^\]]+)\]|([^:]+)):(\d{1,5})$/.exec(value)
  if (!match) throw new UsageError(`--listen expects host:port, got "${value}"`)
  const host = match[1] ?? match[2]!
  const port = Number(match[3])
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new UsageError(`--listen port out of range: ${port}`)
  }
  return { host, port }
}

export function parseArgs(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): ServerArgs {
  const values = new Map<string, string>()
  const flags = new Set<string>()
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!
    if (arg === "--help" || arg === "-h") throw new UsageError(USAGE)
    if (BOOLEAN_FLAGS.has(arg)) {
      flags.add(arg)
      continue
    }
    const eq = arg.indexOf("=")
    const name = eq === -1 ? arg : arg.slice(0, eq)
    if (!["--profile", "--listen", "--bootstrap-code-file"].includes(name)) {
      throw new UsageError(`unknown argument "${arg}"\n\n${USAGE}`)
    }
    const value = eq === -1 ? argv[++index] : arg.slice(eq + 1)
    if (value === undefined || value === "") throw new UsageError(`${name} needs a value\n\n${USAGE}`)
    values.set(name, value)
  }
  return {
    profile: values.get("--profile") ?? env.GORA_PROFILE ?? DEFAULT_SERVER_PROFILE,
    listen: parseListen(values.get("--listen") ?? env.GORA_LISTEN ?? DEFAULT_SERVER_LISTEN),
    bootstrapCodeFile: values.get("--bootstrap-code-file") ?? null,
    issueBootstrapCode: flags.has("--issue-bootstrap-code"),
  }
}

/** Stable id of this server installation, kept in the profile root. */
function loadServerId(profileRoot: string): string {
  const file = join(profileRoot, "server-id")
  if (existsSync(file)) {
    const existing = readFileSync(file, "utf8").trim()
    if (existing) return existing
  }
  const id = randomUUID()
  writeFileSync(file, `${id}\n`, { mode: 0o600 })
  return id
}

/** Stable id of the profile's data, kept in the database so it travels with it. */
function loadProfileId(sqlite: ReturnType<typeof getSqlite>): string {
  const existing = kv.get(PROFILE_ID_KEY, sqlite)
  if (existing) return existing
  const id = randomUUID()
  kv.set(PROFILE_ID_KEY, id, sqlite)
  return id
}

/** The verified transfer this profile came from (hub_runtime "transfer:id"), or null; read per call, never written. */
function loadTransferId(sqlite: ReturnType<typeof getSqlite>): string | null {
  try {
    return kv.get(TRANSFER_ID_KEY, sqlite)
  } catch {
    return null
  }
}

function listen(server: Server, address: ListenAddress): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening)
      reject(error)
    }
    const onListening = () => {
      server.off("error", onError)
      resolve()
    }
    server.once("error", onError)
    server.once("listening", onListening)
    server.listen(address.port, address.host)
  })
}

async function startServerResources(profileRoot: string): Promise<void> {
  try {
    const { disableCoreDumps } = await import("../main/lib/server-resources/core-dumps")
    const { installSlotShim } = await import("../main/lib/server-resources/slot-cli")
    const { sampleOomKills } = await import("../main/lib/server-resources/task-cleanup")
    const { serverToolPaths } = await import("../main/lib/agent-tools/paths")
    if (!(await disableCoreDumps())) console.warn("[resources] could not lower the core dump limit (prlimit missing?)")
    installSlotShim(join(serverToolPaths().root, "gora-bin"), process.argv[1] ?? "")
    const { installVerifyShim } = await import("../main/lib/verify/cli")
    installVerifyShim(join(serverToolPaths().root, "gora-bin"), process.argv[1] ?? "", process.execPath, profileRoot)
    sampleOomKills()
    setInterval(() => sampleOomKills(), 15_000).unref()
  } catch (error) {
    console.warn("[resources] not started:", error)
  }
}

/**
 * Stops the chat turns; resolves when they have saved. Task and helper runs are left to the domain shutdown: with the
 * database still open their runners would record an outcome for them.
 */
function stopChatTurns(): Promise<unknown> {
  // As the domain shutdown does a moment later: a queued message must not start a turn in a server that is going.
  sealEngineAdmission()
  const registry = getRunRegistry()
  const turns = registry.listActive().filter((run) => run.target !== "project-task" && run.target !== "subagent")
  const saved = turns.map((run) => registry.whenFinished(run.id).catch(() => undefined))
  for (const run of turns) registry.cancel(run.id, "Runtime shutting down")
  return Promise.all(saved)
}

async function main(): Promise<void> {
  // Operator subcommand: manage agent tokens next to a running server.
  // Shell side of the heavy-job queue (`gora-slot`, a shim in the agents' PATH runs this).
  if (process.argv[2] === "slot") {
    const { runSlotCommand } = await import("../main/lib/server-resources/slot-cli")
    process.exit(await runSlotCommand(process.argv.slice(3)))
  }
  // Shell side of the verification ledger (`gora-verify`, a shim in the agents' PATH runs this).
  if (process.argv[2] === "verify") {
    const { runVerifyCommand } = await import("../main/lib/verify/cli")
    process.exit(await runVerifyCommand(process.argv.slice(3)))
  }
  if (process.argv[2] === "agent-token") {
    process.exit(
      runAgentTokenCommand(process.argv.slice(3), {
        out: (line) => console.log(line),
        err: (line) => console.error(line),
        defaultProfile: DEFAULT_SERVER_PROFILE,
      }),
    )
  }
  process.title = "gora-server"
  releaseOwnNodeEnv()
  keepSdkDebugOffDisk()
  const args = parseArgs(process.argv.slice(2))

  mkdirSync(args.profile, { recursive: true, mode: 0o700 })
  const runtime: NodeRuntime = createNodeRuntime({
    profileRoot: args.profile,
    appRoot: __dirname,
  })
  installRuntime(runtime)
  const { host } = runtime
  console.log(
    `[server] gora-server ${host.version} (protocol ${SERVER_PROTOCOL_VERSION}) ` +
      `instance ${host.instanceId} profile ${host.paths.profileRoot}`,
  )

  openProfileDatabase()
  startCheckpointer(getSqlite(), { onCheckpoint: ({ ms, log, done }) => { if (ms > 5_000) console.log(`[perf] checkpoint ${ms}ms ${done}/${log} pages`) } })
  const sqlite = getSqlite()

  let lease: RuntimeLease
  try {
    lease = acquireRuntimeLease({ sqlite, host })
  } catch (error) {
    if (error instanceof LeaseHeldError) {
      console.error(`[server] Refusing to start: ${error.message}`)
      closeDatabase()
      process.exit(SERVER_EXIT_CODES.leaseHeld)
    }
    throw error
  }
  console.log(`[server] Runtime lease acquired (epoch ${lease.epoch})`)

  // Durable runs (S14): runs accepted here carry this lease's epoch and are
  // refused once the lease is lost; runs a previous owner left accepted or
  // running are reconciled before anything can start a new one — reported as
  // interrupted/uncertain, never resumed or replayed.
  setRunRegistry(new RunRegistry({ ownerEpoch: () => lease.epoch, isFenced: () => lease.fenced }))
  // The stores that may live in gora-core (switches `events` and `transcripts`): recovery reads and writes both.
  const nativeTranscripts = startNativeTranscripts({ db: sqlite })
  const nativeRunEvents = installNativeRunEvents({ dataDir: host.paths.data })
  await recoverRunsOnStartup({ sqlite: () => sqlite, epoch: lease.epoch })

  const serverId = loadServerId(host.paths.profileRoot)
  const profileId = loadProfileId(sqlite)
  const health = (): ServerHealth => ({
    serverId,
    profileId,
    protocolVersion: SERVER_PROTOCOL_VERSION,
    leaseEpoch: lease.epoch,
  })

  // Device credentials and the one-time bootstrap code (plan §4.1). A code is
  // issued when nobody can connect yet (no device) or when the operator asks;
  // otherwise a file left behind by a previous run is removed because the code
  // it holds is no longer known to anyone.
  const registry = new DeviceRegistry({ sqlite })
  // Scoped automation tokens (`gora` CLI); never device tokens.
  const agentTokens = new AgentTokenRegistry({ sqlite })
  // A phone's lock-screen credential; it dies with its device.
  const lockedAssistantTokens = new LockedAssistantTokenRegistry({ sqlite })
  registry.onRevoked((deviceId) => lockedAssistantTokens.revokeForDevice(deviceId))
  // A lock-screen token runs agent turns: it dies when its device's role no longer allows chat writes.
  // Agent tokens are minted by owners only: they die when the device that made them stops being an owner.
  const revokeAgentTokensOf = (deviceId: string) => {
    for (const token of agentTokens.list()) {
      if (token.createdBy === deviceId && token.revokedAt === null) agentTokens.revoke(token.id)
    }
  }
  registry.onAccessChanged((deviceId) => {
    const role = registry.roleOf(deviceId)
    if (role && !decideDeviceProcedure(role, { area: "chats", access: "write" }).allowed) lockedAssistantTokens.revokeForDevice(deviceId)
    if (role && role.preset !== "owner") revokeAgentTokensOf(deviceId)
  })
  registry.onRevoked((deviceId) => revokeAgentTokensOf(deviceId))
  // The team: people behind the devices (migration 0071). The owner's name comes from profile.json when the migration
  // could only guess it; a database without the tables (never after the migrations) leaves the store unused.
  const members = new MemberStore({
    sqlite,
    effects: {
      revokeDevice: (deviceId) => { registry.revoke(deviceId) },
      invalidateRoles: () => registry.invalidateRoles(),
      audit: (action, memberId, detail, actorMemberId) => {
        try {
          registry.recordAudit({ actorDeviceId: null, action: action as never, targetKind: "member", targetId: memberId, detail: { ...(detail ?? {}), actorMemberId } })
        } catch (error) {
          console.error("[server] Could not record a team change in the audit list:", error)
        }
      },
    },
  })
  try {
    members.reconcileOwnerName(readProfileName(host.paths.userData))
  } catch (error) {
    console.error("[server] Could not reconcile the owner's name:", error instanceof Error ? error.message : String(error))
  }
  const issuer = new BootstrapCodeIssuer({
    file: args.bootstrapCodeFile ?? join(host.paths.profileRoot, "bootstrap-code"),
  })
  if (args.issueBootstrapCode || registry.countActive() === 0) {
    issuer.issue()
  } else {
    issuer.clear()
    console.log(`[server] ${registry.countActive()} device(s) registered; no bootstrap code issued`)
  }

  const pairCodes = new PairCodeIssuer()
  const pairConnectionInfo = (): PairConnectionInfo | null => {
    const host = process.env.GORA_PAIR_HOST
    const fingerprint = process.env.GORA_PAIR_HOST_FINGERPRINT
    if (!host || !fingerprint) return null
    const port = Number(process.env.GORA_PAIR_SSH_PORT ?? "22")
    return { host, sshPort: Number.isInteger(port) && port > 0 && port < 65536 ? port : 22, hostFingerprint: fingerprint }
  }
  const pairingService = new PairingService({
    bootstrap: issuer,
    pairCodes,
    serverInfo: () => ({ serverId, profileId }),
    connectionInfo: pairConnectionInfo,
  })
  configurePairing(() => ({
    issue(deviceId: string) {
      const result = pairingService.issue(deviceId)
      try {
        registry.recordAudit({ actorDeviceId: deviceId, action: "pairing-issued", targetKind: "device", targetId: deviceId, detail: null })
      } catch (error) {
        console.error("[server] Could not record the pairing code in the audit list:", error)
      }
      return result
    },
  }))

  // The storage factory accepts ciphertext only. Vault bytes remain under the
  // private profile data directory, never the ordinary Finder file tree.
  const vaultStore = new SqliteVaultStore({ db: sqlite, dataRoot: host.paths.data })
  configureVaultStore(() => vaultStore)
  const filesRoot = process.env.GORA_FILES_ROOT ?? join(host.paths.profileRoot, "..", "files")
  const sharedFiles = await startSharedFiles({
    profileRoot: host.paths.profileRoot,
    filesRoot,
    sqlite, helperPath: join(__dirname, "posix-commit.py"),
    onError: (error) => console.warn(`[server] Shared file reconciliation failed; reload before editing: ${error instanceof Error ? error.message : String(error)}`),
  })
  setSharedFileIndex(sharedFiles.index)
  // The owner's file manager over the same roots; writes ask the index to refresh
  // just the changed paths (debounced; a large burst falls back to a full pass).
  let reconcileTimer: ReturnType<typeof setTimeout> | null = null
  const changedPaths = new Set<string>()
  const refreshFailed = (error: unknown) => console.warn(`[server] Shared file refresh after a file-manager change failed: ${error instanceof Error ? error.message : String(error)}`)
  const noteCommit = createIndexNoteCommit({
    index: sharedFiles.index,
    rootPath: (rootId) => (rootId === "library" || rootId === "workspaces" ? join(filesRoot, rootId) : null),
    log: (message) => console.warn(message),
  })
  setFileManager(withNativeDrive(createFileManager({
    filesRoot,
    // Getters: the names follow the interface language at call time, not the language at startup.
    roots: [{ id: "library", label: () => tm("srvConnection.roots.library") }, { id: "workspaces", label: () => tm("srvConnection.roots.projects") }],
    ignoredDirectoryNames: SHARED_FILES_IGNORED_DIRECTORIES,
    // Note saves replace indexed files through the index's Samba-cooperating commit;
    // the helper's retained pre-save copy is dropped if nobody wrote to it (and is
    // not listed while it waits).
    commitExisting: noteCommit.commitExisting,
    commitExistingFile: noteCommit.commitExistingFile,
    hiddenPaths: noteCommit.hiddenPaths,
    catalog: sharedFiles.catalog,
    onMutation: (changed) => {
      for (const path of changed) changedPaths.add(path)
      if (reconcileTimer) return
      reconcileTimer = setTimeout(() => {
        reconcileTimer = null
        const paths = [...changedPaths]
        changedPaths.clear()
        if (paths.length === 0 || paths.length > 500) { sharedFiles.index.reconcileQuiet().catch(refreshFailed); return }
        sharedFiles.index.refresh(paths.map((path) => {
          const [rootId = "", ...rest] = path.split("/")
          return { rootId, relativePath: rest.join("/") }
        })).catch(refreshFailed)
      }, 1_000)
      reconcileTimer.unref?.()
    },
    // Starred/recent marks follow a moved item and leave with a trashed one.
    onRelocate: (from, to) => { try { fileMarks.relocate(from, to) } catch (error) { console.warn(`[server] File marks update failed: ${error instanceof Error ? error.message : String(error)}`) } },
  }), sharedFiles.drive, noteCommit.hiddenPaths))
  // Hourly upkeep: the trash empties items older than 30 days, old versions go.
  const upkeep = () => { try { void getFileManager().maintain().catch(() => {}) } catch { /* shutting down */ } }
  const fileUpkeep = setInterval(upkeep, 3600_000)
  fileUpkeep.unref?.()
  setTimeout(upkeep, 60_000).unref?.()
  // Anonymous scanner-gap patterns go to the vendor (inactive while GORA_VENDOR_URL is empty).
  startScannerGapsSender({ appVersion: host.version, log: (m) => console.warn(m) })
  const ffmpegPath = await findFfmpeg()

  // Dev-server preview: only project ports, never this server's own port (or the reserved ones).
  const previewPorts = configurePreviewPorts({ reservedPorts: [...reservedPortsFromEnv(process.env.GORA_PREVIEW_RESERVED_PORTS), args.listen.port] })
  // «Запустить превью»: the dev server of a project, started by its own button; a request through the proxy keeps it from idling out.
  const previewRunner = configurePreviewRunner({ isReserved: (port) => previewPorts.isReserved(port) })
  previewRunner.startIdleWatch()
  // Work added to (or taken out of) the main site that changed its dependencies: a running main preview installs again
  // Finished work goes into the main site by itself (only here, on the server: a desktop never merges on its own)
  void import("../main/lib/preview-results/auto-apply").then(({ onApplied, startAutoApply }) => {
    onApplied(({ projectId, dependencies }) => {
      if (!dependencies) return
      void previewRunner.dependenciesChanged(projectId).catch(() => undefined)
    })
    startAutoApply()
    // Work that reaches a Mac mirror project's main tree is written back to the Mac (and waits for the Mac when it is away)
    void import("../main/lib/mac-mirror").then(({ startMacMirror }) => startMacMirror(onApplied, { profileId }))
  })
  // Generations of a design plugin that were running when the process stopped are polled again (their state is in the project).
  // A «Удалить навсегда» job a restart interrupted goes on from its snapshot
  void import("../main/lib/projects/purge").then(({ resumeProjectPurges }) => resumeProjectPurges()).catch((error) => console.warn(`[projects-purge] boot resume failed: ${error instanceof Error ? error.message : String(error)}`))
  void import("../main/lib/design/provider/boot").then(({ resumeDesignJobsAtBoot }) => resumeDesignJobsAtBoot()).catch((error) => console.warn(`[design-plugin] boot resume failed: ${error instanceof Error ? error.message : String(error)}`))
  // Helpers and workflows that were still working for a chat when the process stopped: the chat goes on by itself
  setTimeout(() => {
    void Promise.all([import("../main/lib/engines/claude/adapter"), import("../main/lib/log")]).then(([{ resumeCutBackgroundWork }, { createLogger }]) => resumeCutBackgroundWork(createLogger("claude")))
      .catch((error) => console.warn(`[server] cut background work was not resumed: ${error instanceof Error ? error.message : String(error)}`))
    void import("../main/lib/subagents/parent-wake").then(({ parentWake }) => parentWake()).then((wake) => wake.resume())
      .catch((error) => console.warn(`[server] chats with cut helpers were not resumed: ${error instanceof Error ? error.message : String(error)}`))
  }, 15_000).unref()
  // Finished chats quiet for the board's chosen days go to the archive by themselves
  void import("../main/lib/kanban/auto-archive").then(({ startAutoArchive }) => startAutoArchive())
  // Cleanup of what agents leave behind: task containers and the idle local model every few minutes, the whole pass nightly (the self-cleaning agent)
  void import("../main/lib/janitor/job").then(({ startJanitor }) => startJanitor()).catch((error) => console.warn(`[server] Janitor did not start: ${error instanceof Error ? error.message : String(error)}`))
  // Default agent tools (CLI-Anything): installed in the background, a failure never blocks the start
  void import("../main/lib/agent-tools/startup").then(({ startServerAgentTools }) => startServerAgentTools()).catch((error) => console.warn(`[server] Default agent tools did not start: ${error instanceof Error ? error.message : String(error)}`))
  // Agents' Docker apps are published on another address: redirects to it are the dev server itself, like localhost ones.
  const agentDocker = agentDockerPreviewFromEnv(process.env)
  const preview = createPreviewHandler({
    decide: (port) => { previewRunner.touchPort(port); return previewPorts.decide(port) },
    // A team member opens only the dev servers of projects shared with them; a port on no known project is closed to them.
    memberMay: (memberId, projectId) => projectId !== null && canSeeProject({ owner: false, memberId }, projectId),
    ...(agentDocker ? { selfHosts: () => [...localhostAliases(), agentDocker.host] } : {}),
  })

  // Browser access (web version): the static app at /app, the cookie login at /web/*, runtime.webAccess.* for the owner.
  // Off unless GORA_WEB_ENABLED=1; then nothing of it is mounted and cookies are ignored.
  const webConfig = webConfigFromEnv(process.env, __dirname)
  const webService = webConfig.enabled
    ? new WebAuthService({ sqlite, registry, members, config: webConfig, serverInfo: () => ({ serverId, profileId, protocolVersion: SERVER_PROTOCOL_VERSION }) })
    : undefined
  if (webService) {
    webService.start()
    console.log(`[server] Web access on: app at /app (root ${webConfig.root}), ${webConfig.origins.length} allowed origin(s)${webConfig.trustProxy ? ", proxy trusted" : ""}`)
  }

  let liveTransport: ReturnType<typeof createServerHttp> | undefined
  const releasesRoot = process.env.GORA_RELEASES_DIR ?? join(host.paths.profileRoot, "releases")
  configureUpdates({ root: releasesRoot, serverVersion: /^\d+\.\d+\.\d+/.exec(host.version)?.[0] ?? "0.0.0" })
  const http = createServerHttp({
    router: createServerRouter({ registry, members, web: webService, modelApiUrls: webConfig.origins.map((origin) => `${origin}/v1`), inviteConnection: () => { const info = pairConnectionInfo(); return info ? { host: info.host, sshPort: info.sshPort, hostFingerprint: info.hostFingerprint } : null }, agentTokens, lockedAssistantTokens, health, events: runtime.events, transferId: () => loadTransferId(sqlite), sessions: () => liveTransport }),
    registry,
    agentTokens,
    lockedAssistantTokens,
    health,
    ...(webService ? { web: createWebTransport(webService) } : {}),
    internalInvite: createInviteExchangeHandler({
      members,
      issuer,
      pairCodes,
      serverInfo: () => ({ serverId }),
      secret: process.env.GORA_PAIR_INTERNAL_SECRET ?? "",
      isLoopback: remoteIsLocalOrPrivate,
    }),
    bootstrap: createBootstrapHandler({
      issuer,
      registry,
      members,
      serverInfo: () => ({ serverId, profileId, protocolVersion: SERVER_PROTOCOL_VERSION }),
    }),
    internalPair: createPairConsumeHandler({
      pairCodes,
      serverInfo: () => ({ serverId }),
      secret: process.env.GORA_PAIR_INTERNAL_SECRET ?? "",
      // The host helper reaches this through docker's host-loopback port publish,
      // so the source is the docker-bridge gateway, not 127.0.0.1 (see pairing.ts).
      isLoopback: remoteIsLocalOrPrivate,
    }),
    // Portable assets (S15): Range downloads and resumable uploads by asset id.
    assets: createAssetsHandler({ store: getAssetStore() }),
    uploads: createUploadsHandler({ store: getAssetStore() }),
    executor: createExecutorPairingsHandler({ registry, getEndpoint: getServerExecutorEndpoint }),
    // Offline device models (wake word). GORA_MODELS_DIR, default <profile data>/models.
    models: createModelsHandler({ modelsDir: process.env.GORA_MODELS_DIR ?? join(host.paths.data, "models") }),
    // Signed release artifacts for desktop and phone self-update. GORA_RELEASES_DIR, default <profile>/releases.
    updates: createUpdatesHandler({ root: releasesRoot }),
    serverImage: createServerImageHandler(),
    // Scanner-gap reports from customer installs: only a vendor server (GORA_ACCEPT_SCANNER_GAPS=1) mounts the route.
    // Incoming webhooks of automations: the secret token in the path is the credential.
    automationHook: createServerAutomationWebhook(),
    telegramHook: createTelegramWebhookHandler(),
    pluginOauth: createPluginOAuthHandler({ clientIp: (req) => webService?.clientIp(req) ?? req.socket.remoteAddress ?? "?" }),
    whatsappHook: createWhatsAppWebhookHandler(),
    scannerGaps: acceptsScannerGaps() ? createScannerGapsHandler() : undefined,
    modelApi: createModelApiHandler({ tokens: agentTokens, sqlite }),
    // Speech: transcribe / synthesize for phones (also over the lock screen).
    voice: createVoiceHandler({ service: getVoiceService }),
    voiceStream: createVoiceStreamHandler({ service: getVoiceService, settings: () => withDeploymentDefaults(readVoiceSettings(sqlite)) }),
    files: createFilesHandler({
      getFileManager, cacheDir: join(host.paths.data, "file-thumbnails"), ffmpegPath,
      onOpen: (path) => { try { fileMarks.recordRecent(path) } catch { /* advisory */ } },
    }),
    vaultObjects: createVaultObjectsHandler({ registry, transport: (deviceId) => vaultStore.transport(deviceId) }),
    preview,
    tickets: createWebTickets({ registry, portAllowed: async (port) => (await previewPorts.decide(port)).allowed, log: (message) => console.warn(message) }),
  })
  liveTransport = http

  const httpServer = http.server
  // This installation currently has one profile owner. Its profile UUID is
  // the trusted owner namespace on both server and paired Mac; models cannot
  // supply it. Executor srv-keyhash is a separate cryptographic identity.
  const executorEndpoint = await attachExecutorEndpoint(httpServer, {
    registry, profileId, ownerId: profileId, dataDir: host.paths.data,
    onError: () => console.warn("[server] Executor connection failed; access closed"),
  })
  setServerExecutorEndpoint(executorEndpoint)
  const resolveCapabilityRun = createTrustedCapabilityRunResolver({
    registry: getRunRegistry,
    identity: () => ({ serverId, profileId, ownerId: profileId }),
  })
  const disclosure = await createVaultDisclosureService({
    stagingRoot: process.env.GORA_VAULT_STAGING_ROOT ?? join(host.paths.profileRoot, "..", "vault-staging"),
    auditPath: join(host.paths.data, "vault-disclosure-audit.jsonl"),
    serverId, profileId, ownerId: profileId,
    resolveRun: resolveCapabilityRun,
    supportsPrivateRun: run => privateDisclosureExecutionAdmitted(run.runId, run.providerId),
    signAudit: bytes => ({
      signature: sign(null, bytes, executorEndpoint.identity.signingPrivateKey).toString("base64url"),
      publicKey: createPublicKey(executorEndpoint.identity.signingPrivateKey).export({ format: "der", type: "spki" }).toString("base64url"),
      keyId: executorEndpoint.identity.serverId,
    }),
    authorizeDevice: deviceId => registry.get(deviceId)?.revokedAt === null,
    onError: () => console.warn("[server] Private disclosure cleanup requires retry; access refused"),
  })
  configureVaultDisclosure(() => disclosure)
  const privateExecution = initializePrivateExecutionRuntime({
    sqlite, resolveRun: resolveCapabilityRun, getDisclosure: () => disclosure,
    authorizeDevice: deviceId => registry.get(deviceId)?.revokedAt === null,
  })
  configurePrivateExecution(() => privateExecution.service)
  configurePrivateExecutionTools(() => privateExecution.service)
  const capabilityTools = createRuntimeCapabilityService({
    resolveRun: resolveCapabilityRun, getExecutorEndpoint: getServerExecutorEndpoint,
    getDisclosure: () => disclosure,
  })
  configureRuntimeCapabilityTools(capabilityTools)
  configureIosTransport({ exec: (context, args) => capabilityTools.ios({ ...context, provider: context.provider ?? "unknown" } as never, args), available: () => capabilityTools.iosAvailable() })
  configurePreviewBridge(createDefaultPreviewBridge({ exec: (context, args) => capabilityTools.preview({ ...context, provider: context.provider }, args), available: () => capabilityTools.previewAvailable() }))
  httpServer.requestTimeout = 30_000
  httpServer.headersTimeout = 10_000

  let shuttingDown = false
  let stopHeartbeat: () => void = () => {}
  let stopAgentJanitor: () => void = () => {}
  const shutdown = async (reason: string, exitCode: number): Promise<void> => {
    if (shuttingDown) return
    shuttingDown = true
    markServerStopping()
    console.log(`[server] Shutting down (${reason})`)
    stopHeartbeat()
    stopAgentJanitor()
    // Awaited: a running Chromium group is killed before the process goes
    await import("../main/lib/preview-results/server-capture").then(({ stopServerResultCapture }) => stopServerResultCapture()).catch(() => undefined)
    stopReminderAgentRunner()
    stopAutomations()
    // Bounded: a Telegram call that never answers must not keep the rest of the shutdown (leases, database, processes) from running.
    await Promise.race([getTelegramService().shutdown().catch(() => undefined), new Promise<void>((resolve) => setTimeout(resolve, 3000).unref?.())])
    issuer.clear()
    configurePairing(null)
    pairCodes.clear()
    const teardown = (async () => {
      configurePrivateExecution(() => undefined)
      configurePrivateExecutionTools(() => undefined)
      await privateExecution.close()
      configureRuntimeCapabilityTools(undefined)
      configurePreviewBridge(undefined)
      configureIosTransport(null)
      await capabilityTools.close()
      await disclosure.close()
      configureVaultDisclosure(() => undefined)
      clearInterval(fileUpkeep)
      await sharedFiles.stop()
      setSharedFileIndex(undefined)
      setFileManager(undefined)
      setServerExecutorEndpoint(undefined)
      await executorEndpoint.close()
      webService?.stop()
      await http.close()
      // Chat turns are stopped while the database is open and their agents still answer: what they streamed is saved.
      const turnsSaved = Promise.race([stopChatTurns(), new Promise<void>((resolve) => setTimeout(resolve, ENGINE_SAVE_WAIT_MS))])
      // Dev servers and watchers agents left running go with the server (their groups outlive it otherwise).
      await getAgentProcessSupervisor().stopAll().catch((error) => console.warn("[server] agent process cleanup failed:", error))
      preview.close()
      await previewRunner.dispose()
      await turnsSaved
      // Same ordering as the desktop: abort streams, then stop services.
      await stopDomainRuntime({ keepNativeCore: true })
      await runtime.lifecycle.runShutdownSteps()
    })()
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<void>((resolve) => {
      deadlineTimer = setTimeout(() => {
        console.warn("[server] Shutdown deadline reached; closing database")
        resolve()
      }, SHUTDOWN_DEADLINE_MS)
    })
    try {
      await Promise.race([teardown, deadline])
      // What the chats wrote reaches gora-core before it is stopped; writes it cannot take now wait in agents.db.
      await Promise.race([
        nativeRunEvents.flushed().then(() => nativeTranscripts.stop()).catch((error) => console.warn("[server] could not finish writing to gora-core:", error)),
        new Promise<void>((resolve) => setTimeout(resolve, 8_000).unref?.()),
      ])
      nativeRunEvents.stop()
      await stopNativeCore().catch(() => undefined)
    } finally {
      if (deadlineTimer) clearTimeout(deadlineTimer)
      lease.release()
      try {
        closeDatabase()
      } catch (error) {
        console.error("[server] Failed to close database:", error)
      }
      process.exit(exitCode)
    }
  }

  runtime.lifecycle.onShutdownRequested((reason) => {
    void shutdown(reason, SERVER_EXIT_CODES.ok)
  })
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => {
      void shutdown(signal, SERVER_EXIT_CODES.ok)
    })
  }
  process.on("uncaughtException", (error) => {
    console.error("[server] Uncaught exception:", error)
  })
  process.on("unhandledRejection", (reason) => {
    console.error("[server] Unhandled rejection:", reason)
  })

  stopHeartbeat = lease.startHeartbeat({
    onLost: (error: LeaseLostError) => {
      // Fenced: another runtime owns the profile now; stop writing and exit.
      // Active runs stop persisting first — their rows are the new owner's.
      console.error(`[server] ${error.message}`)
      markServerStopping()
      getRunRegistry().fence(error.message)
      void shutdown("runtime lease lost", SERVER_EXIT_CODES.leaseLost)
    },
  })

  startDomainRuntime()
  // Nightly «Аналитика дня» for the previous day — only where the profile lives (never on a desktop client).
  startDayAnalyticsRunner()
  // Reminders with an agent prompt start their Hub turn at the due time (same rule: only where the profile lives).
  startReminderAgentRunner()
  // «Автоматизации» run on the same timer, after the reminders of each tick.
  startAutomations()
  // «Прокси / VDS»: the saved route of the outbound traffic, before the first agent or bot request.
  await initEgressProxy()
  // The Telegram bot (when the owner switched it on and gave it a token): only where the profile lives.
  void startTelegramIfEnabled()
  try { getTelegramService().whatsapp.start() } catch (error) { console.warn("[whatsapp] could not start:", error instanceof Error ? error.message : error) }
  // Phones that are not connected live get a content-free wake-up when something new waits for the owner.
  startWaitingPush((deviceId) => registry.get(deviceId)?.revokedAt === null)

  await listen(httpServer, args.listen)
  // One JS thread serves every client: say so in the log when it was held up.
  startEventLoopDelayLog()
  // Heap in use every few minutes, and a warning naming what is running when it passes 75% of the limit (logging only).
  registerMemoryProbe("active runs: event bytes persisted", () => getRunRegistry().activeEventBytes(), "bytes")
  registerMemoryProbe("active runs", () => getRunRegistry().listActive().length)
  registerMemoryProbe("gora-core (resident)", () => nativeCore().memoryBytes(), "bytes")
  void warmNativeCore()
  startHeapWatchdog({
    describeOperations: () => {
      const running = getRunRegistry().listActive()
      const runs = running.length > 0 ? [`agent runs x${running.length} (chats ${[...new Set(running.map((run) => run.chatId))].slice(0, 5).join(" ")})`] : []
      return [...activeOperations().map((op) => `${op.name} x${op.count} (oldest ${Math.round(op.oldestMs / 1000)}s)`), ...runs].join(", ")
    },
  })
  // Agent-started dev servers and leftovers: idle cleanup, per-project cap, and the pid-budget watchdog (Linux procfs; a no-op elsewhere).
  stopAgentJanitor = startAgentProcessJanitor()
  // Agent resources: no core dumps for anything the server starts, the `gora-slot` shim on the agents' PATH, and an
  // oom_kill sampler so a failed task can be told that the server ran out of memory.
  void startServerResources(host.paths.profileRoot)
  // «Было/Стало» pictures and the agents' screenshots are taken here, with this server's own Chromium (one at a time, capped);
  // a desktop only steps in when this says «no Chromium» (results.captureMode)
  void import("../main/lib/preview-results/server-capture").then(({ startServerResultCapture }) => startServerResultCapture()).catch((error) => console.warn("[result-capture] not started:", error))
  console.log(
    `[server] Listening on http://${args.listen.host}:${args.listen.port} ` +
      `(serverId ${serverId}, profileId ${profileId}, epoch ${lease.epoch})`,
  )
}

main().catch((error) => {
  if (error instanceof UsageError) {
    console.error(error.message)
    process.exit(SERVER_EXIT_CODES.usage)
  }
  console.error("[server] Startup failed:", error)
  process.exit(SERVER_EXIT_CODES.startupFailed)
})
