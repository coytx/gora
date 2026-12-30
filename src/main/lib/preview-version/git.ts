/**
 * «Версия из этого чата»: what an agent changed in its chat's own copy of the
 * project (a git worktree on its own branch) compared with the project's main
 * folder, and what «Принять в сайт» / «Отклонить» do with it.
 *
 * Everything here is plain git on local folders: nothing is pushed, nothing is
 * deleted. A rejected version only gets a mark; its branch and files stay. The
 * server sends codes and numbers, never sentences (the clients word them).
 */
import { createHash } from "node:crypto"
import { existsSync, statSync } from "node:fs"
import { mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { execWithShellEnv } from "../git/shell-env"

const GIT_TIMEOUT_MS = 60_000
/** Gora's own folder inside a project (preview recipe, state, logs): never a change of the site. */
const GORA_DIR_EXCLUDE = ":(exclude).gora"
/** Files the made-up scan skips: styles, vector images, source maps, minified bundles and tool configs hold no facts. */
const SCAN_SKIP = ["*.css", "*.scss", "*.sass", "*.less", "*.svg", "*.map", "*.min.js", "*.woff", "*.woff2", "*.ttf", "tsconfig*.json", "*.config.js", "*.config.ts", "*.config.mjs", "*.config.cjs"]
const SCAN_SKIP_RE = /\.(?:css|scss|sass|less|svg|map|woff2?|ttf)$|\.min\.js$|(?:^|\/)tsconfig[^/]*\.json$|\.config\.[cm]?[jt]s$/i
const IDENTITY = ["-c", "user.name=Gora", "-c", "user.email=gora@localhost"]
const MAX_COUNTED_UNTRACKED = 200
const MAX_COUNTED_BYTES = 1024 * 1024
/** Most output any git call here may hold: a runaway listing is cut, never buffered whole (the heap is shared by every client). */
const GIT_OUTPUT_BYTES = 4 * 1024 * 1024
/** The list of new files of a copy: beyond this the folders are listed instead of their files. */
const UNTRACKED_LIST_BYTES = 512 * 1024
const DIFF_STAT_BYTES = 2 * 1024 * 1024
const STATUS_BYTES = 1024 * 1024
const MAX_STATUS_ENTRIES = 2000
/** Git processes running at once from this module, whoever asks (polls, cards, accepts). */
export const MAX_GIT_PROCESSES = 6

let gitRunning = 0
const gitWaiting: Array<() => void> = []

/** Run `task` when fewer than MAX_GIT_PROCESSES are running; the rest queue in order. */
export async function runLimited<T>(task: () => Promise<T>): Promise<T> {
  if (gitRunning >= MAX_GIT_PROCESSES) await new Promise<void>((resolve) => gitWaiting.push(resolve))
  else gitRunning += 1
  try {
    return await task()
  } finally {
    const next = gitWaiting.shift()
    // The slot goes straight to the next one in line
    if (next) next()
    else gitRunning -= 1
  }
}

/** Lock files the preview's install step leaves next to the site: never the agent's work, unless they are tracked. */
const RUNNER_LOCKFILES = new Set(["package-lock.json", "yarn.lock", "pnpm-lock.yaml", "bun.lockb", "bun.lock"])

/** Pathspec excludes for the untracked install leftovers in a folder (a tracked lock file is a real change). */
async function installLeftovers(cwd: string): Promise<string[]> {
  const found = await gitBounded(cwd, ["ls-files", "--others", "--exclude-standard", "--", "."], UNTRACKED_LIST_BYTES)
  const untracked = (found?.text ?? "").split("\n").filter(Boolean)
  return untracked.filter((file) => RUNNER_LOCKFILES.has(file)).map((file) => `:(exclude)${file}`)
}

async function git(cwd: string, args: string[], timeout = GIT_TIMEOUT_MS): Promise<string> {
  const { stdout } = await runLimited(() => execWithShellEnv("git", args, { cwd, timeout, maxBuffer: GIT_OUTPUT_BYTES }))
  return stdout.trim()
}

/**
 * A git call whose output is capped at `maxBytes`: past it git is stopped and what came so far is returned (cut at the
 * last whole line) with `truncated`. null when git failed otherwise.
 */
async function gitBounded(cwd: string, args: string[], maxBytes: number, separator = "\n"): Promise<{ text: string; truncated: boolean } | null> {
  try {
    const { stdout } = await runLimited(() => execWithShellEnv("git", ["--no-optional-locks", ...args], { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: maxBytes }))
    return { text: stdout, truncated: false }
  } catch (error) {
    const failure = error as { code?: unknown; stdout?: unknown }
    if (failure.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return null
    const partial = typeof failure.stdout === "string" ? failure.stdout : ""
    const cut = partial.lastIndexOf(separator)
    return { text: cut >= 0 ? partial.slice(0, cut) : "", truncated: true }
  }
}

/**
 * The files of a copy that git does not track and does not ignore (install folders and the like are ignored already).
 * A copy with a huge new tree (a copied `node_modules` that nothing ignores) lists its new folders instead of every
 * file, so the answer stays small whatever is in there.
 */
async function listUntracked(worktree: string, extraExcludes: string[] = []): Promise<{ files: string[]; truncated: boolean }> {
  const base = ["ls-files", "--others", "--exclude-standard"]
  const full = await gitBounded(worktree, [...base, "--", ".", GORA_DIR_EXCLUDE, ...extraExcludes], UNTRACKED_LIST_BYTES)
  let text = full?.text ?? ""
  let truncated = false
  if (full?.truncated) {
    truncated = true
    const compact = await gitBounded(worktree, [...base, "--directory", "--no-empty-directory", "--", ".", GORA_DIR_EXCLUDE, ...extraExcludes], UNTRACKED_LIST_BYTES)
    text = compact?.text ?? ""
  }
  return { files: text.split("\n").filter((file) => file && !RUNNER_LOCKFILES.has(file)), truncated }
}

async function tryGit(cwd: string, args: string[]): Promise<string | null> {
  try {
    return await git(cwd, args)
  } catch {
    return null
  }
}

export type VersionState =
  /** The chat works in the project folder itself: the preview shows the main site. */
  | "main"
  /** The chat's copy has changes the main site does not. */
  | "version"
  /** The chat has its own copy without changes of its own. */
  | "unchanged"
  /** The chat's changes were accepted into the main site and nothing new came since. */
  | "accepted"
  /** The owner rejected this exact state of the chat's changes. */
  | "rejected"

export interface VersionInfo {
  state: VersionState
  /** The chat has its own copy of the project. */
  hasCopy: boolean
  added: number
  removed: number
  files: number
  /** The files the chat changed (up to 200), for telling which cards touch the same ones. */
  fileList: string[]
  /** Changes of the main site that this version does not have yet. */
  behind: number
  /** The main site's branch (the one «Принять в сайт» goes into). */
  mainBranch: string | null
  /** Changes whenever the chat's files change: the preview reloads on it. */
  fingerprint: string
  /** The copy's commit (null without a copy). */
  head?: string | null
  /** The copy has nothing uncommitted (runner lockfile leftovers aside): everything it holds is in its commits. */
  clean?: boolean
}

export interface VersionRecord {
  status: "accepted" | "rejected"
  /** The fingerprint a rejection was made at: any new change reopens the version. */
  fingerprint: string
  at: number
}

export interface VersionStore {
  get(chatId: string): VersionRecord | null
  set(chatId: string, record: VersionRecord | null): void
}

export function memoryVersionStore(): VersionStore {
  const map = new Map<string, VersionRecord>()
  return {
    get: (chatId) => map.get(chatId) ?? null,
    set: (chatId, record) => void (record ? map.set(chatId, record) : map.delete(chatId)),
  }
}

export interface VersionTarget {
  chatId: string
  /** The project's main folder. */
  projectPath: string
  /**
   * The folder git runs in for the main site, when the project folder only holds its repository (the repo is a
   * sub-folder). Absent: the project folder is the repository.
   */
  repoRoot?: string
  /** The chat's own copy, or null when the chat works in the main folder. */
  worktreePath: string | null
}

/** A real copy: another folder than the project's own, still there and a git checkout. */
export function hasOwnCopy(target: Pick<VersionTarget, "projectPath" | "worktreePath" | "repoRoot">): boolean {
  const { projectPath, worktreePath } = target
  if (!worktreePath || worktreePath === projectPath || worktreePath === target.repoRoot) return false
  return existsSync(join(worktreePath, ".git"))
}

/** The folder git runs in for the main site of a target. */
export const gitRootOf = (target: Pick<VersionTarget, "projectPath" | "repoRoot">): string => target.repoRoot ?? target.projectPath

function parseNumstat(text: string): { added: number; removed: number; files: string[] } {
  let added = 0
  let removed = 0
  const files: string[] = []
  for (const line of text.split("\n")) {
    const [a, r, ...rest] = line.split("\t")
    if (rest.length === 0) continue
    // Binary files print "-": they count as a changed file without lines.
    if (a !== "-") added += Number.parseInt(a ?? "0", 10) || 0
    if (r !== "-") removed += Number.parseInt(r ?? "0", 10) || 0
    files.push(rest.join("\t"))
  }
  return { added, removed, files }
}

async function countLines(file: string): Promise<{ lines: number; size: number; mtime: number }> {
  try {
    const info = await stat(file)
    if (!info.isFile()) return { lines: 0, size: 0, mtime: 0 }
    if (info.size > MAX_COUNTED_BYTES) return { lines: 0, size: info.size, mtime: info.mtimeMs }
    const text = await readFile(file, "utf8")
    if (text.includes("\u0000")) return { lines: 0, size: info.size, mtime: info.mtimeMs }
    const lines = text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0)
    return { lines, size: info.size, mtime: info.mtimeMs }
  } catch {
    return { lines: 0, size: 0, mtime: 0 }
  }
}

export async function projectHead(projectPath: string): Promise<string | null> {
  return tryGit(projectPath, ["rev-parse", "HEAD"])
}

async function projectBranch(projectPath: string): Promise<string | null> {
  const name = await tryGit(projectPath, ["rev-parse", "--abbrev-ref", "HEAD"])
  return name && name !== "HEAD" ? name : null
}

const MAIN_FACTS_TTL_MS = 2_000
const mainFacts = new Map<string, { at: number; facts: Promise<{ sha: string | null; branch: string | null }> }>()

/** The main site's HEAD and branch, shared by every caller within a couple of seconds (a poll asks once per project, not once per chat). */
function sharedMainFacts(projectPath: string): Promise<{ sha: string | null; branch: string | null }> {
  const seen = mainFacts.get(projectPath)
  if (seen && Date.now() - seen.at < MAIN_FACTS_TTL_MS) return seen.facts
  const facts = Promise.all([projectHead(projectPath), projectBranch(projectPath)]).then(([sha, branch]) => ({ sha, branch }))
  mainFacts.set(projectPath, { at: Date.now(), facts })
  return facts
}

/** The main site's HEAD for polls: one git call per project every couple of seconds, however many chats ask. */
export async function projectHeadShared(projectPath: string): Promise<string | null> {
  return (await sharedMainFacts(projectPath)).sha
}

/** Forget the shared main-site facts (the main site moved: an accept, a finished run). */
export function forgetMainFacts(): void {
  mainFacts.clear()
}

interface VersionCore {
  added: number
  removed: number
  files: number
  fileList: string[]
  behind: number
  fingerprint: string
}

/** How often the per-copy memo answered without the full git scan (hits) and how often it had to scan (misses). */
export const versionMemoStats = { hits: 0, misses: 0 }
const MEMO_MAX = 300
const coreMemo = new Map<string, { key: string; core: VersionCore }>()
const coreFlights = new Map<string, Promise<VersionCore>>()

/** Forget what is remembered about copies (tests; the memo is keyed by exact git facts, so normal use never needs it). */
export function clearVersionMemo(): void {
  coreMemo.clear()
  coreFlights.clear()
}

/**
 * The cheap facts that say whether a copy is the same as when it was last scanned: its HEAD, and git's own status of it
 * (which files differ, untracked ones included) with the size and time of each of those files. Two git calls, no diff.
 * `key` is null when the status is too long to trust (then the copy is scanned in full, with bounded output).
 */
async function probeWorktree(worktree: string): Promise<{ head: string; key: string | null; clean: boolean }> {
  const [headText, status] = await Promise.all([
    tryGit(worktree, ["rev-parse", "HEAD"]),
    gitBounded(worktree, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ".", GORA_DIR_EXCLUDE], STATUS_BYTES, "\0"),
  ])
  const head = headText ?? "none"
  if (!status || status.truncated) return { head, key: null, clean: false }
  const entries = status.text.split("\0").filter(Boolean)
  const clean = entries.every((entry) => entry.startsWith("?? ") && RUNNER_LOCKFILES.has(entry.slice(3)))
  if (entries.length > MAX_STATUS_ENTRIES) return { head, key: null, clean }
  const stamps = await Promise.all(
    entries.map(async (entry) => {
      try {
        const info = await stat(join(worktree, entry.slice(3)))
        return `${info.size}:${info.mtimeMs}`
      } catch {
        return "gone"
      }
    }),
  )
  return { head, key: createHash("sha1").update(status.text).update("\n").update(stamps.join(",")).digest("hex"), clean }
}

async function scanCopy(worktree: string, mainSha: string | null, head: string): Promise<VersionCore> {
  const base = mainSha ? await tryGit(worktree, ["merge-base", "HEAD", mainSha]) : null
  let added = 0
  let removed = 0
  const touched: string[] = []
  if (base) {
    // The working tree against the point the copy branched from: committed and uncommitted changes together.
    const diff = await gitBounded(worktree, ["diff", "--numstat", base, "--", ".", GORA_DIR_EXCLUDE], DIFF_STAT_BYTES)
    const tracked = parseNumstat(diff?.text ?? "")
    added += tracked.added
    removed += tracked.removed
    for (const file of tracked.files) touched.push(file)
  }
  const { files: untracked, truncated } = await listUntracked(worktree)
  const untrackedSet = new Set(untracked)
  const stamps: string[] = []
  for (const file of untracked.slice(0, MAX_COUNTED_UNTRACKED)) {
    const counted = await countLines(join(worktree, file))
    added += counted.lines
    stamps.push(`u:${file}:${counted.size}:${counted.mtime}`)
    // A folder listed instead of its files (a huge new tree): its own change time says when files came or went directly in it
    if (truncated && file.endsWith("/")) stamps.push(`d:${file}:${(await stat(join(worktree, file)).catch(() => null))?.mtimeMs ?? 0}`)
  }
  // A huge new tree is told apart by how many entries it has (only when the list had to be cut, so other fingerprints stay as they were)
  if (truncated) stamps.push(`n:${untracked.length}`)
  for (const file of untracked) touched.push(file)
  for (const file of touched.slice(0, MAX_COUNTED_UNTRACKED)) {
    if (untrackedSet.has(file)) continue
    try {
      const info = await stat(join(worktree, file))
      stamps.push(`t:${file}:${info.size}:${info.mtimeMs}`)
    } catch {
      stamps.push(`t:${file}:gone`)
    }
  }
  const behind = mainSha ? Number.parseInt((await tryGit(worktree, ["rev-list", "--count", `HEAD..${mainSha}`])) ?? "0", 10) || 0 : 0
  const fingerprint = createHash("sha1").update(`${head}\n${added}\n${removed}\n${stamps.join("\n")}`).digest("hex").slice(0, 16)
  return { added, removed, files: touched.length, fileList: [...new Set(touched)].slice(0, MAX_COUNTED_UNTRACKED), behind, fingerprint }
}

async function versionCore(worktree: string, mainSha: string | null): Promise<VersionCore & { head: string; clean: boolean }> {
  const probe = await probeWorktree(worktree)
  const facts = { head: probe.head, clean: probe.clean }
  return { ...(await versionCoreOf(worktree, mainSha, probe)), ...facts }
}

async function versionCoreOf(worktree: string, mainSha: string | null, probe: { head: string; key: string | null }): Promise<VersionCore> {
  if (!probe.key) {
    versionMemoStats.misses += 1
    return scanCopy(worktree, mainSha, probe.head)
  }
  const key = `${probe.head}|${mainSha}|${probe.key}`
  const seen = coreMemo.get(worktree)
  if (seen && seen.key === key) {
    versionMemoStats.hits += 1
    return seen.core
  }
  const flightKey = `${worktree}|${key}`
  let flight = coreFlights.get(flightKey)
  if (flight) {
    versionMemoStats.hits += 1
    return flight
  }
  versionMemoStats.misses += 1
  flight = scanCopy(worktree, mainSha, probe.head).then((core) => {
    coreMemo.delete(worktree)
    coreMemo.set(worktree, { key, core })
    if (coreMemo.size > MEMO_MAX) coreMemo.delete(coreMemo.keys().next().value!)
    return core
  })
  coreFlights.set(flightKey, flight)
  const clear = () => void coreFlights.delete(flightKey)
  flight.then(clear, clear)
  return flight
}

export interface InspectOptions {
  /** Take the main site's HEAD and branch from the short shared cache (polls); otherwise ask git now. */
  shared?: boolean
}

export interface FoldItem {
  chatId: string
  /** The copy's commit. */
  head: string
  /** Nothing uncommitted in the copy. */
  clean: boolean
  createdAt: number
}

const foldMemo = new Map<string, Map<string, string>>()
const FOLD_MEMO_MAX = 50

/**
 * Versions inside other versions. A task that depends on others starts with their finished work merged into its own
 * copy, so the last task of a chain holds the whole chain. A version folds into another open version when its copy has
 * nothing uncommitted and all its commits are in the other one's (`chatId → the chat it folds into`); of several copies
 * at one commit, the one with work of its own on top (else the newest) holds the others. Commits never change, so the
 * answer is remembered by commits and cleanliness. What git cannot tell (a copy that is not a worktree of the project)
 * folds nothing.
 */
export async function containedVersions(projectPath: string, items: FoldItem[]): Promise<Map<string, string>> {
  const usable = items.filter((item) => /^[0-9a-f]{40,64}$/.test(item.head))
  if (usable.length < 2) return new Map()
  const key = `${projectPath}\n${usable.map((item) => `${item.chatId}:${item.head}:${item.clean ? 1 : 0}:${item.createdAt}`).sort().join("\n")}`
  const seen = foldMemo.get(key)
  if (seen) return seen
  const result = new Map<string, string>()
  const independent = await tryGit(projectPath, ["merge-base", "--independent", ...new Set(usable.map((item) => item.head))])
  if (independent !== null) {
    const holder = new Map<string, FoldItem>()
    for (const tip of independent.split("\n").map((line) => line.trim()).filter(Boolean)) {
      const at = usable.filter((item) => item.head === tip).sort((a, b) => b.createdAt - a.createdAt)
      const chosen = at.find((item) => !item.clean) ?? at[0]
      if (chosen) holder.set(tip, chosen)
    }
    // Newest holders first: a commit under several tips goes to the newest version
    const tips = [...holder.entries()].sort((a, b) => b[1].createdAt - a[1].createdAt)
    for (const item of usable) {
      if (!item.clean) continue
      let into = holder.get(item.head)
      if (!into) {
        for (const [tip, candidate] of tips) {
          if ((await tryGit(projectPath, ["merge-base", "--is-ancestor", item.head, tip])) !== null) {
            into = candidate
            break
          }
        }
      }
      if (into && into.chatId !== item.chatId) result.set(item.chatId, into.chatId)
    }
  }
  foldMemo.set(key, result)
  if (foldMemo.size > FOLD_MEMO_MAX) foldMemo.delete(foldMemo.keys().next().value!)
  return result
}

const inMainMemo = new Map<string, boolean>()

/** The commit is already part of the main site (its work went in: accepted, or merged by the agent). */
export async function commitInMain(projectPath: string, head: string, mainSha: string | null): Promise<boolean> {
  if (!mainSha || !/^[0-9a-f]{40,64}$/.test(head)) return false
  const key = `${head}:${mainSha}`
  const known = inMainMemo.get(key)
  if (known !== undefined) return known
  const inside = (await tryGit(projectPath, ["merge-base", "--is-ancestor", head, mainSha])) !== null
  inMainMemo.set(key, inside)
  if (inMainMemo.size > 2000) inMainMemo.delete(inMainMemo.keys().next().value!)
  return inside
}

/** What the chat's copy changed against the main site: lines, files and a fingerprint of the files' state. */
export async function inspectVersion(target: VersionTarget, store: VersionStore, options: InspectOptions = {}): Promise<VersionInfo> {
  let mainBranch: string | null
  let mainSha: string | null
  if (options.shared) {
    const facts = await sharedMainFacts(gitRootOf(target))
    mainBranch = facts.branch
    mainSha = facts.sha
  } else {
    mainBranch = await projectBranch(gitRootOf(target))
    mainSha = hasOwnCopy(target) ? await projectHead(gitRootOf(target)) : null
  }
  if (!hasOwnCopy(target)) {
    return { state: "main", hasCopy: false, added: 0, removed: 0, files: 0, fileList: [], behind: 0, mainBranch, fingerprint: "main" }
  }
  const core = await versionCore(target.worktreePath!, mainSha)
  const record = store.get(target.chatId)
  let state: VersionState
  if (core.files === 0) state = record?.status === "accepted" ? "accepted" : "unchanged"
  else if (record?.status === "rejected" && record.fingerprint === core.fingerprint) state = "rejected"
  else state = "version"
  return { state, hasCopy: true, ...core, mainBranch }
}

const MAX_SCAN_BYTES = 400_000

/** The lines the chat's copy added against the main site (committed, uncommitted and new text files), cut to a sane size. */
export async function versionAddedText(target: VersionTarget): Promise<string> {
  if (!hasOwnCopy(target)) return ""
  const worktree = target.worktreePath!
  const mainSha = await projectHead(gitRootOf(target))
  const base = mainSha ? await tryGit(worktree, ["merge-base", "HEAD", mainSha]) : null
  const parts: string[] = []
  if (base) {
    const diff = (await gitBounded(worktree, ["diff", "-U0", "--no-color", base, "--", ".", GORA_DIR_EXCLUDE, ":(exclude)*.lock", ":(exclude)package-lock.json", ...SCAN_SKIP.map((glob) => `:(exclude,glob)**/${glob}`)], DIFF_STAT_BYTES))?.text ?? ""
    for (const line of diff.split("\n")) if (line.startsWith("+") && !line.startsWith("+++")) parts.push(line.slice(1))
  }
  const { files: untracked } = await listUntracked(worktree)
  for (const file of untracked.filter((name) => !SCAN_SKIP_RE.test(name)).slice(0, 40)) {
    try {
      const info = await stat(join(worktree, file))
      if (!info.isFile() || info.size > MAX_COUNTED_BYTES) continue
      const text = await readFile(join(worktree, file), "utf8")
      if (!text.includes("\u0000")) parts.push(text)
    } catch {
      /* unreadable: skip */
    }
  }
  return parts.join("\n").slice(0, MAX_SCAN_BYTES)
}

/** Whether the main site's own files already contain this text (then the agent did not make it up in this version). */
export async function mainSiteHas(projectPath: string, text: string): Promise<boolean> {
  if (!text.trim()) return false
  try {
    const { stdout } = await runLimited(() => execWithShellEnv("git", ["grep", "-I", "-l", "-F", "-e", text, "--", ".", GORA_DIR_EXCLUDE], { cwd: projectPath, timeout: GIT_TIMEOUT_MS, maxBuffer: 1024 * 1024 }))
    return stdout.trim().length > 0
  } catch {
    return false
  }
}

/** `message` of a `main-dirty` that is only a race: the main branch moved while the merge was prepared (nothing is wrong with the owner's files). */
export const MAIN_MOVED = "main-moved"
/** `message` of a `main-dirty` that waits for the owner's edits to settle (they changed a moment ago). */
export const RECENT_EDITS = "recent-edits"
/** The owner's unsaved files changed this recently: a half-written edit, so the work is not put beside it yet. */
export const RECENT_EDIT_MS = 2 * 60_000

async function recentlyEdited(cwd: string, files: readonly string[], windowMs: number): Promise<string[]> {
  if (windowMs <= 0) return []
  const now = Date.now()
  const out: string[] = []
  for (const file of files) {
    if (file === "?") continue
    try { if (now - statSync(join(cwd, file)).mtimeMs < windowMs) out.push(file) } catch { /* deleted or unreadable: not an edit in progress */ }
  }
  return out
}

export type AcceptResult =
  /** `withUnsavedEdits`: the main folder had unsaved edits, the work went in around them (they are untouched). */
  | { ok: true; commit: string | null; files: number; withUnsavedEdits?: boolean }
  /** `conflicts` of a `main-dirty` are the unsaved files the work would have changed (only when it was tried around them). */
  | { ok: false; code: "no-copy" | "nothing" | "main-dirty" | "conflict" | "failed"; conflicts?: string[]; message?: string }

async function isDirty(cwd: string): Promise<boolean> {
  return ((await tryGit(cwd, ["status", "--porcelain", "--", ".", GORA_DIR_EXCLUDE, ...(await installLeftovers(cwd))])) ?? "x") !== ""
}

/** Paths of the unsaved edits of a folder (changed, staged, new, both sides of a rename), without Gora's folder and install leftovers. */
export async function dirtyPaths(cwd: string): Promise<string[]> {
  // Raw output: git's `git()` helpers trim, which would eat the leading space of " M file"
  let out: string
  try {
    const args = ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ".", GORA_DIR_EXCLUDE, ...(await installLeftovers(cwd))]
    out = (await runLimited(() => execWithShellEnv("git", args, { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_OUTPUT_BYTES }))).stdout
  } catch {
    return ["?"]
  }
  const parts = out.split("\0").filter(Boolean)
  const paths: string[] = []
  for (let i = 0; i < parts.length; i += 1) {
    const entry = parts[i]!
    paths.push(entry.slice(3))
    // A rename or copy lists its old path as the next field
    if (/^[RC]/.test(entry) || /^.[RC]/.test(entry)) {
      i += 1
      if (parts[i]) paths.push(parts[i]!)
    }
  }
  return paths
}

/** A throwaway commit: the files of `tree` on top of `parent`, so that a merge of it counts its changes from there. */
const standIn = (cwd: string, tree: string, parent: string): Promise<string> => git(cwd, [...IDENTITY, "commit-tree", tree, "-p", parent, "-m", "Gora: merge base"])

/** The tree of merging commit `theirs` into commit `ours`, no folder touched; null when they overlap (or git is too old). */
async function mergedTree(cwd: string, ours: string, theirs: string): Promise<string | null> {
  const tree = (await tryGit(cwd, ["merge-tree", "--write-tree", ours, theirs]))?.split("\n")[0]?.trim() ?? ""
  return /^[0-9a-f]{40,64}$/.test(tree) ? tree : null
}

/**
 * «Отменить» reverted the merge `takenBack` on the main branch only: the chat's copy still holds that work, and git,
 * which sees it as merged already, would bring in just what came after it. These are the two commits to merge instead,
 * so that the copy's work goes in whole: the main site and the copy, both counted from their common point with that
 * addition taken out of it. null when the ordinary merge is right (the copy does not hold the work, or has taken the
 * main site's state after the undo in already).
 */
async function sidesAfterUndo(main: string, mainSha: string, chatSha: string, takenBack: string): Promise<[string, string] | null> {
  if ((await tryGit(main, ["merge-base", "--is-ancestor", takenBack, mainSha])) === null) return null
  // The second parent of the addition is the chat's side of it
  if ((await tryGit(main, ["merge-base", "--is-ancestor", `${takenBack}^2`, chatSha])) === null) return null
  const common = await tryGit(main, ["merge-base", mainSha, chatSha])
  if (!common) return null
  // The common point with the addition undone (what its revert does); it overlaps only when that point moved past the undo
  const without = await mergedTree(main, await standIn(main, `${common}^{tree}`, takenBack), await standIn(main, `${takenBack}^1^{tree}`, takenBack))
  if (!without) return null
  const base = await standIn(main, without, common)
  return [await standIn(main, `${mainSha}^{tree}`, base), await standIn(main, `${chatSha}^{tree}`, base)]
}

/**
 * Merge `chatBranch` into the main branch without touching the working tree, then move the branch there by a
 * fast-forward (git itself refuses when that would overwrite an unsaved edit). The files the merge changes must not
 * be among the unsaved ones; they are checked up front so the answer names them. `sides`: the two commits whose merge
 * gives the files, when that is not the merge of the two branches (see sidesAfterUndo).
 */
async function mergeAroundDirty(main: string, mainSha: string, chatBranch: string, message: string, dirty: string[], sides?: [string, string] | null): Promise<AcceptResult | { merged: string }> {
  let tree = ""
  try {
    const { stdout } = await runLimited(() => execWithShellEnv("git", ["merge-tree", "--write-tree", "--name-only", ...(sides ?? [mainSha, chatBranch])], { cwd: main, timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_OUTPUT_BYTES }))
    tree = stdout.split("\n")[0]!.trim()
  } catch (error) {
    const failure = error as { code?: unknown; stdout?: unknown }
    // Exit 1 is a conflict: the first line is a tree, then the conflicting files up to a blank line
    if (failure.code === 1 && typeof failure.stdout === "string") {
      const lines = failure.stdout.split("\n").slice(1)
      const blank = lines.indexOf("")
      const conflicts = (blank >= 0 ? lines.slice(0, blank) : lines).filter(Boolean)
      return { ok: false, code: "conflict", conflicts }
    }
    // An old git without --write-tree: the work waits, as before
    return { ok: false, code: "main-dirty" }
  }
  if (!/^[0-9a-f]{40,64}$/.test(tree)) return { ok: false, code: "failed", message: "merge-tree gave no tree" }
  const changed = ((await tryGit(main, ["diff", "--name-only", "-z", mainSha, tree])) ?? "").split("\0").filter(Boolean)
  const unsaved = new Set(dirty)
  const overlap = changed.filter((file) => unsaved.has(file))
  if (overlap.length > 0) return { ok: false, code: "main-dirty", conflicts: overlap }
  const chatSha = await tryGit(main, ["rev-parse", chatBranch])
  if (!chatSha) return { ok: false, code: "failed", message: "unknown branch" }
  const merged = await tryGit(main, [...IDENTITY, "commit-tree", tree, "-p", mainSha, "-p", chatSha, "-m", message])
  if (!merged) return { ok: false, code: "failed", message: "could not write the merge commit" }
  try {
    await git(main, [...IDENTITY, "merge", "--ff-only", merged], 5 * 60_000)
  } catch (error) {
    // The main branch moved between reading its head and the fast-forward: that is not an unsaved edit, the pass simply tries again.
    if ((await projectHead(main)) !== mainSha) return { ok: false, code: "main-dirty", message: MAIN_MOVED }
    return { ok: false, code: "main-dirty", message: errorText(error) }
  }
  return { merged }
}

/**
 * «Принять в сайт»: the chat's work (uncommitted files are saved on its branch first) is merged into the main
 * site's current branch, locally. A conflicting merge is aborted, leaving the main folder as it was, and reported
 * with the conflicting files. Afterwards the chat's copy is moved up to the main site, so it reads as in step with it.
 */
export async function acceptVersion(target: VersionTarget, store: VersionStore, options: { message?: string; now?: () => number; aroundUnsaved?: boolean; /** How long unsaved files must have been still before the work goes in beside them (0: no wait). */ recentEditMs?: number; /** The addition of this chat that «Отменить» reverted: its work goes in again with what came after. */ takenBack?: string; /** Asked right before the copy's files are committed: true (an agent is writing them) stops here, nothing changed. */ busy?: () => boolean } = {}): Promise<AcceptResult> {
  if (!hasOwnCopy(target)) return { ok: false, code: "no-copy" }
  const worktree = target.worktreePath!
  const branch = await projectBranch(gitRootOf(target))
  if (!branch) return { ok: false, code: "failed", message: "the main folder is not on a branch" }
  const chatBranch = await tryGit(worktree, ["rev-parse", "--abbrev-ref", "HEAD"])
  if (!chatBranch || chatBranch === "HEAD") return { ok: false, code: "failed", message: "the chat's copy is not on a branch" }
  // With `aroundUnsaved` the work goes in beside the owner's unsaved edits (never over them); otherwise it waits for them
  const unsaved = (await isDirty(gitRootOf(target))) ? (options.aroundUnsaved ? await dirtyPaths(gitRootOf(target)) : null) : []
  if (unsaved === null) return { ok: false, code: "main-dirty" }
  if (unsaved.length > 0) {
    // Beside edits the owner is typing right now the new code could break the running dev build: wait until they have been still for a while.
    const hot = await recentlyEdited(gitRootOf(target), unsaved, options.recentEditMs ?? RECENT_EDIT_MS)
    if (hot.length > 0) return { ok: false, code: "main-dirty", conflicts: [], message: RECENT_EDITS }
  }
  const message = options.message ?? "Accept the changes made in a chat"
  try {
    const uncommitted = await isDirty(worktree)
    if (options.busy?.()) return { ok: false, code: "nothing", message: "working" }
    if (uncommitted) {
      await git(worktree, ["add", "-A", "--", ".", GORA_DIR_EXCLUDE, ...(await installLeftovers(worktree))])
      await git(worktree, [...IDENTITY, "commit", "-m", message])
    }
  } catch (error) {
    return { ok: false, code: "failed", message: errorText(error) }
  }
  const mainSha = await projectHead(gitRootOf(target))
  const ahead = mainSha ? Number.parseInt((await tryGit(worktree, ["rev-list", "--count", `${mainSha}..HEAD`])) ?? "0", 10) || 0 : 0
  if (ahead === 0) return { ok: false, code: "nothing" }
  const before = await inspectVersion(target, store)
  let sides: [string, string] | null = null
  try {
    if (options.takenBack && before.head) sides = await sidesAfterUndo(gitRootOf(target), mainSha!, before.head, options.takenBack)
  } catch (error) {
    return { ok: false, code: "failed", message: errorText(error) }
  }
  if (unsaved.length > 0 || sides) {
    const around = await mergeAroundDirty(gitRootOf(target), mainSha!, chatBranch, message, unsaved, sides)
    if (!("merged" in around)) return around
    forgetMainFacts()
    await tryGit(worktree, [...IDENTITY, "merge", "--ff-only", branch])
    store.set(target.chatId, { status: "accepted", fingerprint: "", at: (options.now ?? Date.now)() })
    return { ok: true, commit: around.merged, files: before.files, ...(unsaved.length > 0 ? { withUnsavedEdits: true } : {}) }
  }
  try {
    await git(gitRootOf(target), [...IDENTITY, "merge", "--no-ff", "--no-edit", "-m", message, chatBranch], 5 * 60_000)
  } catch (error) {
    const conflicts = ((await tryGit(gitRootOf(target), ["diff", "--name-only", "--diff-filter=U"])) ?? "").split("\n").filter(Boolean)
    await tryGit(gitRootOf(target), ["merge", "--abort"])
    if (conflicts.length > 0) return { ok: false, code: "conflict", conflicts }
    return { ok: false, code: "failed", message: errorText(error) }
  }
  forgetMainFacts()
  const commit = await projectHead(gitRootOf(target))
  // The copy follows the main site (a fast-forward: its work is in there now), so it is not «behind» its own result.
  await tryGit(worktree, [...IDENTITY, "merge", "--ff-only", branch])
  store.set(target.chatId, { status: "accepted", fingerprint: "", at: (options.now ?? Date.now)() })
  return { ok: true, commit, files: before.files }
}

/** «Отклонить»: only a mark on this state of the changes; the branch, the files and the work stay. */
export async function rejectVersion(target: VersionTarget, store: VersionStore, options: { now?: () => number } = {}): Promise<VersionInfo> {
  const info = await inspectVersion(target, store)
  if (info.hasCopy && info.files > 0) store.set(target.chatId, { status: "rejected", fingerprint: info.fingerprint, at: (options.now ?? Date.now)() })
  return inspectVersion(target, store)
}

/** Take a rejection back. */
export async function reopenVersion(target: VersionTarget, store: VersionStore): Promise<VersionInfo> {
  if (store.get(target.chatId)?.status === "rejected") store.set(target.chatId, null)
  return inspectVersion(target, store)
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 300)
}

export type RevertResult = { ok: true } | { ok: false; code: "main-dirty" | "conflict" | "failed"; conflicts?: string[]; message?: string }

/**
 * «Отменить» with unsaved edits in the main folder: the revert is computed on trees (nothing in the folder is touched) and moved
 * in by a fast-forward. It goes through only when the files it changes are not among the unsaved ones; otherwise the answer names them.
 */
async function revertAroundDirty(projectPath: string, commit: string, message: string): Promise<RevertResult> {
  const parents = ((await tryGit(projectPath, ["rev-list", "--parents", "-n", "1", commit])) ?? "").split(" ").filter(Boolean)
  if (parents.length < 2) return { ok: false, code: "failed", message: "unknown commit" }
  const head = await projectHead(projectPath)
  if (!head) return { ok: false, code: "failed", message: "the main folder is not on a branch" }
  const dirty = await dirtyPaths(projectPath)
  if (dirty.includes("?")) return { ok: false, code: "main-dirty" }
  const mainline = parents.length > 2 ? ["-m", "1"] : []
  // The revert is made in a throwaway copy of the main branch's head, so git's own merge (content merge included) does the work
  // and the owner's folder is never touched.
  const scratch = await mkdtemp(join(tmpdir(), "gora-undo-"))
  const copy = join(scratch, "tree")
  let reverted: string | null = null
  try {
    await git(projectPath, ["worktree", "add", "--detach", "-q", copy, head], 5 * 60_000)
    try {
      await git(copy, [...IDENTITY, "revert", "--no-commit", ...mainline, commit], 5 * 60_000)
      await git(copy, [...IDENTITY, "commit", "--no-verify", "-m", message])
      reverted = await tryGit(copy, ["rev-parse", "HEAD"])
    } catch (error) {
      const conflicts = ((await tryGit(copy, ["diff", "--name-only", "--diff-filter=U"])) ?? "").split("\n").filter(Boolean)
      if (conflicts.length > 0) return { ok: false, code: "conflict", conflicts }
      return { ok: false, code: "failed", message: errorText(error) }
    }
  } catch (error) {
    return { ok: false, code: "failed", message: errorText(error) }
  } finally {
    await tryGit(projectPath, ["worktree", "remove", "--force", copy])
    await rm(scratch, { recursive: true, force: true }).catch(() => undefined)
    await tryGit(projectPath, ["worktree", "prune"])
  }
  if (!reverted) return { ok: false, code: "failed", message: "could not write the revert commit" }
  const changed = ((await tryGit(projectPath, ["diff", "--name-only", "-z", head, reverted])) ?? "").split("\0").filter(Boolean)
  const unsaved = new Set(dirty)
  const overlap = changed.filter((file) => unsaved.has(file))
  if (overlap.length > 0) return { ok: false, code: "main-dirty", conflicts: overlap }
  try {
    await git(projectPath, [...IDENTITY, "merge", "--ff-only", reverted], 5 * 60_000)
  } catch (error) {
    return { ok: false, code: "main-dirty", message: errorText(error) }
  }
  forgetMainFacts()
  return { ok: true }
}

/**
 * «Отменить»: a new commit on the main site that takes back exactly what `commit` (the merge that brought a chat's
 * work in) changed. Later work stays. An overlap with what came after is aborted, leaving the main folder as it was.
 */
export async function revertApplied(projectPath: string, commit: string, message: string): Promise<RevertResult> {
  if (await isDirty(projectPath)) return revertAroundDirty(projectPath, commit, message)
  const parents = ((await tryGit(projectPath, ["rev-list", "--parents", "-n", "1", commit])) ?? "").split(" ").filter(Boolean)
  if (parents.length < 2) return { ok: false, code: "failed", message: "unknown commit" }
  const mainline = parents.length > 2 ? ["-m", "1"] : []
  try {
    await git(projectPath, [...IDENTITY, "revert", "--no-commit", ...mainline, commit], 5 * 60_000)
    await git(projectPath, [...IDENTITY, "commit", "-m", message])
  } catch (error) {
    const conflicts = ((await tryGit(projectPath, ["diff", "--name-only", "--diff-filter=U"])) ?? "").split("\n").filter(Boolean)
    await tryGit(projectPath, ["revert", "--abort"])
    if (conflicts.length > 0) return { ok: false, code: "conflict", conflicts }
    return { ok: false, code: "failed", message: errorText(error) }
  }
  forgetMainFacts()
  return { ok: true }
}
