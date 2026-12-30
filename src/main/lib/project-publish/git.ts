/**
 * git for everything that leaves the server or comes from a git service: argv only (no shell), no prompts, English
 * messages (they are classified, `src/shared/git-failure.ts`), a timeout that kills the process.
 *
 * GitHub over https uses the sign-in of `gh` even when `gh auth setup-git` never ran; a GitHub address over ssh is retried
 * over https with that sign-in when the server has no key for it (a clone made on the Mac usually has such an address).
 */
import { spawn } from "node:child_process"
import { parseRemoteUrl } from "../../../shared/project-publish"

export interface GitResult { code: number | null; stdout: string; stderr: string; timedOut: boolean }
export interface GitOptions {
  timeoutMs?: number
  /** Written to stdin (object lists for `cat-file`). */
  input?: string
  onStderr?: (chunk: string) => void
  env?: NodeJS.ProcessEnv
  maxStdout?: number
}

export const NETWORK_TIMEOUT_MS = 10 * 60_000
const LOCAL_TIMEOUT_MS = 60_000

export function quietGitEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "", GCM_INTERACTIVE: "never", GH_PROMPT_DISABLED: "1",
    GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=20",
    LC_ALL: "C", LANGUAGE: "C",
    // A look at the state (the window asks while the job runs) must not hold the index the job is writing
    GIT_OPTIONAL_LOCKS: "0",
    ...extra,
  }
}

export function runGit(cwd: string, args: string[], options: GitOptions = {}): Promise<GitResult> {
  return new Promise((resolve) => {
    let stdout = ""
    let stderr = ""
    let timedOut = false
    let done = false
    const limit = options.maxStdout ?? 64 * 1024 * 1024
    const child = spawn("git", ["-C", cwd, ...args], { shell: false, env: quietGitEnv(options.env), stdio: ["pipe", "pipe", "pipe"] })
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL") }, options.timeoutMs ?? LOCAL_TIMEOUT_MS)
    const finish = (code: number | null) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve({ code, stdout, stderr: timedOut ? `${stderr}\nOperation timed out` : stderr, timedOut })
    }
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (chunk: string) => { if (stdout.length < limit) stdout += chunk })
    child.stderr.on("data", (chunk: string) => { if (stderr.length < 256_000) stderr += chunk; options.onStderr?.(chunk) })
    child.stdin.on("error", () => { /* git closed its input first */ })
    child.on("error", (error: NodeJS.ErrnoException) => { stderr += `\nspawn git ${error.code ?? error.message}`; finish(null) })
    child.on("close", (code) => finish(code))
    child.stdin.end(options.input ?? "")
  })
}

/** A command that writes the index or a branch: another git of Gora (a status refresh) may hold the lock for a moment, so it is asked again. */
export async function runGitWriting(cwd: string, args: string[], options?: GitOptions): Promise<GitResult> {
  for (let attempt = 1; ; attempt += 1) {
    const result = await runGit(cwd, args, options)
    if (result.code === 0 || attempt === 6 || !/\.lock': File exists/i.test(result.stderr)) return result
    await new Promise((resolve) => setTimeout(resolve, attempt * 150))
  }
}

/** stdout of a git command, or null when it failed. */
export async function gitText(cwd: string, args: string[], options?: GitOptions): Promise<string | null> {
  const result = await runGit(cwd, args, options)
  return result.code === 0 ? result.stdout.replace(/\n$/, "") : null
}

/** `gh` as git's credential helper: asked after the ones git already has, for GitHub only. */
function ghCredentialArgs(): string[] {
  const gh = (process.env.GORA_GH_BINARY || "gh").replace(/'/g, "'\\''")
  return ["-c", `credential.https://github.com.helper=!'${gh}' auth git-credential`]
}
const GITHUB_OVER_HTTPS = ["-c", "url.https://github.com/.insteadOf=git@github.com:", "-c", "url.https://github.com/.insteadOf=ssh://git@github.com/"]

/** A git command that talks to the remote (push, fetch, pull). */
export async function runGitNetwork(cwd: string, args: string[], options: GitOptions = {}): Promise<GitResult> {
  const address = (await gitText(cwd, ["config", "--get", "remote.origin.url"])) ?? ""
  const github = parseRemoteUrl(address)?.service === "github"
  const network = { timeoutMs: NETWORK_TIMEOUT_MS, ...options }
  const first = await runGit(cwd, [...(github ? ghCredentialArgs() : []), ...args], network)
  const overSsh = github && !/^https?:/i.test(address)
  if (first.code === 0 || !overSsh || !/publickey|host key verification failed|could not read from remote|cannot run ssh|ssh: /i.test(first.stderr)) return first
  const second = await runGit(cwd, [...ghCredentialArgs(), ...GITHUB_OVER_HTTPS, ...args], network)
  // Not signed in either: the ssh refusal says less than «войдите», so the second answer is the one to explain.
  return second
}

/** Like `runGitNetwork`, for callers that expect an exception with git's words. */
export async function gitNetworkOrThrow(cwd: string, args: string[], options?: GitOptions): Promise<string> {
  const result = await runGitNetwork(cwd, args, options)
  if (result.code !== 0) throw new Error((result.stderr || result.stdout).trim() || `git ${args[0]} failed`)
  return result.stdout
}

/** Identity for a commit Gora makes itself, only where git has none; no hooks, no signing prompt. */
export async function commitConfig(cwd: string): Promise<string[]> {
  const email = await gitText(cwd, ["config", "--get", "user.email"])
  return [...(email ? [] : ["-c", "user.name=Gora", "-c", "user.email=gora@localhost"]), "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"]
}
