// Golden dumps from the ORIGINAL code for gora-files. Usage: golden.ts pure|scenario|takeover|drive|real
import { createHash, randomUUID } from "node:crypto"
import * as fs from "node:fs"
import { join, dirname, basename, extname } from "node:path"
import Database from "better-sqlite3"
import { isOrdinarySharedPath, createPathIgnore, pathIgnoreSignature, isIgnoredIndexPath, isIgnoredIndexDirectory, createSharedFileIndex } from "/src/src/server/finder/shared-files"
import { startServerSharedFiles, SHARED_FILES_IGNORED_DIRECTORIES as IGN, sharedFilesIgnoredPaths } from "/src/src/server/shared-files-runtime"
import { createFileManager, fileCategory, permissionString, fileVersion } from "/src/src/server/file-manager/core"
import { createFileJobs } from "/src/src/server/file-manager/jobs"
import { mimeFromName } from "/src/src/main/lib/assets/mime"

const G = "/golden/files"
const out = (name: string, value: unknown) => { fs.mkdirSync(G, { recursive: true }); fs.writeFileSync(join(G, name), JSON.stringify(value)); console.log("wrote", name, fs.statSync(join(G, name)).size) }
const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
let seed = 7
const rnd = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
const pick = <T>(a: readonly T[]) => a[Math.floor(rnd() * a.length)]!

const ODD = ["a", "A", "b", "file2", "file10", "file02", "File 2", "ё", "е", "Ёж", "ежи", "й", "и", "и\u0306", "é", "e\u0301", "ß", "ss", "İ", "i", "I", "ı", "Σ", "ς", "σ", "ΟΔΟΣ", "1", "2", "10", "01", "001", "v1.2.10", "v1.2.9", "_x", "-x", " x", "x ", ".x", "x.", "x..y", "😀", "𝔸", "ａ", "Ａ", "①", "½", "٣", "३", "а-б", "а б", "а_б", "аб", "АБ", "zzz", "Я", "я", "!", "#", "$", "~", "{a}", "(1)", "[2]", "file (2).txt", "file (10).txt", "Makefile", "README.md", "x.PNG", "y.Jpeg", "z.tar.gz", "noext", ".hidden.ts", "a\tb", "a\u00a0b", "a\u200bb", "ﬁ", "fi", "Ⅻ", "XII", "㍿"]
const RISKY = [".env", ".env.local", ".env.", ".env\nx", "x.env", ".ENV", "secret.key", "a.pem", "a.PEM", "b.p12", "c.pfx", "id_rsa", "id_rsa.pub", "ID_ED25519", "credentials", "credentials.json", "Credentials.JSON", ".git", ".ssh", ".aws", ".netrc", ".npmrc", ".gora-write-abc", ".gora-write-", ".gora-write", "vault", "vault-staging", "service-account.json", "serviceaccount-prod.json", "token.json", "keystore.jks", ".pypirc", ".docker", "config.json", ".kube", "a/.git/b", "a/b/.env", "a//b", "a/./b", "a/../b", "..", ".", "", "a/", "/a", "a\\b", "a\0b", "a\u2028b"]

function pure() {
  const paths = [...ODD, ...RISKY, ...ODD.map(n => `dir/${n}`), ...RISKY.map(n => `dir/${n}`), ...RISKY.map(n => `${n}/file`)]
  const ordinary = paths.map(p => [p, isOrdinarySharedPath(p)])
  const patterns = ["**/chromium-src", " **/.claude/worktrees// ", "**/.worktrees", "workspaces/big/data", "library/x/", "**/", "", "  ", "workspaces"]
  const ignore = createPathIgnore(patterns)
  const probes = ["chromium-src", "a/chromium-src", "a/chromium-src/b", "a/chromium-srcx/b", "a/xchromium-src/b", ".claude/worktrees", "p/.claude/worktrees/w/f", ".worktrees/a", "big/data", "big/data/f", "big/datax/f", "x", "x/f", "node_modules/x", "a/node_modules/x", "a/node_modules", "node_modules", "", "/x", "a//x", "big", "data"]
  const names = new Set(IGN)
  const ignores = ["workspaces", "library"].flatMap(root => probes.map(p => [root, p, ignore.directory(root, p), ignore.file(root, p), isIgnoredIndexPath(root, p, names, ignore), isIgnoredIndexDirectory(root, p, names, ignore)]))
  const signatures = [[[...IGN], sharedFilesIgnoredPaths({})], [[...IGN], sharedFilesIgnoredPaths({ GORA_SHARED_FILES_IGNORE_PATHS: " a/b, ,**/ё\n**/😀\t,workspaces/z " } as never)], [["b", "a", "ё", "😀", "\uffff"], ["z\"\\\n\u2028"]]]
    .map(([n, p]) => ({ names: n, patterns: p, signature: pathIgnoreSignature(n!, p!) }))
  const env = [undefined, "", " a/b, ,**/ё\n**/😀\t,workspaces/z ", "a,a\r\nb"].map(v => [v ?? null, sharedFilesIgnoredPaths({ GORA_SHARED_FILES_IGNORE_PATHS: v } as never)])
  const collator = new Intl.Collator("ru", { numeric: true, sensitivity: "base" })
  const real: string[] = []
  const walk = (dir: string, depth: number) => {
    if (real.length > 30000) return
    let entries: fs.Dirent[]; try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (e.name.startsWith(".") || e.name === "node_modules") continue
      real.push(e.name)
      if (e.isDirectory() && depth < 7) walk(join(dir, e.name), depth + 1)
    }
  }
  walk("/data/sample-code", 0); walk("/data/sample-design", 0); walk("/src/src", 0)
  const alphabet = [..."aAbBzZ019 _-.()[]!ёЁеЕйЙиИяЯßİıΣςσéÉ😀𝔸①½٣३\u0301\u0306\u00a0\u200b"]
  const random = Array.from({ length: 3000 }, () => Array.from({ length: 1 + Math.floor(rnd() * 6) }, () => pick(alphabet)).join(""))
  const unsorted = [...new Set([...ODD, ...real, ...random])]
  const sorted = [...unsorted].sort(collator.compare)
  // Signs of neighbouring pairs tell ties from order.
  const ties = sorted.slice(1).map((name, i) => collator.compare(sorted[i]!, name) === 0 ? 1 : 0)
  const lowerSource: string[] = []
  for (let c = 0; c <= 0x10ffff; c++) if (c < 0xd800 || c > 0xdfff) { const s = String.fromCodePoint(c); if (s.toLocaleLowerCase("ru") !== s) lowerSource.push(s) }
  const lower = [...lowerSource, ...ODD, "AΣ", "ΣA", "AΣ.B", "AΣ'B", "Σ", "ΟΔΟΣ ΟΔΟΣ", "İSTANBUL"].map(s => [s, s.toLocaleLowerCase("ru"), s.toLowerCase()])
  const trims = ["\ufeffa\ufeff", "\u0085a\u0085", "\u180ea", "\u3000a\u2028", "\u00a0 a \t\r\n\v\f", "\u200ba", "\u001ca\u001f", "\u1680a\u2000\u200a\u202f\u205f"].map(s => [s, s.trim()])
  const fileNames = [...ODD, ...RISKY.filter(n => !n.includes("/") && n), "png jpg jpeg gif webp heic heif avif bmp svg ico tif tiff raw cr2 nef dng mp4 m4v mov webm mkv avi wmv flv 3gp mts mp3 m4a aac wav ogg opus flac aif aiff wma pdf doc docx odt rtf pages epub djvu fb2 xls xlsx ods csv tsv numbers ppt pptx odp key zip tar gz tgz bz2 xz 7z rar zst iso dmg js mjs cjs jsx ts tsx py rb go rs java kt swift c h cc cpp hpp cs php sh bash zsh sql htm html css scss less vue svelte json yaml yml toml xml ini conf lua dart r pl ex exs txt md markdown log rst org tex srt vtt unknown"].flatMap(n => n.includes(" jpg ") ? n.split(" ").flatMap(e => [`f.${e}`, `F.${e.toUpperCase()}`, `.${e}`]) : [n])
  const kinds = fileNames.map(n => [n, mimeFromName(n), fileCategory({ name: n, kind: "file" }), extname(n)])
  const modes = Array.from({ length: 4096 }, (_, m) => permissionString(m))
  const versions = [[0, 0], [5, 1.5], [5, 2.5], [5, -1.5], [5, 1766650000123.4999], [123456789, 1766650000123.5]].map(([s, m]) => [s, m, fileVersion(s!, m!)])
  out("pure.json", { ordinary, patterns, ignores, signatures, env, unsorted, sorted, ties, lower, trims, kinds, modes, versions })
}

// ---- scenario -------------------------------------------------------------
type Op = Record<string, unknown> & { op: string }
function apply(base: string, op: Op) {
  const at = (root: unknown, path: unknown) => join(base, root as string, path as string)
  try {
    switch (op.op) {
      case "write": fs.mkdirSync(dirname(at(op.root, op.path)), { recursive: true }); fs.writeFileSync(at(op.root, op.path), op.data as string); break
      case "replace": { const t = at(op.root, op.path); fs.writeFileSync(`${t}.tmp~`, op.data as string); fs.renameSync(`${t}.tmp~`, t); break }
      case "rename": fs.mkdirSync(dirname(at(op.toRoot, op.to)), { recursive: true }); fs.renameSync(at(op.root, op.path), at(op.toRoot, op.to)); break
      case "remove": fs.rmSync(at(op.root, op.path), { recursive: true, force: true }); break
      case "link": fs.linkSync(at(op.root, op.path), at(op.root, op.to)); break
      case "symlink": fs.symlinkSync(op.target as string, at(op.root, op.path)); break
      case "mkdir": fs.mkdirSync(at(op.root, op.path), { recursive: true }); break
      case "touch": fs.utimesSync(at(op.root, op.path), new Date(1_700_000_000_000), new Date(1_700_000_000_000)); break
      case "chmod": fs.chmodSync(at(op.root, op.path), op.mode as number); break
    }
  } catch { /* the same failure happens on both sides */ }
}

async function scenario() {
  const runs: unknown[] = []
  for (let run = 0; run < 24; run++) {
    seed = 1000 + run
    const base = `/tmp/scn${run}`
    const roots = ["workspaces", "library"].map(id => ({ id, path: join(base, id), writable: true }))
    for (const root of roots) fs.mkdirSync(root.path, { recursive: true })
    const ids = new Map<string, number>()
    const num = (id: string) => ids.get(id) ?? (ids.set(id, ids.size), ids.size - 1)
    let batch: unknown[] = []
    const limits = run % 6 === 5 ? { maxDirectoryEntries: 6, maxDepth: 3, maxScannedFiles: 30 } : {}
    const limited: unknown[] = []
    const make = (initialRecords?: never[]) => createSharedFileIndex({
      roots, ignoredDirectoryNames: [...IGN], ignoredPaths: sharedFilesIgnoredPaths({}), ...limits, initialRecords,
      onUnreadable: (path) => { limited.push(["unreadable", path.slice(base.length)]) },
      onLimit: ({ kind, path }) => { limited.push([kind, path.slice(base.length)]) },
      onChange: (changes) => { batch.push(changes.map(c => [c.kind, num(c.after.id), c.before ? [c.before.rootId, c.before.relativePath, c.before.state] : null, [c.after.rootId, c.after.relativePath, c.after.state, c.after.size, c.after.sha256]])) },
    })
    const index = make()
    const dirs = ["", "d1", "d1/d2", "d1/d2/d3", "d1/d2/d3/d4", "папка", "x y", "node_modules", "p/.claude/worktrees", "chromium-src", ".git", ".ssh", "e1", "e2"]
    const names = ["a.txt", "b.txt", "c", "ё.md", "file2", "file10", ".env", "k.pem", "z.png", "data.json", ".gora-write-zz", "😀", "Ｚ", "\uffffz", "m1", "m2", "m3", "m4"]
    const rel = () => { const d = pick(dirs); const n = pick(names); return d ? `${d}/${n}` : n }
    const existing = () => {
      const files: [string, string][] = [], folders: [string, string][] = []
      for (const root of roots) {
        const walk = (p: string) => { let es: fs.Dirent[]; try { es = fs.readdirSync(join(root.path, p), { withFileTypes: true }) } catch { return } for (const e of es) { const c = p ? `${p}/${e.name}` : e.name; if (e.isDirectory()) { folders.push([root.id, c]); walk(c) } else files.push([root.id, c]) } }
        walk("")
      }
      return { files, folders }
    }
    const steps: unknown[] = []
    for (let step = 0; step < 40; step++) {
      const ops: Op[] = []
      const count = step === 0 ? 14 : 1 + Math.floor(rnd() * 5)
      const chmodded: Op[] = []
      for (let i = 0; i < count; i++) {
        const { files, folders } = existing()
        const roll = rnd()
        const data = pick(["", "x", "same", "same", "longer content " + step, "ё".repeat(step % 7), "zz".repeat(1 + (step % 3))])
        let op: Op
        if (step === 0 || roll < 0.28 || !files.length) op = { op: "write", root: pick(roots).id, path: rel(), data }
        else if (roll < 0.36) { const [root, path] = pick(files); op = { op: "replace", root, path, data } }
        else if (roll < 0.50) { const [root, path] = pick(files); op = { op: "rename", root, path, toRoot: rnd() < 0.8 ? root : pick(roots).id, to: rel() } }
        else if (roll < 0.57 && folders.length) { const [root, path] = pick(folders); op = { op: "rename", root, path, toRoot: rnd() < 0.8 ? root : pick(roots).id, to: pick(["d1/moved", "moved", "e2/in", "node_modules/m", "d1"]) } }
        else if (roll < 0.68) { const [root, path] = pick(files); op = { op: "remove", root, path } }
        else if (roll < 0.71 && folders.length) { const [root, path] = pick(folders); op = { op: "remove", root, path } }
        else if (roll < 0.78) { const [root, path] = pick(files); op = { op: "link", root, path, to: rel() } }
        else if (roll < 0.81) op = { op: "symlink", root: pick(roots).id, path: rel(), target: "a.txt" }
        else if (roll < 0.85) op = { op: "mkdir", root: pick(roots).id, path: pick(dirs) || "e3" }
        else if (roll < 0.93) { const [root, path] = pick(files); op = { op: "touch", root, path } }
        else if (folders.length && rnd() < 0.5) { const [root, path] = pick(folders); op = { op: "chmod", root, path, mode: 0 }; chmodded.push({ op: "chmod", root, path, mode: 0o755 }) }
        else { const [root, path] = pick(files); op = { op: "chmod", root, path, mode: 0 }; chmodded.push({ op: "chmod", root, path, mode: 0o644 }) }
        sleep(12); apply(base, op); ops.push(op)
      }
      const scopes = step > 0 && rnd() < 0.45 ? Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => {
        const last = ops[Math.floor(rnd() * ops.length)] as { root: string; path: string; to?: string; toRoot?: string }
        const kind = rnd()
        const path = kind < 0.4 ? last.path : kind < 0.6 && last.to ? last.to : kind < 0.8 ? dirname(last.path).replace(/^\.$/, "") : kind < 0.9 ? pick(dirs) : `/${last.path}/`
        return { rootId: rnd() < 0.05 ? "nope" : (kind < 0.6 && last.toRoot) || last.root, relativePath: path }
      }) : null
      batch = []; limited.length = 0
      let error: string | null = null
      try { if (scopes) await index.refresh(scopes); else await index.reconcileQuiet() } catch (e) { error = (e as { code?: string }).code ?? (e as Error).message }
      const records = index.page({ limit: 100000 }).records.map(r => [num(r.id), r.rootId, r.relativePath, r.state, r.size, r.sha256])
      steps.push({ ops, scopes, changes: batch, records, limited: [...limited], error })
      for (const op of chmodded) { apply(base, op); steps.push({ ops: [op], skip: true }) }
    }
    runs.push({ limits, steps })
    fs.rmSync(base, { recursive: true, force: true })
  }
  out("scenario.json", runs)
}

// ---- takeover -------------------------------------------------------------
const mainDb = () => { const db = new Database(":memory:"); db.exec("CREATE TABLE assets(external_path TEXT); CREATE TABLE space_sources(local_path TEXT, extraction_status TEXT)"); return db }
const dump = (file: string) => {
  const db = new Database(file, { readonly: true })
  const rows = (sql: string) => db.prepare(sql).all()
  const value = {
    files: rows("SELECT rowid AS rowid, id, root_id, relative_path, state, identity, size, sha256, version, stat_token FROM shared_files ORDER BY rowid"),
    dirs: rows("SELECT root_id, relative_path FROM shared_dirs ORDER BY root_id, relative_path"),
    meta: rows("SELECT key, value FROM shared_files_meta ORDER BY key"),
    schema: rows("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name"),
  }
  db.close()
  return value
}
const settle = async (ms = 300) => new Promise(r => setTimeout(r, ms))

async function takeover() {
  const home = join(G, "takeover")
  fs.rmSync(home, { recursive: true, force: true })
  const filesRoot = join(home, "files"), profileRoot = join(home, "profile")
  const ws = join(filesRoot, "workspaces"), lib = join(filesRoot, "library")
  for (const d of [ws, lib, profileRoot]) fs.mkdirSync(d, { recursive: true })
  const put = (p: string, data: string) => { fs.mkdirSync(dirname(p), { recursive: true }); fs.writeFileSync(p, data) }
  for (let i = 0; i < 300; i++) put(join(i % 3 ? ws : lib, `p${i % 7}`, i % 5 ? "" : "Sub Папка", `file-${i}.txt`), `content ${i % 40}`)
  put(join(ws, "отчёт квартальный.md"), "r"); put(join(ws, 'q"; DROP.txt'), "q"); put(join(lib, "Отчёты", "x.bin"), "xx"); put(join(ws, "node_modules/dep/i.js"), "ignored")
  fs.mkdirSync(join(ws, "empty/deeper"), { recursive: true })
  const run = async (purgeDelayMs?: number) => {
    const sqlite = mainDb(), logs: string[] = []
    const service = await startServerSharedFiles({ profileRoot, filesRoot, sqlite, helperPath: "/src/src/server/finder/posix-commit.py", watch: false, purgeDelayMs, log: (m) => logs.push(m), onError: (e) => logs.push(String(e)) })
    for (let i = 0; i < 100 && !service.catalog.ready(); i++) await settle(20)
    await settle()
    return { service, logs, sqlite }
  }
  let { service } = await run()
  await service.index.reconcileQuiet()
  service.stop()
  fs.renameSync(join(ws, "p1/file-1.txt"), join(ws, "p1/renamed-1.txt"))
  fs.rmSync(join(ws, "p2/file-2.txt"))
  fs.appendFileSync(join(lib, "p3/file-3.txt"), "more")
  fs.renameSync(join(ws, "p4"), join(lib, "moved-p4"))
  ;({ service } = await run())
  const records = await service.index.reconcile()
  await settle()
  const catalog = service.catalog
  const queries = ["file-1", "отч", "ОТЧ", "Отчёт", '"; DR', "moved", "p4", "Sub", "пап", ".txt", "zzz", "x.bin", "empty", "eeper"]
  const searches: unknown[] = []
  for (const needle of queries) for (const extra of [{}, { rootId: "workspaces" }, { rootId: "library", prefix: "moved-p4" }, { kind: "dir" as const }, { kind: "file" as const }, { minSize: 2, maxSize: 9 }, { prefix: "p1/" }]) {
    const input = { needle: needle.toLowerCase(), limit: 500, ...extra }
    searches.push({ input, hits: catalog.searchNames(input) })
  }
  const totals = catalog.totals!()
  service.stop()
  const db = join(profileRoot, "data", "shared-files-index.db")
  // The checkpointer's own connection may outlive stop(): move the WAL into the file before copying it alone.
  await settle()
  const flush = new Database(db); flush.pragma("wal_checkpoint(TRUNCATE)"); flush.close()
  out("takeover.json", { records, searches, totals, db: dump(db) })

  // Rows below ignored directories, as an older version left them, and the purge of them.
  fs.rmSync("/tmp/purge", { recursive: true, force: true })
  const purgeHome = "/tmp/purge"
  fs.mkdirSync(join(purgeHome, "data"), { recursive: true })
  fs.copyFileSync(db, join(purgeHome, "data", "shared-files-index.db"))
  const raw = new Database(join(purgeHome, "data", "shared-files-index.db"))
  const insert = raw.prepare("INSERT INTO shared_files (id, root_id, relative_path, state, identity, size, sha256, version, stat_token) VALUES (?,?,?,?,?,?,?,?,?)")
  const insertDir = raw.prepare("INSERT OR IGNORE INTO shared_dirs (root_id, relative_path) VALUES (?, ?)")
  raw.transaction(() => {
    for (let i = 0; i < 1500; i++) insert.run(`ign-${i}`, i % 2 ? "workspaces" : "library", i % 3 ? `a/node_modules/x/f${i}` : i % 7 ? `b/.worktrees/w/f${i}` : `kept/f${i}`, i % 11 ? "present" : "missing", `1:${i}:${i}`, i, "s", "v", `1:${i}:1:1:${i}`)
    for (const d of ["a", "a/node_modules", "a/node_modules/x", "b/.worktrees", "c/chromium-src", "kept", "d/.next/cache"]) insertDir.run("workspaces", d)
  })()
  raw.close()
  fs.copyFileSync(join(purgeHome, "data", "shared-files-index.db"), join(home, "purge-input.db"))
  const sqlite = mainDb(), logs: string[] = []
  const second = await startServerSharedFiles({ profileRoot: purgeHome, filesRoot, sqlite, helperPath: "/x", watch: false, purgeDelayMs: 0, log: (m) => logs.push(m) })
  for (let i = 0; i < 450; i++) { await settle(100); if (logs.some(l => l.startsWith("[shared-files] dropped "))) break }
  await settle()
  second.stop()
  const after = dump(join(purgeHome, "data", "shared-files-index.db"))
  out("purge.json", { logs, files: after.files.map((r: any) => [r.id, r.relative_path, r.state]), dirs: after.dirs, meta: after.meta })
}

// ---- drive ------------------------------------------------------------------
const msg = (e: unknown) => ({ error: (e as { code?: string }).code ?? "?", message: (e as Error).message })
const attempt = async <T>(fn: () => Promise<T>) => { try { return await fn() } catch (e) { return msg(e) } }

async function driveCases(filesRoot: string, rootIds: string[], dirs: string[], queries: Array<Record<string, unknown>>, options: { variants: "all" | "few"; catalog?: unknown; stats: string[]; texts: string[] }) {
  const fm = createFileManager({ filesRoot, roots: rootIds.map(id => ({ id, label: id })), trashDir: "/tmp/t", incomingDir: "/tmp/i", versionsDir: "/tmp/v", ignoredDirectoryNames: [...IGN], catalog: options.catalog as never })
  const lists: unknown[] = []
  for (const path of dirs) {
    const variants: Array<Record<string, unknown>> = []
    if (options.variants === "all") for (const sort of ["name", "mtime", "size", "kind"]) for (const direction of ["asc", "desc"]) for (const showHidden of [false, true]) for (const links of [false, true]) variants.push({ path, sort, direction, showHidden, links })
    else variants.push({ path }, { path, sort: "size", direction: "desc" }, { path, sort: "kind" }, { path, sort: "mtime", direction: "desc" })
    variants.push({ path: `/${path}/`, offset: 2, limit: 3, links: true }, { path, offset: 1000000 }, { path, limit: 0 })
    for (const input of variants) lists.push({ input, out: await attempt(() => fm.list(input as never)) })
  }
  const searches: unknown[] = []
  for (const input of queries) searches.push({ input, out: await attempt(() => fm.search(input as never)) })
  const stats: unknown[] = []
  for (const path of options.stats) stats.push({ path, out: await attempt(() => fm.stat(path)) })
  const texts: unknown[] = []
  for (const path of options.texts) {
    for (const max of [undefined, 3, 100000]) texts.push({ path, max: max ?? null, out: await attempt(() => fm.readText({ path, maxBytes: max })) })
    texts.push({ path, note: true, out: await attempt(() => fm.readNote(path)) })
  }
  return { fm, lists, searches, stats, texts }
}

async function du(fm: any, paths: string[]) {
  const jobs = createFileJobs(fm)
  const sizes: unknown[] = []
  for (const path of paths) {
    let record = await attempt(() => jobs.du({ path })) as any
    while (record.state === "running") { await settle(20); record = await jobs.du({ path }) }
    sizes.push({ path, out: record.error ? record : [record.size, record.files, record.dirs] })
  }
  return sizes
}

async function drive() {
  const home = join(G, "drive")
  fs.rmSync(home, { recursive: true, force: true })
  const filesRoot = join(home, "files"), profileRoot = join(home, "profile")
  const ws = join(filesRoot, "workspaces"), lib = join(filesRoot, "library")
  for (const d of [ws, lib, profileRoot]) fs.mkdirSync(d, { recursive: true })
  const put = (p: string, data: string | Buffer) => { fs.mkdirSync(dirname(p), { recursive: true }); fs.writeFileSync(p, data) }
  const odd = join(ws, "odd")
  ODD.forEach((name, i) => { try { if (i % 9 === 4) fs.mkdirSync(join(odd, name), { recursive: true }); else put(join(odd, name), "x".repeat(i % 6)) } catch { /* too odd for the file system */ } })
  RISKY.filter(n => n && !n.includes("/") && !n.includes("\0") && n !== "." && n !== "..").forEach(n => put(join(ws, "risky", n), "r"))
  for (let i = 0; i < 40; i++) put(join(ws, "tree", `d${i % 4}`, `e${i % 3}`, `report-${i}.${pick(["txt", "md", "png", "js", "pdf", "zip"])}`), "z".repeat(i * 7))
  put(join(ws, "tree/node_modules/pkg/report-hidden.js"), "x"); put(join(ws, "tree/.cache/report.txt"), "x"); put(join(ws, "tree/Отчёт/отчёт.md"), "привет")
  put(join(ws, "bin/zero.dat"), Buffer.from([1, 2, 0, 4])); put(join(ws, "bin/bad-utf8.txt"), Buffer.from([0xff, 0xfe, 0x41, 0xc3, 0x28, 0xed, 0xa0, 0x80, 0xf0, 0x9f, 0x98])); put(join(ws, "bin/big.txt"), "a".repeat(600_000)); put(join(ws, "bin/huge.txt"), "b".repeat(4 * 1024 * 1024 + 1)); put(join(ws, "bin/exact.txt"), "b".repeat(9000) + "\0")
  fs.writeFileSync(Buffer.concat([Buffer.from(join(ws, "bin/")), Buffer.from([0x6e, 0xff, 0x2e, 0x74])]), "nonutf8")
  put(join(lib, "shared report.txt"), "s")
  fs.mkdirSync(join(ws, "empty"), { recursive: true })
  put(join(ws, "modes/x.sh"), "#!"); fs.chmodSync(join(ws, "modes/x.sh"), 0o4755); put(join(ws, "modes/y"), "y"); fs.chmodSync(join(ws, "modes/y"), 0o600); fs.mkdirSync(join(ws, "modes/sticky")); fs.chmodSync(join(ws, "modes/sticky"), 0o1777)
  const links = join(ws, "links"); fs.mkdirSync(links)
  const target: Record<string, string> = { infile: "../tree/d0/e0", afile: "../bin/zero.dat", outside: "/etc/hostname", outdir: "/etc", broken: "nowhere", rootlink: "..", lib: "../../library", reserved: "../risky/.env", gora: "../risky/.gora-write-abc", self: "self", "Яlink": "../odd/a", toroot: join(filesRoot, "library/shared report.txt") }
  for (const [n, t] of Object.entries(target)) fs.symlinkSync(t, join(links, n))
  // Distinct, equal and fractional modification times.
  let i = 0
  const stamp = (p: string) => { for (const e of fs.readdirSync(p, { withFileTypes: true })) { const c = join(p, e.name); if (e.isSymbolicLink()) continue; if (e.isDirectory()) stamp(c); try { const t = 1_700_000_000 + (i++ % 17) * 3600 + (i % 3) * 0.0005; fs.utimesSync(c, t, t) } catch { /* non UTF-8 */ } } }
  stamp(filesRoot)
  const sqlite = mainDb()
  const service = await startServerSharedFiles({ profileRoot, filesRoot, sqlite, helperPath: "/x", watch: false, log: () => {} })
  for (let j = 0; j < 100 && !service.catalog.ready(); j++) await settle(20)
  await settle()
  const dirs = ["workspaces", "library", "workspaces/odd", "workspaces/risky", "workspaces/tree", "workspaces/tree/d1", "workspaces/bin", "workspaces/empty", "workspaces/modes", "workspaces/links", "workspaces/links/infile", "workspaces/nope", "nope", "", "workspaces/../library", "workspaces/risky/.env", "workspaces/bin/zero.dat", "workspaces/.ssh"]
  const q: Array<Record<string, unknown>> = [{ query: "report" }, { query: "  REPORT " }, { query: "re" }, { query: "отч" }, { query: "Отчёт" }, { query: "" }, { query: "", kind: "dir" }, { query: "", categories: ["image", "pdf"] }, { query: "report", limit: 3 }, { query: "report", path: "workspaces/tree/d1" }, { query: "report", path: "/workspaces/tree/" }, { query: "report", path: "library" }, { query: "report", minSize: 50, maxSize: 200 }, { query: "d1", kind: "dir" }, { query: "report", kind: "file" }, { query: "report", modifiedAfter: 1_700_010_000_000, modifiedBefore: 1_700_040_000_000 }, { query: "report", showHidden: true }, { query: "file" }, { query: "hidden" }, { query: "cache" }, { query: "xx" }, { query: "😀" }, { query: "ab\u200b" }, { query: "пап" }, { query: "txt", limit: 1000 }, { query: "zzz" }, { query: "e0" }, { query: "x", path: "workspaces/nope" }, { query: "env", showHidden: true }, { query: "link" }]
  const stats = ["workspaces", "library", "workspaces/odd", "workspaces/modes/x.sh", "workspaces/modes/y", "workspaces/modes/sticky", "workspaces/links/infile", "workspaces/links/afile", "workspaces/tree", "workspaces/bin", "workspaces/bin/zero.dat", "workspaces/nope", "workspaces/nope/x", "workspaces/risky/.env", "workspaces/risky/.gora-write-abc", "workspaces/risky", "nope/x", "workspaces/bin/zero.dat/x"]
  const texts = ["workspaces/bin/zero.dat", "workspaces/bin/bad-utf8.txt", "workspaces/bin/big.txt", "workspaces/bin/huge.txt", "workspaces/bin/exact.txt", "workspaces/tree/Отчёт/отчёт.md", "workspaces/empty", "workspaces/links/afile", "workspaces/nope"]
  const walk = await driveCases(filesRoot, ["workspaces", "library"], dirs, q, { variants: "all", stats, texts })
  const withCatalog = await driveCases(filesRoot, ["workspaces", "library"], [], q, { variants: "few", catalog: service.catalog, stats: [], texts: [] })
  const sizes = await du(walk.fm, ["workspaces", "library", "workspaces/tree", "workspaces/links", "workspaces/empty", "workspaces/bin"])
  service.stop()
  out("drive.json", { lists: walk.lists, searches: walk.searches, catalogSearches: withCatalog.searches, stats: walk.stats, texts: walk.texts, sizes })
}

// ---- real data --------------------------------------------------------------
async function real() {
  const index = createSharedFileIndex({ roots: [{ id: "design", path: "/data/sample-design", writable: false }], ignoredDirectoryNames: [...IGN], ignoredPaths: sharedFilesIgnoredPaths({}) })
  const records = (await index.reconcile()).map(r => [r.rootId, r.relativePath, r.state, r.identity, r.size, r.sha256, r.version, r.statToken])
  out("real-index.json", records)
  const dirsOf = (base: string, rel: string, depth: number, max: number, found: string[]) => {
    if (found.length >= max) return found
    found.push(rel)
    if (depth > 0) for (const e of fs.readdirSync(join(base, rel), { withFileTypes: true })) if (e.isDirectory() && !e.name.startsWith(".") && !IGN.includes(e.name)) dirsOf(base, `${rel}/${e.name}`, depth - 1, max, found)
    return found
  }
  const design = await driveCases("/data", ["sample-design"], dirsOf("/data", "sample-design", 3, 60, []), [{ query: "screen" }, { query: "png", limit: 500 }, { query: "", categories: ["image"], limit: 500 }, { query: "json", minSize: 1000 }, { query: "a", path: "sample-design", limit: 500 }], { variants: "few", stats: ["sample-design"], texts: [] })
  const designSizes = await du(design.fm, ["sample-design"])
  const top = fs.readdirSync("/data/sample-code", { withFileTypes: true }).filter(e => e.isDirectory() && !e.name.startsWith(".") && !IGN.includes(e.name)).map(e => `sample-code/${e.name}`).sort()
  const sample = await driveCases("/data", ["sample-code"], ["sample-code", ...top.flatMap(d => dirsOf("/data", d, 1, 8, []))].slice(0, 80), [{ query: "readme" }, { query: ".rs", limit: 500 }, { query: "test", kind: "dir" }, { query: "config", limit: 500 }], { variants: "few", stats: ["sample-code"], texts: [] })
  const sampleSizes = await du(sample.fm, top.slice(0, 12))
  out("real-drive.json", { design: { lists: design.lists, searches: design.searches, stats: design.stats, sizes: designSizes }, sample: { lists: sample.lists, searches: sample.searches, stats: sample.stats, sizes: sampleSizes } })
}

// Every ts.sh run chowns /golden (new ctime, setuid lost): parts that compare ctime or modes are made in one run.
void (async () => { for (const part of process.argv.slice(2)) await ({ pure, scenario, takeover, drive, real } as Record<string, () => unknown>)[part]!() })()
