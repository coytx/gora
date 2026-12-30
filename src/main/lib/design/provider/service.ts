/**
 * «Схема → Экраны» with a connected design plugin, as the tRPC procedures and the agent tool use it: attach a plugin to a project,
 * start a generation of 1-4 directions from a brief (optionally on top of an earlier one), watch it, look at a direction, pick one
 * (it lands on the canvas) or discard the generation. Generic: the plugin is whatever the overlay names a design capability for.
 */
import { DESIGN_DEVICES, type DesignDevice, type ProviderFile } from "../../../../shared/plugin-ext"
import { onExtRemoved } from "../../gora-plugins/ext/service"
import { getInstalledExt, iconOf, listInstalledExt, type InstalledExt } from "../../gora-plugins/ext/store"
import { getPluginHub, HubError, type PluginHub } from "../../gora-plugins/hub/hub"
import { ExtError } from "../../gora-plugins/ext/errors"
import { DesignStoreError } from "../store"
import { createHubDesignProvider } from "./hub-provider"
import { createDesignJobs, type DesignJobs } from "./jobs"
import { exclusive } from "../canvas-turn"
import { pickDirection } from "./pick"
import { agentMayRunPaid, addUsage, readProvider, usageToday, writeProvider } from "./settings"
import { withPolicy } from "./snapshot"
import { deleteGen, listGens, newGenId, readHtml, readMeta, readShot, writeMeta } from "./store"
import type { DesignProvider, GenMeta, GenState } from "./types"

export interface DesignServiceDeps {
  hub?: PluginHub
  jobs?: DesignJobs
  now?: () => number
  /** The provider of a plugin (tests replace it). */
  provider?(pluginId: string): Promise<DesignProvider | null>
}

export interface StartInput { root: string; brief: string; count: number; device: DesignDevice; basedOn: { genId: string; index: number } | null; by: "owner" | "agent" }

const MAX_PENDING = 4
const starting = new Map<string, number>()

export function createDesignService(deps: DesignServiceDeps = {}) {
  const hub = () => deps.hub ?? getPluginHub()
  const now = deps.now ?? Date.now

  async function providerOf(pluginId: string): Promise<DesignProvider | null> {
    if (deps.provider) return deps.provider(pluginId)
    const installed = await getInstalledExt(pluginId)
    const caps = installed?.info.capabilities.design
    const server = installed?.info.servers[0]?.name
    if (!installed || !installed.state.enabled || !caps || !server) return null
    return createHubDesignProvider({ hub: hub(), pluginId, server, caps })
  }

  const creditCache = new Map<string, { at: number; credits: number | null }>()
  const jobs: DesignJobs = deps.jobs ?? createDesignJobs({ provider: providerOf, now })
  onExtRemoved((id) => jobs.cancelPlugin(id))

  async function installedDesign(pluginId: string): Promise<InstalledExt | null> {
    const installed = await getInstalledExt(pluginId)
    return installed && installed.state.enabled && installed.info.capabilities.design ? installed : null
  }

  async function connected(installed: InstalledExt): Promise<boolean> {
    for (const server of installed.info.servers) {
      try { if ((await hub().status(installed.id, server.name)).status === "connected") return true } catch { /* not reachable */ }
    }
    return false
  }

  async function startReserved(input: StartInput, pluginId: string): Promise<{ genId: string }> {
    // The agent's units are reserved with the check (a refusal before the plugin was asked gives them back); the owner's own button is not counted.
    let refund: ((units?: number) => Promise<void>) | null = null
    let reserved = 0
    if (input.by === "agent") {
      const verdict = await agentMayRunPaid({ root: input.root, pluginId, count: input.count, now: now() })
      if (!verdict.ok) throw new ExtError(verdict.reason, verdict.message)
      refund = verdict.refund
      reserved = verdict.units
    }
    let referenceIds: string[] = []
    let provider: DesignProvider | null = null
    try {
      if (input.basedOn) {
        const base = await readMeta(input.root, input.basedOn.genId)
        const remote = base?.directions.find((item) => item.index === input.basedOn!.index)?.remoteId
        if (!base || base.plugin !== pluginId || !remote) throw new ExtError("bad_manifest", "the earlier screen is not there")
        referenceIds = [remote]
      }
      provider = await providerOf(pluginId)
      if (!provider) throw new ExtError("no_provider")
    } catch (error) { await refund?.(); throw error }
    let remoteIds: string[]
    try { remoteIds = (await provider.create({ brief: input.brief, count: input.count, device: input.device, referenceIds })).remoteIds } catch (error) {
      // A refusal for sign-in gives the units back; a timeout may still have been accepted by the plugin, so its units stay counted.
      if (error instanceof HubError && error.reason === "not_connected") { await refund?.(); throw new ExtError("not_connected") }
      throw error
    }
    if (refund && remoteIds.length !== reserved) await (remoteIds.length > reserved ? addUsage(input.root, pluginId, remoteIds.length - reserved) : refund(reserved - remoteIds.length)).catch(() => undefined)
    const genId = newGenId(now())
    const meta: GenMeta = {
      plugin: pluginId, brief: input.brief, device: input.device, count: remoteIds.length, state: "pending",
      directions: remoteIds.map((remoteId, index) => ({ index, remoteId, state: "pending" as GenState })),
      ...(input.basedOn ? { basedOn: input.basedOn } : {}), createdAt: now(), startedBy: input.by,
    }
    await writeMeta(input.root, genId, meta)
    jobs.ensure(input.root, genId, pluginId)
    return { genId }
  }

  return {
    jobs,
    providerOf,

    async providerList(projectRoot: string | null) {
      const attached = projectRoot ? (await readProvider(projectRoot))?.plugin ?? null : null
      const out: Array<{ pluginId: string; name: string; iconDataUrl: string | null; connected: boolean; attached: boolean }> = []
      for (const installed of await listInstalledExt()) {
        if (!installed.state.enabled || !installed.info.capabilities.design) continue
        out.push({ pluginId: installed.id, name: installed.info.meta.name, iconDataUrl: await iconOf(installed.state.installPath, installed.info), connected: await connected(installed), attached: attached === installed.id })
      }
      return out
    },

    async attach(root: string, pluginId: string | null): Promise<void> {
      if (pluginId === null) { await writeProvider(root, null); return }
      if (!(await installedDesign(pluginId))) throw new ExtError("no_provider")
      const current = await readProvider(root)
      const keep: Pick<ProviderFile, "agentsMayGenerate" | "dailyCap"> = current && current.plugin === pluginId ? current : { agentsMayGenerate: false, dailyCap: 20 }
      await writeProvider(root, { plugin: pluginId, agentsMayGenerate: keep.agentsMayGenerate, dailyCap: keep.dailyCap })
    },

    async settings(root: string) {
      const file = await readProvider(root)
      const installed = file ? await installedDesign(file.plugin) : null
      if (!file || !installed) return { pluginId: null as string | null, agentsMayGenerate: false, dailyCap: 20, usedToday: 0 }
      return { pluginId: file.plugin as string | null, agentsMayGenerate: file.agentsMayGenerate, dailyCap: file.dailyCap, usedToday: await usageToday(root, file.plugin, now()) }
    },

    async setSettings(root: string, input: { agentsMayGenerate: boolean; dailyCap: number }): Promise<void> {
      const file = await readProvider(root)
      if (!file) throw new ExtError("no_provider")
      await writeProvider(root, { ...file, agentsMayGenerate: input.agentsMayGenerate, dailyCap: Math.max(0, Math.min(200, Math.floor(input.dailyCap))) })
    },

    /** The credits the plugin reports (cached for a minute: the editor asks while it polls). */
    async credits(root: string): Promise<number | null> {
      const file = await readProvider(root)
      if (!file) return null
      const hit = creditCache.get(file.plugin)
      if (hit && now() - hit.at < 60_000) return hit.credits
      const provider = await providerOf(file.plugin)
      const credits = provider?.account ? (await provider.account()).credits : null
      creditCache.set(file.plugin, { at: now(), credits })
      return credits
    },

    async start(input: StartInput): Promise<{ genId: string }> {
      const file = await readProvider(input.root)
      if (!file) throw new ExtError("no_provider")
      const installed = await installedDesign(file.plugin)
      if (!installed) throw new ExtError("no_provider")
      if (!(await connected(installed))) throw new ExtError("not_connected")
      const startKey = `${input.root}\0${file.plugin}`
      const gens = await listGens(input.root)
      // Check and count in one synchronous step: parallel starts cannot all pass.
      if (gens.filter((item) => item.meta.state === "pending" && item.meta.plugin === file.plugin).length + (starting.get(startKey) ?? 0) >= MAX_PENDING) throw new ExtError("cap_reached", "too many generations are running")
      starting.set(startKey, (starting.get(startKey) ?? 0) + 1)
      try { return await startReserved(input, file.plugin) } finally { const left = (starting.get(startKey) ?? 1) - 1; if (left <= 0) starting.delete(startKey); else starting.set(startKey, left) }
    },

    async status(root: string, genId: string) {
      await jobs.resumeRoot(root)
      const meta = await readMeta(root, genId)
      if (!meta) throw new DesignStoreError("INVALID", "no such generation")
      const directions = await Promise.all(meta.directions.map(async (direction) => {
        const thumb = direction.state === "ready" ? await readShot(root, genId, direction.index, "thumb") : null
        return { index: direction.index, state: direction.state, ...(direction.error ? { error: direction.error } : {}), shotDataUrl: thumb ? `data:image/png;base64,${thumb.toString("base64")}` : null }
      }))
      return { state: meta.state, error: meta.error ?? null, directions: directions.map((direction) => ({ index: direction.index, state: direction.state, error: direction.error ?? null, shotDataUrl: direction.shotDataUrl })), credits: null as number | null }
    },

    async list(root: string) {
      await jobs.resumeRoot(root)
      return (await listGens(root)).map(({ genId, meta }) => ({ genId, brief: meta.brief, device: meta.device, createdAt: meta.createdAt, state: meta.state, count: meta.count, pickedBoardId: meta.pickedBoardId ?? null, basedOn: meta.basedOn ?? null }))
    },

    /** The page, with the policy of the sandbox in it: the editor shows it in `<iframe sandbox="" srcdoc>`, nothing else. */
    async html(root: string, genId: string, index: number): Promise<string> {
      const html = await readHtml(root, genId, index)
      if (html === null) throw new DesignStoreError("INVALID", "the page is not there")
      return withPolicy(html)
    },

    pick: (root: string, genId: string, index: number, options: { name?: string; screen?: string }) => exclusive(root, () => pickDirection(root, genId, index, options)),

    async discard(root: string, genId: string): Promise<void> {
      const meta = await readMeta(root, genId)
      if (!meta) return
      if (meta.pickedBoardId) throw new DesignStoreError("INVALID", "a picked generation is the source of a board")
      await deleteGen(root, genId)
    },
  }
}

export type DesignService = ReturnType<typeof createDesignService>
let shared: DesignService | null = null
export const getDesignService = (): DesignService => (shared ??= createDesignService())
export const setDesignServiceForTests = (service: DesignService | null): void => { shared = service }
export { DESIGN_DEVICES }
