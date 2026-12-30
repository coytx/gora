// The FIXED TypeScript index on the same inputs as examples/beside.rs: passes, and what reads and saves wait for
// meanwhile. Run through `run-fixed.py` (ts.sh only sees the older tree).
import * as fs from "node:fs"
import { join } from "node:path"
import { performance } from "node:perf_hooks"
import Database from "better-sqlite3"
import { createSharedFileIndex } from "/src/src/server/finder/shared-files"
import { startServerSharedFiles, SHARED_FILES_IGNORED_DIRECTORIES as IGN, sharedFilesIgnoredPaths } from "/src/src/server/shared-files-runtime"

const B = "/golden/files-sync/bench"
const median = (a: number[]) => [...a].sort((x, y) => x - y)[a.length >> 1]!
const report = (what: string, times: number[], extra = "") => console.log(`BENCH ${what} | ${median(times).toFixed(2)} ms | ${times.map((t) => t.toFixed(1)).join(" ")} ${extra}`)
const timed = async (what: string, fn: () => unknown) => { const times: number[] = []; for (let i = 0; i < 5; i++) { const t = performance.now(); await fn(); times.push(performance.now() - t) } report(what, times) }
const mainDb = () => { const db = new Database(":memory:"); db.exec("CREATE TABLE assets(external_path TEXT); CREATE TABLE space_sources(local_path TEXT, extraction_status TEXT)"); return db }
const start = (profileRoot: string, filesRoot: string) => startServerSharedFiles({ profileRoot, filesRoot, sqlite: mainDb(), helperPath: "/src/src/server/finder/posix-commit.py", watch: false, log: () => {} })

/** A read every 2 ms while `pass` runs: how late each was answered. */
async function reading(read: () => unknown, pass: () => Promise<unknown>) {
  const late: number[] = []
  let done = false
  const running = pass().then(() => { done = true })
  while (!done) {
    const began = performance.now()
    await new Promise((r) => setTimeout(r, 2))
    read()
    late.push(Math.max(0, performance.now() - began - 2))
  }
  await running
  return late
}
const lateness = (what: string, runs: number[][]) => {
  report(`${what}: longest wait of a read`, runs.map((r) => Math.max(...r)))
  report(`${what}: median wait of a read`, runs.map(median), `(${median(runs.map((r) => r.length))} reads answered per pass)`)
}

async function main() {
  const files = join(B, "files"), ws = join(files, "workspaces")
  fs.rmSync(B, { recursive: true, force: true })
  fs.mkdirSync(join(files, "library"), { recursive: true })
  const made: string[] = []
  const put = (path: string, data: string) => { fs.writeFileSync(path, data); made.push(path) }
  for (let d = 0; d < 200; d++) {
    const dir = join(ws, `p${d % 20}`, `s${d}`); fs.mkdirSync(dir, { recursive: true })
    for (let i = 0; i < 100; i++) put(join(dir, `report-${d}-${i}.txt`), "a".repeat((d * 100 + i) % 700))
  }
  fs.mkdirSync(join(ws, "wide"))
  for (let i = 0; i < 20000; i++) put(join(ws, "wide", `File ${i}.txt`), "x")
  let n = 0
  await timed("first pass + persist, 40k files", async () => { const s = await start(join(B, `profile-${++n}`), files); s.stop() })
  const service = await start(join(B, `profile-${n}`), files)
  const index = service.index
  await timed("unchanged pass, 40k files", () => index.reconcileQuiet())
  const id = index.getByPath("workspaces", "wide/File 19999.txt")!.id
  const read = () => index.get(id)
  const unchanged = []
  for (let i = 0; i < 5; i++) unchanged.push(await reading(read, () => index.reconcileQuiet()))
  lateness("during an unchanged pass, 40k", unchanged)
  const changed = [], times = []
  for (let i = 0; i < 5; i++) {
    for (let at = i; at < made.length; at += 10) fs.appendFileSync(made[at]!, "more")
    const t = performance.now()
    changed.push(await reading(read, () => index.reconcileQuiet()))
    times.push(performance.now() - t)
  }
  report("pass over 4,000 changed of 40k files", times)
  lateness("during that pass", changed)
  // The save itself is not compared (its helper does not run in ts.sh's image): what waits for the pass is measured.
  const target = index.getByPath("workspaces", "p0/s0/report-0-1.txt")!.id
  const versions: number[] = [], refreshes: number[] = []
  for (let i = 0; i < 5; i++) {
    for (const [times, call] of [[versions, () => index.readVersion(target)], [refreshes, () => index.refresh([{ rootId: "workspaces", relativePath: "p3/s3" }])]] as const) {
      const pass = index.reconcileQuiet()
      await new Promise((r) => setTimeout(r, 5))
      const t = performance.now()
      await call()
      times.push(performance.now() - t)
      await pass
    }
  }
  report("readVersion of one file asked during a pass, 40k", versions)
  report("scoped refresh of one folder asked during a pass, 40k", refreshes)
  service.stop()

  const real = createSharedFileIndex({ roots: [{ id: "workspaces", path: "/data/sample-design", writable: false }], ignoredDirectoryNames: [...IGN], ignoredPaths: sharedFilesIgnoredPaths({}) })
  await real.reconcileQuiet()
  console.log("records in the design folder", real.size())
  await timed("unchanged pass, design folder", () => real.reconcileQuiet())
  const last = real.page({ limit: 1, offset: real.size() - 1 }).records[0]!.id
  const realReads = []
  for (let i = 0; i < 5; i++) realReads.push(await reading(() => real.get(last), () => real.reconcileQuiet()))
  lateness("during an unchanged pass, design folder", realReads)
  fs.rmSync(B, { recursive: true, force: true })
}
main().catch((error) => { console.error(error); process.exit(1) })
