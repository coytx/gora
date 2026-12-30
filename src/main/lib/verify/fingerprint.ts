/**
 * The fingerprint of a check run: sha256 over format version, normalized command, folder, env value hashes, toolchain,
 * docker image ids and the (path, git blob id) list of every input file. Blob ids are taken from the working tree
 * (index for clean files, `git hash-object` for dirty and untracked ones), so "committed the same bytes" does not
 * change it and an unsaved edit does.
 */
import { execFile, type ExecFileOptions } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { delimiter, dirname, join, posix } from "node:path"
import { sha, hashEnv, defaultToolchain, parseCommand, parseProbe } from "./command"
import { isIgnored, isNeverInput, matchesAny } from "./glob"
import type { CheckDef } from "./schema"

export const FINGERPRINT_VERSION = "v2"
const TOOLCHAIN_TTL_MS = 30_000
/** A status of a large worktree on a slow disk takes seconds; only a stuck git reaches this. */
const GIT_TIMEOUT_MS = 120_000
const LOCKFILES = ["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lockb", "poetry.lock", "uv.lock", "Pipfile.lock", "requirements.txt", "go.sum", "Cargo.lock"]

export interface FingerprintDeps {
  git(cwd: string, args: string[], input?: string): Promise<string>
  /** Run a short probe (node -v); null when it fails. */
  probe(command: string, cwd: string): Promise<string | null> | string | null
  dockerImageId(image: string): Promise<string | null> | string | null
  readFile(path: string): Buffer
  now(): number
  env: Record<string, string | undefined>
}

/** `node_modules/.bin` folders from the check's folder upwards: `tsc -v` must report the tsc the check would run. */
function binDirs(cwd: string): string[] {
  const out: string[] = []
  let dir = cwd
  for (let i = 0; i < 8; i += 1) {
    const bin = join(dir, "node_modules", ".bin")
    if (existsSync(bin)) out.push(bin)
    const up = dirname(dir)
    if (up === dir) break
    dir = up
  }
  return out
}

/**
 * Run a program without blocking the server's main thread (git, probes and docker inspect take seconds on a slow disk).
 * Rejects on a non-zero exit, a timeout or too much output.
 */
function run(bin: string, args: string[], options: ExecFileOptions, input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(bin, args, { ...options, encoding: "utf8" }, (error, stdout) => (error ? reject(error) : resolve(String(stdout))))
    // a program that exits without reading its input breaks the pipe: its exit code already says what happened
    child.stdin?.on("error", () => {})
    child.stdin?.end(input)
  })
}

export function realFingerprintDeps(env: Record<string, string | undefined> = process.env): FingerprintDeps {
  const deps: FingerprintDeps = {
    git: (cwd, args, input) => run("git", ["-c", "core.quotepath=off", ...args], { cwd, maxBuffer: 256 * 1024 * 1024, timeout: GIT_TIMEOUT_MS }, input),
    // Fixed allowlist, no shell, the same env and PATH the check runs with: a probe is never an arbitrary command.
    probe: async (command, cwd) => {
      const parsed = parseProbe(command)
      if (!parsed) return null
      try {
        const path = [...binDirs(cwd), ...(deps.env.PATH ?? "").split(delimiter)].filter(Boolean).join(delimiter)
        return (await run(parsed.bin, parsed.args, { cwd, env: { ...deps.env, PATH: path } as NodeJS.ProcessEnv, timeout: 5_000 })).trim().slice(0, 200)
      } catch { return null }
    },
    dockerImageId: async (image) => {
      try { return (await run("docker", ["image", "inspect", "--format", "{{.Id}}", image], { env: deps.env as NodeJS.ProcessEnv, timeout: 8_000 })).trim() || null } catch { return null }
    },
    readFile: (path) => readFileSync(path),
    now: Date.now,
    env,
  }
  return deps
}

const toolchainMemo = new Map<string, { at: number; value: string }>()
const imageMemo = new Map<string, { at: number; value: string | null }>()

/** A snapshot of the working tree's file ids, taken once per verify call (never reused across calls: edits happen between). */
export interface TreeSnapshot {
  root: string
  /** Posix path relative to the root → git blob id (or a content sha1 for files git cannot hash). */
  blobs: Map<string, string>
  head: string | null
  /** Files that differ from HEAD (dirty or untracked). */
  dirty: Set<string>
  /** Files git does not track at all (the ignored-folder rules apply to these, not to tracked files). */
  untracked: Set<string>
}

/** The id stored for a path: the blob id, plus the file mode when it is not a plain file (a chmod +x changes the fingerprint). */
const withMode = (id: string, mode: string): string => (mode === "100644" || mode === "100664" ? id : `${id}:${mode}`)

async function hashObjects(deps: FingerprintDeps, root: string, paths: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const plain = paths.filter((p) => !/[\n\r]/.test(p))
  for (let i = 0; i < plain.length; i += 4000) {
    const chunk = plain.slice(i, i + 4000)
    try {
      const ids = (await deps.git(root, ["hash-object", "--stdin-paths"], `${chunk.join("\n")}\n`)).split("\n").filter(Boolean)
      if (ids.length === chunk.length) { chunk.forEach((p, j) => out.set(p, ids[j]!)); continue }
    } catch { /* unreadable file in the batch: hash one by one below */ }
    for (const p of chunk) {
      try { out.set(p, createHash("sha1").update(deps.readFile(join(root, p))).digest("hex")) } catch { /* gone */ }
    }
  }
  for (const p of paths.filter((x) => /[\n\r]/.test(x))) {
    try { out.set(p, createHash("sha1").update(deps.readFile(join(root, p))).digest("hex")) } catch { /* gone */ }
  }
  return out
}

export async function snapshotTree(root: string, deps: FingerprintDeps = realFingerprintDeps()): Promise<TreeSnapshot> {
  const blobs = new Map<string, string>()
  const staged = (await deps.git(root, ["ls-files", "-s", "-z"])).split("\0")
  for (const entry of staged) {
    if (!entry) continue
    const tab = entry.indexOf("\t")
    const [mode, id] = entry.slice(0, tab).split(" ")
    const path = entry.slice(tab + 1)
    // a submodule is its commit id
    blobs.set(path, mode === "160000" ? `gitlink:${id}` : withMode(id!, mode!))
  }
  const dirty = new Set<string>()
  const untracked = new Set<string>()
  const toHash: string[] = []
  const status = (await deps.git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"])).split("\0")
  for (let i = 0; i < status.length; i += 1) {
    const rec = status[i]!
    if (rec.length < 4) continue
    const x = rec[0]!
    const y = rec[1]!
    const path = rec.slice(3)
    if (x === "R" || x === "C") i += 1 // the next record is the old name
    if (x === "?") { untracked.add(path); dirty.add(path); toHash.push(path) }
    else if (y === "M" || y === "A" || y === "T" || y === "U" || x === "U") { dirty.add(path); toHash.push(path) }
    else if (y === "D" || (x === "D" && y === " ")) { blobs.delete(path); dirty.add(path) }
    else if (x !== " " && x !== "!") dirty.add(path)
  }
  // `git update-index --assume-unchanged` and `--skip-worktree` hide edits from status: such files are read from disk
  try {
    for (const entry of (await deps.git(root, ["ls-files", "-v", "-z"])).split("\0")) {
      const tag = entry[0]
      if (tag && "hsS".includes(tag)) { const path = entry.slice(2); if (blobs.has(path) && !toHash.includes(path)) { dirty.add(path); toHash.push(path) } }
    }
  } catch { /* old git: status only */ }
  if (toHash.length) for (const [p, id] of await hashObjects(deps, root, toHash)) blobs.set(p, id)
  // a mode change leaves the blob id as it was: read the new mode from the working tree
  try {
    const raw = (await deps.git(root, ["diff-files", "-z", "--raw"])).split("\0")
    for (let i = 0; i + 1 < raw.length; i += 2) {
      const head = /^:(\d+) (\d+) /.exec(raw[i]!)
      const path = raw[i + 1]!
      if (!head || head[2] === "160000" || !blobs.has(path)) continue
      blobs.set(path, withMode(blobs.get(path)!.split(":")[0]!, head[2]!))
    }
  } catch { /* no mode information */ }
  // a dirty path that could not be hashed (deleted in the tree after the listing) is not an input
  for (const p of toHash) if (!blobs.has(p)) dirty.add(p)
  let head: string | null = null
  try { head = (await deps.git(root, ["rev-parse", "HEAD"])).trim() } catch { /* a repo without commits */ }
  return { root, blobs, head, dirty, untracked }
}

export async function toolchainFor(check: { command: string; cwd: string }, extra: readonly string[], root: string, deps: FingerprintDeps): Promise<string> {
  const probes = [...new Set([...defaultToolchain(check.command), ...extra])].sort()
  const parts: string[] = []
  const pathKey = sha(deps.env.PATH ?? "", 8)
  for (const probe of probes) {
    const key = `${root}|${check.cwd}|${probe}|${pathKey}`
    const hit = toolchainMemo.get(key)
    let value: string
    if (hit && deps.now() - hit.at < TOOLCHAIN_TTL_MS) value = hit.value
    else {
      // only plain `<tool> --version` probes run; anything else a checks.yaml lists is recorded as refused
      value = parseProbe(probe) ? ((await deps.probe(probe, join(root, check.cwd))) ?? "unavailable") : "not-allowed"
      toolchainMemo.set(key, { at: deps.now(), value })
    }
    parts.push(`${probe}=${value}`)
  }
  return sha(parts.join("\n"), 16)
}

export function resetFingerprintCaches(): void {
  toolchainMemo.clear()
  imageMemo.clear()
}

export interface InputSelection {
  files: Map<string, string>
  /** `conservative`: no inputs were declared, every tracked file of the repository counts. */
  mode: "declared" | "conservative"
  /** Why a graph narrowing was not applied or was cut short. */
  note?: string
}

/** Files that configure how code is built, tested or resolved: they feed every check below them, declared or not. */
const CONFIG_FILE = /^(?:package\.json|tsconfig[\w.-]*\.json|jsconfig\.json|\.env\.example|\.env\.[\w-]+\.example|pyproject\.toml|setup\.cfg|setup\.py|pytest\.ini|tox\.ini|conftest\.py|go\.mod|Cargo\.toml|\.nvmrc|\.node-version|\.python-version|\.tool-versions|\.npmrc|\.yarnrc(?:\.yml)?|\.babelrc[\w.-]*|\.eslintrc[\w.-]*|\.prettierrc[\w.-]*|[\w.-]+\.config\.[cm]?[jt]s(?:on)?|Makefile)$/

/** Config and setup code that no test imports (runners load it by name): a change to it can affect any check. */
export const isConfigCode = (path: string): boolean => /(?:^|\/)(?:[\w.-]+\.config\.[cm]?[jt]s|[\w.-]*setup[\w.-]*\.[cm]?[jt]sx?|conftest\.py|__mocks__\/.+|__fixtures__\/.+|\.babelrc[\w.-]*|jest\.[\w.-]+|vitest\.[\w.-]+|playwright\.[\w.-]+)$/.test(path)

const isAncestorOrSelf = (dir: string, cwd: string): boolean => dir === "." || dir === "" || cwd === dir || cwd.startsWith(`${dir}/`)

/** The input files of a check: its globs plus the config and lock files up its folder chain, or (no globs) the whole repository. Graph narrowing is applied by the caller. */
export function selectInputs(snapshot: TreeSnapshot, check: { inputs: readonly string[]; cwd: string }): InputSelection {
  const files = new Map<string, string>()
  const cwd = check.cwd === "." ? "" : check.cwd.replace(/\/+$/, "")
  const declared = check.inputs.length > 0
  for (const [path, id] of snapshot.blobs) {
    if (isNeverInput(path)) continue
    // dist/, coverage/, logs: ignored when git does not track them; a tracked one is a deliberate input
    if (snapshot.untracked.has(path) && isIgnored(path)) continue
    if (declared) {
      if (matchesAny(path, check.inputs)) files.set(path, id)
      else {
        const base = posix.basename(path)
        if ((LOCKFILES.includes(base) || CONFIG_FILE.test(base)) && isAncestorOrSelf(posix.dirname(path), cwd)) files.set(path, id)
      }
    } else files.set(path, id)
  }
  return { files, mode: declared ? "declared" : "conservative" }
}

const AMBIENT = [".env", ".env.local", ".env.test", ".env.development", ".env.production", ".env.test.local", ".env.development.local", ".env.production.local",
  "node_modules/.package-lock.json", "node_modules/.yarn-state.yml", "node_modules/.modules.yaml", "node_modules/.pnpm/lock.yaml", "node_modules/.prisma/client/schema.prisma"]
const AMBIENT_MAX_BYTES = 16 * 1024 * 1024

/** Git-ignored files that still decide a result (env files, what is installed, the generated prisma client): their content hash is an input. */
export function ambientFiles(root: string, cwd: string, deps: Pick<FingerprintDeps, "readFile">, tracked: Map<string, string>): Map<string, string> {
  const out = new Map<string, string>()
  const dirs = [""]
  if (cwd && cwd !== ".") { const parts = cwd.split("/"); for (let i = 1; i <= parts.length; i += 1) dirs.push(parts.slice(0, i).join("/")) }
  for (const dir of dirs) for (const name of AMBIENT) {
    const rel = dir ? `${dir}/${name}` : name
    if (tracked.has(rel)) continue
    try {
      const data = deps.readFile(join(root, rel))
      if (data.length <= AMBIENT_MAX_BYTES) out.set(rel, `ignored:${createHash("sha1").update(data).digest("hex")}`)
    } catch { /* absent */ }
  }
  return out
}

export interface FingerprintResult {
  fingerprint: string
  /** Short hashes of each part, to tell WHY a fingerprint changed. */
  parts: { command: string; cwd: string; env: string; toolchain: string; images: string; inputs: string }
  envNames: string[]
  files: Map<string, string>
  mode: "declared" | "conservative"
  /** Set when the result cannot be trusted as a cache key (unknown docker image, no git). */
  uncacheable?: string
  command: string
  cwd: string
}

export interface FingerprintRequest {
  /** The check definition, or an ad-hoc one (id adhoc:...). */
  check: Pick<CheckDef, "command" | "inputs" | "env" | "images">
  /** Working folder relative to the root (posix), "." for the root. */
  cwd: string
  /** Replaces the check's env entries: values of ad-hoc prefix assignments (hashed here, never kept). */
  extraEnv?: Record<string, string>
  toolchain?: readonly string[]
  /** Narrowed input files (graph); when absent every selected input counts. */
  inputFilter?: (files: Map<string, string>) => Map<string, string>
}

export async function computeFingerprint(snapshot: TreeSnapshot, request: FingerprintRequest, deps: FingerprintDeps = realFingerprintDeps()): Promise<FingerprintResult> {
  const parsed = parseCommand(request.check.command, snapshot.root)
  const cwd = request.cwd
  const selection = selectInputs(snapshot, { inputs: request.check.inputs, cwd })
  const files = request.inputFilter ? request.inputFilter(selection.files) : selection.files
  for (const [path, id] of ambientFiles(snapshot.root, cwd, deps, snapshot.blobs)) files.set(path, id)
  const envSource = { ...deps.env, ...parsed.env, ...(request.extraEnv ?? {}) }
  const envNames = [...request.check.env, ...Object.keys(parsed.env), ...Object.keys(request.extraEnv ?? {})]
  const env = hashEnv(envNames, envSource)
  let uncacheable: string | undefined
  const imageIds: string[] = []
  const images = [...new Set(request.check.images)].sort()
  for (const image of images) {
    const memo = imageMemo.get(image)
    let id: string | null
    if (memo && deps.now() - memo.at < 60_000) id = memo.value
    else { id = await deps.dockerImageId(image); imageMemo.set(image, { at: deps.now(), value: id }) }
    if (!id) uncacheable = `docker image ${image} is unknown`
    imageIds.push(`${image}@${id ?? "unknown"}`)
  }
  const toolchain = await toolchainFor({ command: parsed.command, cwd }, request.toolchain ?? [], snapshot.root, deps)
  const inputList = [...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([p, id]) => `${p}\0${id}`).join("\n")
  const parts = {
    command: sha(parsed.command, 12),
    cwd: sha(cwd, 8),
    env: env.hash.slice(0, 12),
    toolchain,
    images: sha(imageIds.join("|"), 12),
    inputs: sha(inputList, 16),
  }
  const fingerprint = sha([FINGERPRINT_VERSION, parsed.command, cwd, env.hash, toolchain, imageIds.join("|"), inputList].join("\u0001"))
  return { fingerprint, parts, envNames: env.names, files, mode: selection.mode, ...(uncacheable ? { uncacheable } : {}), command: parsed.command, cwd }
}
