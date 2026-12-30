/**
 * What a project says about its design plugin: which one is attached (`.gora/design/provider.json`, no secrets) and - kept on the
 * SERVER, outside the project tree where an agent with file access could rewrite them - whether agents may generate (it costs the
 * owner's credits; off by default), the daily cap and today's count (`<data>/design-plugin-policy.json`). Reads of the project file
 * refuse a symbolic link on the way; writes go through the design store's atomic writer.
 */
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { createHash, randomBytes } from "node:crypto"
import { dataDir } from "../../gora-plugins/singletons"
import { join } from "node:path"
import { providerFileSchema, type ProviderFile } from "../../../../shared/plugin-ext"
import { plainEntry, realRootOf, withDesignLock, writeDesignAtomic } from "../store"

/** Reads a small file under `.gora/design/` without following a link: null when it is not there. */
export async function readDesignFile(root: string, rel: string, maxBytes = 2 * 1024 * 1024): Promise<Buffer | null> {
  const real = await realRootOf(root)
  let cur = real
  for (const part of [".gora", "design", ...rel.split("/").slice(0, -1)]) {
    cur = join(cur, part)
    const entry = await plainEntry(cur)
    if (!entry || !entry.isDir) return null
  }
  const target = join(cur, rel.split("/").pop()!)
  const st = await lstat(target).catch(() => null)
  if (!st || st.isSymbolicLink() || !st.isFile() || st.size > maxBytes) return null
  return readFile(target)
}

interface Policy { agentsMayGenerate: boolean; dailyCap: number; day: string; count: number }
let policyDir: string | null = null
/** Tests keep the server-side policy file in a directory of their own. */
export const setPolicyDirForTests = (dir: string | null): void => { policyDir = dir }
const policyFile = () => join(policyDir ?? dataDir(), "design-plugin-policy.json")
const policyKey = async (root: string, pluginId: string) => createHash("sha256").update(`${await realRootOf(root)}\0${pluginId}`).digest("hex").slice(0, 24)

// One in-process chain: reads and writes of the policy file never interleave, so check-and-reserve is atomic.
let chain: Promise<unknown> = Promise.resolve()
const locked = <T>(task: () => Promise<T>): Promise<T> => { const run = chain.then(task, task); chain = run.catch(() => undefined); return run }

async function loadPolicies(): Promise<Record<string, Policy>> {
  try { const data = JSON.parse(await readFile(policyFile(), "utf8")) as { entries?: Record<string, Policy> }; return data.entries && typeof data.entries === "object" ? data.entries : {} } catch { return {} }
}
async function savePolicies(entries: Record<string, Policy>): Promise<void> {
  await mkdir(policyDir ?? dataDir(), { recursive: true })
  const tmp = `${policyFile()}.${randomBytes(4).toString("hex")}.tmp`
  await writeFile(tmp, JSON.stringify({ entries }), { mode: 0o600 })
  await rename(tmp, policyFile())
}
const today = (now: number) => new Date(now).toISOString().slice(0, 10)
const fresh = (): Policy => ({ agentsMayGenerate: false, dailyCap: 20, day: "", count: 0 })
const countOf = (entry: Policy, now: number) => (entry.day === today(now) ? entry.count : 0)

export async function readProvider(root: string): Promise<ProviderFile | null> {
  try {
    const bytes = await readDesignFile(root, "provider.json", 4096)
    if (!bytes) return null
    const parsed = providerFileSchema.safeParse(JSON.parse(bytes.toString("utf8")))
    if (!parsed.success) return null
    // Only the attachment comes from the project; the policy comes from the server.
    const entry = (await loadPolicies())[await policyKey(root, parsed.data.plugin)]
    return { plugin: parsed.data.plugin, agentsMayGenerate: entry?.agentsMayGenerate === true, dailyCap: entry ? Math.max(0, Math.min(200, Math.floor(entry.dailyCap))) : 20 }
  } catch { return null }
}

export async function writeProvider(root: string, file: ProviderFile | null): Promise<void> {
  if (file === null) { await withDesignLock(root, async () => rm(join(await realRootOf(root), ".gora", "design", "provider.json"), { force: true })); return }
  const valid = providerFileSchema.parse(file)
  await withDesignLock(root, () => writeDesignAtomic(root, "provider.json", `${JSON.stringify({ plugin: valid.plugin }, null, 2)}\n`, 4096))
  const key = await policyKey(root, valid.plugin)
  await locked(async () => {
    const all = await loadPolicies()
    all[key] = { ...(all[key] ?? fresh()), agentsMayGenerate: valid.agentsMayGenerate, dailyCap: valid.dailyCap }
    await savePolicies(all)
  })
}

export async function usageToday(root: string, pluginId: string, now = Date.now()): Promise<number> {
  const entry = (await loadPolicies())[await policyKey(root, pluginId)]
  return entry ? countOf(entry, now) : 0
}

/** Adds (or, with a negative number, takes back) units of the day's count. */
export async function addUsage(root: string, pluginId: string, units: number, now = Date.now()): Promise<number> {
  const key = await policyKey(root, pluginId)
  return locked(async () => {
    const all = await loadPolicies()
    const entry = all[key] ?? fresh()
    const total = Math.max(0, countOf(entry, now) + units)
    all[key] = { ...entry, day: today(now), count: total }
    await savePolicies(all)
    return total
  })
}

export type PaidVerdict = { ok: true; units: number; refund(units?: number): Promise<void> } | { ok: false; reason: "no_provider" | "cap_reached"; message: string }

/** `count` as the model sent it: a number or a numeric string; anything else is asked for as the most (and refused). */
function directionsOf(count: unknown): number {
  if (count === undefined || count === null) return 1
  const n = typeof count === "string" && count.trim() !== "" ? Number(count) : count
  return typeof n === "number" && Number.isFinite(n) ? Math.max(1, Math.ceil(n)) : 99
}

/**
 * May an AGENT run a paid tool of this plugin in this project now? The owner's own button is not asked (it is the owner's money and
 * decision). The units are RESERVED in the same step as the check (parallel calls of one turn cannot all pass); `refund` gives them
 * back when the plugin refused.
 */
export async function agentMayRunPaid(input: { root: string | null; pluginId: string; count: unknown; now?: number }): Promise<PaidVerdict> {
  // i18n-ignore: tool results for the model
  if (!input.root) return { ok: false, reason: "no_provider", message: "Generating costs the owner's credits: it is allowed only in a project whose owner switched it on." }
  const root = input.root
  const now = input.now ?? Date.now()
  const key = await policyKey(root, input.pluginId)
  const provider = await readDesignFile(root, "provider.json", 4096).then((bytes) => (bytes ? providerFileSchema.safeParse(JSON.parse(bytes.toString("utf8"))) : null)).catch(() => null)
  const units = directionsOf(input.count)
  return locked(async (): Promise<PaidVerdict> => {
    const all = await loadPolicies()
    const entry = all[key]
    // i18n-ignore: tool result for the model
    if (!provider?.success || provider.data.plugin !== input.pluginId || !entry?.agentsMayGenerate) return { ok: false, reason: "no_provider", message: "The owner has not allowed agents to generate with this plugin in this project (Схема → «Агентам можно генерировать»). Ask the owner; do not design it yourself instead without telling them." }
    if (units > 2) return { ok: false, reason: "cap_reached", message: "An agent may ask for at most 2 directions at a time." }
    const used = countOf(entry, now)
    if (used + units > entry.dailyCap) return { ok: false, reason: "cap_reached", message: `The daily limit of ${entry.dailyCap} generations for agents in this project is reached.` }
    all[key] = { ...entry, day: today(now), count: used + units }
    await savePolicies(all)
    return { ok: true, units, refund: (back = units) => addUsage(root, input.pluginId, -back, now).then(() => undefined, () => undefined) }
  })
}
