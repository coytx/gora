import { spawn } from "node:child_process"
import type { Readable, Writable } from "node:stream"

/** What the manager needs from a running `gh` (a ChildProcess, or a fake in tests). */
export interface GhChild {
  stdout: Pick<Readable, "on"> | null
  stderr: Pick<Readable, "on"> | null
  stdin: Pick<Writable, "write" | "end"> | null
  on(event: "exit" | "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown
  on(event: "error", listener: (error: Error) => void): unknown
  kill(signal?: NodeJS.Signals): boolean
}

export interface GhRunResult {
  code: number | null
  stdout: string
  stderr: string
  /** gh is not on the PATH. */
  missing: boolean
  timedOut: boolean
}

export interface GhRunner {
  spawn(args: string[]): GhChild
  run(args: string[], options?: { timeoutMs?: number }): Promise<GhRunResult>
}

/** How long after gh has ended its output may still be arriving. */
const OUTPUT_TAIL_MS = 2_000

/** Tokens that would make gh ignore its own login (and refuse `auth login`). */
const DROPPED = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GH_HOST"]

/** gh runs without a terminal, a browser or a prompt; config stays where gh keeps it ($GH_CONFIG_DIR or ~/.config/gh). */
export function ghEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base }
  for (const key of DROPPED) delete env[key]
  delete env.ELECTRON_RUN_AS_NODE
  return {
    ...env,
    GH_BROWSER: "true", // a no-op: nothing on the server may open a window
    GH_PROMPT_DISABLED: "1",
    GH_NO_UPDATE_NOTIFIER: "1",
    GH_NO_EXTENSION_UPDATE_NOTIFIER: "1",
    GH_SPINNER_DISABLED: "1",
    GIT_TERMINAL_PROMPT: "0",
    NO_COLOR: "1",
    CLICOLOR: "0",
  }
}

export function createGhRunner(binary = process.env.GORA_GH_BINARY || "gh"): GhRunner {
  const start = (args: string[]): GhChild => spawn(binary, args, { env: ghEnv(), stdio: ["pipe", "pipe", "pipe"], shell: false })
  return {
    spawn: start,
    run: (args, options) =>
      new Promise<GhRunResult>((resolve) => {
        let stdout = ""
        let stderr = ""
        let missing = false
        let timedOut = false
        let done = false
        const child = start(args)
        const finish = (code: number | null) => {
          if (done) return
          done = true
          clearTimeout(timer)
          resolve({ code, stdout, stderr, missing, timedOut })
        }
        const timer = setTimeout(() => {
          timedOut = true
          child.kill("SIGKILL")
        }, options?.timeoutMs ?? 30_000)
        child.stdout?.on("data", (chunk: Buffer | string) => { if (stdout.length < 4_000_000) stdout += String(chunk) })
        child.stderr?.on("data", (chunk: Buffer | string) => { if (stderr.length < 64_000) stderr += String(chunk) })
        child.on("error", (error: NodeJS.ErrnoException) => {
          missing = error.code === "ENOENT"
          finish(null)
        })
        // «exit» can come before the last of the output is read: an answer cut short looked like «not signed in».
        // «close» is the end of the output; a helper of gh that keeps the pipe open is not waited for longer than this.
        child.on("close", (code) => finish(code))
        child.on("exit", (code) => { setTimeout(() => finish(code), OUTPUT_TAIL_MS).unref?.() })
        child.stdin?.end()
      }),
  }
}
