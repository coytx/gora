/**
 * Goldens of gora-jobs: what the TypeScript does, written to /golden/jobs/ (run with ts.sh).
 * The Rust side (tests/parity.rs) performs the same operations and compares.
 */
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync, createWriteStream } from "node:fs"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { Readable } from "node:stream"
import { deflateRawSync } from "node:zlib"
import { expandBraces, isIgnored, isValidGlob, matchGlob } from "/src/src/main/lib/verify/glob"
import { defaultToolchain, hashEnv, isDockerCommand, isExternalCommand, parseCommand, parseProbe, sha } from "/src/src/main/lib/verify/command"
import { computeFingerprint, isConfigCode, selectInputs, snapshotTree } from "/src/src/main/lib/verify/fingerprint"
import { changedFiles, isTestFile, scopeTests, sourceOfTest } from "/src/src/main/lib/verify/select"
import { buildImportGraph } from "/src/src/main/lib/verify/import-graph"
import { classifyCommand, classifyGroup, redactCommand } from "/src/src/main/lib/agent-processes/classify"
import { readListeningPorts, readPidBudget, readProcessTable } from "/src/src/main/lib/agent-processes/proc"
import { cacheDirsOf, isForbiddenTarget, isSafeArtifactPath, isSafeWorktreePath, isStrictlyInside, porcelainCountsAsWork } from "/src/src/main/lib/janitor/policy"
import { realDeps } from "/src/src/main/lib/janitor/service"
import { getWorktreeDiff } from "/src/src/main/lib/git/worktree"
import { createFileManager, noteFileStem, numberedName, validateName, validateRelativeDir } from "/src/src/server/file-manager/core"
import { createZipWriter, readZipDirectory, safeEntryPath } from "/src/src/server/file-manager/zip"
import { createFileJobs } from "/src/src/server/file-manager/jobs"
import { createContentSearch } from "/src/src/server/file-manager/content-search"
import { retainedSuffix } from "/src/src/server/file-manager/index-commit"
import { tm } from "/src/src/main/lib/i18n"

async function main() {
const OUT = "/golden/jobs"
const WORK = "/tmp/gj"
rmSync(OUT, { recursive: true, force: true })
mkdirSync(OUT, { recursive: true })
mkdirSync(WORK, { recursive: true })
const save = (name: string, value: unknown) => writeFileSync(join(OUT, name), JSON.stringify(value))
const sh = (cwd: string, script: string) => execFileSync("sh", ["-c", script], { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } })
const put = (path: string, data: string | Buffer = "x\n") => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, data) }
const attempt = <T>(run: () => T): T | { thrown: string } => { try { return run() } catch (error) { return { thrown: (error as Error).message } } }

// ------------------------------------------------------------------ messages
const KEYS = ["noSuchRoot", "pathUnavailable", "symlinksUnsupported", "notFound", "pathOutside", "notFolder", "invalidName", "nameTooLong", "nameReserved", "nestingTooDeep", "tooManySameName", "cantMoveRoot", "cantMoveIntoSelf", "existsHere", "existsMany", "existsManyMore", "cantReplaceInside", "cantDeleteRoot", "noTrashItem", "notFile", "fileTooBigEditor", "changedElsewhere", "isFileNotFolder", "folderNotFound", "cantRenameRoot", "badPermissions", "cantChangeRootPerms", "badChunk", "chunkTooLong", "chunkIncomplete", "badUploadId", "uploadIncomplete", "noFilesInRoot", "noSuchVersion", "noteTooBigEditor", "notFileOrFolder",
  "zip.notZip", "zip.corrupt", "zip.tooManyFiles", "zip.encrypted", "zip.badMethod", "zip.corruptOrBomb", "zip.crcMismatch", "zip.corruptDetail",
  "jobs.tooManyForArchive", "jobs.nothingToArchive", "jobs.pickArchiveFolder", "jobs.notArchive", "jobs.zipOnly", "jobs.notAllowedHere", "jobs.noSpace", "jobs.noPermission", "jobs.operationFailed", "jobs.wontFit", "jobs.suspiciousRatio",
  "search.tooShort", "search.oneLine", "search.unavailable", "notes.untitled", "notes.newNote", "archiveName"]
save("messages.json", Object.fromEntries(KEYS.map((key) => [`srvFiles.${key}`, tm(`srvFiles.${key}` as never, { name: "{name}", names: "{names}", count: "{count}", detail: "{detail}" })])))

// ------------------------------------------------------------------ pure functions
/** Real paths: the file names of a real project's design folder and of its repository index (names only). */
const realPaths: string[] = []
const listNames = (dir: string, rel: string) => { for (const e of readdirSync(dir, { withFileTypes: true })) { const r = rel ? `${rel}/${e.name}` : e.name; realPaths.push(r); if (e.isDirectory()) listNames(join(dir, e.name), r) } }
listNames("/data/sample-design", ".gora/design")
try { realPaths.push(...execFileSync("git", ["-C", "/data/sample-code", "ls-files", "-z"], { encoding: "utf8", maxBuffer: 1 << 28, timeout: 60_000 }).split("\0").filter(Boolean)) } catch (error) { console.log("no /data/sample-code index:", (error as Error).message.slice(0, 200)) }
const paths = [...new Set([...realPaths.filter((_, i) => i % Math.max(1, Math.floor(realPaths.length / 2500)) === 0),
  "a", "a.ts", "src/a.test.ts", "src/__tests__/a.ts", "test_a.py", "x/test_a.py", "a_test.py", "x/y/z.spec.tsx", "node_modules/x/y.js", "a/node_modules/b", ".git/config", "x/.git/HEAD", "dist/a.js", "a/b/coverage/c", "vite.config.ts", "jest.setup.js", "a/__mocks__/b.js", "conftest.py", ".babelrc", "vitest.workspace.ts", "фото/ы.ts", "a b/c d.ts", "😀.ts", "a/😀/b.py", "[id]/page.tsx", "{a}.ts", "a*b", "a?b", "\\x", "package.json", "tsconfig.base.json", ".env.local.example", "Makefile", "a/b/c/d/e/f/g.ts", ".eslintrc.cjs", "x.config.cjsx", "", "/", "a//b"])]
const patterns = ["**", "*", "*.ts", "**/*.ts", "src/**", "src/*.ts", "**/*.test.ts", "**/__tests__/**", "a?b", "[a-z]*", "[!a-z]*", "[^s]*/**", "{a,b}/**", "**/*.{ts,tsx,js}", "**.ts", "a**", "src**", "./src/**", "/src/**", "a/**/b", "**/a/**", "*/*", "???", "[z-a]", "[", "a[", "[]]", "\\*", "a\\?b", "{", "}", "{a,{b,c}}*", "{1,2}{3,4}{5,6}{7,8}{9,0}{a,b}{c,d}{e,f}{g,h}", "**/**/**", "docs/**/*.md", ".gora/design/**", "**/*.json", "😀.*", "?.ts", "x".repeat(200), "x".repeat(201), "{,x}y", "a{b,}c", "**/{vite,jest}.*", "landing/**", "tank/**/*.rs", "*[0-9]*"]
save("glob.json", {
  patterns, paths,
  valid: patterns.map(isValidGlob),
  braces: patterns.map((p) => expandBraces(p)),
  matches: patterns.map((pattern) => paths.flatMap((path, i) => (matchGlob(pattern, path) ? [i] : []))),
  ignored: paths.flatMap((path, i) => (isIgnored(path) ? [i] : [])),
})
save("select.json", {
  paths,
  test: paths.flatMap((p, i) => (isTestFile(p) ? [i] : [])),
  config: paths.flatMap((p, i) => (isConfigCode(p) ? [i] : [])),
  sources: paths.map(sourceOfTest),
})

const commands = ["", "  ", "npm test", "cd app && npm run dev", "cd ./app;   PORT=3000 npm start", "export A=1 && export B='x y' && vitest run", "A=\"q\\\"w\" B=$PATH:/x node -e 1", "HOME=/x PWD=/y CI=true pnpm build", "cd .. && ls", "cd /tmp/gj/repo/sub && go test", "cd /etc && cat x", "cd \"a b\" && python3 -m pytest", "cd a", "cd a b && c", "X= make", "X=1", "node -v && tsc --noEmit", "docker compose up", "DOCKER=1 psql -c 'select 1'", "git push origin main", "GIT PUSH", "prisma migrate deploy", "prisma generate", "curl\u00a0http://x", "next dev -p 3000", "next build", "vite build", "vite build --watch", "vite", "vite --port 1", "/a/node_modules/vite/bin/vite.js dev", "webpack serve", "nodemon x.js", "tsx watch src", "node --watch a.js", "npm run dev", "pnpm storybook", "uvicorn app:app --reload", "python -m http.server 8000", "flask run", "rails s", "php -S 0:1", "cargo watch", "ngrok http 1", "x --watch=false", "x --watch=0", "x --watch=no", "x --watch=nope", "x --reload=1", "x --loop", "x --loop=3", "x --looped", "postgres: writer process", "redis-server *:6379", "/usr/sbin/nginx -g", "dockerd --rootless", "claude --print", "/usr/local/bin/claude", "kimi-code", "codex-acp", "node /opt/gora/server.js", "npx @modelcontextprotocol/server-x", "MCP Protocol thing", "gora-server", "my-nginx", "nginxx", "cmd --api-key=abc123", "cmd --token abc --password=p q", "AUTH_TOKEN=xyz run", "curl -H 'Authorization: Bearer abc.def'", "ПАРОЛЬ=1 x", "x --ſecret 1", "x —apikey 2", "expo start", "nuxi dev", "vitest --watch", "jest", "playwright test", "uv run pytest", "ruff check", "docker-compose ps", "a\tb\nc", "node\u2028x", "yarn lint && yarn test", "set -e; npm ci", "FOO=a;BAR=b; echo", "cd a&&cd b&&npm t"]
save("command.json", commands.map((command) => ({
  command,
  parsed: (() => { const p = parseCommand(command, "/tmp/gj/repo"); return { ...p, env: Object.entries(p.env) } })(),
  noRoot: (() => { const p = parseCommand(command); return { ...p, env: Object.entries(p.env) } })(),
  toolchain: defaultToolchain(command), docker: isDockerCommand(command), external: isExternalCommand(command),
  probe: parseProbe(command), kind: classifyCommand(command), group: classifyGroup([command, "npm test"], true), group2: classifyGroup([command], false), redacted: redactCommand(command),
})))
save("hashenv.json", { names: ["b", "A", "a", "A", "EMPTY", "UNSET", "Я"], source: { a: "1", A: "2", EMPTY: "", "Я": "z" }, out: hashEnv(["b", "A", "a", "A", "EMPTY", "UNSET", "Я"], { a: "1", A: "2", EMPTY: "", "Я": "z" }), sha: [sha("x"), sha("x", 8)] })

const pathCases = ["/", "/srv", "/srv/sites", "/srv/sites/x", "/srv/gora", "/srv/gora/x", "/home", "/home/u/w", "/w", "/w/p", "/w/p/t", "/w/p/t/u", "/w/p/../p/t", "/w//p/t/", "/w/..p/t", "/w/p/..t", "/w/p/.", "/w2/p/t", "w/p/t", "", "/w/p/t\0", "/etc/", "/proc/1", "/w/../etc", "/w/p/t/../../..", "/a/b"]
save("policy.json", {
  cases: pathCases,
  strictly: pathCases.map((p) => isStrictlyInside("/w", p)),
  forbidden: pathCases.map((p) => isForbiddenTarget(p, ["/a/b"])),
  worktree: pathCases.map((p) => isSafeWorktreePath(p, "/w", ["/w/p/t/u", "/home/u", "/w/p2/x"])),
  worktreeHome: pathCases.map((p) => isSafeWorktreePath(p, "/w", ["/w", "/"])),
  artifact: pathCases.map((p) => isSafeArtifactPath(p, "/w")),
  caches: cacheDirsOf("/home/u/"),
  porcelain: [" M a", "?? .gora/", "?? .gora", "?? .gorax", " M .gora/x", "R  a -> .gora/b", "R  .gora/a -> b", "?? \".gora/a b\"", "", " M", "??  ", "A  x -> y -> .gora/"].map((line) => ({ line, work: porcelainCountsAsWork(line) })),
})

const names = ["a", " a ", "a.txt", "", " ", ".", "..", "a/b", "a\\b", "a\0b", "a\nb", "a\u007fb", "x".repeat(255), "x".repeat(256), "я".repeat(128), ".gora-x", ".gora", "data", "Data", "x.db", "x.db-wal", "a.sqlite", "k.key", "c.pem", ".env", ".env.local", ".env.example", "vault", "backup", "secrets", "profile", "runtime", ".ssh", "a.sock", "Cafe\u0301", "a\u00a0", "\ufeffa", "a\u3000b", "😀", "CON", "a.", "node_modules", ".git"]
const nameResult = (run: () => unknown) => { try { return { ok: run() } } catch (error) { return { error: (error as Error).message } } }
const titles = ["", "# Title", "## Заголовок: часть/1", "- [ ] задача", "- [x] done", "> quote", "*bold* _it_ `code`", "...dots", "a\nb", "   spaced    out  ", "x".repeat(200), "я".repeat(100), "a".repeat(119) + "я", "data", "a.db", "\\/:", "1. list", "+ plus", "#nospace", "\u00a0\u00a0# nbsp", ".gora-x", "😀".repeat(40)]
save("names.json", {
  names: names.map((name) => ({ name, ...nameResult(() => validateName(name)) })),
  dirs: ["", "a", "a/b/c", "/a//b/", "a\\b", " a / b ", "a/./b", "a/../b", "a/data", Array(64).fill("d").join("/"), Array(65).fill("d").join("/")].map((raw) => ({ raw, ...nameResult(() => validateRelativeDir(raw)) })),
  titles: titles.map((title) => ({ title, stem: noteFileStem(title) })),
  numbered: ["a", "a.txt", ".env", "a.tar.gz", "a.", "..a", "архив.zip"].map((n) => ({ name: n, out: numberedName(n, 3) })),
  retained: ["a.txt", "я".repeat(100), "a" + "я".repeat(100), "😀".repeat(40), "ab" + "😀".repeat(40)].map((n) => ({ name: n, out: retainedSuffix(n) })),
  entries: ["a", "a/b", "/a", "C:x", "c:/x", "..", "a/..", "a/../b", "./a", "a//b", "a\\..\\b", "a\\b", "a\u0001", "a\u007f", "Cafe\u0301/x", ".", "", "/", "1:/x", "ы:/x", "a/./b/", " ", ".git/config"].map((n) => ({ name: n, out: safeEntryPath(n) })),
})

// ------------------------------------------------------------------ fingerprint and selection over a real repository
const repo = join(WORK, "repo")
mkdirSync(repo)
sh(repo, "git init -q -b main . && git config core.autocrlf false")
for (const [p, text] of Object.entries({
  "package.json": '{"name":"x"}\n', "tsconfig.json": '{"compilerOptions":{"paths":{"@/*":["src/*"]}}}\n', ".gitignore": "dist/\n.env\nnode_modules/\n*.log\n", "package-lock.json": "{}\n", "Makefile": "all:\n",
  "src/a.ts": 'import { b } from "./b"\nexport const a = b\n', "src/b.ts": "export const b = 1\n", "src/c.ts": 'export const c = 2\n', "src/a.test.ts": 'import { a } from "./a"\n', "src/c.test.ts": 'import { c } from "@/c"\n', "src/d/x.ts": "export const x = (n: string) => import(n)\n", "src/d/x.test.ts": 'import "./x"\n', "src/d/y.test.ts": "\n",
  "src/__tests__/b.ts": 'import "../b"\n', "py/foo.py": "x = 1\n", "py/test_foo.py": "import foo\n", "docs/readme.md": "hi\n", "keep/assume.txt": "a\n", "keep/skip.txt": "b\n", "mode.sh": "#!/bin/sh\n", "ren/old.txt": "one two three four five\n", "del/gone.txt": "g\n", "stg/del.txt": "s\n", "фото/я.txt": "я\n", "with space/a b.txt": "s\n", "dist/tracked.js": "1\n", "pkg/package.json": "{}\n", "pkg/src/m.ts": "export {}\n", "pkg/vite.config.ts": "export default {}\n",
})) put(join(repo, p), text)
symlinkSync("src/a.ts", join(repo, "link"))
sh(repo, "git add -A -f . && git commit -qm one")
sh(repo, `git update-index --add --cacheinfo 160000,${"1".repeat(40)},sub && git commit -qm sub`)
sh(repo, "git update-index --assume-unchanged keep/assume.txt && git update-index --skip-worktree keep/skip.txt")
put(join(repo, "keep/assume.txt"), "changed\n"); put(join(repo, "keep/skip.txt"), "changed too\n")
chmodSync(join(repo, "mode.sh"), 0o755)
sh(repo, "git mv ren/old.txt ren/new.txt && git rm -q stg/del.txt")
rmSync(join(repo, "del/gone.txt"))
put(join(repo, "src/b.ts"), "export const b = 3\n")
put(join(repo, "src/c.ts"), "export const c = 4\n"); sh(repo, "git add src/c.ts"); put(join(repo, "src/c.ts"), "export const c = 5\n")
put(join(repo, "new/untracked.ts"), "export {}\n"); put(join(repo, "new/a\nnewline.txt"), "n\n"); put(join(repo, ".env"), "A=1\n"); put(join(repo, "pkg/.env.local"), "B=2\n"); put(join(repo, "coverage/c.json"), "{}\n"); put(join(repo, "a.log"), "l\n")
put(join(repo, "node_modules/.package-lock.json"), "{}\n")
execFileSync("cp", ["-a", repo, join(OUT, "repo")])
const env = { PATH: "/usr/bin:/bin", A: "1" }
const fake = {
  // Sync: the deployed source calls git synchronously, the newer one awaits it; a string serves both.
  git: (cwd: string, args: string[], input?: string): any => execFileSync("git", ["-c", "core.quotepath=off", ...args], { cwd, input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }),
  probe: (command: string) => (command.startsWith("docker") ? null : `version of ${command}`),
  dockerImageId: (image: string) => (image === "missing" ? null : `sha256:${image}`),
  readFile: (path: string) => readFileSync(path),
  now: () => 1_000,
  env,
}
const snapshot = await snapshotTree(repo, fake)
const requests = [
  { command: "npm test", inputs: [], env: [], images: [], cwd: "." },
  { command: "cd pkg && PORT=1 vite build", inputs: ["pkg/src/**"], env: ["A", "UNSET"], images: ["pg", "missing"], cwd: "pkg" },
  { command: "python3 -m pytest", inputs: ["py/**", "dist/**"], env: [], images: [], cwd: "py", extraEnv: { Z: "9" }, toolchain: ["node -v", "rm -rf /", "make --version"] },
  { command: "tsc --noEmit", inputs: ["src/**/*.ts", "coverage/**", "new/**"], env: ["PATH"], images: ["b", "a", "b"], cwd: "src/d" },
]
const results = []
for (const r of requests) {
  const out = await computeFingerprint(snapshot, { check: { command: r.command, inputs: r.inputs, env: r.env, images: r.images }, cwd: r.cwd, extraEnv: r.extraEnv, toolchain: r.toolchain }, fake)
  results.push({ request: r, result: { ...out, files: [...out.files].sort() }, selected: [...selectInputs(snapshot, { inputs: r.inputs, cwd: r.cwd }).files.keys()].sort() })
}
const graph = await buildImportGraph(repo, snapshot.blobs, { now: () => 1 })
const changed = await changedFiles(repo, snapshot, fake)
const scopeCases: Array<{ covers: string[]; inputs: string[]; changed: string[] | null; truncated?: boolean }> = [
  { covers: [], inputs: [], changed }, { covers: [], inputs: [], changed: null }, { covers: [], inputs: ["docs/**"], changed: ["docs/readme.md"] }, { covers: ["nope/**"], inputs: [], changed: ["src/b.ts"] },
  { covers: [], inputs: [], changed: ["src/b.ts"] }, { covers: [], inputs: [], changed: ["src/c.ts"] }, { covers: [], inputs: [], changed: ["src/d/x.ts"] }, { covers: [], inputs: [], changed: ["py/foo.py"] }, { covers: [], inputs: [], changed: ["pkg/src/m.ts"] },
  { covers: [], inputs: [], changed: ["pkg/vite.config.ts"] }, { covers: [], inputs: [], changed: ["del/gone.txt"] }, { covers: [], inputs: [], changed: ["src/gone.ts"] }, { covers: [], inputs: [], changed: ["mode.sh"] }, { covers: [], inputs: ["src/**"], changed: ["py/foo.py"] },
  { covers: ["src/**/*.test.ts"], inputs: [], changed: ["src/a.ts"] }, { covers: [], inputs: [], changed: ["src/b.ts"], truncated: true },
]
save("fingerprint.json", {
  snapshot: { blobs: [...snapshot.blobs].sort(), head: snapshot.head, dirty: [...snapshot.dirty].sort(), untracked: [...snapshot.untracked].sort() },
  env, results, changed,
  graph: { edges: Object.fromEntries([...graph.edges].map(([k, v]) => [k, [...v]])), opaque: [...graph.opaque], unresolved: [...graph.unresolved], truncated: graph.truncated, codeFiles: [...graph.codeFiles] },
  scope: scopeCases.map((c) => ({ ...c, out: scopeTests({ covers: c.covers, inputs: c.inputs }, snapshot, { ...graph, truncated: c.truncated ?? graph.truncated }, c.changed) })),
})

// ------------------------------------------------------------------ untracked diff (getWorktreeDiff on a clean tree)
const diffRepo = join(WORK, "diff")
mkdirSync(diffRepo)
sh(diffRepo, "git init -q -b main . && echo base > base.txt && git add -A && git commit -qm one")
for (const [p, data] of Object.entries({
  "a.txt": "one\ntwo\n", "b-no-newline": "x", "empty": "", "bin.dat": "a\0b\n", "crlf.txt": "a\r\nb\r\n", "with space.txt": "s\n", "фото.txt": "ф\n", "quo\"te.txt": "q\n", "tab\there.txt": "t\n", "-dash": "d\n", "[br].txt": "b\n", "b.txt": "br\n", ":colon": "c\n", "sub/deep/c.ts": "export {}\n", "yarn.lock": "l\n", "x-lock.json": "l\n", "Cargo.lock": "l\n", "diffy.patch": "diff --git a/x b/x\n+++ y\n", "latin1.txt": Buffer.from([0x63, 0x61, 0x66, 0xe9, 10]) as unknown as string,
})) put(join(diffRepo, p), data)
symlinkSync("base.txt", join(diffRepo, "slink"))
put(join(diffRepo, "run.sh"), "#!/bin/sh\n"); chmodSync(join(diffRepo, "run.sh"), 0o755)
put(join(diffRepo, "nested/inner.txt")); sh(join(diffRepo, "nested"), "git init -q . && git add -A && git commit -qm n")
execFileSync("cp", ["-a", diffRepo, join(OUT, "diff")])
const notAdded = execFileSync("git", ["status", "--porcelain", "-b", "-u", "--null"], { cwd: diffRepo, encoding: "utf8" }).split("\0").filter((l) => l.startsWith("?? ")).map((l) => l.slice(3))
save("diff.json", { files: notAdded, out: await getWorktreeDiff(diffRepo) })

// ------------------------------------------------------------------ fake procfs
const proc = join(OUT, "proc")
const stat = (pid: number, comm: string, state: string, ppid: number, pgid: number, threads: number, ticks: number) => `${pid} (${comm}) ${state} ${ppid} ${pgid} ${pgid} 0 -1 4194560 100 0 0 0 1 2 0 0 20 0 ${threads} 0 ${ticks} 1000 100 18446744073709551615`
put(join(proc, "stat"), "cpu 1 2 3\nbtime 1700000000\n")
for (const [pid, comm, state, ppid, cmd, cwd] of [[1, "docker-init", "S", 0, "/sbin/docker-init\0--\0node\0", "/"], [20, "next) (x", "R", 1, "next\0dev\0", "/w/p"], [3, "z", "Z", 1, "", null], [100, "kworker", "I", 2, "", null], [9, "bad", "S", 1, "a b\0c\0\0", "/gone"]] as const) {
  put(join(proc, `${pid}/stat`), stat(pid, comm, state, ppid, pid, pid === 20 ? 11 : 1, pid * 100 + 7))
  put(join(proc, `${pid}/cmdline`), cmd)
  if (cwd) symlinkSync(cwd, join(proc, `${pid}/cwd`))
  mkdirSync(join(proc, `${pid}/fd`), { recursive: true })
}
symlinkSync("socket:[111]", join(proc, "20/fd/3")); symlinkSync("socket:[222]", join(proc, "20/fd/4")); symlinkSync("socket:[333]", join(proc, "20/fd/5")); symlinkSync("/dev/null", join(proc, "20/fd/0")); symlinkSync("socket:[111]", join(proc, "9/fd/3"))
put(join(proc, "self/stat"), "x")
put(join(proc, "net/tcp"), "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n   0: 00000000:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  999        0 111 1 0\n   1: 0100007F:1F90 0100007F:0001 01 00000000:00000000 00:00000000 00000000  999        0 333 1 0\n")
put(join(proc, "net/tcp6"), "header\n   0: 00000000000000000000000000000000:0050 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  999        0 222 1 0\n")
for (const [dir, current, max] of [["cg1", "12\n", "100\n"], ["cg2", "5\n", "max\n"], ["cg3/pids", "7\n", "0\n"]]) { put(join(OUT, dir!, "pids.current"), current!); put(join(OUT, dir!, "pids.max"), max!) }
const table = readProcessTable(undefined, proc)
save("proc.json", { table, ports: [...readListeningPorts([1, 20, 3, 100, 9, 555], undefined, proc)], budgets: ["cg1", "cg2", "cg3", "cg4"].map((d) => readPidBudget(undefined, join(OUT, d))) })

// ------------------------------------------------------------------ sizes and scans
const tree = join(OUT, "tree")
for (let i = 0; i < 40; i++) put(join(tree, `d${i % 7}/e${i % 3}/f${i}`), Buffer.alloc(i * 777, i))
symlinkSync("/usr", join(tree, "d0/usr-link"))
execFileSync("ln", [join(tree, "d1/e1/f1"), join(tree, "d1/e1/hard")])
const deps = realDeps()
const scanned: Record<string, unknown> = {}
for (const [name, path] of [["tree", tree], ["design", "/data/sample-design"], ["absent", join(OUT, "nope")], ["file", join(tree, "d1/e1/f1")], ["link", join(tree, "d0/usr-link")]]) {
  scanned[name!] = { path, size: await deps.size(path!), scan: await deps.scanArtifact(path!) }
}
save("sizes.json", scanned)

// ------------------------------------------------------------------ the file manager, one scripted session
type Op = [string, ...unknown[]]
const big = "A".repeat(3000)
const ops: Op[] = [
  ["createFile", "library", "a.txt", "one\n"], ["createFile", "library", "a.txt", "two\n"], ["createFile", "library", "bad/name", ""], ["createFile", "library", ".env", ""], ["createFile", "nope", "x", ""], ["createFile", "", "x", ""],
  ["mkdir", "library", "docs"], ["mkdir", "library", "docs"], ["mkdir", "library/a.txt", "x"], ["mkdir", "library/missing", "x"],
  ["mkdirp", "library", "p/q/r"], ["mkdirp", "library", "p/q"], ["mkdirp", "library", "a.txt/z"], ["mkdirp", "library/docs", "../x"],
  ["createNote", "library/docs", "# Мой план: этап/1", "text"], ["createNote", "library/docs", "", ""], ["createNote", "library/docs", "data", ""],
  ["writeNew", "library/docs", "img.png", big], ["writeNew", "library/docs", "img.png", big],
  ["writeText", "library/a.txt", "three\n", "current"], ["writeText", "library/a.txt", "four\n", "stale"], ["writeText", "library/a.txt", "five\n", "current"], ["writeText", "library/docs", "x", "stale"], ["writeText", "library/nope", "x", "stale"],
  ["versions", "library/a.txt"], ["readVersion", "library/a.txt", 0], ["restoreVersion", "library/a.txt", 0], ["versions", "library/a.txt"], ["readVersion", "library/a.txt", 99],
  ["rename", "library/a.txt", "b.txt"], ["rename", "library/b.txt", "b.txt"], ["rename", "library/b.txt", "docs"], ["rename", "library", "x"], ["rename", "library/nope", "x"], ["versions", "library/b.txt"],
  ["copy", ["library/b.txt"], "library", "error"], ["copy", ["library/b.txt"], "library/docs", "error"], ["copy", ["library/b.txt"], "library/docs", "error"], ["copy", ["library/b.txt"], "library/docs", "keepBoth"], ["copy", ["library/b.txt"], "library/docs", "skip"], ["copy", ["library/b.txt"], "library/docs", "replace"],
  ["copy", ["library/docs"], "library/docs", "error"], ["copy", ["library/docs"], "library", "error"], ["move", ["library"], "workspaces", "error"], ["move", ["library/docs"], "library", "error"],
  ["symlink", "library/docs/link", "/etc/hosts"], ["copy", ["library/docs"], "workspaces", "error"], ["createFile", "library/docs/link", "x", ""], ["rename", "library/docs/link", "l2"],
  ["createFile", "workspaces", "b.txt", "w"], ["createFile", "workspaces", "img.png", "w"], ["createFile", "workspaces", "c1", ""], ["createFile", "workspaces", "c2", ""], ["createFile", "workspaces", "c3", ""], ["createFile", "workspaces", "c4", ""], ["createFile", "workspaces", "c5", ""], ["createFile", "workspaces", "c6", ""],
  ["createFile", "library", "img.png", "l"], ["createFile", "library", "c1", ""], ["createFile", "library", "c2", ""], ["createFile", "library", "c3", ""], ["createFile", "library", "c4", ""], ["createFile", "library", "c5", ""], ["createFile", "library", "c6", ""],
  ["move", ["library/b.txt"], "workspaces", "error"], ["move", ["library/b.txt", "library/img.png"], "workspaces", "error"], ["move", ["library/c1", "library/c2", "library/c3", "library/c4", "library/c5", "library/c6"], "workspaces", "error"],
  ["move", ["library/c1", "library/nope"], "workspaces", "replace"], ["move", ["library/c2"], "workspaces", "keepBoth"], ["move", ["library/c3"], "workspaces", "skip"], ["move", ["library/b.txt"], "workspaces", "replace"], ["versions", "workspaces/b.txt"],
  ["mkdirp", "library", "docs/inner/docs"], ["createFile", "library/docs/inner/docs", "k", ""], ["move", ["library/docs/inner/docs"], "library", "replace"],
  ["chmod", ["workspaces/b.txt"], 0o600, false], ["chmod", ["library/docs"], 0o750, true, 0o640], ["chmod", ["library"], 0o700, false], ["chmod", ["workspaces/b.txt"], 0o1777, false], ["chmod", ["workspaces/b.txt", "workspaces/nope"], 0o644, false],
  ["trash", ["workspaces/b.txt", "library/docs"]], ["trash", ["library"]], ["trash", ["workspaces/nope"]], ["trashList"], ["restore", "docs"], ["restore", "b.txt"], ["restoreBad", "00000000-0000-0000-0000-000000000000"], ["restoreBad", "../x"],
  ["trash", ["workspaces/b.txt"]], ["createFile", "workspaces", "b.txt", "new"], ["restore", "b.txt"], ["trashList"], ["purge", "c1"], ["purgeAll"], ["trashList"],
  ["incoming", "0".repeat(32), [[3, "def"], [0, "abc"]]], ["commit", "0".repeat(32), "library/in.txt", 6, null], ["incoming", "1".repeat(32), [[0, "zz"]]], ["commit", "1".repeat(32), "library/in.txt", 2, null], ["commit", "1".repeat(32), "library/in.txt", 3, null], ["commit", "1".repeat(32), "library/in.txt", 2, "1-1"], ["commit", "1".repeat(32), "library/in.txt", 2, "current"],
  ["commit", "2".repeat(32), "library/empty", 0, null], ["commit", "2".repeat(32), "library", 0, null], ["incoming", "xyz", [[0, "a"]]], ["incomingBad", "3".repeat(32), 0, 2, "abc"], ["incomingBad", "3".repeat(32), 0, 4, "abc"], ["incomingBad", "3".repeat(32), -1, 1, "a"], ["abort", "3".repeat(32)], ["abort", "3".repeat(32)],
  ["import", "one\n", "library", "up.txt", null, "keepBoth", false], ["import", "two\n", "library", "up.txt", null, "keepBoth", true], ["import", "three\n", "library", "up.txt", null, "skip", false], ["import", "four\n", "library", "up.txt", null, "replace", false], ["import", "five\n", "library", "up.txt", "f/g", "keepBoth", false], ["import", "x", "library", "..", null, "keepBoth", false],
  ["replaceFile", "six\n", "library/up.txt", "current"], ["replaceFile", "seven\n", "library/up.txt", "1-1"], ["replaceFile", "six\n", "library/up.txt", "1-1"], ["versions", "library/up.txt"], ["createFile", "library", "pic.jpg", "old-bytes"], ["replaceFile", "new-bytes", "library/pic.jpg", "current"], ["replaceFile", "newer-bytes", "library/pic.jpg", "current"], ["trashList"], ["replaceFile", "x", "library/docs", "current"], ["replaceFile", "x", "library/nope", "1-1"],
  ["publishDir", "library", "Новая"], ["publishDir", "library", "Новая"], ["publishDir", "library", "data"],
]

const clearEntry = (e: unknown): unknown => Array.isArray(e) ? e.map(clearEntry) : e && typeof e === "object" ? Object.fromEntries(Object.entries(e as Record<string, unknown>).filter(([k]) => !["mtimeMs", "id", "deletedAt", "expiresAt", "savedAt", "sizePending"].includes(k))) : e

async function session(filesRoot: string) {
  mkdirSync(join(filesRoot, "library"), { recursive: true })
  mkdirSync(join(filesRoot, "workspaces"), { recursive: true })
  const changes: string[][] = []
  const moves: Array<[string, string | null]> = []
  const fm = createFileManager({ filesRoot, roots: [{ id: "library", label: "L" }, { id: "workspaces", label: "W" }], onMutation: (c) => changes.push(c), onRelocate: (from, to) => moves.push([from, to]) })
  const abs = (p: string) => join(filesRoot, p)
  const revision = (p: string, base: string) => { try { return base === "current" ? createHash("sha256").update(readFileSync(abs(p))).digest("hex") : "0".repeat(64) } catch { return "0".repeat(64) } }
  const token = (p: string, base: string | null) => { if (base !== "current") return base; try { const s = lstatSync(abs(p)); return `${s.size}-${Math.round(s.mtimeMs)}` } catch { return "0-0" } }
  const out: unknown[] = []
  for (const [op, ...a] of ops) {
    changes.length = 0; moves.length = 0
    const s = a as any[]
    let result: unknown
    try {
      if (op === "createFile") result = await fm.createFile({ dir: s[0], name: s[1], text: s[2] })
      else if (op === "mkdir") result = await fm.mkdir({ parent: s[0], name: s[1] })
      else if (op === "mkdirp") result = await fm.mkdirp({ parent: s[0], path: s[1] })
      else if (op === "createNote") result = await fm.createNote({ dir: s[0], title: s[1], text: s[2] })
      else if (op === "writeNew") result = await fm.writeNewFile({ dir: s[0], name: s[1], data: Buffer.from(s[2]) })
      else if (op === "writeText") result = await fm.writeText({ path: s[0], text: s[1], baseRevision: revision(s[0], s[2]) })
      else if (op === "versions") result = (await fm.versions(s[0])).map((v) => ({ size: v.size, sha256: v.sha256 }))
      else if (op === "readVersion") { const list = await fm.versions(s[0]); result = await fm.readVersion({ path: s[0], id: list[s[1]]?.id ?? "1000000000000-" + "0".repeat(64) }) }
      else if (op === "restoreVersion") { const list = await fm.versions(s[0]); result = await fm.restoreVersion({ path: s[0], id: list[s[1]]?.id ?? "x" }) }
      else if (op === "rename") result = await fm.rename({ path: s[0], name: s[1] })
      else if (op === "copy") result = await fm.copy({ paths: s[0], to: s[1], onConflict: s[2] })
      else if (op === "move") result = await fm.move({ paths: s[0], to: s[1], onConflict: s[2] })
      else if (op === "symlink") { symlinkSync(s[1], abs(s[0])); result = null }
      else if (op === "chmod") result = await fm.chmod({ paths: s[0], mode: s[1], recursive: s[2], filesMode: s[3] })
      else if (op === "trash") result = await fm.trash({ paths: s[0] })
      else if (op === "trashList") result = (await fm.trashList()).map((e) => clearEntry(e)).sort((x: any, y: any) => (x.originalPath + x.size).localeCompare(y.originalPath + y.size))
      else if (op === "restore") { const e = (await fm.trashList()).find((t) => t.name === s[0]); result = await fm.restore({ ids: [e?.id ?? "nope"] }) }
      else if (op === "restoreBad") result = await fm.restore({ ids: [s[0]] })
      else if (op === "purge") { const e = (await fm.trashList()).find((t) => t.name === s[0]); result = await fm.purge({ ids: e ? [e.id, "junk"] : ["junk"] }) }
      else if (op === "purgeAll") result = await fm.purge({})
      else if (op === "incoming") { for (const [offset, data] of s[1]) await fm.writeIncoming({ id: s[0], offset, length: data.length, body: Readable.from([Buffer.from(data)]) }); result = null }
      else if (op === "incomingBad") { await fm.writeIncoming({ id: s[0], offset: s[1], length: s[2], body: Readable.from([Buffer.from(s[3])]) }); result = null }
      else if (op === "commit") result = await fm.commitIncoming({ id: s[0], path: s[1], size: s[2], base: token(s[1], s[3]) })
      else if (op === "abort") result = await fm.abortIncoming(s[0]) ?? null
      else if (op === "import") { const source = join(filesRoot, ".source"); rmSync(source, { force: true }); writeFileSync(source, s[0], { mode: 0o600 }); result = await fm.importFile({ sourcePath: source, dir: s[1], name: s[2], relativeDir: s[3] ?? undefined, onConflict: s[4], consume: s[5] }); rmSync(source, { force: true }) }
      else if (op === "replaceFile") { const source = join(filesRoot, ".source"); rmSync(source, { force: true }); writeFileSync(source, s[0]); try { result = await fm.replaceFile({ sourcePath: source, path: s[1], base: token(s[1], s[2])! }) } finally { rmSync(source, { force: true }) } }
      else if (op === "publishDir") { const stage = join(abs(s[0]), ".gora-stage"); mkdirSync(stage, { recursive: true }); writeFileSync(join(stage, "in"), "i"); try { result = await fm.publishDirectory(s[0], stage, s[1]) } finally { rmSync(stage, { recursive: true, force: true }) } }
      out.push({ ok: clearEntry(result ?? null), changes: [...changes], moves: [...moves] })
    } catch (error) {
      out.push({ error: (error as { code?: string }).code ?? "?", message: (error as Error).message, changes: [...changes], moves: [...moves] })
    }
    // versions follow moves in the background
    await new Promise((r) => setTimeout(r, 20))
  }
  return out
}

/** Every item below `root`: what it is, its mode and content; ids and times that differ by nature are masked. */
function snapshotOf(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string, rel: string) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name), s = lstatSync(path)
      let shown = rel ? `${rel}/${name}` : name
      shown = shown.replace(/\.gora-trash\/([0-9a-f-]{36})/, (_, id) => { try { const m = JSON.parse(readFileSync(join(root, ".gora-trash", id, "meta.json"), "utf8")); return `.gora-trash/<${m.originalPath}:${m.kind}:${m.size}>` } catch { return ".gora-trash/<?>" } }).replace(/\/\d{10,16}-([0-9a-f]{64})$/, "/<t>-$1")
      if (s.isSymbolicLink()) out.push(`${shown} -> ${readlinkSync(path)}`)
      else if (s.isDirectory()) { out.push(`${shown}/ ${(s.mode & 0o7777).toString(8)}`); walk(path, rel ? `${rel}/${name}` : name) }
      else if (name === "meta.json") out.push(`${shown} ${(s.mode & 0o7777).toString(8)} ${readFileSync(path, "utf8").replace(/"deletedAt":\d+/, '"deletedAt":0')}`)
      else out.push(`${shown} ${(s.mode & 0o7777).toString(8)} ${s.nlink} ${createHash("sha1").update(readFileSync(path)).digest("hex")}`)
    }
  }
  walk(root, "")
  return out.sort()
}
const filesRoot = join(WORK, "fm")
const outcomes = await session(filesRoot)
save("session.json", { ops, outcomes, snapshot: snapshotOf(filesRoot) })

// ------------------------------------------------------------------ ZIP: writer, reader, extraction
const source = join(OUT, "ziptree", "Папка")
const when = new Date("2024-03-05T12:34:56.789Z")
const storedFiles: Array<[string, Buffer]> = [["a.png", Buffer.alloc(5000, 7)], ["b.ZIP", Buffer.from("zzz")], ["empty.jpg", Buffer.alloc(0)], ["sub/фото.jpeg", Buffer.from("я".repeat(3000))], ["sub/deeper/v.mp4", Buffer.alloc(200_000, 3)]]
const textFiles: Array<[string, Buffer]> = [["t.txt", Buffer.from("hello hello hello\n".repeat(500))], ["sub/empty.txt", Buffer.alloc(0)], ["sub/r.bin", Buffer.from(Array.from({ length: 100_000 }, (_, i) => (i * 7919 + (i >> 5)) & 255))], ["x", Buffer.from("x")]]
const writeTree = (root: string, files: Array<[string, Buffer]>) => {
  for (const [p, data] of files) put(join(root, p), data)
  const stamp = (dir: string) => { for (const e of readdirSync(dir, { withFileTypes: true })) { const p = join(dir, e.name); if (e.isDirectory()) stamp(p); utimesSync(p, when, when); chmodSync(p, e.isDirectory() ? 0o755 : 0o640) } }
  stamp(root); utimesSync(root, when, when); chmodSync(root, 0o755)
}
writeTree(join(OUT, "ziptree", "stored"), storedFiles)
writeTree(source, textFiles)
const zipWith = async (file: string, items: Array<{ name: string; abs?: string }>) => {
  const out = createWriteStream(file)
  const zip = createZipWriter(out, { level: 6 })
  for (const item of items) {
    const s = item.abs ? lstatSync(item.abs) : null
    if (!s || s.isDirectory()) await zip.addDirectory(item.name, { mtimeMs: s?.mtimeMs ?? when.getTime() })
    else await zip.addFile(item.name, Readable.from(s.size ? [readFileSync(item.abs!)] : []), { size: s.size, mtimeMs: s.mtimeMs, mode: s.mode & 0o777 })
  }
  await zip.finish()
}
const walkItems = (abs: string, name: string): Array<{ name: string; abs: string }> => [{ name, abs }, ...(lstatSync(abs).isDirectory() ? readdirSync(abs).sort().flatMap((child) => walkItems(join(abs, child), `${name}/${child}`)) : [])]
await zipWith(join(OUT, "stored.zip"), walkItems(join(OUT, "ziptree", "stored"), "stored"))
await zipWith(join(OUT, "text.zip"), walkItems(source, "Папка"))

/** A hand-made archive, for what no honest writer produces. */
interface Raw { name: string | Buffer; data?: Buffer; flags?: number; method?: number; madeBy?: number; external?: number; crc?: number; size?: number; packed?: Buffer }
const rawZip = (file: string, entries: Raw[]) => {
  const locals: Buffer[] = [], central: Buffer[] = []
  let offset = 0
  for (const e of entries) {
    const name = typeof e.name === "string" ? Buffer.from(e.name) : e.name
    const data = e.data ?? Buffer.alloc(0)
    const method = e.method ?? 0
    const packed = e.packed ?? (method === 8 ? deflateRawSync(data) : data)
    const crc = e.crc ?? (require("node:zlib").crc32(data) >>> 0)
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(method, 8); local.writeUInt16LE(name.length, 26)
    const head = Buffer.alloc(46); head.writeUInt32LE(0x02014b50, 0); head.writeUInt16LE(((e.madeBy ?? 3) << 8) | 20, 4); head.writeUInt16LE(e.flags ?? 0x0800, 8); head.writeUInt16LE(method, 10); head.writeUInt16LE(0x6000, 12); head.writeUInt16LE(0x5865, 14); head.writeUInt32LE(crc, 16); head.writeUInt32LE(packed.length, 20); head.writeUInt32LE(e.size ?? data.length, 24); head.writeUInt16LE(name.length, 28); head.writeUInt32LE((e.external ?? (0o100644 << 16)) >>> 0, 38); head.writeUInt32LE(offset, 42)
    locals.push(local, name, packed); central.push(head, name); offset += 30 + name.length + packed.length
  }
  const cd = Buffer.concat(central)
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16)
  writeFileSync(file, Buffer.concat([...locals, cd, end]))
}
const zips = join(OUT, "zips")
mkdirSync(zips)
const d = (s: string) => Buffer.from(s)
rawZip(join(zips, "hostile.zip"), [
  { name: "../up", data: d("1") }, { name: "/abs", data: d("2") }, { name: "C:\\x", data: d("3") }, { name: "a/../../b", data: d("4") }, { name: "ok/a", data: d("5"), method: 8 }, { name: "ok/a", data: d("dup") }, { name: "ok\\b", data: d("6") },
  { name: "link", data: d("/etc/passwd"), external: (0o120777 << 16) >>> 0 }, { name: "enc", data: d("7"), flags: 0x0801 }, { name: "m99", data: d("8"), method: 99 }, { name: ".env", data: d("9") }, { name: "k.db", data: d("10") }, { name: ".gora-x", data: d("11") },
  { name: "x.sh", data: d("#!"), external: (0o100755 << 16) >>> 0 }, { name: "dos", data: d("12"), madeBy: 0, external: 0 }, { name: "dir/", external: (0o040755 << 16) >>> 0 }, { name: "ok/a/under-a-file", data: d("13") }, { name: "dir", data: d("file over dir") }, { name: Buffer.from([0x92, 0xa5, 0xe1, 0xe2, 0x2e, 0x74, 0x78, 0x74]), data: d("cp866"), flags: 0 }, { name: Buffer.from("\ufeffbom.txt"), data: d("b"), flags: 0 }, { name: "x".repeat(300), data: d("long") }, { name: "tail ", data: d("t") }, { name: "empty", method: 8, packed: Buffer.alloc(0) },
])
rawZip(join(zips, "cp866.zip"), [{ name: Buffer.from(Array.from({ length: 128 }, (_, i) => 128 + i)), data: d("t"), flags: 0 }])
rawZip(join(zips, "crc.zip"), [{ name: "a", data: d("good") }, { name: "b", data: d("bad"), crc: 1 }])
rawZip(join(zips, "longer.zip"), [{ name: "a", data: Buffer.alloc(100_000, 1), method: 8, size: 10 }])
rawZip(join(zips, "shorter.zip"), [{ name: "a", data: d("abc"), method: 8, size: 10 }])
rawZip(join(zips, "garbage.zip"), [{ name: "a", data: d("abc"), method: 8, packed: Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff]) }])
rawZip(join(zips, "zerolen.zip"), [{ name: "a", data: d("abc"), packed: Buffer.alloc(0) }])
rawZip(join(zips, "bomb.zip"), [{ name: "a", data: d("abc"), size: 3_000_000_000 }])
rawZip(join(zips, "huge.zip"), [{ name: "a", data: d("abc"), size: 4_000_000_000 }, { name: "b", data: d("abc"), size: 4_000_000_000 }, ...Array.from({ length: 12 }, (_, i) => ({ name: `c${i}`, data: d("abc"), size: 4_200_000_000 }))])
rawZip(join(zips, "onetop.zip"), [{ name: "top/", external: (0o040755 << 16) >>> 0 }, { name: "top/a", data: d("a") }, { name: "top/.git/config", data: d("c") }, { name: "top/s/b", data: d("b"), method: 8 }])
rawZip(join(zips, "onefile.zip"), [{ name: "only.txt", data: d("o") }])
rawZip(join(zips, "nothing.zip"), [])
writeFileSync(join(zips, "notzip.zip"), "this is not an archive at all, just some text of length over 22")
writeFileSync(join(zips, "short.zip"), "PK")
writeFileSync(join(zips, "cut.zip"), readFileSync(join(OUT, "stored.zip")).subarray(0, 4000))
const zipNames = readdirSync(zips).sort()
const directory = async (file: string) => { try { return { entries: await readZipDirectory(file) } } catch (error) { return { error: (error as Error).message } } }
const extractions: Record<string, unknown> = {}
const waitJob = async (jobs: ReturnType<typeof createFileJobs>, id: string) => { for (;;) { const job = jobs.get(id)!; if (job.state !== "running") return job; await new Promise((r) => setTimeout(r, 10)) } }
for (const [index, name] of [...zipNames, "stored.zip", "text.zip"].entries()) {
  const root = join(WORK, `x${index}`)
  mkdirSync(join(root, "library"), { recursive: true })
  writeFileSync(join(root, "library", name), readFileSync(name === "stored.zip" || name === "text.zip" ? join(OUT, name) : join(zips, name)))
  const fm = createFileManager({ filesRoot: root, roots: [{ id: "library", label: "L" }] })
  const jobs = createFileJobs(fm, { freeBytes: async () => 100 * 1024 ** 3 })
  const run = async () => {
    try {
      const job = await waitJob(jobs, (await jobs.extract({ path: `library/${name}` })).id)
      return { state: job.state, files: job.files, skipped: job.skipped, total: job.total, error: job.error, result: clearEntry(job.result) }
    } catch (error) { return { thrown: (error as Error).message } }
  }
  const first = await run()
  const second = name === "onetop.zip" ? await run() : undefined
  // a restricted caller: nothing under a .git, no `a`
  const jobsAccess = await (async () => { if (name !== "onetop.zip" && name !== "hostile.zip") return undefined; const job = await waitJob(jobs, (await jobs.extract({ path: `library/${name}` }, { mayWrite: (abs) => !abs.includes("/.git") && !abs.endsWith("/a") })).id); return { state: job.state, files: job.files, skipped: job.skipped, error: job.error, result: clearEntry(job.result) } })()
  extractions[name] = { directory: await directory(join(root, "library", name)), first, second, access: jobsAccess, snapshot: snapshotOf(join(root, "library")).filter((line) => !line.startsWith(name)) }
}
save("zips.json", extractions)

// compression job over a selection with links, reserved names and a clash of top names
const cz = join(WORK, "cz")
for (const [p, t] of [["library/sel/a.txt", "a".repeat(9000)], ["library/sel/.env", "secret"], ["library/sel/k.db", "x"], ["library/sel/.hidden", "h"], ["library/sel/s/b.png", "png"], ["library/other/sel/c", "c"], ["library/one.tar.gz", "g"]] as const) put(join(cz, p), t)
symlinkSync("/etc", join(cz, "library/sel/etc"))
const cfm = createFileManager({ filesRoot: cz, roots: [{ id: "library", label: "L" }] })
const cjobs = createFileJobs(cfm)
const compressions = []
for (const [input, deny] of [[{ paths: ["library/sel"] }, ""], [{ paths: ["library/sel", "library/other/sel"] }, ""], [{ paths: ["library/one.tar.gz"] }, ""], [{ paths: ["library/sel"], name: " Мой " }, "s"], [{ paths: ["library/sel/a.txt", "library/sel/s"], dir: "library/other" }, ""], [{ paths: ["library"] }, ""], [{ paths: [] }, ""], [{ paths: ["library/sel"], name: "a/b" }, ""]] as const) {
  try {
    const job = await waitJob(cjobs, (await cjobs.compress({ ...input, paths: [...input.paths] }, deny ? { mayRead: (abs) => !abs.endsWith(`/${deny}`) } : {})).id)
    const entries = job.result ? (await readZipDirectory(join(cz, job.result.path))).map((e) => ({ name: e.name, size: e.size, crc: e.crc, method: e.method, mode: e.mode, directory: e.directory })) : null
    compressions.push({ input, deny, state: job.state, files: job.files, skipped: job.skipped, total: job.total, done: job.done, name: job.result?.name, path: job.result?.path, title: job.title, target: job.target, entries })
  } catch (error) { compressions.push({ input, deny, thrown: (error as Error).message }) }
}
const sizes = async (path: string) => { let r = await cjobs.du({ path }); while (r.state === "running") { await new Promise((x) => setTimeout(x, 10)); r = await cjobs.du({ path }) } return { path: r.path, state: r.state, size: r.size, files: r.files, dirs: r.dirs } }
save("compress.json", { compressions, du: [await sizes("library/sel"), await sizes("library/one.tar.gz"), await sizes("library/other")] })

// ------------------------------------------------------------------ content search (grep, the tool both containers have)
const searchRoot = join(OUT, "search")
for (const [p, t] of [["library/a.txt", "Needle here\nneedle again\nNEEDLE\nneedle 4\nneedle 5\nneedle 6\n"], ["library/b/c.md", "  a needle   \t\n"], ["library/.hidden/h", "needle"], ["library/.env", "needle"], ["library/data/d", "needle"], ["library/node_modules/m", "needle"], ["library/x.db", "needle"], ["library/long", "needle" + "я".repeat(400)], ["library/bin", "needle\0x"], ["library/colon:name", "x:needle:y"], ["workspaces/w/иголка.txt", "тут ИГОЛКА и needle"], ["workspaces/w/emoji", "needle " + "😀".repeat(200)]] as const) put(join(searchRoot, p), t)
symlinkSync("/etc", join(searchRoot, "library/etc"))
const sfm = createFileManager({ filesRoot: searchRoot, roots: [{ id: "library", label: "L" }, { id: "workspaces", label: "W" }] })
const searchContent = createContentSearch(sfm, { ignoredDirectoryNames: ["node_modules"], tools: [{ tool: "grep", bin: "/usr/bin/grep" }] })
const queries = [{ query: "needle" }, { query: "Needle", caseSensitive: true }, { query: "needle", showHidden: true }, { query: "иголка" }, { query: "needle", path: "library/b" }, { query: ":needle:" }, { query: "absent-thing" }, { query: "n" }, { query: "a\nb" }, { query: "needle", path: "library/a.txt" }, { query: "needle", path: "nope/x" }, { query: "  needle  " }]
const searches = []
for (const q of queries) {
  // A line cut at 300 UTF-16 units may end in half a pair, which Rust strings cannot hold: it drops the half.
  try { const r = await searchContent(q); searches.push({ q, truncated: r.truncated, files: r.files.sort((a, b) => (a.path < b.path ? -1 : 1)).map((f) => ({ ...f, matches: f.matches.map((m) => ({ ...m, text: m.text.replace(/[\ud800-\udbff]$/, "") })) })) }) }
  catch (error) { searches.push({ q, error: (error as Error).message }) }
}
save("search.json", searches)
console.log("goldens written")
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1) })
