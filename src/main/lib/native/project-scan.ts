/** The scan of «Схема» refresh behind the switch `scan`: `scan.project` of gora-core beside or instead of `extractProject`. */
import { tm } from "../i18n"
import { extractProject, type ProjectExtractOptions } from "../structure/extract/project"
import type { ExtractResult } from "../structure/extract/types"
import { differences } from "./compare"
import { noteFallback } from "./health"
import { nativeAvailable, nativeCall, nativeModeFor, type NativeMode } from "./index"

const METHOD = "scan.project"
/** Far over the extractor's own time budgets: only a hung process gets here. */
const TIMEOUT_MS = 5 * 60_000
/** What the sidecar understands; anything else (an injected file system, a test clock's loader...) stays in TypeScript. */
const SENDABLE = new Set(["root", "now", "maxFiles", "budgetMs"])

export interface ScanDeps {
  mode?: NativeMode
  typescript?: typeof extractProject
  log?: (line: string) => void
  /** Tests wait here for the comparison of the shadow run. */
  onShadow?: (done: Promise<void>) => void
}

type Native = { result: ExtractResult; ms: number } | { skipped: string; ms: number }

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))

async function native(opts: ProjectExtractOptions): Promise<Native> {
  const started = performance.now()
  const ms = () => Math.round(performance.now() - started)
  try {
    const texts = {
      dynamicRoutes: tm("structure.units.dynamicRoutes"),
      unrecognisedWarning: tm("structure.units.unrecognisedWarning"),
      noStack: tm("structure.units.noStack"),
      noStackUnknown: tm("structure.units.noStackUnknown"),
    }
    const reply = await nativeCall<{ logicUnserialisable: boolean }>(METHOD, { root: opts.root, maxFiles: opts.maxFiles, budgetMs: opts.budgetMs, texts }, { timeoutMs: TIMEOUT_MS })
    // TypeScript cannot write such a logic snapshot and says why; only it can say that in its own words
    if (reply.value.logicUnserialisable) return { skipped: "the logic snapshot cannot be written as JSON", ms: ms() }
    const result = JSON.parse(reply.body.toString("utf8")) as ExtractResult
    return { result, ms: ms() }
  } catch (error) {
    return { skipped: message(error), ms: ms() }
  }
}

/** Without what differs between two runs of the same code: how long it took and when. */
function comparable(result: ExtractResult): string {
  return JSON.stringify({ ...result, durationMs: 0, ...(result.logic ? { logic: { ...result.logic, extractedAt: 0 } } : {}) })
}

export async function scanProject(opts: ProjectExtractOptions, deps: ScanDeps = {}): Promise<ExtractResult> {
  const typescript = deps.typescript ?? extractProject
  const mode = deps.mode ?? nativeModeFor("scan", METHOD)
  const sendable = Object.entries(opts).every(([key, value]) => value === undefined || SENDABLE.has(key))
  if (mode === "off" || !sendable || !nativeAvailable(METHOD)) return typescript(opts)
  const log = deps.log ?? ((line: string) => console.log(`[native] ${line}`))

  if (mode === "on") {
    const run = await native(opts)
    if ("result" in run) return run.result
    noteFallback("scan")
    log(`scan: TypeScript used, gora-core: ${run.skipped}`)
    return typescript(opts)
  }

  const other = native(opts)
  const started = performance.now()
  const result = await typescript(opts)
  const tsMs = Math.round(performance.now() - started)
  // taken now: the caller adds to the result
  const mine = comparable(result)
  const done = other.then((run) => {
    if (!("result" in run)) return log(`scan shadow: no native result after ${run.ms} ms (${run.skipped}); ts ${tsMs} ms`)
    const theirs = comparable(run.result)
    const times = `ts ${tsMs} ms, native ${run.ms} ms, ${result.filesScanned} files`
    if (mine === theirs) return log(`scan shadow: same; ${times}`)
    log(`scan shadow: DIFFERENT at ${differences(JSON.parse(mine), JSON.parse(theirs)).join(", ")}; ${times}`)
  }).catch((error) => log(`scan shadow: comparison failed: ${message(error)}`))
  deps.onShadow?.(done)
  return result
}
