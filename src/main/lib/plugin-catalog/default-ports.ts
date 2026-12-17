/**
 * The real effects of the plugin catalog: the pinned Claude Code binary, the
 * agent HOME's folders, the existing skill installer, Gora's MCP registry and
 * plugin state.
 */
import { execFile } from "node:child_process"
import { join } from "node:path"
import { getRuntime } from "../../runtime"
import { installSkillFromSource } from "../agent-skills/install-skill"
import { ensureSharedSkillsLayout } from "../agent-skills/shared-skills"
import { claudeHomePath } from "../claude-home"
import { getBundledClaudeBinaryPath } from "../claude/env"
import { getMcpRegistry, getPluginState } from "../gora-plugins/singletons"
import { getVariableStore } from "../gora-plugins/variables"
import { invalidateEnabledPluginsCache, migrateEnabledPlugins, setNativePluginEnabled } from "../trpc/routers/claude-settings"
import { getServerHealth } from "../gora-plugins/health"
import { createPluginCatalogService, type PluginCatalogService } from "./service"
import type { CatalogPorts } from "./installer"

const RUN_TIMEOUT_MS = 240_000
/** Environment a catalog program gets: the agent HOME and the network settings, nothing else of the server's. */
const ENV_KEYS = ["HOME", "PATH", "LANG", "LC_ALL", "TMPDIR", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS"]

export function defaultPorts(): CatalogPorts {
  const env: NodeJS.ProcessEnv = { GIT_TERMINAL_PROMPT: "0", NO_COLOR: "1" }
  for (const key of ENV_KEYS) if (process.env[key] !== undefined) env[key] = process.env[key]
  return {
    run: (file, args) => new Promise((resolve, reject) => {
      execFile(file, [...args], { env, timeout: RUN_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
        if (error) reject(new Error((stderr || stdout || error.message).toString()))
        else resolve(stdout)
      })
    }),
    claudeBinary: getBundledClaudeBinaryPath,
    claudePluginsDir: () => claudeHomePath("plugins"),
    skillsDir: () => claudeHomePath("skills"),
    ensureSkillLayout: ensureSharedSkillsLayout,
    installSkill: (input) => installSkillFromSource(input),
    migrateEnabledPlugins,
    mcp: getMcpRegistry(),
    state: getPluginState(),
    setNative: setNativePluginEnabled,
    variables: { names: (source) => getVariableStore().names(source), clear: (source) => getVariableStore().clear(source) },
  }
}

let shared: PluginCatalogService | null = null
export function getPluginCatalogService(): PluginCatalogService {
  // The refreshed catalog lives in Gora's own data folder, not in the agents' HOME.
  shared ??= createPluginCatalogService({ ports: defaultPorts(), cachePath: join(getRuntime().host.paths.data, "plugin-catalog.json"), onChanged: () => { invalidateEnabledPluginsCache(); getServerHealth().forget() } })
  return shared
}
