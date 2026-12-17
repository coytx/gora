import {
  GITHUB_DEVICE_CODE_TTL_MS,
  GITHUB_HOST,
  GITHUB_LOGIN_SCOPES,
  classifyLoginFailure,
  parseDeviceOutput,
  parseScopesHeader,
  redactTokens,
  splitHttpResponse,
  type GithubAuthErrorCode,
  type GithubAuthView,
  type GithubRepo,
} from "../../../shared/github-auth"
import { createGhRunner, type GhChild, type GhRunner } from "./runner"
import { parseRepoList } from "./repos"

/** How long `start` waits for gh to print the code. */
const CODE_WAIT_MS = 30_000
/** A signed-in answer is trusted this long before gh asks GitHub again. */
const IDENTITY_TTL_MS = 60_000
const REPOS_TTL_MS = 60_000
const MAX_ORGS = 20

interface Attempt {
  child: GhChild
  output: string
  code: string | null
  url: string | null
  expiresAt: number
  cancelled: boolean
  timer: ReturnType<typeof setTimeout>
}

interface Identity {
  login: string
  scopes: string[]
  at: number
}

export interface GithubAuthDeps {
  runner?: GhRunner
  now?: () => number
  /** Reports problems without secrets (the default logs to the console). */
  warn?: (message: string) => void
}

/**
 * The server side of «Войти через GitHub»: `gh auth login --web` (GitHub's device flow) kept running in the
 * background, its one-time code handed to the card, and on success `gh auth setup-git` so plain git uses the login.
 * gh keeps the token in its own config under $HOME (the profile volume), where git, every agent and `gh` find it;
 * this module never reads, stores or logs the token.
 */
export class GithubAuthManager {
  private readonly runner: GhRunner
  private readonly now: () => number
  private readonly warn: (message: string) => void
  private attempt: Attempt | null = null
  private identity: Identity | null = null
  private probing: Promise<Identity | null> | null = null
  private available = true
  private lastError: GithubAuthErrorCode | null = null
  private repos: { at: number; list: GithubRepo[] } | null = null

  constructor(deps: GithubAuthDeps = {}) {
    this.runner = deps.runner ?? createGhRunner()
    this.now = deps.now ?? Date.now
    this.warn = deps.warn ?? ((message) => console.warn(`[github-auth] ${message}`))
  }

  private view(): GithubAuthView {
    const attempt = this.attempt
    if (attempt && attempt.code) {
      return {
        phase: "waiting",
        available: this.available,
        login: this.identity?.login ?? null,
        scopes: this.identity?.scopes ?? [],
        code: attempt.code,
        url: attempt.url,
        expiresAt: attempt.expiresAt,
        error: null,
      }
    }
    return {
      phase: this.identity ? "signedIn" : "signedOut",
      available: this.available,
      login: this.identity?.login ?? null,
      scopes: this.identity?.scopes ?? [],
      code: null,
      url: null,
      expiresAt: null,
      error: this.lastError ?? (this.available ? null : "notInstalled"),
    }
  }

  /** One `gh api -i user`: the login and the token's scopes, or null when nobody is signed in. */
  private probe(force: boolean): Promise<Identity | null> {
    if (!force && this.identity && this.now() - this.identity.at < IDENTITY_TTL_MS) return Promise.resolve(this.identity)
    if (this.probing) return this.probing
    this.probing = (async () => {
      const result = await this.runner.run(["api", "-i", "--hostname", GITHUB_HOST, "user"], { timeoutMs: 20_000 })
      if (result.missing) {
        this.available = false
        this.identity = null
        return null
      }
      this.available = true
      const { status, headers, body } = splitHttpResponse(result.stdout)
      if (result.code === 0 && status === 200) {
        try {
          const login = (JSON.parse(body) as { login?: unknown }).login
          if (typeof login === "string" && login) {
            this.identity = { login, scopes: parseScopesHeader(headers), at: this.now() }
            return this.identity
          }
        } catch {
          // Falls through: an answer without a login is no login.
        }
      }
      // A network failure keeps what was known; "not logged in" / 401 clears it.
      const text = result.stderr + result.stdout
      if (result.timedOut || (result.code !== 0 && !/not logged in|gh auth login|HTTP 401|Bad credentials|GH_TOKEN/i.test(text) && this.identity)) {
        return this.identity
      }
      this.identity = null
      return null
    })().finally(() => {
      this.probing = null
    })
    return this.probing
  }

  async status(): Promise<GithubAuthView> {
    if (!this.attempt) await this.probe(false)
    return this.view()
  }

  async start(): Promise<GithubAuthView> {
    this.stopAttempt()
    this.lastError = null
    let child: GhChild
    try {
      child = this.runner.spawn([
        "auth", "login",
        "--hostname", GITHUB_HOST,
        "--git-protocol", "https",
        "--web",
        "--insecure-storage", // the token goes to hosts.yml under $HOME: no keyring daemon on a server
        "--scopes", GITHUB_LOGIN_SCOPES,
      ])
    } catch {
      this.available = false
      this.lastError = "notInstalled"
      return this.view()
    }
    const attempt: Attempt = {
      child,
      output: "",
      code: null,
      url: null,
      expiresAt: this.now() + GITHUB_DEVICE_CODE_TTL_MS,
      cancelled: false,
      timer: setTimeout(() => {
        // The device code died on GitHub's side; gh would poll for a while longer.
        if (this.attempt === attempt && !attempt.cancelled) {
          this.lastError = "expired"
          this.stopAttempt()
        }
      }, GITHUB_DEVICE_CODE_TTL_MS + 5_000),
    }
    this.attempt = attempt

    const gotCode = new Promise<void>((resolve) => {
      const collect = (chunk: Buffer | string) => {
        if (attempt.output.length < 64_000) attempt.output += String(chunk)
        if (!attempt.code) {
          const parsed = parseDeviceOutput(attempt.output)
          if (parsed) {
            attempt.code = parsed.code
            attempt.url = parsed.url
            attempt.expiresAt = this.now() + GITHUB_DEVICE_CODE_TTL_MS
            resolve()
          }
        }
      }
      child.stdout?.on("data", collect)
      child.stderr?.on("data", collect)
      child.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") this.available = false
        this.lastError = error.code === "ENOENT" ? "notInstalled" : "failed"
        if (this.attempt === attempt) this.clearAttempt(attempt)
        resolve()
      })
      child.on("exit", (exitCode) => {
        void this.onExit(attempt, exitCode)
        resolve()
      })
      setTimeout(resolve, CODE_WAIT_MS).unref?.()
    })
    // gh asks for nothing on a pipe, but an Enter never hurts (it is what the terminal flow waits for).
    try { child.stdin?.write("\n") } catch { /* already gone */ }

    await gotCode
    if (this.attempt === attempt && !attempt.code) {
      this.lastError = "noCode"
      this.stopAttempt()
    }
    return this.view()
  }

  private clearAttempt(attempt: Attempt): void {
    clearTimeout(attempt.timer)
    if (this.attempt === attempt) this.attempt = null
  }

  private async onExit(attempt: Attempt, exitCode: number | null): Promise<void> {
    if (attempt.cancelled || this.attempt !== attempt) return
    this.clearAttempt(attempt)
    if (exitCode === 0) {
      const setup = await this.runner.run(["auth", "setup-git", "--hostname", GITHUB_HOST], { timeoutMs: 20_000 })
      if (setup.code !== 0) this.warn(`gh auth setup-git failed: ${redactTokens(setup.stderr).trim().slice(0, 300)}`)
      this.repos = null
      const identity = await this.probe(true)
      if (!identity) this.lastError = "failed"
      return
    }
    this.lastError = attempt.code ? classifyLoginFailure(attempt.output) : "failed"
    this.warn(`gh auth login ended with ${exitCode}: ${redactTokens(attempt.output).trim().slice(-300)}`)
  }

  private stopAttempt(): void {
    const attempt = this.attempt
    if (!attempt) return
    attempt.cancelled = true
    this.clearAttempt(attempt)
    try { attempt.child.kill("SIGTERM") } catch { /* already gone */ }
  }

  async cancel(): Promise<GithubAuthView> {
    this.stopAttempt()
    this.lastError = null
    return this.status()
  }

  /** `gh auth logout`: the token stays valid on GitHub until the owner revokes it in GitHub's settings. */
  async logout(): Promise<GithubAuthView> {
    this.stopAttempt()
    this.lastError = null
    const result = await this.runner.run(["auth", "logout", "--hostname", GITHUB_HOST], { timeoutMs: 20_000 })
    if (result.missing) this.available = false
    this.identity = null
    this.repos = null
    if (result.code !== 0 && !result.missing && !/not logged in|no accounts/i.test(result.stderr)) this.lastError = "failed"
    return this.view()
  }

  /** The owner's repositories plus those of the organisations the login sees, newest first. */
  async listRepos(force = false): Promise<GithubRepo[]> {
    if (!force && this.repos && this.now() - this.repos.at < REPOS_TTL_MS) return this.repos.list
    const fields = "nameWithOwner,isPrivate,updatedAt,description"
    const own = this.runner.run(["repo", "list", "--limit", "200", "--json", fields], { timeoutMs: 60_000 })
    const orgsResult = await this.runner.run(["api", "--hostname", GITHUB_HOST, "--paginate", "user/orgs", "--jq", ".[].login"], { timeoutMs: 30_000 })
    const orgs = orgsResult.code === 0
      ? orgsResult.stdout.split("\n").map((line) => line.trim()).filter((line) => /^[A-Za-z0-9][A-Za-z0-9-]*$/.test(line)).slice(0, MAX_ORGS)
      : []
    const results = await Promise.all([
      own,
      ...orgs.map((org) => this.runner.run(["repo", "list", org, "--limit", "200", "--json", fields], { timeoutMs: 60_000 })),
    ])
    if (results[0]!.code !== 0) throw new Error(results[0]!.missing ? "notInstalled" : "failed")
    const seen = new Map<string, GithubRepo>()
    for (const result of results) {
      if (result.code !== 0) continue
      for (const repo of parseRepoList(result.stdout)) seen.set(repo.nameWithOwner.toLowerCase(), repo)
    }
    const list = [...seen.values()].sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""))
    this.repos = { at: this.now(), list }
    return list
  }
}

let shared: GithubAuthManager | null = null
export function getGithubAuthManager(): GithubAuthManager {
  return (shared ??= new GithubAuthManager())
}
