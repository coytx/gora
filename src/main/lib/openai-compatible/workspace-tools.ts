/**
 * The workspace tools of an API agent (a chat on an OpenAI-compatible endpoint).
 *
 * The CLI engines come with a shell and file tools of their own; an endpoint
 * is only a model, so without these an API agent had nothing to work with in
 * its project folder and told the owner it could not download a file. The
 * tools carry the names and input shapes of Claude Code's (Bash, Read, Write,
 * Edit, Glob), so the chat renders them exactly like the other engines' steps.
 * They run in the folder of the chat on the machine that hosts the backend
 * (the Gora server, or the owner's computer when there is no server).
 *
 * Access follows the turn: plan mode only looks; a private project keeps files
 * inside its folder and gets no shell (a shell reaches the whole host); hub,
 * document and locked-phone turns have no project folder and get nothing.
 */
import { spawn } from "node:child_process"
import { existsSync, realpathSync, statSync } from "node:fs"
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { tool } from "ai"
import { z } from "zod"
import { buildSafeEnv, sanitizeEnv } from "../terminal/env"
import { withAgentToolsPath } from "../agent-tools/paths"
import { createKitFileTools } from "../agent-kit/fs-tools"
import { createBackgroundShellTools, startBackgroundShell } from "../agent-kit/background-bash"
import { createWebTools } from "../agent-kit/web-tools"

/** `plan`: plan mode of the agent kit (read, search, and write the plan as a .md file); `read`: the plain loop's plan mode (look only). */
export type WorkspaceAccess = "full" | "files" | "plan" | "read" | "none"

export interface WorkspaceAccessInput {
  cwd: string | null | undefined
  mode: "plan" | "agent" | undefined
  /** Hub, document or locked-phone turn: no project folder to work in. */
  noProject: boolean
  privateProject: boolean
  /** The agent kit is on: plan mode may write its plan file (see agent-kit/flag.ts). */
  kit?: boolean
}

/** What this turn may do in its folder. */
export function workspaceAccess(input: WorkspaceAccessInput, exists: (dir: string) => boolean = isDirectory): WorkspaceAccess {
  if (input.noProject || !input.cwd || !path.isAbsolute(input.cwd) || !exists(input.cwd)) return "none"
  if (input.mode === "plan") return input.kit ? "plan" : "read"
  return input.privateProject ? "files" : "full"
}

function isDirectory(dir: string): boolean {
  try { return statSync(dir).isDirectory() } catch { return false }
}

// i18n-ignore: instructions for the model
/** The section of the system prompt that says where the agent runs and what it can do there. */
export function workspaceGuide(access: WorkspaceAccess, cwd: string, options: { /** A Task child: it has no AskUserQuestion and no ExitPlanMode. */ child?: boolean } = {}): string {
  if (access === "none") return ""
  const where = [
    "# Where you run",
    `You run on the machine that hosts Gora's backend: the Gora server when the owner uses one, otherwise the owner's computer. Your working folder is ${cwd} (the project folder or this chat's worktree). It is local to you: you do not need a connected Mac or a connected server to work in it.`,
  ]
  const tools = access === "full"
    ? [
        "Work in it directly with your own tools:",
        "- Bash runs shell commands in the folder: downloads (`curl -fL -o file URL` or `wget`), tar/unzip/7z, git, package managers, scripts, builds. A long download or build is fine: pass a larger timeout (milliseconds, up to 1800000).",
        "- Read, Write, Edit and Glob read, create, change and find files. Paths are relative to the folder (or absolute inside it).",
        "- When asked to download or fetch something, do it in the folder with Bash and report the path and size. Do not say you cannot download, and do not ask the owner to connect a Mac or a server first. Try the command; report its real error if it fails.",
      ]
    : access === "plan"
      ? options.child ? [
          "This turn is in plan mode: you have Read, Glob and Grep to look, TodoWrite, and Write/Edit for ONE thing: the plan, in a Markdown file whose name has \"plan\" in it (for example plan.md) in the working folder. You cannot change any other file or run any command.",
          "Look at the code, write the plan to that file, and finish with a short report that says where the plan is. Do not start implementing.",
        ] : [
          "This turn is in plan mode: you have Read, Glob and Grep to look, TodoWrite, AskUserQuestion, and Write/Edit for ONE thing: the plan, in a Markdown file whose name has \"plan\" in it (for example plan.md) in the working folder. You cannot change any other file or run any command.",
          "Look at the code, ask the owner what you cannot decide, write the plan to that file, then call ExitPlanMode with the plan text and end your turn: the owner reads the plan card and approves it. Do not start implementing.",
        ]
    : access === "files"
      ? ["This project is private: you have Read, Write, Edit and Glob inside the folder, and no shell."]
      : ["This turn is read-only (plan mode): you have Read and Glob inside the folder; nothing can be changed or run."]
  const others = [
    "The other tools are for other places: `server` only for remote servers the owner attached in Settings → Серверы (it is not your own folder, and «no servers attached» says nothing about your folder); the mac_* tools only for apps and files on the owner's Mac outside your folder.", // i18n-ignore: instructions for the model; names the Settings section as the UI shows it
    "Keep your file work inside the folder. Never print or store secrets.",
  ]
  return [...where, ...tools, ...others].join("\n")
}

const MAX_OUTPUT_CHARS = 30_000
const MAX_CAPTURE_BYTES = 4_000_000
const DEFAULT_TIMEOUT_MS = 120_000
const MAX_TIMEOUT_MS = 1_800_000
const MAX_READ_BYTES = 10_000_000
const MAX_WRITE_CHARS = 5_000_000
const READ_LINE_LIMIT = 2000
const READ_LINE_WIDTH = 2000
const GLOB_RESULT_LIMIT = 500
const GLOB_VISIT_LIMIT = 20_000
const SKIPPED_DIRS = new Set([".git", "node_modules"])
const readTrackers = new Map<string, Map<string, number>>()

/** What the agent has read in this sub-chat (file -> modification time), kept across its turns: Edit and Write refuse a file it never read or that changed since. */
export function readTrackerFor(subChatId: string): Map<string, number> {
  let tracker = readTrackers.get(subChatId)
  if (!tracker) {
    if (readTrackers.size >= 200) readTrackers.delete(readTrackers.keys().next().value!)
    tracker = new Map()
    readTrackers.set(subChatId, tracker)
  }
  return tracker
}

const inside = (root: string, target: string): boolean => {
  const rel = path.relative(root, target)
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))
}

/** The absolute path of `input` when it stays inside `root` (symlinks included); throws otherwise. */
export function resolveInside(root: string, input: string): string {
  const base = path.resolve(root)
  const abs = path.resolve(base, input)
  if (!inside(base, abs)) throw new Error(`Path is outside the working folder: ${input}`)
  // Resolve the links of the deepest part that exists, so a link cannot lead out.
  const realBase = realpathSync(base)
  let probe = abs
  while (!existsSync(probe)) {
    const parent = path.dirname(probe)
    if (parent === probe) break
    probe = parent
  }
  if (!inside(realBase, realpathSync(probe))) throw new Error(`Path is outside the working folder: ${input}`)
  return abs
}

function clip(text: string): string {
  if (text.length <= MAX_OUTPUT_CHARS) return text
  return `${text.slice(0, 10_000)}\n[… ${text.length - 30_000} characters cut …]\n${text.slice(-20_000)}`
}

function shellFor(command: string): { file: string; args: string[] } {
  if (process.platform === "win32") return { file: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", command] }
  const bash = existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh"
  return { file: bash, args: [bash.endsWith("bash") ? "-lc" : "-c", command] }
}

export interface BashResult { stdout: string; stderr: string; exitCode: number | null; timedOut?: boolean; interrupted?: boolean }

export function runShell(command: string, cwd: string, timeoutMs: number, signal?: AbortSignal): Promise<BashResult> {
  return new Promise((resolve, reject) => {
    const { file, args } = shellFor(command)
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(file, args, {
        cwd, env: withAgentToolsPath(buildSafeEnv(sanitizeEnv(process.env) ?? {})), stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      })
    } catch (error) { reject(error); return }
    let stdout = ""
    let stderr = ""
    let timedOut = false
    let interrupted = false
    let settled = false
    const kill = () => {
      try {
        if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGKILL")
        else child.kill("SIGKILL")
      } catch { /* already gone */ }
    }
    const timer = setTimeout(() => { timedOut = true; kill() }, timeoutMs)
    const onAbort = () => { interrupted = true; kill() }
    if (signal?.aborted) onAbort()
    else signal?.addEventListener("abort", onAbort, { once: true })
    const append = (current: string, chunk: Buffer) => (current.length >= MAX_CAPTURE_BYTES ? current : current + chunk.toString("utf8"))
    child.stdout?.on("data", (chunk: Buffer) => { stdout = append(stdout, chunk) })
    child.stderr?.on("data", (chunk: Buffer) => { stderr = append(stderr, chunk) })
    const done = () => { settled = true; clearTimeout(timer); signal?.removeEventListener("abort", onAbort) }
    child.on("error", (error) => { if (!settled) { done(); reject(error) } })
    child.on("close", (code) => {
      if (settled) return
      done()
      resolve({
        stdout: clip(stdout),
        stderr: clip(timedOut ? `${stderr}\n[timed out after ${Math.round(timeoutMs / 1000)} s and killed]` : stderr),
        exitCode: code,
        ...(timedOut ? { timedOut: true } : {}),
        ...(interrupted ? { interrupted: true } : {}),
      })
    })
  })
}

export function globToRegExp(pattern: string): RegExp {
  let source = ""
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        i++
        if (pattern[i + 1] === "/") { i++; source += "(?:.*/)?" } else source += ".*"
      } else source += "[^/]*"
    } else if (c === "?") source += "[^/]"
    else if (c === "{") {
      const end = pattern.indexOf("}", i)
      if (end < 0) { source += "\\{"; continue }
      source += `(?:${pattern.slice(i + 1, end).split(",").map((part) => part.replace(/[.+^$()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*")).join("|")})`
      i = end
    } else source += c.replace(/[.+^$()|[\]\\}]/g, "\\$&")
  }
  return new RegExp(`^${source}$`)
}

async function globFiles(root: string, dir: string, pattern: string): Promise<{ filenames: string[]; truncated: boolean }> {
  const matcher = globToRegExp(pattern.replace(/^\.\//, ""))
  const matchBase = !pattern.includes("/")
  const found: string[] = []
  let visited = 0
  let truncated = false
  const walk = async (current: string): Promise<void> => {
    if (truncated) return
    let entries
    try { entries = await readdir(current, { withFileTypes: true }) } catch { return }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (truncated) return
      const absolute = path.join(current, entry.name)
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name)) await walk(absolute)
        continue
      }
      if (++visited > GLOB_VISIT_LIMIT) { truncated = true; return }
      const relative = path.relative(dir, absolute).split(path.sep).join("/")
      if (matcher.test(matchBase ? entry.name : relative)) {
        found.push(path.relative(root, absolute).split(path.sep).join("/"))
        if (found.length >= GLOB_RESULT_LIMIT) { truncated = true; return }
      }
    }
  }
  await walk(dir)
  return { filenames: found, truncated }
}

/** AI SDK tools for `access`, working in `cwd`. */
export function createWorkspaceTools(options: { cwd: string; access: WorkspaceAccess; /** The agent kit: Grep, MultiEdit, TodoWrite, the stricter Edit and Write. */ kit?: boolean; /** Who owns the background shells Bash may start (a chat; a Task child). Without it Bash has no run_in_background. */ shellOwner?: string; /** The chat the shell owner belongs to (a Task child: its parent's chat), for the per-chat cap. */ shellRoot?: string; /** A private project: no network tool, whatever the access mode. */ privateProject?: boolean; /** The agent kit offers WebFetch (and WebSearch when a search is configured) where the turn may reach out: `search` overrides the SearXNG address (tests). */ web?: { searchUrl?: string | null; fetcher?: typeof fetch; request?: import("../agent-kit/web-tools").RequestFn } | false; reads?: Map<string, number>; /** Grep's read rule (the secrets guard); see KitFsDeps.readFilter. */ readFilter?: () => (file: string) => boolean }): Record<string, any> {
  const { cwd, access, kit } = options
  const shellOwner = kit ? options.shellOwner : undefined
  const reads = options.reads ?? new Map<string, number>()
  if (access === "none") return {}

  const Read = tool({
    description: "Read a text file in the working folder. Returns the lines with 1-based line numbers. offset is the first line, limit the number of lines (default 2000).",
    inputSchema: z.object({
      file_path: z.string().min(1).describe("Path relative to the working folder, or absolute inside it."),
      offset: z.number().int().min(1).optional(),
      limit: z.number().int().min(1).max(10_000).optional(),
    }),
    execute: async ({ file_path, offset, limit }) => {
      const file = resolveInside(cwd, file_path)
      const info = await stat(file).catch(() => null)
      if (!info) throw new Error(`File not found: ${file_path}`)
      if (info.isDirectory()) throw new Error(`${file_path} is a folder: use Glob to list it`)
      if (info.size > MAX_READ_BYTES) throw new Error(`File is too large to read (${info.size} bytes): use Bash (head, tail, grep) on it`)
      const buffer = await readFile(file)
      if (buffer.subarray(0, 4096).includes(0)) throw new Error(`${file_path} is a binary file (${info.size} bytes)`)
      const lines = buffer.toString("utf8").split("\n")
      const first = (offset ?? 1) - 1
      const slice = lines.slice(first, first + (limit ?? READ_LINE_LIMIT))
      if (kit) reads.set(file, info.mtimeMs)
      const text = slice.map((line, i) => `${String(first + i + 1).padStart(6)}\t${line.length > READ_LINE_WIDTH ? `${line.slice(0, READ_LINE_WIDTH)}…` : line}`).join("\n")
      return first + slice.length < lines.length ? `${text}\n[… ${lines.length - first - slice.length} more lines: use offset ${first + slice.length + 1}]` : text
    },
  })

  const Glob = tool({
    description: "Find files by glob pattern (`**/*.ts`, `src/**/*.{js,json}`, `*.md`) under the working folder or a folder inside it. .git and node_modules are skipped.",
    inputSchema: z.object({
      pattern: z.string().min(1),
      path: z.string().optional().describe("Folder to search, relative to the working folder; default: the working folder."),
    }),
    execute: async ({ pattern, path: searchPath }) => {
      const found = await globFiles(path.resolve(cwd), resolveInside(cwd, searchPath || "."), pattern)
      return kit ? { ...found, numFiles: found.filenames.length } : found
    },
  })

  const tools: Record<string, any> = { Read, Glob }
  if (access === "read") return tools
  const kitTools = kit ? createKitFileTools({ cwd, resolveInside, globToRegExp, reads, skippedDirs: SKIPPED_DIRS, maxWriteChars: MAX_WRITE_CHARS, readFilter: options.readFilter }) : null
  if (kitTools) {
    // The kit's file tools: Grep, MultiEdit, TodoWrite and the stricter Write / Edit (read first, patch in the result).
    Object.assign(tools, kitTools)
    // Reading the web is allowed in plan mode too (it changes nothing); a private project gets no network tool.
    if (options.web !== false && options.privateProject !== true && (access === "plan" || access === "full")) Object.assign(tools, createWebTools(options.web ?? {}))
    if (access === "plan" || access === "files") return tools
  } else if (access === "plan") return tools

  if (!kitTools) tools.Write = tool({
    description: "Create or overwrite a file in the working folder (missing folders are created). Read an existing file first and prefer Edit for a change.",
    inputSchema: z.object({ file_path: z.string().min(1), content: z.string() }),
    execute: async ({ file_path, content }) => {
      if (content.length > MAX_WRITE_CHARS) throw new Error("Content is too large for one Write: write it in parts or build it with Bash")
      const file = resolveInside(cwd, file_path)
      await mkdir(path.dirname(file), { recursive: true })
      await writeFile(file, content, "utf8")
      return { ok: true, path: path.relative(path.resolve(cwd), file) || file_path, bytes: Buffer.byteLength(content) }
    },
  })

  if (!kitTools) tools.Edit = tool({
    description: "Replace text in a file in the working folder. old_string must occur exactly once unless replace_all is true.",
    inputSchema: z.object({
      file_path: z.string().min(1),
      old_string: z.string().min(1),
      new_string: z.string(),
      replace_all: z.boolean().optional(),
    }),
    execute: async ({ file_path, old_string, new_string, replace_all }) => {
      if (old_string === new_string) throw new Error("old_string and new_string are the same")
      const file = resolveInside(cwd, file_path)
      const original = await readFile(file, "utf8").catch(() => { throw new Error(`File not found: ${file_path}`) })
      const count = original.split(old_string).length - 1
      if (count === 0) throw new Error("old_string was not found in the file")
      if (count > 1 && !replace_all) throw new Error(`old_string occurs ${count} times: add context to make it unique or set replace_all`)
      await writeFile(file, original.split(old_string).join(new_string), "utf8")
      return { ok: true, path: file_path, replacements: count }
    },
  })

  if (access === "files") return tools

  tools.Bash = tool({
    description: "Run a shell command (bash -lc) in the working folder on the machine that hosts Gora: downloads with curl/wget, unpacking, git, package managers, scripts, builds. Returns stdout, stderr and exitCode. timeout is in milliseconds (default 120000, up to 1800000).",
    inputSchema: z.object({
      command: z.string().min(1),
      description: z.string().optional().describe("What the command does, in a few words."),
      timeout: z.number().int().min(1000).max(MAX_TIMEOUT_MS).optional(),
      run_in_background: z.boolean().optional().describe(shellOwner ? "Start the command detached and return its shell_id at once; the shell outlives this turn. Read it with BashOutput, stop it with KillShell. For dev servers, watchers and long builds." : "Not available here: the command always runs to its end."),
    }),
    execute: async ({ command, timeout, run_in_background }: { command: string; timeout?: number; run_in_background?: boolean }, toolOptions) => {
      if (shellOwner && run_in_background) {
        const shell = startBackgroundShell({ owner: shellOwner, root: options.shellRoot, command, cwd: path.resolve(cwd) })
        return { shell_id: shell.id, status: shell.status, note: "Started in the background. Read its output with BashOutput {bash_id}, stop it with KillShell {shell_id}." }
      }
      return runShell(command, path.resolve(cwd), timeout ?? DEFAULT_TIMEOUT_MS, (toolOptions as { abortSignal?: AbortSignal } | undefined)?.abortSignal)
    },
  })
  if (shellOwner) Object.assign(tools, createBackgroundShellTools(shellOwner))
  return tools
}
