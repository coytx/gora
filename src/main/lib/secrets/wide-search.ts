/**
 * Refuses a search that walks the whole storage. `grep -r … /srv/gora` reads every project, all worktrees and the
 * server's own data; on a slow disk that takes minutes, the server stops answering and the clients lose their connection. Such a search never needs the whole tree: the agent is told to name a project folder.
 *
 * Only commands that walk a tree are looked at (grep -r, rg, find, fd, du, tree, ls -R, ag, ack), and only when the folder they start in
 * holds one of `wideRoots`: a project folder, however large, is always allowed.
 */
import { homedir } from "node:os"
import { basename, resolve } from "node:path"

export interface WideSearchContext { cwd: string; home?: string; wideRoots?: readonly string[] }

export const WIDE_PREFIX = "Gora blocks searches over the whole storage"
const MAX_DEPTH = 3

const wideReason = (target: string, cwd: string): string =>
  `${WIDE_PREFIX}: ${target} holds every project of this server, reading it takes many minutes and stops the server for everyone. ` +
  `Search your project folder (${cwd}) or name one project or folder; to find a folder by name use \`find ${target} -maxdepth ${MAX_DEPTH}\`.`

/** Commands of a shell line, each as its words. Quotes are honoured, so `grep "a|b" dir` is one command. */
export function shellCommands(line: string): string[][] {
  const out: string[][] = []
  let words: string[] = []
  let word: string | null = null
  const endWord = () => { if (word !== null) words.push(word); word = null }
  const endCommand = () => { endWord(); if (words.length) out.push(words); words = [] }
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!
    if (c === "\\") { if (line[i + 1] !== "\n") word = (word ?? "") + (line[i + 1] ?? ""); i++; continue }
    if (c === "'") {
      const end = line.indexOf("'", i + 1)
      word = (word ?? "") + line.slice(i + 1, end < 0 ? undefined : end)
      if (end < 0) break
      i = end
      continue
    }
    if (c === '"') {
      word ??= ""
      for (i++; i < line.length && line[i] !== '"'; i++) {
        if (line[i] === "\\" && i + 1 < line.length) i++
        word += line[i]
      }
      continue
    }
    if (c === "#" && word === null) { while (i + 1 < line.length && line[i + 1] !== "\n") i++; continue }
    if (c === "\n" || c === ";" || c === "|" || c === "&" || c === "(" || c === ")" || c === "`") {
      // `2>&1` and `&>file` are redirections, not the end of a command
      if (c === "&" && (line[i - 1] === ">" || line[i + 1] === ">")) { word = (word ?? "") + c; continue }
      endCommand()
      continue
    }
    if (c === " " || c === "\t") { endWord(); continue }
    word = (word ?? "") + c
  }
  endCommand()
  return out
}

const BEFORE = new Set(["sudo", "command", "exec", "builtin", "time", "nohup", "nice", "ionice", "stdbuf", "xargs", "timeout", "env", "then", "do", "else", "if", "while", "until", "!", "{"])
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh", "eval"])
const GREPS = new Set(["grep", "egrep", "fgrep", "zgrep", "ugrep"])
const RIPGREPS = new Set(["rg", "ag", "ack", "fd", "fdfind"])
/** Long options whose value is the next word. */
const LONG_VALUE = new Set([
  "--include", "--exclude", "--exclude-dir", "--exclude-from", "--regexp", "--file", "--max-count", "--context", "--after-context", "--before-context",
  "--glob", "--iglob", "--type", "--type-not", "--max-depth", "--maxdepth", "--extension", "--threads", "--max-columns", "--sort", "--ignore-file", "--color", "--directories",
])

interface Walk { paths: string[]; depth: number }

/** The folders a grep-like command walks; null when it does not walk. */
function grepWalk(args: string[], walks: boolean, shortValues: string): Walk | null {
  let pattern = false
  let depth = Infinity
  const free: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === "--") { free.push(...args.slice(i + 1)); break }
    if (a.startsWith("--")) {
      const [name, value] = a.split("=", 2) as [string, string?]
      if (name === "--recursive" || name === "--dereference-recursive") walks = true
      if (name === "--regexp" || name === "--file" || name === "--files") pattern = true
      const takes = value === undefined && LONG_VALUE.has(name)
      if (name === "--max-depth" || name === "--maxdepth") depth = Number(value ?? args[i + 1])
      if (name === "--directories" && (value ?? args[i + 1]) === "recurse") walks = true
      if (takes) i++
      continue
    }
    if (a.startsWith("-") && a.length > 1) {
      for (let k = 1; k < a.length; k++) {
        const f = a[k]!
        if ((f === "r" || f === "R") && !shortValues.includes(f)) walks = true
        if (!shortValues.includes(f)) continue
        const value = a.slice(k + 1) || args[++i]
        if (f === "e" || f === "f") pattern = true
        if (f === "d") { if (value === "recurse") walks = true; else if (/^\d+$/.test(value ?? "")) depth = Number(value) }
        break
      }
      continue
    }
    if (/^\d*[<>]/.test(a)) { if (/^\d*[<>]+$/.test(a)) i++; continue }
    free.push(a)
  }
  if (!walks) return null
  return { paths: pattern ? free : free.slice(1), depth }
}

function walkOf(word: string, args: string[]): Walk | null {
  if (GREPS.has(word)) return grepWalk(args, false, "efmABCdD")
  if (word === "fd" || word === "fdfind") {
    return grepWalk(args, true, "edtExXj")
  }
  if (RIPGREPS.has(word)) return grepWalk(args, true, "efgtTmABCMjdr")
  const plain = (valued: string): string[] => {
    const out: string[] = []
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!
      if (/^\d*[<>]/.test(a)) { if (/^\d*[<>]+$/.test(a)) i++; continue }
      if (a.startsWith("-")) { if (a.length === 2 && valued.includes(a[1]!)) i++; continue }
      out.push(a)
    }
    return out
  }
  if (word === "find") {
    let from = 0
    while (/^-[HLP]$|^-O\d$/.test(args[from] ?? "")) from++
    let to = from
    while (to < args.length && !/^[-!(]/.test(args[to]!)) to++
    const at = args.indexOf("-maxdepth")
    return { paths: args.slice(from, to), depth: at < 0 ? Infinity : Number(args[at + 1]) }
  }
  if (word === "du") return { paths: plain("dBXt"), depth: Infinity }
  if (word === "tree") {
    const at = args.indexOf("-L")
    return { paths: plain("LIPo"), depth: at < 0 ? Infinity : Number(args[at + 1]) }
  }
  if (word === "ls") return args.some((a) => a === "--recursive" || /^-[A-Za-z]*R/.test(a)) ? { paths: plain("IwT"), depth: Infinity } : null
  return null
}

/** The folder a path starts in: `~` and `$HOME` opened, a tail of bare `*` cut off (`/files/*` walks all of `/files`). */
function startOf(path: string, ctx: WideSearchContext): string {
  const home = ctx.home ?? homedir()
  const opened = path.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, home).replace(/(?:\/\*{1,2})+\/?$/, "") || "/"
  return resolve(ctx.cwd, opened)
}

export function isWideFolder(path: string, ctx: WideSearchContext): boolean {
  const start = startOf(path, ctx)
  return (ctx.wideRoots ?? []).some((root) => root === start || root.startsWith(start === "/" ? "/" : `${start}/`))
}

/** Reason to refuse a tool that walks from `path` (Grep, Glob), or null. */
export const wideFolderReason = (path: string, ctx: WideSearchContext): string | null =>
  isWideFolder(path, ctx) ? wideReason(startOf(path, ctx), ctx.cwd) : null

/** Reason to refuse a Bash command that walks the whole storage, or null. */
export function wideSearchReason(command: string, ctx: WideSearchContext, level = 0): string | null {
  if (!ctx.wideRoots?.length) return null
  let cwd = ctx.cwd
  for (const words of shellCommands(command)) {
    let i = 0
    while (i < words.length && (BEFORE.has(basename(words[i]!)) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!) || (i > 0 && /^(?:-\S*|\d+[smhd]?)$/.test(words[i]!)))) i++
    const word = basename(words[i] ?? "")
    const args = words.slice(i + 1)
    if (word === "cd" || word === "pushd") {
      const target = args.find((a) => !a.startsWith("-"))
      if (target) cwd = startOf(target, { ...ctx, cwd })
      continue
    }
    if (SHELLS.has(word) && level < 3) {
      for (const a of args) {
        const hit = a.startsWith("-") ? null : wideSearchReason(a, { ...ctx, cwd }, level + 1)
        if (hit) return hit
      }
      continue
    }
    const walk = walkOf(word, args)
    if (!walk || walk.depth <= MAX_DEPTH) continue
    // fed by a pipe, `xargs grep` and the like name their files themselves: without a path the walk starts in the current folder
    for (const path of walk.paths.length ? walk.paths : ["."]) {
      if (isWideFolder(path, { ...ctx, cwd })) return wideReason(startOf(path, { ...ctx, cwd }), ctx.cwd)
    }
  }
  return null
}
