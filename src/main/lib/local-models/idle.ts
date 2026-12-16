/**
 * The local model on demand (server target): it starts when a turn needs it and stops after an idle time (Settings,
 * default 30 min), so a model that nobody talks to does not burn CPU and RAM for weeks. Only the owner's own stop/start
 * decisions are respected the other way round too: a model the owner stopped by hand is started again only by a turn
 * that asks for it.
 *
 * Selection is pure (`selectIdleLocalModels`); the wiring (service, run registry, kv) is at the bottom.
 */
import { getJson, setJson } from "../db/kv"
import type { LocalModelRecord } from "./types"

export const MINUTE_MS = 60_000
const USED_KEY = "localModels.lastUsed"

export interface IdleChoice {
  record: LocalModelRecord
  idleMs: number
}

/**
 * Running server models that nobody used for `idleMinutes` and that no active turn uses now. `lastUsed` is the last turn
 * (start or finish); a model that was never used counts from its last status change. 0 minutes = never stop.
 */
export function selectIdleLocalModels(
  records: readonly LocalModelRecord[],
  options: { now: number; idleMinutes: number; lastUsed: Readonly<Record<string, number>>; activeProviderIds: ReadonlySet<string> },
): IdleChoice[] {
  if (options.idleMinutes <= 0) return []
  const choices: IdleChoice[] = []
  for (const record of records) {
    if (record.target !== "server" || record.status !== "running") continue
    if (record.providerId && options.activeProviderIds.has(record.providerId)) continue
    const last = Math.max(options.lastUsed[record.id] ?? 0, record.updatedAt)
    const idleMs = options.now - last
    if (idleMs >= options.idleMinutes * MINUTE_MS) choices.push({ record, idleMs })
  }
  return choices
}

export function readLastUsed(): Record<string, number> {
  try {
    return getJson<Record<string, number>>(USED_KEY) ?? {}
  } catch {
    return {}
  }
}

const cache = new Map<string, number>()
let lastWrite = 0

/** A turn started or ended on this connection: the model it belongs to was just used. Never throws. */
export function touchLocalModel(providerId: string | null | undefined, now = Date.now()): void {
  if (!providerId) return
  try {
    const record = managedRecordOf(providerId)
    if (!record) return
    cache.set(record.id, now)
    // Persisted at most once a minute: the idle check survives a restart without a write per turn.
    if (now - lastWrite >= MINUTE_MS) {
      lastWrite = now
      setJson(USED_KEY, { ...readLastUsed(), ...Object.fromEntries(cache) })
    }
  } catch { /* a missing registry (desktop, tests) is fine */ }
}

function managedRecordOf(providerId: string): LocalModelRecord | undefined {
  // Lazy import-free lookup: the registry document is read straight from kv.
  const file = getJson<{ models?: LocalModelRecord[] }>("local-models.v1")
  return file?.models?.find((m) => m.providerId === providerId && m.target === "server")
}

/**
 * Before a turn on an OpenAI-compatible connection: if it belongs to a managed local model that is stopped, start it and
 * wait (the first turn after a quiet night is slow, not failed). A model that is starting is waited for too. Best effort:
 * any failure leaves the turn to fail with its own, clear connection error.
 */
export async function ensureLocalModelForProvider(providerId: string, options: { waitMs?: number } = {}): Promise<void> {
  try {
    const record = managedRecordOf(providerId)
    if (!record) return
    touchLocalModel(providerId)
    if (record.status === "running") return
    const { getLocalModelsService } = await import("./service")
    const service = getLocalModelsService()
    if (record.status === "stopped") await service.start(record.id)
    else if (record.status !== "starting") return
    const deadline = Date.now() + (options.waitMs ?? 5 * MINUTE_MS)
    while (Date.now() < deadline) {
      const now = managedRecordOf(providerId)
      if (now?.status === "running") return
      if (now?.status === "error") return
      await new Promise((resolve) => setTimeout(resolve, 1_500))
    }
  } catch (error) {
    console.warn("[local-models] on-demand start failed:", error instanceof Error ? error.message : error)
  }
}

/** One pass: stop the models the selection names. Returns what was stopped (ids and idle time). */
export async function stopIdleLocalModels(options: { idleMinutes: number; dryRun?: boolean; now?: number }): Promise<IdleChoice[]> {
  const now = options.now ?? Date.now()
  const file = getJson<{ models?: LocalModelRecord[] }>("local-models.v1")
  const { getRunRegistry } = await import("../runs/registry")
  const active = new Set<string>()
  try { for (const run of getRunRegistry().listActive()) active.add(run.provider) } catch { /* no registry */ }
  const choices = selectIdleLocalModels(file?.models ?? [], { now, idleMinutes: options.idleMinutes, lastUsed: { ...readLastUsed(), ...Object.fromEntries(cache) }, activeProviderIds: active })
  if (options.dryRun || choices.length === 0) return choices
  const { getLocalModelsService } = await import("./service")
  const service = getLocalModelsService()
  const stopped: IdleChoice[] = []
  for (const choice of choices) {
    try {
      await service.stop(choice.record.id)
      stopped.push(choice)
      console.log(`[janitor] local model ${choice.record.name} stopped after ${Math.round(choice.idleMs / MINUTE_MS)} min idle`)
    } catch (error) {
      console.warn(`[janitor] local model ${choice.record.id} not stopped:`, error instanceof Error ? error.message : error)
    }
  }
  return stopped
}
