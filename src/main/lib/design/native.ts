/**
 * The design layer behind the switch `design`: `design.*` of gora-core beside (`shadow`, reads only) or instead of (`on`)
 * the TypeScript. A write that may have started in gora-core is never done again here.
 */
import { findBrowser } from "../chat-files/screenshot-tool"
import { differences } from "../native/compare"
import { noteFallback } from "../native/health"
import { NativeError, nativeCall, nativeCore, nativeModeFor } from "../native"
import { neverSent } from "../native/client"
import { watched } from "../native/heartbeat"
import "./folder-turn"
import type { NativeMode } from "../native/switches"
import { isStructureEnabled } from "../structure/kv-store"
import type { ChatRootInfo } from "../structure/tool-run"
import { registerDesignHost } from "./native-host"
import { defaultPreviewRoots } from "./shots"
import { DesignStoreError, readDesignModel, withNodeLock, type LoadedDesign } from "./store"

export interface DesignCtx {
  info: ChatRootInfo | null
  enabled: boolean
  previewRoots: string[]
  /** Whether frame pictures can be taken. */
  browser: boolean
  now?: number
  /** A shadow run: gora-core writes and creates nothing. */
  dry?: boolean
}

export const designCtx = (info: ChatRootInfo | null, enabled: boolean): DesignCtx =>
  ({ info, enabled, previewRoots: defaultPreviewRoots(), browser: !!findBrowser() })

/** Far over the scans' own time budgets: only a hung process gets here. */
const TIMEOUT_MS: Record<string, number> = { tool: 10 * 60_000, buildMissing: 10 * 60_000, closing: 3 * 60_000, rescan: 3 * 60_000, brandColor: 3 * 60_000 }

export async function callDesign<T>(method: string, ctx: DesignCtx, params: Record<string, unknown> = {}): Promise<T> {
  registerDesignHost()
  try {
    const reply = await watched(nativeCore(), () => nativeCall<T>(`design.${method}`, { ...params, ctx }, { timeoutMs: TIMEOUT_MS[method] ?? 60_000 }))
    return reply.body.length ? (JSON.parse(reply.body.toString("utf8")) as T) : reply.value
  } catch (error) {
    // the message TypeScript's own DesignStoreError has; the routers answer it the same way
    if (error instanceof NativeError && error.code === "DESIGN_STORE") throw new DesignStoreError("INVALID", error.message)
    throw error
  }
}

export class DesignUnknownOutcome extends Error {
  constructor(cause: unknown) {
    // i18n-ignore: model-facing, and the owner's page shows errors as they are
    super(`The call was interrupted (${cause instanceof Error ? cause.message.slice(0, 160) : String(cause)}). The change may or may not have been made: look at the design before you repeat it.`)
  }
}

export interface DesignSwitch<T> {
  method: string
  /** Changes files or records: never compared, never repeated after a failure that may have left something behind. */
  write: boolean
  native: (dry: boolean) => Promise<T>
  typescript: () => Promise<T>
  /** Without what differs between two runs of the same code. */
  comparable?: (answer: T) => unknown
}

export interface SwitchSeams {
  mode?: NativeMode
  log?: (line: string) => void
  onShadow?: (done: Promise<void>) => void
}

let seams: SwitchSeams = {}
/** Tests: force the mode, catch the log and the comparison of a shadow run. */
export function setDesignSwitchSeams(next: SwitchSeams): void {
  seams = next
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** A switch that cannot be read is off. */
function currentMode(method: string): NativeMode {
  try {
    return nativeModeFor("design", `design.${method}`)
  } catch {
    return "off"
  }
}

export async function designSwitch<T>(op: DesignSwitch<T>): Promise<T> {
  const mode = seams.mode ?? currentMode(op.method)
  if (mode === "off" || (mode === "shadow" && op.write)) return op.typescript()
  const log = seams.log ?? ((line: string) => console.log(`[native] ${line}`))

  if (mode === "on") {
    try {
      return await op.native(false)
    } catch (error) {
      if (error instanceof DesignStoreError) throw error
      if (op.write && !neverSent(error)) throw new DesignUnknownOutcome(error)
      noteFallback("design")
      log(`design ${op.method}: TypeScript used, gora-core: ${message(error)}`)
      return op.typescript()
    }
  }

  const started = performance.now()
  const other = op.native(true).then(
    (answer) => ({ answer, ms: Math.round(performance.now() - started) }),
    (error) => ({ error, ms: Math.round(performance.now() - started) }),
  )
  const comparable = (answer: T): string => JSON.stringify(op.comparable ? op.comparable(answer) : answer) ?? "undefined"
  let result: T | undefined
  let failure: unknown
  let failed = false
  try {
    result = await op.typescript()
  } catch (error) {
    failed = true
    failure = error
  }
  const tsMs = Math.round(performance.now() - started)
  // taken now: the caller may change what it gets
  const mine = failed ? `"error"` : comparable(result as T)
  const done = other.then((run) => {
    if ("error" in run && !failed) return log(`design ${op.method} shadow: no native result after ${run.ms} ms (${message(run.error)}); ts ${tsMs} ms`)
    const theirs = "error" in run ? `"error"` : comparable(run.answer)
    const times = `ts ${tsMs} ms, native ${run.ms} ms`
    if (mine === theirs) return log(`design ${op.method} shadow: same; ${times}`)
    log(`design ${op.method} shadow: DIFFERENT at ${differences(JSON.parse(mine), JSON.parse(theirs)).join(", ")}; ${times}`)
  }).catch((error) => log(`design ${op.method} shadow: comparison failed: ${message(error)}`))
  seams.onShadow?.(done)
  if (failed) throw failure
  return result as T
}

/** A write of design files in gora-core also takes Node's turn, so a TypeScript write under way when the switch flips ends first. */
export const inDesignTurn = <T>(root: string, write: () => Promise<T>): Promise<T> =>
  (seams.mode ?? currentMode("tool")) === "on" ? withNodeLock(root, write) : write()

/** The context of the owner's routes: the project's main copy. */
export const projectCtx = (project: { id: string; path: string }): DesignCtx =>
  designCtx({ projectId: project.id, root: project.path, projectPath: project.path }, isStructureEnabled(project.id))

/** A route behind the switch: `typescript` as it was, or `design.<method>` with `params` over the project's main copy. */
export function designRoute<T>(
  op: { method: string; write: boolean; project: { id: string; path: string }; params?: Record<string, unknown>; comparable?: (answer: T) => unknown },
  typescript: () => Promise<T> | T,
): Promise<T> {
  return designSwitch<T>({
    method: op.method, write: op.write, comparable: op.comparable,
    native: (dry) => callDesign<T>(op.method, { ...projectCtx(op.project), dry }, op.params),
    typescript: async () => typescript(),
  })
}

/** Without what differs between two runs over the same files. */
export const withoutRunTimes = <T>(answer: T): unknown =>
  JSON.parse(JSON.stringify(answer ?? null, (key, value) => (key === "durationMs" || key === "scannedAt" || key === "reused" || key === "rescanned" ? undefined : value)))

/** The design model for a route that only reads it (the file texts are not in gora-core's answer). */
export function loadDesignModel(project: { id: string; path: string }): Promise<Omit<LoadedDesign, "files">> {
  return designRoute<Omit<LoadedDesign, "files">>(
    { method: "model", write: false, project, comparable: (m) => ({ ...m, files: undefined }) },
    () => readDesignModel(project.path),
  )
}
