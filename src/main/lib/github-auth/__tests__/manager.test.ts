/** The sign-in state machine over a fake `gh` (no CLI, no network, no real HOME). */
import { EventEmitter } from "node:events"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { GithubAuthManager } from "../manager"
import { createGhRunner, ghEnv, type GhChild, type GhRunResult, type GhRunner } from "../runner"

class FakeChild extends EventEmitter {
  stdout = new EventEmitter()
  stderr = new EventEmitter()
  written: string[] = []
  killed = false
  stdin = { write: (text: string) => { this.written.push(text); return true }, end: () => undefined }
  kill() {
    this.killed = true
    return true
  }
  say(text: string) { this.stderr.emit("data", Buffer.from(text)) }
  exit(code: number) { this.emit("exit", code, null) }
}

const OK = (stdout = "", code: number | null = 0, extra: Partial<GhRunResult> = {}): GhRunResult => ({ code, stdout, stderr: "", missing: false, timedOut: false, ...extra })
const ME = "HTTP/2.0 200 OK\nX-Oauth-Scopes: repo, workflow\n\n{\"login\":\"octo\"}"
const CODE_LINES = "! First copy your one-time code: ABCD-1234\nOpen this URL to continue in your web browser: https://github.com/login/device\n"

function harness(runs: Record<string, GhRunResult | (() => GhRunResult)> = {}) {
  const children: FakeChild[] = []
  const calls: string[][] = []
  const runner: GhRunner = {
    spawn: (args) => {
      calls.push(args)
      const child = new FakeChild()
      children.push(child)
      return child as unknown as GhChild
    },
    run: async (args) => {
      calls.push(args)
      const key = args.slice(0, 2).join(" ")
      const entry = runs[key]
      return typeof entry === "function" ? entry() : entry ?? OK()
    },
  }
  let clock = 1_000_000
  const warnings: string[] = []
  const manager = new GithubAuthManager({ runner, now: () => clock, warn: (message) => warnings.push(message) })
  return { manager, children, calls, warnings, tick: (ms: number) => { clock += ms } }
}

const flush = () => new Promise((resolve) => setImmediate(resolve))

beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }))
afterEach(() => vi.useRealTimers())

describe("GithubAuthManager", () => {
  it("is signed out when gh has no login", async () => {
    const { manager } = harness({ "api -i": OK("", 4, { stderr: "To get started with GitHub CLI, please run:  gh auth login" }) })
    expect(await manager.status()).toMatchObject({ phase: "signedOut", available: true, login: null, error: null })
  })

  it("reports a missing gh", async () => {
    const { manager } = harness({ "api -i": OK("", null, { missing: true }) })
    expect(await manager.status()).toMatchObject({ phase: "signedOut", available: false, error: "notInstalled" })
  })

  it("start: spawns the web login non-interactively and returns the code and URL while gh keeps waiting", async () => {
    const h = harness()
    const pending = h.manager.start()
    h.children[0]!.say("! First copy your one-time")
    h.children[0]!.say(" code: ABCD-1234\nOpen this URL to continue in your web browser: https://github.com/login/device\n")
    const view = await pending
    expect(h.calls[0]).toEqual(["auth", "login", "--hostname", "github.com", "--git-protocol", "https", "--web", "--insecure-storage", "--scopes", "repo,read:org,workflow"])
    expect(view).toMatchObject({ phase: "waiting", code: "ABCD-1234", url: "https://github.com/login/device", error: null })
    expect(view.expiresAt).toBe(1_000_000 + 15 * 60_000)
    expect(h.children[0]!.written).toEqual(["\n"])
    // While waiting, status never asks GitHub: the poll is free.
    const before = h.calls.length
    expect((await h.manager.status()).phase).toBe("waiting")
    expect(h.calls.length).toBe(before)
  })

  it("success: setup-git runs, the login is read, the code disappears", async () => {
    const h = harness({ "api -i": OK(ME) })
    const pending = h.manager.start()
    h.children[0]!.say(CODE_LINES)
    await pending
    h.children[0]!.exit(0)
    await flush()
    await flush()
    expect(h.calls.map((call) => call.slice(0, 2).join(" "))).toEqual(["auth login", "auth setup-git", "api -i"])
    expect(h.calls[1]).toEqual(["auth", "setup-git", "--hostname", "github.com"])
    expect(await h.manager.status()).toMatchObject({ phase: "signedIn", login: "octo", scopes: ["repo", "workflow"], code: null, error: null })
  })

  it("a second start cancels the first", async () => {
    const h = harness()
    const first = h.manager.start()
    h.children[0]!.say(CODE_LINES)
    await first
    const second = h.manager.start()
    expect(h.children[0]!.killed).toBe(true)
    h.children[1]!.say(CODE_LINES.replace("ABCD-1234", "WXYZ-9876"))
    expect((await second).code).toBe("WXYZ-9876")
    // The killed first process exiting later changes nothing.
    h.children[0]!.exit(1)
    await flush()
    expect((await h.manager.status()).code).toBe("WXYZ-9876")
  })

  it("cancel kills gh and goes back to signed out without an error", async () => {
    const h = harness({ "api -i": OK("", 4, { stderr: "gh auth login" }) })
    const pending = h.manager.start()
    h.children[0]!.say(CODE_LINES)
    await pending
    const view = await h.manager.cancel()
    expect(h.children[0]!.killed).toBe(true)
    expect(view).toMatchObject({ phase: "signedOut", code: null, error: null })
    h.children[0]!.exit(143)
    await flush()
    expect((await h.manager.status()).error).toBeNull()
  })

  it("a declined or expired code ends as a named error, never raw output", async () => {
    const h = harness({ "api -i": OK("", 4, { stderr: "gh auth login" }) })
    const pending = h.manager.start()
    h.children[0]!.say(CODE_LINES)
    await pending
    h.children[0]!.say("X authentication failed: access_denied\n")
    h.children[0]!.exit(1)
    await flush()
    const view = await h.manager.status()
    expect(view).toMatchObject({ phase: "signedOut", error: "denied", code: null })
    expect(h.warnings.join("\n")).not.toMatch(/gh[ps]_/)
  })

  it("the code expiring on GitHub's side stops the wait after 15 minutes", async () => {
    const h = harness({ "api -i": OK("", 4, { stderr: "gh auth login" }) })
    const pending = h.manager.start()
    h.children[0]!.say(CODE_LINES)
    await pending
    vi.advanceTimersByTime(15 * 60_000 + 6_000)
    expect(h.children[0]!.killed).toBe(true)
    expect(await h.manager.status()).toMatchObject({ phase: "signedOut", error: "expired" })
  })

  it("no code within 30 s is «noCode» and the process is stopped", async () => {
    const h = harness()
    const pending = h.manager.start()
    vi.advanceTimersByTime(30_001)
    expect(await pending).toMatchObject({ phase: "signedOut", error: "noCode", code: null })
    expect(h.children[0]!.killed).toBe(true)
  })

  it("gh missing at spawn time", async () => {
    const h = harness()
    const pending = h.manager.start()
    h.children[0]!.emit("error", Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" }))
    expect(await pending).toMatchObject({ available: false, error: "notInstalled" })
  })

  it("logout runs `gh auth logout` and forgets the identity", async () => {
    const h = harness({ "api -i": OK(ME) })
    expect((await h.manager.status()).login).toBe("octo")
    const view = await h.manager.logout()
    expect(h.calls.at(-1)).toEqual(["auth", "logout", "--hostname", "github.com"])
    expect(view).toMatchObject({ phase: "signedOut", login: null })
  })

  it("keeps a known login across a network blip, drops it when gh says not logged in", async () => {
    let answer: GhRunResult = OK(ME)
    const h = harness({ "api -i": () => answer })
    await h.manager.status()
    h.tick(61_000)
    answer = OK("", 1, { stderr: "error connecting to api.github.com" })
    expect(await h.manager.status()).toMatchObject({ login: "octo", checking: true })
    await flush()
    expect(await h.manager.status()).toMatchObject({ login: "octo", error: null })
    await flush()
    h.tick(61_000)
    answer = OK("", 4, { stderr: "To get started with GitHub CLI, please run:  gh auth login" })
    await h.manager.status()
    await flush()
    expect((await h.manager.status()).phase).toBe("signedOut")
  })

  it("answers at once with the login remembered from before the restart, and says when GitHub took it back", async () => {
    let kept: { login: string; scopes: string[] } | null = { login: "octo", scopes: ["repo"] }
    let resolve: (result: GhRunResult) => void = () => {}
    const runner = { spawn: () => { throw new Error("not used") }, run: () => new Promise<GhRunResult>((done) => { resolve = done }) } as unknown as GhRunner
    const manager = new GithubAuthManager({ runner, warn: () => {}, store: { read: () => kept, write: (identity) => { kept = identity } } })
    expect(await manager.status()).toMatchObject({ phase: "signedIn", login: "octo", checking: true })
    resolve(OK("", 1, { stderr: "gh: Bad credentials (HTTP 401)" }))
    await flush()
    expect(await manager.status()).toMatchObject({ phase: "signedOut", error: "revoked", checking: false })
    expect(kept).toBeNull()
  })

  it("no answer and nothing remembered is «offline», not «signed out for good»", async () => {
    const h = harness({ "api -i": OK("", 1, { stderr: "error connecting to api.github.com" }) })
    expect(await h.manager.status()).toMatchObject({ phase: "signedOut", error: "offline" })
  })

  it("a success whose answer was cut short does not sign anyone out", async () => {
    let answer = OK(ME)
    const h = harness({ "api -i": () => answer })
    expect(await h.manager.status()).toMatchObject({ phase: "signedIn", login: "octo" })
    answer = OK("")
    h.tick(61_000)
    await h.manager.status()
    await flush()
    expect(await h.manager.status()).toMatchObject({ phase: "signedIn", login: "octo", error: null })
  })

  it("lists where a project can be published: the account first, then its organisations", async () => {
    const h = harness({ "api -i": OK(ME), "api --hostname": OK("acme\nbad name\n") })
    expect(await h.manager.listOwners()).toEqual(["octo", "acme"])
  })

  it("lists the owner's and the organisations' repositories, newest first, no duplicates", async () => {
    const repo = (name: string, updatedAt: string) => ({ nameWithOwner: name, isPrivate: true, updatedAt, description: null })
    const h = harness()
    const run = h.manager["runner"].run
    h.manager["runner"].run = async (args, options) => {
      const key = args.join(" ")
      if (key.startsWith("api --hostname github.com --paginate user/orgs")) return OK("acme\n")
      if (key.startsWith("repo list acme")) return OK(JSON.stringify([repo("acme/x", "2026-12-05T00:00:00Z"), repo("octo/a", "2026-12-01T00:00:00Z")]))
      if (key.startsWith("repo list --limit")) return OK(JSON.stringify([repo("octo/a", "2026-12-01T00:00:00Z"), repo("octo/b", "2026-12-09T00:00:00Z")]))
      return run(args, options)
    }
    expect((await h.manager.listRepos()).map((r) => r.nameWithOwner)).toEqual(["octo/b", "acme/x", "octo/a"])
  })
})

describe("ghEnv", () => {
  it("drops tokens (gh refuses to log in over GH_TOKEN) and turns every prompt and browser off", () => {
    const env = ghEnv({ PATH: "/usr/bin", HOME: "/srv/gora/profile/home", GH_TOKEN: "x", GITHUB_TOKEN: "y", ELECTRON_RUN_AS_NODE: "1" })
    expect(env.GH_TOKEN).toBeUndefined()
    expect(env.GITHUB_TOKEN).toBeUndefined()
    expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined()
    expect(env).toMatchObject({ HOME: "/srv/gora/profile/home", GH_BROWSER: "true", GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0", NO_COLOR: "1" })
  })
})

describe("createGhRunner", () => {
  it("reads the answer to its end, also when it arrives after the program has ended", async () => {
    vi.useRealTimers()
    const dir = mkdtempSync(join(tmpdir(), "gora-gh-"))
    try {
      const gh = join(dir, "gh")
      writeFileSync(gh, "#!/bin/sh\n(sleep 0.3; echo late) &\nexit 0\n")
      chmodSync(gh, 0o755)
      expect(await createGhRunner(gh).run(["api"])).toMatchObject({ code: 0, stdout: "late\n", missing: false })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
