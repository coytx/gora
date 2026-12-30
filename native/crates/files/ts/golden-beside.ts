// Golden dumps of the FIXED shared-files.ts for what happens beside a full pass. Run through `run-fixed.py`
// (ts.sh only sees the older tree).
import { createSharedFileIndex } from "/src/src/server/finder/shared-files"
const nfs: typeof import("node:fs") = require("node:fs")
const nfsp = require("node:fs/promises")
const np: typeof import("node:path") = require("node:path")

/** While set, a listed directory "slow" does not return: a full pass caught in the middle of its walk. */
let gate: { entered: () => void; wait: Promise<void> } | null = null
const listDirectory = nfsp.readdir
nfsp.readdir = async (path: unknown, options: unknown) => {
  const result = await listDirectory(path, options)
  if (gate && String(path).endsWith("/workspaces/slow")) { const held = gate; gate = null; held.entered(); await held.wait }
  return result
}

let seed = 7
const rnd = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
const pick = <T>(a: readonly T[]) => a[Math.floor(rnd() * a.length)]!
const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

type Op = Record<string, string> & { op: string }
function applyOp(base: string, op: Op) {
  const at = (root: string, path: string) => np.join(base, root, path)
  try {
    switch (op.op) {
      case "write": nfs.mkdirSync(np.dirname(at(op.root!, op.path!)), { recursive: true }); nfs.writeFileSync(at(op.root!, op.path!), op.data!); break
      case "replace": { const t = at(op.root!, op.path!); nfs.writeFileSync(`${t}.tmp~`, op.data!); nfs.renameSync(`${t}.tmp~`, t); break }
      case "rename": nfs.mkdirSync(np.dirname(at(op.toRoot!, op.to!)), { recursive: true }); nfs.renameSync(at(op.root!, op.path!), at(op.toRoot!, op.to!)); break
      case "remove": nfs.rmSync(at(op.root!, op.path!), { recursive: true, force: true }); break
      case "link": nfs.linkSync(at(op.root!, op.path!), at(op.root!, op.to!)); break
      case "touch": nfs.utimesSync(at(op.root!, op.path!), new Date(1_700_000_000_000), new Date(1_700_000_000_000)); break
    }
  } catch { /* the same failure happens on both sides */ }
}

const DIRS = ["", "a", "a/b", "m", "slow", "slow/in", "z", "z/deep"]
const NAMES = ["f0", "f1", "f2", "f3.md", "f4", "ё", "k.pem"]
const rel = () => { const d = pick(DIRS); const n = pick(NAMES); return d ? `${d}/${n}` : n }

function randomOp(base: string, step: number): Op {
  const files: [string, string][] = [], folders: [string, string][] = []
  for (const root of ["workspaces", "library"]) {
    const walk = (p: string) => { for (const e of nfs.readdirSync(np.join(base, root, p), { withFileTypes: true })) { const c = p ? `${p}/${e.name}` : e.name; if (e.isDirectory()) { folders.push([root, c]); walk(c) } else files.push([root, c]) } }
    walk("")
  }
  const movable = folders.filter(([, p]) => !p.startsWith("slow"))
  const roll = rnd()
  const data = pick(["", "x", "same", "same", `longer content ${step}`, "zz".repeat(1 + (step % 3))])
  if (roll < 0.28 || !files.length) return { op: "write", root: pick(["workspaces", "workspaces", "library"]), path: rel(), data }
  if (roll < 0.38) { const [root, path] = pick(files); return { op: "replace", root, path, data } }
  if (roll < 0.58) { const [root, path] = pick(files); return { op: "rename", root, path, toRoot: rnd() < 0.85 ? root : pick(["workspaces", "library"]), to: rel() } }
  if (roll < 0.64 && movable.length) { const [root, path] = pick(movable); return { op: "rename", root, path, toRoot: root, to: pick(["moved", "m/in", "z/moved", "a"]) } }
  if (roll < 0.78) { const [root, path] = pick(files); return { op: "remove", root, path } }
  if (roll < 0.82 && movable.length) { const [root, path] = pick(movable); return { op: "remove", root, path } }
  if (roll < 0.88) { const [root, path] = pick(files); return { op: "link", root, path, to: rel() } }
  const [root, path] = pick(files)
  return { op: "touch", root, path }
}

async function beside() {
  const runs: unknown[] = []
  for (let run = 0; run < 70; run++) {
    seed = 5000 + run
    const base = `/tmp/beside${run}`
    const roots = ["workspaces", "library"].map((id) => ({ id, path: np.join(base, id), writable: true }))
    for (const root of roots) nfs.mkdirSync(root.path, { recursive: true })
    nfs.mkdirSync(np.join(base, "workspaces/slow"))
    const ids = new Map<string, number>()
    const num = (id: string) => ids.get(id) ?? (ids.set(id, ids.size), ids.size - 1)
    const cap = run % 3 === 0 ? 2 : null
    const retaining = run % 2 === 1
    let kept = 0, changes: unknown[] = []
    const index = createSharedFileIndex({
      roots, ...(cap === null ? {} : { maxMissingRecords: cap }),
      ...(retaining ? { commitReplacement: async ({ root, relativePath, stageName }: { root: string; relativePath: string; stageName: string }) => {
        const target = np.join(root, relativePath)
        const retainedName = `kept-${kept++}-${np.basename(target)}`
        nfs.renameSync(target, np.join(np.dirname(target), retainedName))
        nfs.renameSync(np.join(np.dirname(target), stageName), target)
        return { retainedName }
      } } : {}),
      onChange: (found) => { changes.push(...found.map((c) => [c.kind, num(c.after.id), c.before ? [c.before.rootId, c.before.relativePath, c.before.state] : null, [c.after.rootId, c.after.relativePath, c.after.state, c.after.size, c.after.sha256]])) },
    })
    const state = () => {
      const found = { changes, records: index.page({ limit: 100000 }).records.map((r) => [num(r.id), r.rootId, r.relativePath, r.state, r.size, r.sha256]) }
      changes = []
      return found
    }
    const actions: unknown[] = []
    const external = (step: number) => { const op = randomOp(base, step); sleep(12); applyOp(base, op); return op }
    const setup: Op[] = []
    for (let i = 0; i < 16; i++) { const op: Op = { op: "write", root: pick(["workspaces", "workspaces", "library"]), path: rel(), data: pick(["x", "same", `n${i}`]) }; sleep(12); applyOp(base, op); setup.push(op) }
    await index.reconcileQuiet()
    const second = Array.from({ length: 3 }, (_, i) => external(i))
    await index.reconcileQuiet()
    const started = state()
    const before = Array.from({ length: Math.floor(rnd() * 7) }, (_, i) => external(10 + i))

    let release!: () => void, entered!: () => void
    const inside = new Promise<void>((done) => { entered = done })
    gate = { entered, wait: new Promise<void>((done) => { release = done }) }
    const pass = index.reconcileQuiet()
    await inside
    const pending: Promise<void>[] = []
    const results: unknown[] = []
    const call = async (at: number, operation: () => Promise<unknown>) => {
      const task = operation().then((value) => { results[at] = value }, (error) => { results[at] = { error: (error as { code?: string }).code ?? (error as Error).message } })
      const waited = await Promise.race([task.then(() => false), new Promise<boolean>((done) => setTimeout(() => done(true), 400))])
      if (waited) pending.push(task)
      return waited
    }
    const shown = (r: { id: string; relativePath: string; state: string; sha256: string }) => ({ id: num(r.id), path: r.relativePath, state: r.state, sha256: r.sha256 })
    const count = 1 + Math.floor(rnd() * 9)
    for (let at = 0; at < count; at++) {
      const roll = rnd()
      const records = index.snapshot()
      if (roll < 0.45 || !records.length) { actions.push({ external: external(20 + at) }); continue }
      const target = pick(records)
      const where = { id: num(target.id), path: target.relativePath }
      if (roll < 0.62) {
        const scopes = Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => { const r = pick(records); return { rootId: r.rootId, relativePath: pick([r.relativePath, np.dirname(r.relativePath).replace(/^\.$/, ""), rel(), pick(DIRS)]) } })
        const waited = await call(at, () => index.refresh(scopes).then(() => null))
        actions.push({ refresh: scopes, waited })
      } else if (roll < 0.78) {
        const waited = await call(at, () => index.readVersion(target.id).then((r) => ({ record: shown(r.record), data: Buffer.from(r.data).toString("utf8") })))
        actions.push({ read: where, waited })
      } else {
        const stale = rnd() < 0.15
        const data = `saved ${run}.${at}`
        const waited = await call(at, async () => {
          const version = stale ? "0".repeat(64) : (await index.readVersion(target.id)).version
          return shown(await index.writeIfVersion(target.id, version, Buffer.from(data)))
        })
        actions.push({ save: where, stale, data, waited })
      }
    }
    release()
    await pass
    await Promise.all(pending)
    const merged = state()
    await index.reconcileQuiet()
    runs.push({ cap, retaining, setup, second, before, actions, results, started, merged, settled: state() })
    nfs.rmSync(base, { recursive: true, force: true })
  }
  nfs.mkdirSync("/golden/files-sync", { recursive: true })
  nfs.writeFileSync("/golden/files-sync/beside.json", JSON.stringify(runs))
  console.log("wrote beside.json", runs.length, nfs.statSync("/golden/files-sync/beside.json").size)
}
beside().catch((error) => { console.error(error); process.exit(1) })
