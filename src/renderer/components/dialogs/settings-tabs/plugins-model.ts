/** Pure parts of the «Плагины» page: the phases of an install as the owner sees them, the status of a row, the search. */
import type { InstalledPlugin, PluginStatus, ServerHealth } from "../../../../shared/plugin-installed"
import { pluginStatusOf } from "../../../../shared/plugin-installed"

export type CatalogState = "absent" | "installed" | "outdated" | "conflict" | "installing" | "removing" | "error"

/**
 * An install the owner started in this window. The server installs in the background, so between the click and the
 * first status that says «installing» the card would look untouched; `starting` covers that gap, and `done` / `failed`
 * are what the card and the result panel show when it ends.
 */
export type InstallPhase = "starting" | "installing" | "done" | "failed"
export interface TrackedInstall { phase: InstallPhase; /** The request itself was refused (not owner, unknown entry): there is no server state to read the reason from. */ refused?: string; at: number }

/** The next phase of a tracked install given what the server says now. `requested`: the install request has returned. */
export function nextInstallPhase(current: TrackedInstall, state: CatalogState | undefined, requested: boolean): InstallPhase {
  if (current.phase === "done" || current.phase === "failed") return current.phase
  if (current.refused) return "failed"
  if (state === "installing") return "installing"
  if (state === "error" || state === "conflict") return requested ? "failed" : current.phase
  // A quick install (an MCP entry is one file write) is over before any status says «installing».
  if (state === "installed" || state === "outdated") return requested ? "done" : current.phase
  return current.phase
}

/** What a catalog card shows: the server's state, with the click itself counted as «installing». */
export function shownCatalogState(state: CatalogState, tracked: TrackedInstall | undefined): CatalogState {
  if (tracked && (tracked.phase === "starting" || tracked.phase === "installing") && state !== "installed") return "installing"
  if (tracked?.phase === "failed" && tracked.refused && state === "absent") return "error"
  return state
}

/** The states changed (something was installed, removed, switched or failed): every list built from them is stale. */
export function statesSignature(status: Readonly<Record<string, { state: string }>>): string {
  return Object.entries(status).filter(([, item]) => item.state !== "absent").map(([id, item]) => `${id}=${item.state}`).sort().join("|")
}

export const STATUS_TONE: Record<PluginStatus, "ok" | "warning" | "error" | "neutral" | "busy"> = {
  connected: "ok", ready: "ok", checking: "busy", "needs-auth": "warning", "needs-setup": "warning", error: "error", disabled: "neutral",
}
/** The dot of a list row (the MCP rows' vocabulary). */
export const STATUS_DOT: Record<PluginStatus, string> = {
  connected: "connected", ready: "connected", checking: "pending", "needs-auth": "needs-auth", "needs-setup": "needs-auth", error: "failed", disabled: "disabled",
}

/** A plugin from a link or an archive reports its own sign-in (the hub holds it): the same status words, from that report. */
export function extHealth(servers: ReadonlyArray<{ name: string; auth: { status: "connected" | "needs-auth" | "error"; error: string | null }; tools: ReadonlyArray<{ name: string; description: string }> | null }>): Record<string, ServerHealth> {
  return Object.fromEntries(servers.map((server) => [server.name, {
    status: server.auth.status, ...(server.tools ? { tools: server.tools.map((tool) => ({ name: tool.name, description: tool.description })) } : {}), ...(server.auth.error ? { error: server.auth.error } : {}),
  } satisfies ServerHealth]))
}

export function statusOfPlugin(plugin: InstalledPlugin, health: Readonly<Record<string, ServerHealth | undefined>>, ext: Readonly<Record<string, Record<string, ServerHealth>>> = {}): PluginStatus {
  return pluginStatusOf(plugin, plugin.kind === "ext" ? ext[plugin.extId ?? ""] ?? {} : health)
}

export function toolsCount(plugin: InstalledPlugin, health: Readonly<Record<string, ServerHealth | undefined>>): number {
  return plugin.servers.reduce((sum, server) => sum + (health[server.name]?.tools?.length ?? 0), 0)
}

export function matchesPlugin(plugin: InstalledPlugin, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  const dashed = q.replace(/ /g, "-")
  return [plugin.name, plugin.description ?? "", plugin.source ?? "", ...plugin.skills, ...plugin.servers.map((server) => server.name)].some((text) => { const low = text.toLowerCase(); return low.includes(q) || low.includes(dashed) })
}
