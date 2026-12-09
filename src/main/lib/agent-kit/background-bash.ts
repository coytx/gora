/**
 * Background shells for an API agent: Bash with `run_in_background`, BashOutput and KillShell (Claude Code's names).
 *
 * A long job (a dev server, a build, a watcher) is started detached in its own process group and outlives the turn
 * that started it. Its output goes to a bounded buffer the agent reads incrementally with BashOutput; KillShell ends
 * it. Limits, so one chat cannot swamp the server: RUNNING_PER_OWNER running shells per chat, RUNNING_GLOBAL on the
 * server, OUTPUT_KEEP_CHARS kept per stream, MAX_LIFETIME_MS of life, and a finished shell stays readable for
 * FINISHED_KEEP_MS. Dev servers are also counted by the project's dev-server cap (guard.ts) when the command starts.
 */
import { spawn, type ChildProcess } from "node:child_process"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { tool } from "ai"
import { z } from "zod"
import { withAgentToolsPath } from "../agent-tools/paths"
import { buildSafeEnv, sanitizeEnv } from "../terminal/env"
import { createShellCgroup, removeShellCgroup, shellCaps, shellTreePids, watchGroupMemory, withinCgroup, type ShellCgroup } from "./shell-limits"

export const RUNNING_PER_OWNER = 6
export const RUNNING_GLOBAL = 24
/** One chat with all its Task children: they cannot use up the server between them. */
export const RUNNING_PER_ROOT = 12
export const OUTPUT_KEEP_CHARS = 200_000
export const MAX_LIFETIME_MS = 4 * 3_600_000
export const FINISHED_KEEP_MS = 30 * 60_000
const KILL_GRACE_MS = 3_000
const READ_CHARS = 30_000

export interface BackgroundShell {
  id: string
  owner: string
  /** The chat the owner belongs to (a Task child belongs to its parent's chat). */
  root: string
  command: string
  cwd: string
  startedAt: number
  status: "running" | "exited" | "killed" | "timed-out"
  exitCode: number | null
  endedAt: number | null
  out: StreamBuffer
  err: StreamBuffer
  child: ChildProcess
  timers: ReturnType<typeof setTimeout>[]
  /** Set when the shell was killed for using more memory than its cap. */
  memoryKilled?: number
  /** Stops the memory watch. */
  unwatch?: () => void
  cgroup?: ShellCgroup
}

/** The tail of a stream with a read cursor: `take()` returns what is new since the last read. */
export class StreamBuffer {
  private text = ""
  private dropped = 0
  private cursor = 0
  push(chunk: string): void {
    this.text += chunk
    if (this.text.length > OUTPUT_KEEP_CHARS) {
      const cut = this.text.length - OUTPUT_KEEP_CHARS
      this.text = this.text.slice(cut)
      this.dropped += cut
    }
  }
  take(): { text: string; skipped: number } {
    const start = Math.max(this.cursor, this.dropped)
    const skipped = start - this.cursor
    const text = this.text.slice(start - this.dropped)
    this.cursor = this.dropped + this.text.length
    return { text, skipped }
  }
  get total(): number { return this.dropped + this.text.length }
}

const shells = new Map<string, BackgroundShell>()

function shellFor(command: string): { file: string; args: string[] } {
  if (process.platform === "win32") return { file: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", command] }
  const bash = existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh"
  return { file: bash, args: [bash.endsWith("bash") ? "-lc" : "-c", command] }
}

function killGroup(shell: BackgroundShell, signal: NodeJS.Signals): void {
  try {
    if (process.platform !== "win32" && shell.child.pid) process.kill(-shell.child.pid, signal)
    else shell.child.kill(signal)
  } catch { /* already gone */ }
}

function purge(now: number): void {
  for (const [id, shell] of shells) if (shell.endedAt !== null && now - shell.endedAt > FINISHED_KEEP_MS) shells.delete(id)
}

export function runningShells(owner?: string): BackgroundShell[] {
  return [...shells.values()].filter((shell) => shell.status === "running" && (owner === undefined || shell.owner === owner))
}

/** Start `command` detached. Throws a message the model reads when a cap is reached. */
export function startBackgroundShell(input: { owner: string; /** The chat (default: the owner). */ root?: string; command: string; cwd: string; now?: () => number; env?: NodeJS.ProcessEnv }): BackgroundShell {
  const now = input.now ?? Date.now
  purge(now())
  if (runningShells(input.owner).length >= RUNNING_PER_OWNER) throw new Error(`This chat already has ${RUNNING_PER_OWNER} background shells running. Stop one with KillShell (BashOutput shows what each does), then start the new one.`)
  const root = input.root ?? input.owner
  if ([...shells.values()].filter((shell) => shell.status === "running" && shell.root === root).length >= RUNNING_PER_ROOT) throw new Error(`This chat and its helpers already run ${RUNNING_PER_ROOT} background shells. Stop some with KillShell first.`)
  if (runningShells().length >= RUNNING_GLOBAL) throw new Error("The server is running its limit of background shells for all chats. Try again later or ask the owner.")
  reapOrphanShells()
  const spec = shellFor(input.command)
  // Caps (shell-limits.ts): a cgroup of its own where the host lets us write one, the memory watch below everywhere.
  const caps = shellCaps()
  const shellId = `bash_${crypto.randomUUID().slice(0, 8)}`
  const cgroup = createShellCgroup(shellId, caps) ?? undefined
  const { file, args } = cgroup ? withinCgroup(cgroup, spec) : spec
  const child = spawn(file, args, {
    cwd: input.cwd, env: withAgentToolsPath(buildSafeEnv(sanitizeEnv(input.env ?? process.env) ?? {})), stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  })
  const shell: BackgroundShell = {
    id: shellId, owner: input.owner, root, command: input.command, cwd: input.cwd, startedAt: now(),
    status: "running", exitCode: null, endedAt: null, out: new StreamBuffer(), err: new StreamBuffer(), child, timers: [],
  }
  // A background job yields the CPU to the server and to the owner's own work.
  try { if (child.pid) os.setPriority(child.pid, 10) } catch { /* not allowed here: it keeps its priority */ }
  shell.cgroup = cgroup
  // Without a kernel cap the resident memory of the process group is watched; over the cap the group is killed and the output says so.
  if (!cgroup && caps.memoryBytes && child.pid) {
    shell.unwatch = watchGroupMemory(child.pid, caps.memoryBytes, (bytes) => {
      if (shell.endedAt !== null) return
      shell.memoryKilled = bytes
      shell.err.push(`\n[stopped by Gora: this background shell used ${Math.round(bytes / 1048576)} MB, over its limit of ${Math.round(caps.memoryBytes / 1048576)} MB]\n`)
      // Processes that left the group (their own session) are part of the shell too.
      for (const pid of shellTreePids(child.pid!) ?? []) { if (pid > 1 && pid !== process.pid) { try { process.kill(pid, "SIGKILL") } catch { /* already gone */ } } }
      killShell(shell)
    })
  }
  writePidfile(shell)
  child.stdout?.setEncoding("utf8"); child.stderr?.setEncoding("utf8")
  child.stdout?.on("data", (chunk: string) => shell.out.push(chunk))
  child.stderr?.on("data", (chunk: string) => shell.err.push(chunk))
  const end = (status: BackgroundShell["status"], code: number | null) => {
    if (shell.endedAt !== null) return
    if (shell.status === "running") shell.status = status
    shell.exitCode = code
    shell.endedAt = now()
    removePidfile(shell.id)
    shell.unwatch?.()
    if (shell.cgroup) removeShellCgroup(shell.cgroup)
    for (const timer of shell.timers) clearTimeout(timer)
  }
  child.on("error", (error) => { shell.err.push(`${error.message}\n`); end("exited", null) })
  child.on("close", (code) => end(shell.status === "running" ? "exited" : shell.status, code))
  const lifetime = setTimeout(() => { if (shell.status === "running") { shell.status = "timed-out"; killShell(shell) } }, MAX_LIFETIME_MS)
  lifetime.unref?.()
  shell.timers.push(lifetime)
  shells.set(shell.id, shell)
  return shell
}

export function killShell(shell: BackgroundShell): void {
  if (shell.endedAt !== null) return
  if (shell.status === "running") shell.status = "killed"
  killGroup(shell, "SIGTERM")
  const hard = setTimeout(() => { if (shell.endedAt === null) killGroup(shell, "SIGKILL") }, KILL_GRACE_MS)
  hard.unref?.()
  shell.timers.push(hard)
}

/** Stop every shell of an owner (a finished Task child leaves nothing behind). */
export function killShellsOf(owner: string): number {
  const mine = runningShells(owner)
  for (const shell of mine) killShell(shell)
  return mine.length
}

export function resetBackgroundShellsForTests(): void {
  for (const shell of shells.values()) { if (shell.endedAt === null) killGroup(shell, "SIGKILL"); for (const timer of shell.timers) clearTimeout(timer) }
  shells.clear()
}

/**
 * Each running shell leaves a small file (its process group, the command, the server's pid). A server that was killed
 * (SIGKILL, a crash, OOM) cannot stop its shells, so the next one reads the files and ends the groups whose server is
 * gone: a job the owner can no longer see or stop would run on forever.
 */
function pidDir(): string { return process.env.GORA_BG_SHELL_DIR || path.join(os.tmpdir(), "gora-bg-shells") }

function writePidfile(shell: BackgroundShell): void {
  if (process.platform === "win32" || !shell.child.pid) return
  try {
    mkdirSync(pidDir(), { recursive: true, mode: 0o700 })
    writeFileSync(path.join(pidDir(), `${shell.id}.json`), JSON.stringify({ pgid: shell.child.pid, serverPid: process.pid, command: shell.command.slice(0, 200) }), { mode: 0o600 })
  } catch { /* the cap still holds; only the orphan reaping is lost */ }
}

function removePidfile(id: string): void {
  try { rmSync(path.join(pidDir(), `${id}.json`), { force: true }) } catch { /* gone */ }
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM" }
}

/** Ends the shells a dead server left behind; returns how many process groups were stopped. Never throws. */
export function reapOrphanShells(): number {
  if (process.platform === "win32") return 0
  let reaped = 0
  let names: string[] = []
  try { names = readdirSync(pidDir()).filter((name) => name.endsWith(".json")) } catch { return 0 }
  for (const name of names) {
    const file = path.join(pidDir(), name)
    try {
      const entry = JSON.parse(readFileSync(file, "utf8")) as { pgid?: number; serverPid?: number; command?: string }
      if (!entry.pgid || !entry.serverPid || entry.serverPid === process.pid || alive(entry.serverPid)) { if (entry.serverPid !== process.pid && !(entry.serverPid && alive(entry.serverPid))) rmSync(file, { force: true }); continue }
      // The pid may have been reused by something else: on Linux the group leader must still be the shell of that command.
      let same = true
      try {
        // bash may have exec'd the command itself, and quotes are gone from argv: the program's name is what must match.
        const cmdline = readFileSync(`/proc/${entry.pgid}/cmdline`, "utf8").replace(/\0/g, " ")
        const program = path.basename((entry.command ?? "").trim().split(/\s+/)[0] ?? "")
        same = program.length > 0 && cmdline.includes(program)
      } catch { same = false }
      if (same) { process.kill(-entry.pgid, "SIGKILL"); reaped += 1 }
      rmSync(file, { force: true })
    } catch { try { rmSync(file, { force: true }) } catch { /* ignore */ } }
  }
  return reaped
}

// A server that stops takes its shells with it: they are not the owner's to keep after a restart.
process.once("exit", () => { for (const shell of shells.values()) if (shell.endedAt === null) killGroup(shell, "SIGKILL") })

function lookup(id: string, owner: string): BackgroundShell {
  const shell = shells.get(id)
  if (!shell || shell.owner !== owner) throw new Error(`No background shell "${id}" in this chat. It may have ended long ago; Bash with run_in_background starts one.`)
  return shell
}

function clipRead(text: string): string {
  return text.length > READ_CHARS ? `${text.slice(0, 8_000)}\n[… ${text.length - READ_CHARS} characters cut …]\n${text.slice(-(READ_CHARS - 8_000))}` : text
}

const FILTER_MAX_CHARS = 120
const FILTER_LINE_CHARS = 1_000
const FILTER_BUDGET_MS = 250

/**
 * The model's filter as a regular expression that cannot freeze the server: short, no group repeated (`(a+)+`), no
 * back-reference, a few repeats at most. A pattern that is not allowed is refused with the reason, so the model
 * writes a simpler one.
 */
export function safeFilter(filter: string): RegExp {
  if (filter.length > FILTER_MAX_CHARS) throw new Error(`filter is too long (at most ${FILTER_MAX_CHARS} characters).`)
  if (/\([^)]*[*+}][^)]*\)[*+{]/.test(filter)) throw new Error("filter repeats a group that already repeats; write a simpler pattern.")
  if (/\\[1-9]|\(\?<?[=!]|\(\?<\w+>/.test(filter)) throw new Error("filter may not use back-references or lookarounds.")
  if ((filter.match(/[*+]|\{\d*,?\d*\}/g) ?? []).length > 6) throw new Error("filter has too many repeats; write a simpler pattern.")
  try { return new RegExp(filter) } catch { throw new Error("filter is not a valid regular expression.") }
}

/** The lines of `text` matching `re`: each line is tested up to FILTER_LINE_CHARS characters, and the whole pass has a time budget. */
function filterLines(text: string, re: RegExp): string {
  const kept: string[] = []
  const stop = Date.now() + FILTER_BUDGET_MS
  const lines = text.split("\n")
  for (let i = 0; i < lines.length; i++) {
    if (i % 64 === 0 && Date.now() > stop) { kept.push("[… filtering stopped: too slow; use a simpler filter …]"); break }
    if (re.test(lines[i]!.slice(0, FILTER_LINE_CHARS))) kept.push(lines[i]!)
  }
  return kept.join("\n")
}

/** What BashOutput returns: the news since the last read, optionally only the lines matching `filter`. */
export function readShellOutput(shell: BackgroundShell, filter?: string): Record<string, unknown> {
  let re: RegExp | null = null
  if (filter) re = safeFilter(filter)
  const pick = (buffer: StreamBuffer) => {
    const { text, skipped } = buffer.take()
    const kept = re ? filterLines(text, re) : text
    return { text: clipRead(kept), skipped }
  }
  const out = pick(shell.out)
  const err = pick(shell.err)
  return {
    shell_id: shell.id, status: shell.status, exitCode: shell.exitCode, command: shell.command.slice(0, 200),
    runningSeconds: Math.round(((shell.endedAt ?? Date.now()) - shell.startedAt) / 1000),
    stdout: out.text, stderr: err.text,
    ...(out.skipped || err.skipped ? { note: `Older output was dropped (the buffer keeps the last ${OUTPUT_KEEP_CHARS} characters of each stream).` } : {}),
  }
}

/** BashOutput and KillShell for one owner (a chat). */
export function createBackgroundShellTools(owner: string): Record<string, any> {
  return {
    BashOutput: tool({
      description: "Read the new output of a background shell started with Bash run_in_background (everything since your last read), and whether it still runs. filter: a regular expression; only matching lines are returned (the rest is skipped, not kept).",
      inputSchema: z.object({ bash_id: z.string().min(1).describe("The shell_id Bash returned."), filter: z.string().optional() }),
      execute: async ({ bash_id, filter }) => readShellOutput(lookup(bash_id, owner), filter),
    }),
    KillShell: tool({
      description: "Stop a background shell (its whole process group) by the shell_id Bash returned.",
      inputSchema: z.object({ shell_id: z.string().min(1) }),
      execute: async ({ shell_id }) => {
        const shell = lookup(shell_id, owner)
        const wasRunning = shell.status === "running"
        killShell(shell)
        return { shell_id, stopped: wasRunning, status: shell.status }
      },
    }),
  }
}

/** A line for the system prompt: the shells this chat left running. Empty when none. */
export function backgroundShellsNote(owner: string, now = Date.now()): string {
  const running = runningShells(owner)
  if (!running.length) return ""
  return ["# Background shells you started that are still running", ...running.map((shell) => `- ${shell.id}: ${shell.command.slice(0, 120)} (${Math.max(1, Math.round((now - shell.startedAt) / 60_000))} min). BashOutput reads it, KillShell stops it.`)].join("\n")
}
