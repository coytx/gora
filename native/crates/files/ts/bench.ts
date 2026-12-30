// The same operations in the ORIGINAL code, on the same inputs as examples/bench.rs. Usage: bench.ts gen|index|big|drive|png
import { createHash, randomBytes } from "node:crypto"
import * as fs from "node:fs"
import { join, dirname } from "node:path"
import { performance } from "node:perf_hooks"
import Database from "better-sqlite3"
import { createSharedFileIndex } from "/src/src/server/finder/shared-files"
import { startServerSharedFiles, SHARED_FILES_IGNORED_DIRECTORIES as IGN, sharedFilesIgnoredPaths } from "/src/src/server/shared-files-runtime"
import { createFileManager } from "/src/src/server/file-manager/core"
import { createFileJobs } from "/src/src/server/file-manager/jobs"
import { decodePngBitmap } from "/src/src/main/lib/preview-results/png-bitmap"
import { cropPngRows } from "/src/src/main/lib/preview-results/crop"
import { diffRegions } from "/src/src/main/lib/preview-host/shot-diff"

const B = "/golden/files/bench"
const settle = (ms: number) => new Promise(r => setTimeout(r, ms))
const median = (a: number[]) => [...a].sort((x, y) => x - y)[a.length >> 1]!
const report = (what: string, times: number[], extra = "") => console.log(`BENCH ${what} | ${median(times).toFixed(2)} ms | ${times.map(t => t.toFixed(1)).join(" ")} ${extra}`)
const timed = async (what: string, fn: () => unknown, extra = "", reps = 5) => { const times: number[] = []; let last: unknown; for (let i = 0; i < reps; i++) { const t = performance.now(); last = await fn(); times.push(performance.now() - t) } report(what, times, extra); return last }
const rss = () => `${(process.memoryUsage().rss / 1048576).toFixed(0)} MB`
const mainDb = () => { const db = new Database(":memory:"); db.exec("CREATE TABLE assets(external_path TEXT); CREATE TABLE space_sources(local_path TEXT, extraction_status TEXT)"); return db }
const start = (profileRoot: string, filesRoot: string, watch = false) => startServerSharedFiles({ profileRoot, filesRoot, sqlite: mainDb(), helperPath: "/x", watch, log: () => {} })

async function gen() {
  fs.rmSync(B, { recursive: true, force: true })
  const ws = join(B, "files/workspaces")
  fs.mkdirSync(join(B, "files/library"), { recursive: true })
  const pool = randomBytes(8192)
  for (let d = 0; d < 200; d++) {
    const dir = join(ws, `p${d % 20}`, `s${d}`); fs.mkdirSync(dir, { recursive: true })
    for (let i = 0; i < 100; i++) fs.writeFileSync(join(dir, `report-${d}-${i}.${["txt", "md", "js", "png"][i % 4]}`), pool.subarray(0, (d * 100 + i) % 4096))
  }
  fs.mkdirSync(join(ws, "wide"))
  for (let i = 0; i < 20000; i++) fs.writeFileSync(join(ws, "wide", `${["Отчёт", "report", "File", "снимок"][i % 4]} ${(i * 7919) % 20000}.txt`), "x")
  const big = fs.openSync(join(B, "big.bin"), "w"); const block = randomBytes(1 << 20); for (let i = 0; i < 256; i++) fs.writeSync(big, block); fs.closeSync(big)
  // A large index for loading, paging and name search: a million rows.
  const profile = join(B, "million")
  const empty = join(B, "million-files")
  const service = await start(profile, empty); await settle(300); service.stop()
  const db = new Database(join(profile, "data/shared-files-index.db"))
  db.pragma("journal_mode = WAL"); db.pragma("synchronous = OFF")
  const insert = db.prepare("INSERT INTO shared_files (id, root_id, relative_path, state, identity, size, sha256, version, stat_token) VALUES (?,?,?,?,?,?,?,?,?)")
  for (let at = 0; at < 1_000_000; at += 100_000) db.transaction(() => {
    for (let i = at; i < at + 100_000; i++) {
      const hex = i.toString(16).padStart(12, "0"), sha = createHash("sha256").update(hex).digest("hex")
      const token = `64768:${1000000 + i}:1798000000123456789:1798000000123456789:${i % 90000}`
      insert.run(`00000000-0000-4000-8000-${hex}`, i % 5 ? "workspaces" : "library", `project-${i % 300}/src/module-${i % 41}/component-${i}.${["ts", "tsx", "json", "png"][i % 4]}`, "present", `64768:${1000000 + i}:1797000000000000001`, i % 90000, sha, sha, token)
    }
  })()
  db.pragma("wal_checkpoint(TRUNCATE)"); db.close()
  console.log("generated; db bytes", fs.statSync(join(profile, "data/shared-files-index.db")).size)
}

async function index() {
  const files = join(B, "files")
  let n = 0
  await timed("first pass + persist, 40k files", async () => { const service = await start(join(B, `profile-ts-${++n}`), files); service.stop() })
  const service = await start(join(B, `profile-ts-${n}`), files)
  await timed("unchanged pass, 40k files", () => service.index.reconcileQuiet())
  service.stop()
  await timed("start: load + unchanged pass, 40k files", async () => { const s = await start(join(B, `profile-ts-${n}`), files); s.stop() })
  const design = () => createSharedFileIndex({ roots: [{ id: "design", path: "/data/sample-design", writable: false }], ignoredDirectoryNames: [...IGN], ignoredPaths: sharedFilesIgnoredPaths({}) })
  let held = design(); await held.reconcileQuiet()
  await timed("first pass (hashing), design folder", async () => { held = design(); await held.reconcileQuiet() })
  await timed("unchanged pass, design folder", () => held.reconcileQuiet())
  for (let i = 1; i <= n; i++) fs.rmSync(join(B, `profile-ts-${i}`), { recursive: true, force: true })
}

async function big() {
  const profile = join(B, "million"), empty = join(B, "million-files")
  const roots = ["workspaces", "library"].map(r => join(empty, r))
  // Unreadable roots: a pass does all its bookkeeping and changes nothing.
  for (const r of roots) fs.chmodSync(r, 0)
  const before = process.memoryUsage().rss
  let t = performance.now()
  const service = await start(profile, empty, true)
  report("load 1,000,000 rows", [performance.now() - t], `rss ${rss()} (was ${(before / 1048576).toFixed(0)} MB)`)
  await service.index.reconcileQuiet()
  await timed("full pass over 1,000,000 records (no disk)", () => service.index.reconcileQuiet(), `rss after ${rss()}`)
  const id = "00000000-0000-4000-8000-0000000c3500"
  await timed("get by id x100", () => { for (let i = 0; i < 100; i++) service.index.get(id) })
  await timed("get by path x100", () => { for (let i = 0; i < 100; i++) service.index.getByPath("workspaces", "project-99/src/module-9/component-999999.png") })
  await timed("page of 20000 records at offset 500000", () => service.index.page({ offset: 500000, limit: 20000 }))
  await timed("scoped refresh of one folder", () => service.index.refresh([{ rootId: "workspaces", relativePath: "project-7/src/module-3" }]))
  for (const needle of ["component-99999", "module-3", "onent-123", "zzzzzz"]) {
    const hits = await timed(`catalog search "${needle}" (limit 2000)`, () => service.catalog.searchNames({ needle, limit: 2000 })) as unknown[]
    console.log("hits", hits.length)
  }
  service.stop()
  for (const r of roots) fs.chmodSync(r, 0o770)
  process.exit(0)
}

async function drive() {
  const fm = createFileManager({ filesRoot: join(B, "files"), roots: [{ id: "workspaces", label: "w" }, { id: "library", label: "l" }], trashDir: "/tmp/t", incomingDir: "/tmp/i", versionsDir: "/tmp/v", ignoredDirectoryNames: [...IGN] })
  for (const sort of ["name", "mtime"] as const) await timed(`list 20000 entries, sort ${sort}`, () => fm.list({ path: "workspaces/wide", sort, limit: 500 }))
  const jobs = createFileJobs(fm)
  const du = async (m: ReturnType<typeof createFileJobs>, path: string) => { let r = await m.du({ path, refresh: true }); while (r.state === "running") { await settle(1); r = await m.du({ path }) } return [r.size, r.files, r.dirs] }
  console.log(await timed("folder size, 60k files", () => du(jobs, "workspaces")))
  const sample = createFileManager({ filesRoot: "/data", roots: [{ id: "sample-code", label: "sample-code" }], trashDir: "/tmp/t2", incomingDir: "/tmp/i2", versionsDir: "/tmp/v2", ignoredDirectoryNames: [...IGN] })
  const sampleJobs = createFileJobs(sample)
  const top = fs.readdirSync("/data/sample-code", { withFileTypes: true }).filter(e => e.isDirectory() && !e.name.startsWith(".")).map(e => e.name)
  for (const needle of ["zzqqzz", "readme"]) { const hits = await timed(`walk search "${needle}" over /data/sample-code`, () => sample.search({ query: needle })) as unknown[]; console.log("hits", hits.length) }
  let best = "", most = 0
  for (const name of top) { const [, files] = await du(sampleJobs, `sample-code/${name}`) as number[]; if (files! > most && files! < 150000) { most = files!; best = name } }
  console.log("du target", best, await timed(`folder size, sample subfolder of ${most} files`, () => du(sampleJobs, `sample-code/${best}`)))
}

async function png() {
  const files: string[] = []
  const walk = (p: string) => { for (const e of fs.readdirSync(p, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) { const c = join(p, e.name); if (e.isDirectory()) walk(c); else if (e.isFile() && /\.png$/i.test(e.name)) files.push(c) } }
  walk("/data/sample-design")
  const pictures = files.filter((_, i) => i % 9 === 0).map(f => fs.readFileSync(f))
  const what = `${pictures.length} design pictures`
  let bitmaps = pictures.map(p => decodePngBitmap(p)!)
  await timed(`decode ${what}`, () => { bitmaps = pictures.map(p => decodePngBitmap(p)!) })
  let bytes = 0
  await timed(`crop ${what}`, () => { bytes = 0; for (const p of pictures) bytes += cropPngRows(p, 100, 800)?.length ?? 0 })
  console.log("BENCH crop output bytes", bytes)
  await timed(`diff ${bitmaps.length - 1} pairs`, () => { for (let i = 1; i < bitmaps.length; i++) diffRegions(bitmaps[i - 1]!, bitmaps[i]!) })
  const hashFile = async (path: string) => { const hash = createHash("sha256"); for await (const chunk of fs.createReadStream(path)) hash.update(chunk); return hash.digest("hex") }
  console.log(await timed("sha256 of a 256 MB file (cached)", () => hashFile(join(B, "big.bin"))))
}

const part = process.argv[2]!
void (async () => { await ({ gen, index, big, drive, png } as Record<string, () => Promise<void>>)[part]!() })()
