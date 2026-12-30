/**
 * Headless domain bootstrap (server-runtime slice S5, plan §3.1).
 *
 * The steps that used to live inline in src/main/index.ts (database init,
 * board sync, MCP warm-up, teardown) and in
 * routers/index.ts (background runners), extracted so the Electron shell and
 * the Node server start and stop the same domain code. The Electron shell
 * keeps its own staging and delays (first paint first) by calling the pieces
 * at the moments it always did; the server calls `startDomainRuntime()` once.
 *
 * Requires an installed runtime (`installRuntime(...)`) and never imports
 * `electron`.
 */
import { stopNativeCore } from "../lib/native"
import { markServerStopping } from "../lib/project-orchestrator/drain"
import { join } from "node:path"
import { installAcpProviderLogFilter } from "../lib/acp-provider-log"
import { ensureSharedSkillsLayout } from "../lib/agent-skills/shared-skills"
import { runAssetBackfill } from "../lib/assets/backfill"
import { startBoardSyncRuntime, stopBoardSyncRuntime } from "../lib/boards/remote-sync-runtime"
import { getSqlite, initDatabase, isDatabaseOpen } from "../lib/db"
import { isDemoMode } from "../lib/demo"
import { cancelAllPendingOAuth } from "../lib/mcp-auth"
import { startProjectOrchestrator } from "../lib/project-orchestrator"
import { attachLegacyChatsToMainChats } from "../lib/project-orchestrator/legacy-migration"
import { startServersRuntime, stopServersRuntime } from "../lib/servers/runtime"
import { startStudio, stopStudio } from "../lib/studio"
import { startUsageLimitsRuntime, stopUsageLimitsRuntime } from "../lib/usage-limits/runtime"
import { stopDayAnalyticsRunner } from "../lib/life/day-analytics"
import { startRunRetentionSweeper } from "../lib/runs/recovery"
import { abortAllAcpEngineStreams } from "../lib/trpc/routers/acp-engine"
import { abortAllClaudeSessions, getAllMcpConfigHandler } from "../lib/trpc/routers/claude"
import { abortAllCodexStreams, getAllCodexMcpConfigHandler } from "../lib/trpc/routers/codex"
import { cancelProviderLoginSessions } from "../lib/trpc/routers/provider-connect"
import { abortAllOpenAICompatibleRuns } from "../lib/openai-compatible/chat"
import { getRuntime } from "../runtime"
import type { ShutdownStep } from "../runtime/lifecycle"

export { createAppRouter } from "../lib/trpc/routers"
export type { AppRouter } from "../lib/trpc/routers"

/**
 * Open (and migrate) the profile database at `RuntimeHost.paths.data/agents.db`
 * with the migrations in `RuntimeHost.resources.migrationsDir`, then the
 * opt-in asset backfill.
 */
export function openProfileDatabase() {
  const db = initDatabase()
  runOptInAssetBackfill()
  return db
}

/**
 * Portable asset identities (server-runtime S15). The backfill moves files and
 * rewrites attachment URLs, so it never runs implicitly on a live profile: the
 * verified profile transfer runs it on the staging copy (tasks 5.1).
 * GORA_ASSET_BACKFILL=1 opts in explicitly for that tooling.
 */
function runOptInAssetBackfill(): void {
  if (process.env.GORA_ASSET_BACKFILL !== "1") return
  try {
    const paths = getRuntime().host.paths
    runAssetBackfill({
      sqlite: getSqlite(),
      profileRoot: paths.profileRoot,
      assetsRoot: join(paths.data, "assets"),
      log: (message) => console.log(message),
    })
  } catch (err) {
    console.warn("[DB] asset backfill skipped:", err)
  }
}

let backgroundRunnersStarted = false

/**
 * Starts the durable background runners (project orchestrator).
 * Idempotent; each runner is isolated so one failure does not prevent the
 * others from starting. The desktop calls this shortly after the first
 * renderer load so it never competes with window creation / first paint.
 */
export function startBackgroundRunners(): void {
  if (backgroundRunnersStarted) return
  backgroundRunnersStarted = true
  const starters: Array<[string, () => void]> = [
    ["project-orchestrator", () => startProjectOrchestrator()],
  ]
  for (const [name, start] of starters) {
    try {
      start()
    } catch (error) {
      console.error(`[runtime] Failed to start ${name} runner:`, error)
    }
  }
}

let domainServicesStarted = false
let stopRunRetentionSweeper: (() => void) | null = null

/**
 * Remote board sync and the run-event retention sweep (S14: at startup, then
 * daily). Idempotent. The desktop runs this a few seconds after the window is
 * ready. Leftover runs themselves are reconciled earlier, right after the database opens
 * (`recoverInterruptedRunsOnStartup` in lib/runs/recovery.ts), before any
 * run can start.
 */
export function startDomainServices(): void {
  if (domainServicesStarted) return
  domainServicesStarted = true
  installAcpProviderLogFilter()
  try {
    if (isDatabaseOpen()) {
      const migrated = attachLegacyChatsToMainChats()
      console.log(`[App] Attached ${migrated.attached} legacy chats to main chats`)
      if (migrated.failed.length > 0) {
        console.warn("[App] Legacy chat attach failed for projects:", migrated.failed)
      }
    }
  } catch (error) {
    console.warn("[App] Legacy chat attach skipped:", error)
  }
  try {
    startBoardSyncRuntime()
    console.log("[App] Remote board sync initialized")
  } catch (error) {
    console.error("[App] Remote board sync failed to start:", error)
  }
  try {
    startServersRuntime()
  } catch (error) {
    console.warn("[App] Connected servers runtime not started:", error)
  }
  try {
    startUsageLimitsRuntime()
  } catch (error) {
    console.warn("[App] Usage limits not started:", error)
  }
  try {
    // «Студия»: resume the generations a restart interrupted (a server or a desktop in local mode; both start the domain services).
    startStudio()
  } catch (error) {
    console.warn("[App] Studio not started:", error)
  }
  try {
    stopRunRetentionSweeper?.()
    // Demo mode: the seeded run history is kept (no retention sweep).
    stopRunRetentionSweeper = isDemoMode()
      ? null
      : startRunRetentionSweeper({ sqlite: () => getSqlite(), isDatabaseOpen })
  } catch (error) {
    console.warn("[App] Run retention sweep not started:", error)
  }
}

/**
 * Populate the Claude and Codex MCP config caches so later sessions can use
 * filtered MCP servers. Background, non-blocking; failures are logged.
 */
export async function warmUpMcpCaches(): Promise<void> {
  // Demo mode: no MCP probing (it reads ~/.claude.json and spawns codex and stdio servers).
  if (isDemoMode()) {
    console.log("[App] demo mode: MCP warm-up skipped")
    return
  }
  try {
    const results = await Promise.allSettled([
      getAllMcpConfigHandler(),
      getAllCodexMcpConfigHandler(),
    ])

    if (results[0].status === "rejected") {
      console.error("[App] Claude MCP warmup failed:", results[0].reason)
    }
    if (results[1].status === "rejected") {
      console.error("[App] Codex MCP warmup failed:", results[1].reason)
    }
  } catch (error) {
    console.error("[App] MCP warmup failed:", error)
  }
}

/**
 * One skills folder for every agent (`~/.agents/skills`, with
 * `~/.claude/skills` pointing at it), with the result logged. The server
 * runs it from `startDomainRuntime`, the desktop in local mode at its
 * deferred startup. Background; it never throws.
 */
export async function ensureSharedSkills(): Promise<void> {
  // Demo mode: the real ~/.agents and ~/.claude skills folders are left untouched.
  if (isDemoMode()) {
    console.log("[App] demo mode: shared skills folder left untouched")
    return
  }
  const { layout, sharedDir, linked, removed } = await ensureSharedSkillsLayout()
  const line = `[App] Shared skills folder ${sharedDir}: ${layout} (${linked.length} linked, ${removed.length} dangling links removed)`
  if (layout === "unavailable") console.warn(line)
  else console.log(line)
}

export interface StartDomainRuntimeOptions {
  /** Default true. False starts only the domain services (board sync, run retention). */
  withBackgroundRunners?: boolean
}

/**
 * Everything the headless server starts right after the lease is held:
 * services, background runners, the MCP warm-up and the shared skills
 * folder, with no staging delays. The database must already be open
 * (`openProfileDatabase`).
 */
export function startDomainRuntime(options: StartDomainRuntimeOptions = {}): void {
  const firstStart = !domainServicesStarted
  startDomainServices()
  if (options.withBackgroundRunners ?? true) startBackgroundRunners()
  if (firstStart) {
    void warmUpMcpCaches()
    void ensureSharedSkills()
  }
}

/** One isolated teardown step: a failure is logged and never skips the rest. */
export async function runShutdownStep(name: string, fn: () => unknown): Promise<void> {
  try {
    await fn()
  } catch (error) {
    console.error(`[App] Shutdown step "${name}" failed:`, error)
  }
}

/**
 * Phase 1 of teardown: abort in-flight agent streams and pending logins
 * BEFORE anything else stops. Their cleanup handlers persist partial output
 * on the next tick; keeping the database open through the async phase gives
 * them that window. Sequential, in the order the desktop always used.
 */
export async function abortDomainStreams(): Promise<void> {
  await runShutdownStep("oauth", () => cancelAllPendingOAuth())
  await runShutdownStep("provider-logins", () => cancelProviderLoginSessions())
  await runShutdownStep("claude", () => abortAllClaudeSessions())
  await runShutdownStep("codex", () => abortAllCodexStreams())
  await runShutdownStep("acp", () => abortAllAcpEngineStreams())
  await runShutdownStep("openai-compatible", () => abortAllOpenAICompatibleRuns())
}

export interface StopDomainServicesOptions {
  /**
   * Shell-owned steps that stop in the same parallel group, right after board
   * sync starts stopping (the desktop passes git watchers, analytics).
   */
  alongside?: ShutdownStep[]
  /** The server stops gora-core itself, once what the chats wrote has reached it. */
  keepNativeCore?: boolean
}

/**
 * Phase 2 of teardown: the async services, in parallel.
 */
export async function stopDomainServices(options: StopDomainServicesOptions = {}): Promise<void> {
  stopRunRetentionSweeper?.()
  stopRunRetentionSweeper = null
  stopDayAnalyticsRunner()
  stopUsageLimitsRuntime()
  stopStudio()
  await Promise.all([
    runShutdownStep("board-sync", () => stopBoardSyncRuntime()),
    runShutdownStep("servers", () => stopServersRuntime()),
    ...(options.keepNativeCore ? [] : [runShutdownStep("native-core", () => stopNativeCore())]),
    ...(options.alongside ?? []).map((step) => runShutdownStep(step.name, step.run)),
  ])
  domainServicesStarted = false
  backgroundRunnersStarted = false
}

/** Both teardown phases; the caller closes the database afterwards. */
export async function stopDomainRuntime(options: StopDomainServicesOptions = {}): Promise<void> {
  markServerStopping()
  await abortDomainStreams()
  await stopDomainServices(options)
}
