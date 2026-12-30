import { readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { getRuntime } from "../../runtime"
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

/** What the last check answered, kept across restarts so a screen never waits for GitHub. The login name only, never the token. */
export interface GithubIdentityStore {
  read(): { login: string; scopes: string[] } | null
  write(identity: { login: string; scopes: string[] } | null): void
}

export interface GithubAuthDeps {
  runner?: GhRunner
  now?: () => number
  store?: GithubIdentityStore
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
  /** When GitHub (or gh itself) last gave a definite answer; null before the first one. */
  private checkedAt: number | null = null
  /** Why the last check could not say who is signed in. */
  private checkError: GithubAuthErrorCode | null = null
  private restored = false
  private readonly store: GithubIdentityStore | null
  private probing: Promise<Identity | null> | null = null
  private available = true
  private lastError: GithubAuthErrorCode | null = null
  private repos: { at: number; list: GithubRepo[] } | null = null

  constructor(deps: GithubAuthDeps = {}) {
    this.runner = deps.runner ?? createGhRunner()
    this.now = deps.now ?? Date.now
    this.store = deps.store ?? null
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
        checking: false,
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
      error: this.lastError ?? (this.available ? this.checkError : "notInstalled"),
      checking: this.probing !== null,
    }
  }

  private remember(identity: Identity | null): void {
    const before = this.identity
    this.identity = identity
    if (before?.login !== identity?.login || before?.scopes.join() !== identity?.scopes.join()) {
      try { this.store?.write(identity ? { login: identity.login, scopes: identity.scopes } : null) } catch { /* the next check fills it again */ }
    }
  }

  private restore(): void {
    if (this.restored) return
    this.restored = true
    try {
      const saved = this.store?.read()
      if (saved && !this.identity) this.identity = { ...saved, at: 0 }
    } catch { /* unreadable: the check answers */ }
  }

  /** One `gh api -i user`: the login and the token's scopes, or null when nobody is signed in. */
  private probe(force: boolean): Promise<Identity | null> {
    if (!force && this.checkedAt !== null && this.now() - this.checkedAt < IDENTITY_TTL_MS) return Promise.resolve(this.identity)
    if (this.probing) return this.probing
    this.probing = (async () => {
      const result = await this.runner.run(["api", "-i", "--hostname", GITHUB_HOST, "user"], { timeoutMs: 20_000 })
      if (result.missing) {
        this.available = false
        this.checkedAt = this.now()
        this.remember(null)
        return null
      }
      this.available = true
      const { status, headers, body } = splitHttpResponse(result.stdout)
      if (result.code === 0 && status === 200) {
        try {
          const login = (JSON.parse(body) as { login?: unknown }).login
          if (typeof login === "string" && login) {
            this.checkedAt = this.now()
            this.checkError = null
            this.remember({ login, scopes: parseScopesHeader(headers), at: this.now() })
            return this.identity
          }
        } catch {
          // Falls through: an answer without a login is no login.
        }
      }
      // A network failure keeps what was known; "not logged in" clears it, and a refused token says so.
      const text = result.stderr + result.stdout
      const refused = /HTTP 401|Bad credentials/i.test(text)
      if (result.timedOut || result.code === 0 || (!refused && !/not logged in|gh auth login|GH_TOKEN/i.test(text))) {
        // Not a definite answer (no network, or a success nobody could read): the next look asks again.
        this.checkError = this.identity ? null : "offline"
        return this.identity
      }
      this.checkedAt = this.now()
      this.checkError = refused && (this.identity || this.checkError === "revoked") ? "revoked" : null
      this.remember(null)
      return null
    })().finally(() => {
      this.probing = null
    })
    return this.probing
  }

  /** Answers at once with what is known and checks behind it (`checking`); only the very first look waits for GitHub. */
  async status(): Promise<GithubAuthView> {
    if (this.attempt) return this.view()
    this.restore()
    const probe = this.probe(false)
    if (!this.identity && this.checkedAt === null && !this.checkError) await probe
    return this.view()
  }

  /** The signed-in account for an action that needs it, or null. */
  async login(): Promise<string | null> {
    this.restore()
    return (this.identity ?? await this.probe(false))?.login ?? null
  }

  /** GitHub refused the login in the middle of an action: the next look must not say «вошли». */
  recheck(): void {
    this.checkedAt = null
    void this.probe(true)
  }

  /** The signed-in account's organisations (empty when GitHub does not answer). */
  async listOwners(): Promise<string[]> {
    const login = await this.login()
    if (!login) return []
    return [login, ...await this.listOrgs()]
  }

  private async listOrgs(): Promise<string[]> {
    const result = await this.runner.run(["api", "--hostname", GITHUB_HOST, "--paginate", "user/orgs", "--jq", ".[].login"], { timeoutMs: 30_000 })
    if (result.code !== 0) return []
    return result.stdout.split("\n").map((line) => line.trim()).filter((line) => /^[A-Za-z0-9][A-Za-z0-9-]*$/.test(line)).slice(0, MAX_ORGS)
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
    this.checkedAt = this.now()
    this.checkError = null
    this.remember(null)
    this.repos = null
    if (result.code !== 0 && !result.missing && !/not logged in|no accounts/i.test(result.stderr)) this.lastError = "failed"
    return this.view()
  }

  /** The owner's repositories plus those of the organisations the login sees, newest first. */
  async listRepos(force = false): Promise<GithubRepo[]> {
    if (!force && this.repos && this.now() - this.repos.at < REPOS_TTL_MS) return this.repos.list
    const fields = "nameWithOwner,isPrivate,updatedAt,description"
    const own = this.runner.run(["repo", "list", "--limit", "200", "--json", fields], { timeoutMs: 60_000 })
    const orgs = await this.listOrgs()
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
  return (shared ??= new GithubAuthManager({ store: fileIdentityStore() }))
}

/** `<data>/github-identity.json`: the login name and its scopes. */
function fileIdentityStore(): GithubIdentityStore {
  const path = () => join(getRuntime().host.paths.data, "github-identity.json")
  return {
    read: () => {
      const saved = JSON.parse(readFileSync(path(), "utf8")) as { login?: unknown; scopes?: unknown }
      if (typeof saved.login !== "string" || !saved.login) return null
      return { login: saved.login, scopes: Array.isArray(saved.scopes) ? saved.scopes.filter((scope): scope is string => typeof scope === "string") : [] }
    },
    write: (identity) => {
      if (!identity) { rmSync(path(), { force: true }); return }
      writeFileSync(path(), JSON.stringify(identity))
    },
  }
}
