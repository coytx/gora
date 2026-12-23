/**
 * Pure deny rules for the built-in tools of the engines (Claude PreToolUse hook, ACP permission requests).
 * They stop the NAIVE ways an agent could read a secret: .env files, environment dumps, the Gora data
 * directory with its key and database. They are regular expressions over a shell command: bypassable
 * (globs through variables, script indirection, `cd dir && cat .e*`). See docs/secrets.md.
 */
import { readdirSync, realpathSync } from "node:fs"
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"
import { wideFolderReason, wideSearchReason } from "./wide-search"

export interface GuardContext {
  /** Working folder of the turn: relative paths resolve against it. */
  cwd: string
  /** Directories that are protected as a whole (real or configured paths). */
  protectedDirs: string[]
  /** Sub-directories of a protected directory that stay readable (data/assets …). */
  allowedSubdirs?: string[]
  /**
   * Folders inside a protected directory that this chat's agent may read: the chat's own pasted texts and the
   * conversation Gora hands over to a new session (engines/handoff.ts). Never another chat's.
   */
  ownDirs?: string[]
  /** Folders inside a protected dir that this chat may read AND write (its own project's task evidence). */
  ownWritableDirs?: string[]
  /**
   * The isolated Claude config dir of this very session (`<claudeSessions>/<subChatId>`). Only three places inside
   * it open up: `plans/<name>.md` (its plan in plan mode: read and write), `projects/<slug>/memory/**` (the agent's own memory: read and write) and
   * `projects/<slug>/<session>/tool-results/**` (its saved overflow results: read). Credentials, settings and
   * everything else in it stay closed, and so does any other session's dir.
   */
  ownSessionDir?: string
  /** Names of the secrets visible to the chat (for `echo $NAME`). */
  secretNames: string[]
  home?: string
  /**
   * Private projects (stage 1, soft isolation): folders this agent must not touch, and the ones inside them
   * that stay open (its own project and the projects granted to it). Absent = nothing to enforce.
   */
  scope?: { forbiddenRoots: readonly string[]; allowedRoots: readonly string[] } | null
  /** Folders that hold every project (the storage): no recursive search may start at or above them (wide-search.ts). */
  wideRoots?: readonly string[]
  /** The scope could not be computed: every call is refused (fail closed). */
  scopeFailed?: boolean
}

const ENV_FILE = /^(?:\.env(?:\.[A-Za-z0-9_.-]+)?|[A-Za-z0-9_-]+\.env)$/
const ENV_SAFE_SUFFIX = /\.(?:example|sample|template|dist|defaults?)$/
const KEY_FILES = new Set(["secrets.key", "secrets.pepper", "finder-credentials.bin"])
const PROC_ENVIRON = /^\/proc\/[^/]+\/(?:task\/[^/]+\/)?(?:environ|mem)$/
const DB_FILE = /\.(?:db|db-wal|db-shm|sqlite3?)$/

export const GUARD_PREFIX = "Gora blocks reading secrets"

function reason(what: string): string {
  return `${GUARD_PREFIX}: ${what}. API keys and tokens are kept in Gora's secret vault and are never shown to you. ` +
    `Use the \`secrets\` tool (list, write_env) to give the project a key, and ask the owner to add missing ones in Settings > Secrets.`
}

export const PRIVATE_PREFIX = "Gora blocks access to another project"

function privateReason(): string {
  return `${PRIVATE_PREFIX}: this folder belongs to a project this agent has no access to. ` +
    "Work only in your own project folder; the owner can grant access to other projects in the project's settings."
}

function longest(roots: readonly string[], target: string): number {
  let best = -1
  for (const root of roots) if (within(root, target) && root.length > best) best = root.length
  return best
}

/**
 * Why `target` (an absolute path; `raw` is the same path before symlinks were resolved) is off limits because of
 * private projects: a folder of a private project for an agent outside it, or a folder of any project that was
 * not granted for the agent of a private project. The deepest matching root wins, so a granted or own folder
 * inside a forbidden one stays open.
 */
export function privateProjectReason(target: string, raw: string, ctx: GuardContext): string | null {
  if (ctx.scopeFailed) return "Gora blocks this call: the project access guard could not check it."
  const scope = ctx.scope
  if (!scope || scope.forbiddenRoots.length === 0) return null
  for (const candidate of target === raw ? [target] : [target, raw]) {
    const forbidden = longest(scope.forbiddenRoots, candidate)
    if (forbidden < 0) continue
    if (longest(scope.allowedRoots, candidate) >= forbidden) continue
    return privateReason()
  }
  return null
}

/**
 * A folder written out in a command, whole: not the tail of a longer path (`/mnt` + root) and not the start of a
 * sibling's name (`/srv/app` must not match `/srv/app2` or `/srv/app-old`).
 */
function folderMention(root: string): RegExp {
  const escaped = root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  // Not preceded by a "/" earlier in the same word (`/mnt/srv/app`), so `-C/srv/app` and `--dir=/srv/app` still count.
  return new RegExp(`(?<!/[^\\s'"\`=:;&|(){}<>,]*)${escaped}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9])`, "g")
}

/** Whether any root appears in a shell command as text (inside quotes, an inline program ...), granted roots excluded. */
function commandNamesForbiddenRoot(command: string, ctx: GuardContext): boolean {
  const scope = ctx.scope
  if (!scope || scope.forbiddenRoots.length === 0) return false
  let text = command
  for (const allowed of [...scope.allowedRoots].sort((a, b) => b.length - a.length)) if (allowed.length > 1) text = text.replace(folderMention(allowed), " ")
  return scope.forbiddenRoots.some(root => root.length > 1 && folderMention(root).test(text))
}

/** A glob in a directory part (`/srv/files/priv*\/x`) that can name a forbidden folder. */
function globNamesForbiddenRoot(token: string, ctx: GuardContext): boolean {
  const scope = ctx.scope
  if (!scope || scope.forbiddenRoots.length === 0 || !/[*?[]/.test(token)) return false
  const expanded = resolve(ctx.cwd, expandHome(token, ctx.home))
  const parts = expanded.split("/").filter(Boolean)
  for (const root of scope.forbiddenRoots) {
    const rootParts = root.split("/").filter(Boolean)
    if (parts.length < rootParts.length) continue
    const re = new RegExp(`^/${parts.slice(0, rootParts.length).map(p => globToRegex(p).source.slice(1, -1)).join("/")}$`)
    if (re.test(root)) return true
  }
  return false
}

export function isEnvFileName(name: string): boolean {
  return ENV_FILE.test(name) && !ENV_SAFE_SUFFIX.test(name)
}

function real(p: string): string {
  try { return realpathSync(p) } catch {
    // The file may not exist yet: resolve its parent, keep the leaf.
    try { return join(realpathSync(dirname(p)), basename(p)) } catch { return p }
  }
}

function within(dir: string, target: string): boolean {
  const rel = relative(dir, target)
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))
}

function expandHome(p: string, home?: string): string {
  if (!home) return p
  if (p === "~") return home
  if (p.startsWith("~/")) return join(home, p.slice(2))
  if (p.startsWith("$HOME/")) return join(home, p.slice(6))
  if (p.startsWith("${HOME}/")) return join(home, p.slice(8))
  return p
}

const SEGMENT = /^[A-Za-z0-9._-]{1,200}$/

/** Whether `abs` (symlinks resolved) is one of the own-session places that open up for this mode. */
function ownSessionAllows(abs: string, ctx: GuardContext, mode: "read" | "write" | "edit"): boolean {
  if (!ctx.ownSessionDir) return false
  const root = real(ctx.ownSessionDir)
  if (!within(root, abs)) return false
  const parts = relative(root, abs).split(/[\\/]/)
  // The plan of a chat in plan mode: `plans/<name>.md`, written by the agent and shown in the plan panel.
  if (parts[0] === "plans") return parts.length === 2 && SEGMENT.test(parts[1]!) && parts[1]!.endsWith(".md")
  if (parts[0] !== "projects" || parts.length < 3) return false
  if (parts.slice(1, 3).some(p => p === "." || p === ".." || !SEGMENT.test(p))) return false
  if (parts[2] === "memory") return true
  // <slug>/<session>/tool-results[/<file>]: read only.
  return mode === "read" && parts.length >= 4 && parts[3] === "tool-results"
}

/** Why this path is off limits, or null. `mode` read also covers .env files, write mode allows creating them, edit reads like read. */
export function protectedPathReason(path: string, ctx: GuardContext, mode: "read" | "write" | "edit" = "read"): string | null {
  if (!path) return null
  const abs = real(resolve(ctx.cwd, expandHome(path, ctx.home)))
  const scoped = privateProjectReason(abs, resolve(ctx.cwd, expandHome(path, ctx.home)), ctx)
  if (scoped) return scoped
  const name = basename(abs)
  if (PROC_ENVIRON.test(resolve(ctx.cwd, path)) || PROC_ENVIRON.test(abs)) return reason("process environments are off limits")
  if (KEY_FILES.has(name)) return reason(`${name} is the vault key material`)
  if (mode !== "write" && isEnvFileName(name)) return reason(`${name} may hold secrets`)
  for (const dir of ctx.protectedDirs) {
    const d = real(dir)
    if (!within(d, abs)) continue
    const first = relative(d, abs).split(/[\\/]/)[0] ?? ""
    if (ctx.allowedSubdirs?.includes(first)) continue
    if (mode === "read" && ctx.ownDirs?.some(own => within(real(own), abs))) continue
    if (ctx.ownWritableDirs?.some(own => within(real(own), abs))) continue
    if (ownSessionAllows(abs, ctx, mode)) continue
    return reason("the Gora data and session directories are off limits")
  }
  // A database file anywhere under a protected directory's parent is covered above; a stray one by name:
  if (DB_FILE.test(name) && ctx.protectedDirs.some(d => within(real(dirname(d)), abs))) return reason("the Gora database is off limits")
  return null
}

// ---------------------------------------------------------------- Bash

const WRAPPERS = new Set(["sudo", "command", "exec", "builtin", "time", "nohup", "nice", "stdbuf", "xargs"])
/** First words whose mention of an .env file reads nothing. */
const HARMLESS_FIRST = new Set(["ls", "stat", "test", "[", "[[", "rm", "touch", "chmod", "chown", "mkdir", "realpath", "dirname", "basename"])
const HARMLESS_GIT = new Set(["check-ignore", "ls-files", "rm", "status"])

function splitSegments(command: string): string[] {
  return command.split(/\n|;|&&|\|\||\||&|`|\$\(|\)/).map(s => s.trim()).filter(Boolean)
}

function tokenize(segment: string): string[] {
  const out: string[] = []
  const re = /"((?:\\.|[^"\\])*)"|'([^']*)'|((?:\\.|[^\s"'])+)/g
  let cur = ""
  let last = -1
  for (let m = re.exec(segment); m; m = re.exec(segment)) {
    const piece = m[1] ?? m[2] ?? (m[3] ?? "").replace(/\\(.)/g, "$1")
    if (last === m.index) cur += piece
    else {
      if (cur) out.push(cur)
      cur = piece
    }
    last = m.index + m[0].length
  }
  if (cur) out.push(cur)
  return out
}

function firstWord(tokens: string[]): { word: string; rest: string[] } {
  let i = 0
  while (i < tokens.length) {
    const t = tokens[i]!
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t) || WRAPPERS.has(t)) { i++; continue }
    break
  }
  return { word: basename(tokens[i] ?? ""), rest: tokens.slice(i + 1) }
}

/**
 * The bracket of a glob that starts at `i`, as a regular expression, and where it ends; null when nothing closes it. `[!a]` negates
 * like the shell's. A set that is no valid range (`[feed-card]`, text of a program rather than a glob) or a POSIX class stands for any
 * character: it may only match more than the shell would, never less, and never throws.
 */
function globClass(glob: string, i: number): { src: string; end: number } | null {
  const negated = glob[i + 1] === "!" || glob[i + 1] === "^"
  const from = i + (negated ? 2 : 1)
  const posix = glob.slice(from).search(/\[[:.=]/)
  let end = glob.indexOf("]", from + 1)
  if (end < 0) return null
  if (posix >= 0 && from + posix < end) {
    const close = glob.slice(from + posix + 2).search(/[:.=]\]/)
    if (close >= 0) end = glob.indexOf("]", from + posix + 2 + close + 2)
    return end < 0 ? null : { src: "[^/]", end }
  }
  const src = `[${negated ? "^" : ""}${glob.slice(from, end).replace(/[\\\]\[^]/g, "\\$&")}]`
  try { new RegExp(src); return { src, end } } catch { return { src: "[^/]", end } }
}

function globToRegex(glob: string): RegExp {
  let src = ""
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!
    if (c === "*") src += "[^/]*"
    else if (c === "?") src += "[^/]"
    else if (c === "[") { const set = globClass(glob, i); if (set) { src += set.src; i = set.end } else src += "\\[" }
    else src += c.replace(/[.+^${}()|\\]/g, "\\$&")
  }
  return new RegExp(`^${src}$`)
}

/** A glob token that would expand to a protected file in its directory (`cat .e*`, `cat *.env`). */
function globHitsProtected(token: string, ctx: GuardContext): string | null {
  if (!/[*?[]/.test(token)) return null
  if (globNamesForbiddenRoot(token, ctx)) return privateReason()
  const expanded = resolve(ctx.cwd, expandHome(token, ctx.home))
  const dir = dirname(expanded)
  if (/[*?[]/.test(dir)) return null
  let names: string[]
  try { names = readdirSync(dir) } catch { return null }
  const re = globToRegex(basename(expanded))
  for (const n of names) {
    if (!re.test(n) || (n.startsWith(".") && !basename(token).startsWith(".") && !/^\.[*?[]/.test(basename(token)))) continue
    const hit = protectedPathReason(join(dir, n), ctx)
    if (hit) return hit
  }
  return null
}

function tokenReason(token: string, ctx: GuardContext): string | null {
  const candidates = new Set<string>([token.replace(/^[<>]+/, "")])
  const eq = token.indexOf("=")
  if (eq > 0) candidates.add(token.slice(eq + 1))
  for (const c of candidates) {
    if (!c) continue
    // Any plain word may name a file (a symlink `notes.txt -> .env`); options never do.
    if (c.startsWith("-") || c.length > 4096) continue
    const hit = globHitsProtected(c, ctx) ?? protectedPathReason(c, ctx)
    if (hit) return hit
  }
  return null
}

const ENV_DUMP_INLINE = /(?:os\.environ(?!\s*(?:\[|\.get\b))|process\.env(?!\s*[.[])|\bENV\.to_h\b|Deno\.env\.toObject|\bos\.Environ\(\))/

/** `env [-i] [-u NAME] [NAME=val] cmd ...`: true when a command follows the options (then env prints nothing). */
function envHasCommand(rest: string[]): boolean {
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i]!
    if (t === "-u" || t === "-C" || t === "-S" || t === "--unset" || t === "--chdir") { i++; continue }
    if (t.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) continue
    return true
  }
  return false
}

const SHELL_WORDS = new Set(["bash", "sh", "zsh", "dash", "ksh", "fish", "eval", "su", "script", "watch", "timeout"])
/** Interpreters whose inline program text may open an .env file or dump the environment. */
const INTERPRETERS = /^(?:python[0-9.]*|node|nodejs|deno|bun|ruby|perl|php|lua|awk|gawk|mawk|tclsh|Rscript|julia|osascript)$/
/** `.env` / `.env.local` / `prod.env` named inside an inline program text (a quoted string, an argument). */
const INLINE_ENV = /(?:^|[\s"'`=/(,:<>[])(\.env(?:\.[A-Za-z0-9_.-]*)?|[A-Za-z0-9_-]+\.env)(?=$|[\s"'`)\],;:|&<>])/g
const INLINE_ENVIRON = /(?:%ENV\b|\bENVIRON\b|\bENV(?!\s*[\[{]))/

function inlineEnvMention(text: string): boolean {
  for (const m of text.matchAll(INLINE_ENV)) {
    const name = m[1]!
    if (!ENV_SAFE_SUFFIX.test(name)) return true
  }
  return false
}

/** Reason to refuse a Bash command, or null. */
export function bashDenyReason(command: string, ctx: GuardContext, depth = 0): string | null {
  if (ctx.scopeFailed) return privateProjectReason("", "", ctx)
  if (commandNamesForbiddenRoot(command, ctx)) return privateReason()
  if (/\/proc\/[^\s'"]*\/environ/.test(command)) return reason("process environments are off limits")
  if (/\bGORA_[A-Z0-9_]*(?:SECRET|TOKEN|KEY)\b/.test(command)) return reason("Gora's internal credentials are off limits")
  for (const d of ctx.protectedDirs) {
    if (d && command.includes(d)) {
      // Coarse pass only: every word of the command is still checked as a path below.
      const allowed = (ctx.allowedSubdirs ?? []).some(sub => command.includes(`${d}/${sub}`))
        || (ctx.ownDirs ?? []).some(own => command.includes(own))
        || (ctx.ownWritableDirs ?? []).some(own => command.includes(own))
        || (ctx.ownSessionDir ? command.includes(`${ctx.ownSessionDir}/projects/`) || command.includes(`${ctx.ownSessionDir}/plans/`) : false)
      if (!allowed) return reason("the Gora data and session directories are off limits")
    }
  }
  if (/\b(?:python[0-9.]*|node|deno|ruby|perl|php|bun)\b/.test(command) && ENV_DUMP_INLINE.test(command)) return reason("printing the whole environment is blocked")
  if (/secrets\.(?:key|pepper)\b/.test(command)) return reason("secrets.key is the vault key material")
  const segments = splitSegments(command)
  // An interpreter anywhere in the line: its inline program text is checked as a whole (the segments above
  // cut quoted code at every `)` or `;`).
  const interpreters = segments.map(seg => firstWord(tokenize(seg)).word).filter(w => INTERPRETERS.test(w))
  if (interpreters.length > 0) {
    if (inlineEnvMention(command)) return reason("reading .env files is blocked")
    if (interpreters.some(w => /^(?:ruby|perl|awk|gawk|mawk)$/.test(w)) && INLINE_ENVIRON.test(command)) return reason("printing the whole environment is blocked")
  }
  // `cd dir && cat file`: relative words after a `cd` resolve against where the shell has moved to.
  let here = ctx
  for (const segment of segments) {
    const tokens = tokenize(segment)
    const { word, rest } = firstWord(tokens)
    if (!word) continue
    const stepCtx = here
    if (word === "cd" || word === "pushd") {
      const target = rest.find(t => !t.startsWith("-"))
      if (target && target !== "-") here = { ...here, cwd: resolve(here.cwd, expandHome(target, here.home)) }
    }
    // Environment dumps.
    if (word === "printenv") return reason("printing the environment is blocked")
    if (word === "env" && !envHasCommand(rest)) return reason("printing the environment is blocked")
    if (word === "export" && (rest.length === 0 || rest.includes("-p"))) return reason("printing the environment is blocked")
    if ((word === "declare" || word === "typeset") && rest.some(t => /^-[a-zA-Z]*[xp]/.test(t))) return reason("printing the environment is blocked")
    if (word === "set" && rest.length === 0) return reason("printing the environment is blocked")
    if (word === "compgen" && rest.includes("-e")) return reason("printing the environment is blocked")
    // echo / printf of a secret name.
    if (word === "echo" || word === "printf") {
      for (const name of ctx.secretNames) {
        if (new RegExp(`\\$\\{?${name}\\b`).test(segment)) {
          return reason(`$${name} is not in your shell, its value is never shown`)
        }
      }
    }
    // A program given as text: `bash -c "cat .e*"`, `python -c "open('.env')"`, `eval "printenv"`.
    if (SHELL_WORDS.has(word) && depth < 3) {
      for (const t of rest) {
        if (!t.startsWith("-") && t.length < 20_000) {
          const hit = bashDenyReason(t, ctx, depth + 1)
          if (hit) return hit
        }
      }
    }
    // Paths.
    const harmless = HARMLESS_FIRST.has(word) || (word === "git" && HARMLESS_GIT.has(rest.find(t => !t.startsWith("-")) ?? ""))
    let skipNext = false
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i]!
      if (skipNext) { skipNext = false; continue }
      // `docker run --env-file .env` hands the file to the program without showing it.
      if (t === "--env-file" || t === "--env-file-path") { skipNext = true; continue }
      if (/^--env-file=/.test(t)) continue
      const hit = tokenReason(t, stepCtx)
      if (!hit) continue
      if (harmless && isEnvOnlyReason(t, stepCtx)) continue
      return hit
    }
  }
  return null
}

/** True when the token is only an .env file (not the key or the profile): the harmless first words may touch it. */
function isEnvOnlyReason(token: string, ctx: GuardContext): boolean {
  const c = token.replace(/^[<>]+/, "")
  const abs = real(resolve(ctx.cwd, expandHome(c, ctx.home)))
  return isEnvFileName(basename(abs)) && !KEY_FILES.has(basename(abs)) && !ctx.protectedDirs.some(d => within(real(d), abs))
    && !privateProjectReason(abs, resolve(ctx.cwd, expandHome(c, ctx.home)), ctx)
}

// ---------------------------------------------------------------- Tools

function str(v: unknown): string | null {
  return typeof v === "string" && v ? v : null
}

/** The shared decision for a built-in tool call. `null` allows it. */
export function denyReason(toolName: string, input: unknown, ctx: GuardContext): string | null {
  const args = (input && typeof input === "object" ? input : {}) as Record<string, unknown>
  if (ctx.scopeFailed) return privateProjectReason("", "", ctx)
  switch (toolName) {
    case "Bash":
    case "BashOutput":
      return str(args.command) ? bashDenyReason(args.command as string, ctx) ?? wideSearchReason(args.command as string, ctx) : null
    case "Read":
    case "NotebookRead":
      return protectedPathReason(str(args.file_path) ?? str(args.notebook_path) ?? "", ctx, "read")
    case "NotebookEdit":
      return protectedPathReason(str(args.notebook_path) ?? "", ctx, "edit")
    case "Glob":
    case "LS": {
      const byPath = protectedPathReason(str(args.path) ?? "", ctx, "read")
      if (byPath) return byPath
      // Glob's pattern may itself be an absolute path (`/srv/files/private/**`).
      const pattern = str(args.pattern)
      const hit = pattern && /^[/~]|^\$\{?HOME/.test(pattern) ? tokenReason(pattern, ctx) : null
      if (hit || !pattern?.includes("**")) return hit
      return wideFolderReason(/^[/~$]/.test(pattern) ? pattern.slice(0, pattern.indexOf("**")) : str(args.path) ?? ".", ctx)
    }
    case "Grep": {
      const byPath = protectedPathReason(str(args.path) ?? "", ctx, "read")
      if (byPath) return byPath
      // A file filter that names .env files directly. A recursive search that merely walks past one is not
      // covered (ripgrep skips what .gitignore hides, and write_env gitignores the file).
      const g = str(args.glob)
      if (g && /(^|\/)\*{0,2}\.env/.test(g) && !ENV_SAFE_SUFFIX.test(g)) return reason("searching .env files is blocked")
      return wideFolderReason(str(args.path) ?? ".", ctx)
    }
    case "Write":
      return protectedPathReason(str(args.file_path) ?? "", ctx, "write")
    // Edit and MultiEdit echo a snippet of the edited file back: an .env file is not editable in place.
    case "Edit":
    case "MultiEdit":
      return protectedPathReason(str(args.file_path) ?? "", ctx, "edit")
    default:
      return null
  }
}
