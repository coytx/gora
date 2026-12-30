/** Which checks and which test files a diff touches. Pure functions over the tree snapshot and the import graph. */
import { posix } from "node:path"
import { matchesAny } from "./glob"
import { dependents, isCodeFile, type ImportGraph } from "./import-graph"
import type { CheckDef } from "./schema"
import { isConfigCode, type TreeSnapshot, type FingerprintDeps } from "./fingerprint"

const TEST_FILE = /(?:\.(?:test|spec)\.[cm]?[jt]sx?$)|(?:(?:^|\/)test_[^/]+\.py$)|(?:_test\.py$)|(?:(?:^|\/)__tests__\/)/

export const isTestFile = (path: string): boolean => TEST_FILE.test(path)

/** `foo.test.ts` ↔ `foo.ts`, `test_foo.py` ↔ `foo.py` (same folder or a sibling __tests__). */
export function sourceOfTest(testPath: string): string[] {
  const dir = posix.dirname(testPath)
  const base = posix.basename(testPath)
  const parent = dir.endsWith("/__tests__") ? posix.dirname(dir) : dir
  const stems: string[] = []
  const js = /^(.*)\.(?:test|spec)(\.[cm]?[jt]sx?)$/.exec(base)
  if (js) stems.push(`${js[1]}${js[2]}`, `${js[1]}.ts`, `${js[1]}.tsx`, `${js[1]}.js`)
  const py = /^test_(.+\.py)$/.exec(base) ?? /^(.+)_test(\.py)$/.exec(base)
  if (py) stems.push(py[2] ? `${py[1]}${py[2]}` : py[1]!)
  return [...new Set(stems)].flatMap((stem) => [posix.join(parent, stem), posix.join(dir, stem)])
}

export async function defaultBase(root: string, deps: Pick<FingerprintDeps, "git">): Promise<string> {
  const attempts: Array<() => Promise<string>> = [
    async () => (await deps.git(root, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])).trim(),
    async () => { await deps.git(root, ["rev-parse", "--verify", "main"]); return "main" },
    async () => { await deps.git(root, ["rev-parse", "--verify", "master"]); return "master" },
  ]
  for (const attempt of attempts) {
    try {
      const ref = await attempt()
      if (!ref) continue
      const base = (await deps.git(root, ["merge-base", "HEAD", ref])).trim()
      if (base) return base
    } catch { /* next */ }
  }
  return "HEAD"
}

/** Changed files since the base: committed diff plus dirty and untracked ones (root-relative posix). */
export async function changedFiles(root: string, snapshot: TreeSnapshot, deps: Pick<FingerprintDeps, "git">, base?: string): Promise<string[]> {
  const out = new Set<string>(snapshot.dirty)
  const ref = base ?? await defaultBase(root, deps)
  try {
    for (const p of (await deps.git(root, ["diff", "--name-only", "-z", ref, "HEAD"])).split("\0")) if (p) out.add(p)
  } catch { /* an unknown base: only dirty files count */ }
  return [...out].sort()
}

export interface Scoped {
  /** null: run the whole command (`{files}` becomes empty). */
  files: string[] | null
  /** True when nothing needs to run at all. */
  none?: boolean
  reason: string
  /** How many test files the whole suite has (set when files were narrowed). */
  total?: number
}

/** Narrow a `scope: tests` check to the test files a diff can affect. */
export function scopeTests(check: Pick<CheckDef, "covers" | "inputs">, snapshot: TreeSnapshot, graph: ImportGraph | null, changed: string[] | null): Scoped {
  const inScope = (p: string) => (check.covers.length ? matchesAny(p, check.covers) : isTestFile(p) && (check.inputs.length === 0 || matchesAny(p, check.inputs)))
  const tests = [...snapshot.blobs.keys()].filter(inScope).sort()
  if (!changed) return { files: null, reason: "no diff given: whole suite" }
  if (!tests.length) return { files: null, reason: "no test files found by covers/inputs: whole command" }
  const relevant = changed.filter((p) => check.inputs.length === 0 || matchesAny(p, check.inputs) || inScope(p))
  if (!relevant.length) return { files: [], none: true, reason: "no changed file feeds this check" }
  if (!graph || graph.truncated) return { files: null, reason: "no usable import graph: whole suite" }
  // A changed file the graph does not know (config, fixture, data, lockfile) can affect any test.
  const unknown = relevant.filter((p) => !isCodeFile(p))
  const deleted = relevant.filter((p) => !snapshot.blobs.has(p) && isCodeFile(p))
  if (unknown.length) return { files: null, reason: `non-source change (${unknown[0]}): whole suite` }
  if (deleted.length) return { files: null, reason: `a source file was deleted (${deleted[0]}): whole suite` }
  // Config and setup code is loaded by the runner by name, never imported by a test: it can change any of them.
  const config = relevant.find((p) => isConfigCode(p))
  if (config) return { files: null, reason: `config or setup code changed (${config}): whole suite` }
  // Only a change the graph positively knows can be narrowed; an unknown file is run against everything.
  const unmapped = relevant.find((p) => !graph.codeFiles.has(p))
  if (unmapped) return { files: null, reason: `${unmapped} is not in the import graph: whole suite` }
  const affected = new Set<string>()
  const reach = dependents(graph, relevant)
  // A test (or a module a test chain goes through) with an import the graph could not place may have meant a changed file.
  const testSet = new Set(tests)
  const risky = [...graph.unresolved].find((f) => testSet.has(f) || reach.has(f) || [...testSet].some((t) => closureHas(graph, t, f)))
  if (risky) return { files: null, reason: `${risky} has an import the graph could not place: whole suite` }
  for (const test of tests) {
    if (reach.has(test)) affected.add(test)
    else if (sourceOfTest(test).some((s) => relevant.includes(s))) affected.add(test)
  }
  // An opaque module (dynamic imports) could be loaded by anything in its folder: its folder's tests run too.
  for (const file of relevant) if (graph.opaque.has(file)) for (const test of tests) if (posix.dirname(test) === posix.dirname(file)) affected.add(test)
  if (!affected.size) return { files: [], none: true, reason: `${relevant.length} changed source file(s), no test imports them` }
  return { files: [...affected].sort(), total: tests.length, reason: `${affected.size} of ${tests.length} test file(s) import the ${relevant.length} changed file(s)` }
}

const closures = new WeakMap<ImportGraph, Map<string, Set<string>>>()
/** Whether `file` is reachable from `entry` through imports (memoized per graph). */
function closureHas(graph: ImportGraph, entry: string, file: string): boolean {
  let byEntry = closures.get(graph)
  if (!byEntry) closures.set(graph, (byEntry = new Map()))
  let reach = byEntry.get(entry)
  if (!reach) {
    // plain reachability: do not widen on unresolved files here (that is what this check is deciding)
    reach = new Set<string>()
    const stack = [entry]
    while (stack.length) { const f = stack.pop()!; if (reach.has(f)) continue; reach.add(f); for (const n of graph.edges.get(f) ?? []) stack.push(n) }
    byEntry.set(entry, reach)
  }
  return reach.has(file)
}
