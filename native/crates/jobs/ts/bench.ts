import { execFileSync } from "node:child_process"
import { createWriteStream, readdirSync, readFileSync, lstatSync, rmSync, mkdirSync } from "node:fs"
import { rm, readFile } from "node:fs/promises"
import { devNull } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import simpleGit from "/src/node_modules/simple-git"
import { computeFingerprint, selectInputs, snapshotTree } from "/src/src/main/lib/verify/fingerprint"
import { realDeps } from "/src/src/main/lib/janitor/service"
import { copyTree } from "/src/src/main/lib/project-workspace/node-modules"
import { createFileManager } from "/src/src/server/file-manager/core"
import { createFileJobs } from "/src/src/server/file-manager/jobs"
import { createContentSearch } from "/src/src/server/file-manager/content-search"

const SETUP = "\nset -e\nrm -rf /tmp/b; mkdir -p /tmp/b/tree /tmp/b/repo /tmp/b/diff\ncd /tmp/b/tree\nfor d in $(seq 1 200); do mkdir d$d; for f in $(seq 1 100); do echo \"line $d $f\" > d$d/f$f; done; done\nexport GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t\ncd /tmp/b/repo; git init -q .\nfor d in $(seq 1 50); do mkdir d$d; for f in $(seq 1 100); do echo \"export const v$f = $d\" > d$d/f$f.ts; done; done\ngit add -A; git commit -qm one\nfor d in $(seq 1 50); do echo changed >> d$d/f1.ts; echo changed >> d$d/f2.ts; echo new > d$d/untracked.ts; done\ncd /tmp/b/diff; git init -q .; echo base > base; git add -A; git commit -qm one\nfor f in $(seq 100 299); do seq 1 20 > u$f.txt; done\n"
async function time(what: string, run: () => unknown, before?: () => unknown) {
  const all: number[] = []
  for (let i = 0; i < 6; i++) {
    await before?.()
    const at = process.hrtime.bigint()
    await run()
    if (i) all.push(Number(process.hrtime.bigint() - at) / 1e6)
  }
  all.sort((a, b) => a - b)
  console.log(`BENCH-TS ${what} ${all[2]!.toFixed(2)}`)
}
async function main() {
  execFileSync("sh", ["-c", SETUP])
  const deps = realDeps()
  await time("du", () => deps.size("/data/sample-design"))
  await time("scan", () => deps.scanArtifact("/data/sample-design"))
  const fresh = () => execFileSync("sh", ["-c", "rm -rf /tmp/b/copy; cp -a /tmp/b/tree /tmp/b/copy"])
  await time("delete", () => rm("/tmp/b/copy", { recursive: true, force: true }), fresh)
  await time("hardlink", () => copyTree("/tmp/b/tree", "/tmp/b/linked"), () => execFileSync("rm", ["-rf", "/tmp/b/linked"]))

  const files = "/tmp/b/fm"
  mkdirSync(join(files, "library"), { recursive: true })
  execFileSync("cp", ["-a", "/data/sample-design/canvas", join(files, "library/canvas")])
  const fm = createFileManager({ filesRoot: files, roots: [{ id: "library", label: "L" }] })
  const jobs = createFileJobs(fm, { freeBytes: async () => 100 * 1024 ** 3 })
  const wait = async (id: string) => { for (;;) { const job = jobs.get(id)!; if (job.state !== "running") { if (job.state !== "done") throw new Error(job.state); return job } await new Promise((r) => setTimeout(r, 1)) } }
  await time("zip", async () => wait((await jobs.compress({ paths: ["library/canvas"], name: "a" })).id), () => rmSync(join(files, "library/a.zip"), { force: true }))
  console.log("zip size", lstatSync(join(files, "library/a.zip")).size)
  await time("unzip", async () => wait((await jobs.extract({ path: "library/a.zip", dir: "library/out" })).id), () => { rmSync(join(files, "library/out"), { recursive: true, force: true }); mkdirSync(join(files, "library/out")) })

  const sfm = createFileManager({ filesRoot: "/tmp/b/fm", roots: [{ id: "library", label: "L" }] })
  const search = createContentSearch(sfm, { ignoredDirectoryNames: ["node_modules"], tools: [{ tool: "grep", bin: "/usr/bin/grep" }] })
  await time("search", () => search({ query: "button" }))

  const env = { PATH: "/usr/bin:/bin" }
  const real = {
    git: (cwd: string, args: string[], input?: string): any => execFileSync("git", ["-c", "core.quotepath=off", ...args], { cwd, input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], maxBuffer: 1 << 28 }),
    probe: () => null, dockerImageId: () => null, readFile: (p: string) => readFileSync(p), now: () => 1, env,
  }
  await time("fingerprint", async () => { const s = await snapshotTree("/tmp/b/repo", real); await computeFingerprint(s, { check: { command: "npm test", inputs: ["d1*/**"], env: [], images: [] }, cwd: "." }, real) })

  const listed = execFileSync("git", ["-C", "/data/sample-code", "ls-files", "-s", "-z"], { encoding: "utf8", maxBuffer: 1 << 28 }).split("\0").filter(Boolean)
  const blobs = new Map(listed.map((l) => [l.slice(l.indexOf("\t") + 1), l.split(" ")[1]!]))
  console.log("sample paths", blobs.size)
  const snap = { root: "/data/sample-code", blobs, head: "x", dirty: new Set<string>(), untracked: new Set<string>() }
  await time("select", () => selectInputs(snap as never, { inputs: ["docs/**/*.{ts,tsx,sol,md}", "**/*.rs", "backend/**", "**/*.json", "package.json"], cwd: "." }))
  console.log("selected", selectInputs(snap as never, { inputs: ["docs/**/*.{ts,tsx,sol,md}", "**/*.rs", "backend/**", "**/*.json", "package.json"], cwd: "." }).files.size)

  const names = readdirSync("/tmp/b/diff").filter((n) => n.startsWith("u")).sort()
  await time("untracked", async () => {
    const git = simpleGit("/tmp/b/diff")
    const out: string[] = []
    for (const file of names) {
      try { const d = await git.raw(["diff", "--no-color", "--no-index", devNull, file]); if (d) out.push(d) }
      catch (error) { const m = (error as Error).message; const at = m.indexOf("diff --git"); if (at !== -1) out.push(m.substring(at)) }
    }
    if (out.length !== 200) throw new Error(`patches ${out.length}`)
  })
  // how late a 1 ms timer fires while the work runs: what the server's other requests wait
  const lag = async (what: string, run: () => unknown) => {
    let worst = 0, last = process.hrtime.bigint()
    const timer = setInterval(() => { const now = process.hrtime.bigint(); worst = Math.max(worst, Number(now - last) / 1e6); last = now }, 1)
    await new Promise((r) => setTimeout(r, 20)); worst = 0; last = process.hrtime.bigint()
    await run()
    await new Promise((r) => setTimeout(r, 5)); clearInterval(timer)
    console.log(`LAG ${what} ${worst.toFixed(1)}`)
  }
  if (process.argv[2] === "rust") execFileSync("/golden/jobs/bench-bin", { stdio: "inherit" })
  await lag("scan", () => deps.scanArtifact("/data/sample-design"))
  await lag("fingerprint", async () => { const s = await snapshotTree("/tmp/b/repo", real); await computeFingerprint(s, { check: { command: "npm test", inputs: ["d1*/**"], env: [], images: [] }, cwd: "." }, real) })
  await lag("zip", async () => { rmSync(join(files, "library/a.zip"), { force: true }); await wait((await jobs.compress({ paths: ["library/canvas"], name: "a" })).id) })
}
main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1) })
