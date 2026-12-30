/** What «shadow» and the fallback say: where the module and the TypeScript differ, how long both took, what failed. */
const PREFIX = "[gora-core]"
/** Differences and failures written out per operation; later ones are only counted. */
const SAID = 20

export interface OpStats { runs: number; differs: number; failures: number; tsMs: number; wasmMs: number }
const stats = new Map<string, OpStats>()

function statsOf(op: string): OpStats {
  let s = stats.get(op)
  if (!s) stats.set(op, (s = { runs: 0, differs: 0, failures: 0, tsMs: 0, wasmMs: 0 }))
  return s
}

export const nativeStats = (): ReadonlyMap<string, Readonly<OpStats>> => stats
export const resetNativeStats = (): void => stats.clear()

/** One computation done both ways. `diff`: the first difference (see `firstDifference`), null when there is none. */
export function reportShadow(op: string, tsMs: number, wasmMs: number, diff: string | null): void {
  const s = statsOf(op)
  s.runs++
  s.tsMs += tsMs
  s.wasmMs += wasmMs
  console.debug(`${PREFIX} ${op}: ts ${tsMs.toFixed(2)} ms, wasm ${wasmMs.toFixed(2)} ms (${s.runs} runs: ts ${s.tsMs.toFixed(1)}, wasm ${s.wasmMs.toFixed(1)}, differ ${s.differs + (diff ? 1 : 0)})`)
  if (diff === null) return
  s.differs++
  if (s.differs <= SAID) console.warn(`${PREFIX} ${op} differs at ${diff}`)
}

export function reportFailure(op: string, error: unknown): void {
  const s = statsOf(op)
  s.failures++
  if (s.failures <= SAID) console.warn(`${PREFIX} ${op} failed, the TypeScript is used:`, error)
}

const said = (v: unknown): string => {
  const text = v === undefined ? "undefined" : JSON.stringify(v instanceof Map ? [...v] : v) ?? String(v)
  return text.length > 80 ? `${text.slice(0, 80)}…` : text
}

/**
 * The first place where two answers differ, as `path: ts X, wasm Y`; null when they are equal. A key that is `undefined` counts as
 * absent; the order of keys and of Map entries does not count.
 */
export function firstDifference(ts: unknown, wasm: unknown, path = "$"): string | null {
  if (ts === wasm || Object.is(ts, wasm)) return null
  const no = () => `${path}: ts ${said(ts)}, wasm ${said(wasm)}`
  if (typeof ts !== "object" || typeof wasm !== "object" || ts === null || wasm === null) return no()
  if (ts instanceof Map || wasm instanceof Map) {
    if (!(ts instanceof Map) || !(wasm instanceof Map)) return no()
    for (const key of new Set([...ts.keys(), ...wasm.keys()])) {
      const found = firstDifference(ts.get(key), wasm.get(key), `${path}[${String(key)}]`)
      if (found) return found
    }
    return null
  }
  if (Array.isArray(ts) !== Array.isArray(wasm)) return no()
  if (Array.isArray(ts)) {
    const other = wasm as unknown[]
    if (ts.length !== other.length) return `${path}.length: ts ${ts.length}, wasm ${other.length}`
    for (let i = 0; i < ts.length; i++) {
      const found = firstDifference(ts[i], other[i], `${path}[${i}]`)
      if (found) return found
    }
    return null
  }
  const a = ts as Record<string, unknown>, b = wasm as Record<string, unknown>
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const found = firstDifference(a[key], b[key], `${path}.${key}`)
    if (found) return found
  }
  return null
}

/** `performance.now` around one call. */
export function timed<T>(run: () => T): { value: T; ms: number } {
  const started = performance.now()
  const value = run()
  return { value, ms: performance.now() - started }
}
