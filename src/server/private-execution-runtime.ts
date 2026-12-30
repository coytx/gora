/** Trusted composition for private tasks. No provider/session output is sent
 * through the ordinary chat engine, transcript writer or memory pipeline. */
import { createHash, randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { spawn } from "node:child_process"
import type Database from "better-sqlite3"
import { getRuntime } from "../main/runtime"
import { getRunRegistry } from "../main/lib/runs/registry"
import { andThen, runEventLog } from "../main/lib/runs/event-log"
import { buildClaudeEnv, getBundledClaudeBinaryPath } from "../main/lib/claude/env"
import { getClaudeOAuthToken } from "../main/lib/claude/credentials"
import { getClaudeShellEnvironment } from "../main/lib/claude/env"
import { getProviderCredentialService } from "../main/lib/provider-credentials"
import { getProviderRuntimeSecrets } from "../main/lib/provider-availability"
import { resolveBundledCodexCliPath } from "../main/lib/trpc/routers/codex"
import { getSubagentCatalog } from "../main/lib/subagents/catalog"
import { createPrivateExecutionService, type PrivateExecutionOptions } from "../main/lib/private-execution/service"
import { createClaudePrivateAdapter, createCodexPrivateAdapter } from "../main/lib/private-execution/providers"
import { attestPrivateAdapter, existingCanonicalRoots, probePrivatePersistenceBoundary, type PrivateExecutionAttestation } from "../main/lib/private-execution/attestation"
import type { PrivateProviderAdapter } from "../main/lib/private-execution/contracts"
import { observePrivateAttestation } from "./private-execution-diagnostics"
import { claudeHomeDir } from "../main/lib/claude-home"
import { sharedSkillsDir } from "../main/lib/agent-skills/shared-skills"

/**
 * Folders of the Claude home that private-run attestation treats specially:
 * the targets of the links in every run's config folder (shared skills,
 * commands, agents, plugins), and the plugin cache and marketplace clones that
 * the plugin installer writes, which the scan skips (a private run loads no
 * plugins, and the 50000-entry scan must not grow with every installed plugin).
 */
export function claudeAttestationRoots(claude: boolean): { linkedRoots: Promise<string[]>; ignoredTrees: string[] } {
  if (!claude) return { linkedRoots: Promise.resolve([]), ignoredTrees: [] }
  const home = claudeHomeDir()
  return {
    linkedRoots: existingCanonicalRoots([sharedSkillsDir(), ...["skills", "commands", "agents", "plugins"].map((name) => join(home, name))]),
    ignoredTrees: [join(home, "plugins", "cache"), join(home, "plugins", "marketplaces")],
  }
}

/** Uses the real profile's run_events schema and common RunSink. Only this
 * opaque probe row is removed; no owner messages or existing run are changed. */
export async function probeProfilePrivatePersistence(sqlite: Database.Database, canary: string) {
  const context = sqlite.prepare("SELECT id, chat_id FROM sub_chats ORDER BY created_at LIMIT 1").get() as { id: string; chat_id: string } | undefined
  if (!context) throw new Error("PRIVATE_CANARY_CONTEXT_UNAVAILABLE")
  const runId = `private-probe-${randomUUID()}`, now = Date.now()
  sqlite.prepare(`INSERT INTO runs (id,client_message_id,request_hash,sub_chat_id,chat_id,target,provider,status,owner_epoch,input_json,accepted_at,created_at,updated_at)
    VALUES (?,?,?,?,?,'subagent','private-canary','completed',0,'{"kind":"private-persistence-probe"}',?,?,?)`).run(runId, runId, createHash("sha256").update(runId).digest("hex"), context.id, context.chat_id, now, now, now)
  let seq = 0
  return probePrivatePersistenceBoundary({
    canary,
    persist: chunk => {
      runEventLog(sqlite).write(append => append({ runId, seq: ++seq, type: chunk.type, payload: JSON.stringify(chunk), at: Date.now() }))
      return seq
    },
    readBack: () => andThen(runEventLog(sqlite).payloads(runId), payloads => Array.from(payloads)),
    cleanup: () => { sqlite.prepare("DELETE FROM runs WHERE id = ? AND provider = 'private-canary'").run(runId) },
  })
}

export function initializePrivateExecutionRuntime(options: {
  sqlite: Database.Database
  resolveRun: PrivateExecutionOptions["resolveRun"]
  getDisclosure: PrivateExecutionOptions["getDisclosure"]
  authorizeDevice(deviceId: string): boolean
}) {
  const runtime = getRuntime(), home = runtime.host.paths.home
  const adapters: PrivateProviderAdapter[] = []
  const codexHome = getClaudeShellEnvironment().CODEX_HOME?.trim() || process.env.CODEX_HOME?.trim() || join(home, ".codex")
  const assertNativeCodexDestination = async () => {
    let bytes: Buffer
    try { bytes = await readFile(join(codexHome, "config.toml")) }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw new Error("PRIVATE_PROVIDER_CONFIG_UNAVAILABLE") }
    try {
      // Python is an explicit server image dependency. Parse real TOML without
      // printing credentials or approximating provider selection with regexes.
      await new Promise<void>((resolve, reject) => {
        const child = spawn("/usr/bin/python3", ["-c", "import sys,tomllib; c=tomllib.loads(sys.stdin.buffer.read().decode()); sys.exit(0 if c.get('model_provider','openai') == 'openai' and not c.get('model_providers',{}).get('openai') else 2)"], { stdio: ["pipe", "ignore", "ignore"], env: { PATH: "/usr/bin:/bin" } })
        const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("PRIVATE_PROVIDER_CONFIG_UNAVAILABLE")) }, 5_000)
        child.stdin.on("error", () => {})
        child.once("error", () => { clearTimeout(timer); reject(new Error("PRIVATE_PROVIDER_CONFIG_UNAVAILABLE")) })
        child.once("close", code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error("PRIVATE_CUSTOM_ENDPOINT_UNSUPPORTED")) })
        child.stdin.end(bytes)
      })
    } finally { bytes.fill(0) }
  }
  const codexEnvironment = async () => {
    await assertNativeCodexDestination()
    const values = { ...process.env, ...getClaudeShellEnvironment() }
    if (values.OPENAI_BASE_URL || values.CODEX_BASE_URL) throw new Error("PRIVATE_CUSTOM_ENDPOINT_UNSUPPORTED")
    const secrets = await getProviderRuntimeSecrets()
    return { ...values, ...(secrets.codexApiKey ? { CODEX_API_KEY: secrets.codexApiKey } : {}) }
  }
  const claudeEnvironment = async () => {
    if ((await getProviderRuntimeSecrets()).customModel) throw new Error("PRIVATE_CUSTOM_ENDPOINT_UNSUPPORTED")
    const token = getClaudeOAuthToken()
    const values: Record<string, string> = { ...buildClaudeEnv({ enableTasks: false }), ...(token ? { CLAUDE_CODE_OAUTH_TOKEN: token } : {}) }
    if (values.ANTHROPIC_BASE_URL) throw new Error("PRIVATE_CUSTOM_ENDPOINT_UNSUPPORTED")
    return values
  }
  const scope = async (environment: () => Promise<Record<string, string | undefined>>, authPath?: string) => {
    const hash = createHash("sha256").update(JSON.stringify({ profile: runtime.host.paths.profileRoot, revision: getProviderCredentialService().revision, env: await environment() }))
    if (authPath) {
      try { const bytes = await readFile(authPath); try { hash.update(bytes) } finally { bytes.fill(0) } }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("PRIVATE_AUTH_SCOPE_UNAVAILABLE") }
    }
    return hash.digest("hex")
  }
  try {
    const binary = resolveBundledCodexCliPath()
    if (existsSync(binary)) adapters.push(createCodexPrivateAdapter({ binary, env: codexEnvironment, scope: () => scope(codexEnvironment, join(codexHome, "auth.json")), nativeLogRoots: [codexHome] }))
  } catch { /* An unavailable provider stays absent, with no fallback. */ }
  try {
    const binary = getBundledClaudeBinaryPath()
    if (existsSync(binary)) adapters.push(createClaudePrivateAdapter({ binary, env: claudeEnvironment, scope: () => scope(claudeEnvironment), nativeLogRoots: [claudeHomeDir(), runtime.host.paths.claudeSessions] }))
  } catch { /* An unavailable provider stays absent, with no fallback. */ }
  const attestations: PrivateExecutionAttestation[] = []
  const pending = new Map<string, Promise<PrivateExecutionAttestation>>()
  const controller = new AbortController()
  const service = createPrivateExecutionService({
    registry: getRunRegistry(), resolveRun: options.resolveRun,
    getDisclosure: options.getDisclosure, authorizeDevice: options.authorizeDevice,
    adapters, attestations, getCatalog: (provider, signal) => getSubagentCatalog({ provider, signal }),
    ensureAttested(providerId, model, signal) {
      const key = `${providerId}\0${model}`
      const existing = pending.get(key)
      if (existing) return existing
      const adapter = adapters.find(item => item.providerId === providerId)
      if (!adapter) return Promise.reject(new Error("PRIVATE_PROVIDER_UNSUPPORTED"))
      // Each run's config folder links skills, commands, agents and plugins of ~/.claude;
      // Claude's attestation accepts those links into the folders listed here only.
      const { linkedRoots, ignoredTrees } = claudeAttestationRoots(adapter.providerId === "claude-code")
      const task = observePrivateAttestation(linkedRoots.then(linkedRoots => attestPrivateAdapter({
        ignoredTrees,
        adapter, model, signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
        goraProfileRoots: [runtime.host.paths.data, runtime.host.paths.logs, runtime.host.paths.claudeSessions],
        linkedRoots,
        persistenceProbe: canary => probeProfilePrivatePersistence(options.sqlite, canary),
      })), line => console.warn(line)).finally(() => { pending.delete(key) })
      pending.set(key, task)
      return task
    },
  })
  return {
    service,
    async close() { controller.abort(); await Promise.allSettled([...pending.values()]); await service.close() },
  }
}
