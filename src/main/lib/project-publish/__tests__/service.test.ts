/**
 * The whole way of a project to «GitHub» with real git and no network: a fake `gh` makes the repositories, and https://github.com/ is rewritten
 * to a folder of bare repositories in a throwaway git config.
 */
import { execFileSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { outgoingTotals, type PublishJob } from "../../../../shared/project-publish"
import type { GhRunResult, GhRunner } from "../../github-auth/runner"
import { clearOutgoingCache } from "../outgoing"
import { ProjectPublishService, publishFailureOf, type PublishProject } from "../service"

const KEY = `AKIA${"IOSFODNN7ABCDEFG"}`
const OK = (extra: Partial<GhRunResult> = {}): GhRunResult => ({ code: 0, stdout: "", stderr: "", missing: false, timedOut: false, ...extra })

// Real git in real folders: a busy machine needs more than the default five seconds.
vi.setConfig({ testTimeout: 30_000 })

let base = ""
let github = ""
let project: PublishProject
const saved = { ...process.env }

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
const write = (path: string, text: string | Buffer, root = project.path) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text) }
const sentFiles = (repo = "octo/site", ref = "main") => git(join(github, `${repo}.git`), "ls-tree", "-r", "--name-only", ref).split("\n").sort()

function makeBare(name: string) {
  const path = join(github, `${name}.git`)
  mkdirSync(path, { recursive: true })
  execFileSync("git", ["init", "-q", "--bare", "--initial-branch=main", path])
  return path
}

function harness(over: { create?: () => GhRunResult; commits?: () => GhRunResult; login?: string | null } = {}) {
  const calls: string[][] = []
  const gh: GhRunner = {
    spawn: () => { throw new Error("not used") },
    run: async (args) => {
      calls.push(args)
      if (args[0] === "repo" && args[1] === "create") {
        const answer = over.create?.() ?? OK()
        if (answer.code === 0) makeBare(args[2]!)
        return answer
      }
      return over.commits?.() ?? OK()
    },
  }
  const linked = vi.fn()
  const refused = vi.fn()
  const service = new ProjectPublishService({ gh, login: async () => (over.login === undefined ? "octo" : over.login), onLinked: linked, onSignInRefused: refused, warn: () => {} })
  const finish = async (): Promise<PublishJob> => {
    await vi.waitFor(async () => { expect((await service.state(project)).job?.status).not.toBe("running") }, { timeout: 20_000, interval: 30 })
    return (await service.state(project)).job!
  }
  return { service, calls, linked, refused, finish }
}

const NEW = { name: "site", visibility: "private" as const, includeUnsaved: true }

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "publish-test-"))
  github = join(base, "github")
  mkdirSync(github)
  writeFileSync(join(base, "gitconfig"), `[url "file://${github}/"]\n\tinsteadOf = https://github.com/\n[init]\n\tdefaultBranch = main\n[user]\n\tname = Test\n\temail = test@example.org\n`)
  process.env.GIT_CONFIG_GLOBAL = join(base, "gitconfig")
  process.env.GIT_CONFIG_NOSYSTEM = "1"
  project = { id: "p1", name: "Мой сайт", path: join(base, "project") }
  mkdirSync(project.path)
  write("index.html", "<h1>hi</h1>")
  write("src/app.js", "console.log(1)")
  clearOutgoingCache()
})
afterEach(() => { process.env = { ...saved }; rmSync(base, { recursive: true, force: true }) })

describe("publishing a plain folder", () => {
  it("describes what will leave without touching the folder", async () => {
    write("node_modules/dep/index.js", "x")
    write(".env", "TOKEN=1")
    const { service } = harness()
    expect(await service.state(project)).toMatchObject({ kind: "none", suggestedName: "moy-sayt", remote: null, job: null })
    const report = await service.outgoing(project)
    expect(report).toMatchObject({ files: 3, versions: 0, unsaved: 3, tooBig: [], secrets: [{ path: ".env", kind: "file", where: "unsaved", isNew: true }], savedFiles: 0 })
    expect(outgoingTotals(report, true, new Set())).toMatchObject({ files: 2, unsaved: 2 })
    expect(existsSync(join(project.path, ".git"))).toBe(false)
  })

  it("creates a private repository, sends the project, leaves keys and rebuilt folders here", async () => {
    write("node_modules/dep/index.js", "x")
    write(".env", "TOKEN=1")
    write("config.json", JSON.stringify({ aws: KEY }))
    const h = harness()
    expect(h.service.publish(project, NEW)).toMatchObject({ status: "running", kind: "publish" })
    expect(await h.finish()).toMatchObject({ status: "done", url: "https://github.com/octo/site" })
    expect(h.calls[0]).toEqual(["repo", "create", "octo/site", "--private"])
    expect(sentFiles()).toEqual([".gitignore", "index.html", "src/app.js"])
    expect(readFileSync(join(project.path, ".gitignore"), "utf8").trim().split("\n").sort()).toEqual(["/.env", "/config.json", "node_modules/"])
    expect(readFileSync(join(project.path, ".env"), "utf8")).toBe("TOKEN=1")
    expect(h.linked).toHaveBeenCalledWith("p1")
    expect(await h.service.state(project)).toMatchObject({ kind: "linked", branch: "main", sent: true, ahead: 0, behind: 0, unsaved: 0, remote: { service: "github", fullName: "octo/site" } })
  })

  it("sends an allowed key, and goes to the chosen organisation as a public repository", async () => {
    write("config.json", JSON.stringify({ aws: KEY }))
    const h = harness()
    h.service.publish(project, { ...NEW, owner: "acme", visibility: "public", allow: ["config.json"] })
    expect(await h.finish()).toMatchObject({ status: "done", url: "https://github.com/acme/site" })
    expect(h.calls[0]).toEqual(["repo", "create", "acme/site", "--public"])
    expect(sentFiles("acme/site")).toContain("config.json")
  })

  it("an empty folder, no sign-in and a bad name stop before anything is created", async () => {
    rmSync(join(project.path, "index.html")); rmSync(join(project.path, "src"), { recursive: true })
    const empty = harness()
    empty.service.publish(project, NEW)
    expect(await empty.finish()).toMatchObject({ status: "failed", code: "nothing" })
    const out = harness({ login: null })
    out.service.publish(project, NEW)
    expect(await out.finish()).toMatchObject({ status: "failed", code: "signIn" })
    expect(out.refused).toHaveBeenCalled()
    const bad = harness()
    bad.service.publish(project, { ...NEW, name: "мой сайт" })
    expect(await bad.finish()).toMatchObject({ code: "badName" })
    expect([...empty.calls, ...out.calls, ...bad.calls]).toEqual([])
    expect(existsSync(join(project.path, ".git"))).toBe(false)
  })
})

describe("refusals", () => {
  it("a taken name keeps the project unpublished; an empty repository of that name can be used", async () => {
    const taken = () => OK({ code: 1, stderr: "GraphQL: Name already exists on this account (createRepository)" })
    const busy = harness({ create: taken, commits: () => OK({ stdout: "[{}]" }) })
    busy.service.publish(project, NEW)
    expect(await busy.finish()).toMatchObject({ status: "failed", stage: "creating", code: "nameTaken", target: { owner: "octo", name: "site" } })
    expect((await busy.service.state(project)).kind).toBe("local")

    makeBare("octo/site")
    const empty = harness({ create: taken, commits: () => OK({ code: 1, stderr: "gh: Git Repository is empty. (HTTP 409)" }) })
    empty.service.publish(project, NEW)
    expect(await empty.finish()).toMatchObject({ code: "nameTakenEmpty" })
    empty.service.publish(project, { ...NEW, useExisting: true })
    expect(await empty.finish()).toMatchObject({ status: "done" })
    expect(sentFiles()).toEqual(["index.html", "src/app.js"])
  })

  it("a push that failed is only repeated: the repository is not created twice", async () => {
    const h = harness()
    const run = h.service.publish.bind(h.service)
    // The service refuses the first push the way GitHub's push protection does
    const hook = join(github, "octo/site.git/hooks/pre-receive")
    makeBare("octo/site")
    mkdirSync(dirname(hook), { recursive: true })
    writeFileSync(hook, "#!/bin/sh\necho 'error: GH013: Repository rule violations found for refs/heads/main.' >&2\necho 'Push cannot contain secrets' >&2\nexit 1\n")
    chmodSync(hook, 0o755)
    run(project, NEW)
    expect(await h.finish()).toMatchObject({ status: "failed", stage: "sending", code: "secretBlocked" })
    expect((await h.service.state(project)).kind).toBe("linked")
    rmSync(hook)
    run(project, NEW)
    expect(await h.finish()).toMatchObject({ status: "done" })
    expect(h.calls.filter((call) => call[1] === "create")).toHaveLength(1)
  })

  it("no network is named as such", async () => {
    const h = harness({ create: () => OK({ code: 1, stderr: "error connecting to api.github.com\ncheck your internet connection" }) })
    h.service.publish(project, NEW)
    expect(await h.finish()).toMatchObject({ code: "network", stage: "creating" })
  })

  it("a folder inside another repository is not published by itself", async () => {
    git(base, "init", "-q")
    const h = harness()
    expect((await h.service.state(project)).kind).toBe("nested")
    h.service.publish(project, NEW)
    expect(await h.finish()).toMatchObject({ code: "nested" })
  })
})

describe("keys in saved versions", () => {
  beforeEach(() => {
    git(project.path, "init", "-q")
    write("config.json", JSON.stringify({ aws: KEY }))
    git(project.path, "add", "-A"); git(project.path, "commit", "-qm", "one")
  })

  it("stop the publication until the owner allows them, even when the file is gone since", async () => {
    git(project.path, "rm", "-q", "config.json"); git(project.path, "commit", "-qm", "two")
    const h = harness()
    expect((await h.service.outgoing(project)).secrets).toEqual([{ path: "config.json", kind: "AWS", where: "history" }])
    h.service.publish(project, NEW)
    expect(await h.finish()).toMatchObject({ status: "failed", stage: "saving", code: "secrets", detail: "config.json" })
    expect(h.calls).toEqual([])
    h.service.publish(project, { ...NEW, allow: ["config.json"] })
    expect(await h.finish()).toMatchObject({ status: "done" })
  })

  it("a new key in a known file stays out of the next version, the edit stays in the folder", async () => {
    const h = harness()
    h.service.publish(project, { ...NEW, allow: ["config.json"] })
    await h.finish()
    write("src/app.js", `const token = "ghp_${"a1B2".repeat(9)}"`)
    write("index.html", "<h1>new</h1>")
    h.service.send(project, { includeUnsaved: true })
    expect(await h.finish()).toMatchObject({ status: "done" })
    expect(git(join(github, "octo/site.git"), "show", "main:src/app.js")).toBe("console.log(1)")
    expect(git(join(github, "octo/site.git"), "show", "main:index.html")).toBe("<h1>new</h1>")
    expect(readFileSync(join(project.path, "src/app.js"), "utf8")).toContain("ghp_")
  })
})

describe("a published project", () => {
  let other = ""
  const remoteEdit = (path: string, text: string) => {
    write(path, text, other)
    git(other, "add", "-A"); git(other, "commit", "-qm", "from another place"); git(other, "push", "-q", "origin", "main")
  }
  beforeEach(async () => {
    const h = harness()
    h.service.publish(project, NEW)
    expect(await h.finish()).toMatchObject({ status: "done" })
    other = join(base, "other")
    execFileSync("git", ["clone", "-q", "https://github.com/octo/site.git", other])
  })

  it("sends the next versions and leaves unsaved files when asked to", async () => {
    write("index.html", "<h1>two</h1>")
    git(project.path, "commit", "-qam", "two")
    write("draft.txt", "not yet")
    const h = harness()
    expect(await h.service.state(project)).toMatchObject({ ahead: 1, unsaved: 1, behind: 0 })
    h.service.send(project, { includeUnsaved: false })
    expect(await h.finish()).toMatchObject({ status: "done", kind: "send", url: "https://github.com/octo/site" })
    expect(sentFiles()).not.toContain("draft.txt")
  })

  it("sees versions made elsewhere, refuses to send over them, then joins both", async () => {
    remoteEdit("readme.txt", "hello")
    write("index.html", "<h1>mine</h1>")
    const h = harness()
    h.service.send(project, { includeUnsaved: true })
    expect(await h.finish()).toMatchObject({ status: "failed", code: "remoteAhead" })
    expect(await h.service.refresh(project)).toMatchObject({ behind: 1, ahead: 1 })
    h.service.send(project, { includeUnsaved: true, receiveFirst: true })
    expect(await h.finish()).toMatchObject({ status: "done" })
    expect(sentFiles()).toContain("readme.txt")
    expect(git(join(github, "octo/site.git"), "show", "main:index.html")).toBe("<h1>mine</h1>")
  })

  it("only the service has something new: it comes here, and nothing is said to be sent", async () => {
    remoteEdit("readme.txt", "hello")
    const h = harness()
    h.service.send(project, { includeUnsaved: true, receiveFirst: true })
    expect(await h.finish()).toMatchObject({ status: "done", kind: "receive" })
    expect(readFileSync(join(project.path, "readme.txt"), "utf8")).toBe("hello")
    expect(await h.service.state(project)).toMatchObject({ ahead: 0, behind: 0 })
  })

  it("the same lines changed in both places: nothing changes here", async () => {
    remoteEdit("index.html", "<h1>theirs</h1>")
    write("index.html", "<h1>mine</h1>")
    const h = harness()
    h.service.send(project, { includeUnsaved: true, receiveFirst: true })
    expect(await h.finish()).toMatchObject({ status: "failed", stage: "receiving", code: "conflict" })
    expect(readFileSync(join(project.path, "index.html"), "utf8")).toBe("<h1>mine</h1>")
    expect(git(project.path, "status", "--porcelain")).toBe("")
  })

  it("unsaved edits in the way of what is new stay as they are", async () => {
    remoteEdit("index.html", "<h1>theirs</h1>")
    write("index.html", "<h1>draft</h1>")
    const h = harness()
    h.service.send(project, { includeUnsaved: false, receiveFirst: true })
    expect(await h.finish()).toMatchObject({ status: "failed", code: "unsaved" })
    expect(readFileSync(join(project.path, "index.html"), "utf8")).toBe("<h1>draft</h1>")
  })

  it("a repository that is gone is a permission problem, not a crash", async () => {
    rmSync(join(github, "octo"), { recursive: true })
    const h = harness()
    const failure = await h.service.refresh(project).then(() => null, publishFailureOf)
    expect(failure?.code).toMatch(/noAccess|noRemote/)
  })
})
