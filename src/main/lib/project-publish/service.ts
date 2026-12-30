/**
 * «GitHub проекта»: a project's folder becomes a repository on GitHub and stays in step with it.
 *
 *   state    what the folder is now (a plain folder, kept versions, linked to a service), no network
 *   outgoing what would leave the server: files, versions, keys, files GitHub refuses
 *   publish  save what is unsaved → create the repository → send the versions
 *   send     the next versions, optionally after taking the ones that appeared on the service
 *
 * Publishing and sending run as a job per project that the window polls: a big first push takes minutes and must not
 * depend on an open request or an open window. Nothing leaves while a saved version holds a key the owner did not allow;
 * a key that is only in the folder stays there (it goes to `.gitignore`). The service's token is never read here.
 */
import { appendFile, readFile, realpath, rm } from "node:fs/promises"
import { join } from "node:path"
import { classifyGitFailure, gitFailureDetail } from "../../../shared/git-failure"
import { GITHUB_HOST } from "../../../shared/github-auth"
import {
  blockingSecrets, isValidRepoName, parseRemoteUrl,
  type OutgoingReport, type ProjectRepoState, type PublishErrorCode, type PublishJob, type PublishStage,
} from "../../../shared/project-publish"
import { gitCache } from "../git/cache"
import { withGitLock } from "../git/git-factory"
import type { GhRunner } from "../github-auth/runner"
import { tm } from "../i18n"
import { projectFolderName } from "../projects/naming"
import { commitConfig, gitText, runGit, runGitNetwork, runGitWriting } from "./git"
import { describeOutgoing } from "./outgoing"

export interface PublishProject { id: string; name: string; path: string }

export interface PublishInput {
  /** The account or organisation; the signed-in account when empty. */
  owner?: string
  name: string
  visibility: "private" | "public"
  /** Paths with keys that the owner chose to send anyway. */
  allow?: string[]
  /** Send into a repository of this name that already exists and is empty. */
  useExisting?: boolean
  /** Unsaved files are saved as a version and go too. */
  includeUnsaved: boolean
}

export interface SendInput { includeUnsaved: boolean; allow?: string[]; receiveFirst?: boolean }

export interface PublishDeps {
  gh: GhRunner
  /** The signed-in account, or null. */
  login: () => Promise<string | null>
  /** The project's row learns its repository (name, icon, «Открыть на GitHub»). */
  onLinked: (projectId: string) => Promise<void> | void
  /** GitHub refused the login: the card must not go on saying «вошли». */
  onSignInRefused?: () => void
  now?: () => number
  warn?: (message: string) => void
}

class PublishFailure extends Error {
  constructor(readonly code: PublishErrorCode, detail = "") {
    super(detail || code)
    this.detail = detail
  }
  readonly detail: string
}

const fail = (text: string): PublishFailure => new PublishFailure(classifyGitFailure(text), gitFailureDetail(text))

interface FolderFacts {
  kind: ProjectRepoState["kind"]
  branch: string | null
  hasVersions: boolean
  remoteUrl: string | null
}

async function readFolder(path: string): Promise<FolderFacts> {
  const top = await gitText(path, ["rev-parse", "--show-toplevel"])
  if (top === null) return { kind: "none", branch: null, hasVersions: false, remoteUrl: null }
  const [realTop, realPath] = await Promise.all([realpath(top).catch(() => top), realpath(path).catch(() => path)])
  if (realTop !== realPath) return { kind: "nested", branch: null, hasVersions: true, remoteUrl: null }
  const [branch, head, remoteUrl] = await Promise.all([
    gitText(path, ["symbolic-ref", "--short", "-q", "HEAD"]),
    gitText(path, ["rev-parse", "--verify", "-q", "HEAD"]),
    gitText(path, ["config", "--get", "remote.origin.url"]),
  ])
  return { kind: remoteUrl ? "linked" : "local", branch: branch || null, hasVersions: head !== null, remoteUrl: remoteUrl || null }
}

const count = async (path: string, args: string[]) => Number(await gitText(path, ["rev-list", "--count", ...args]) ?? 0) || 0

export class ProjectPublishService {
  private readonly jobs = new Map<string, PublishJob>()
  private readonly now: () => number
  private readonly warn: (message: string) => void

  constructor(private readonly deps: PublishDeps) {
    this.now = deps.now ?? Date.now
    this.warn = deps.warn ?? ((message) => console.warn(`[project-publish] ${message}`))
  }

  async state(project: PublishProject): Promise<ProjectRepoState> {
    const facts = await readFolder(project.path)
    const base: ProjectRepoState = {
      kind: facts.kind, branch: facts.branch, remote: facts.remoteUrl ? parseRemoteUrl(facts.remoteUrl) : null,
      ahead: 0, behind: 0, unsaved: 0, sent: false,
      suggestedName: projectFolderName(project.name) ?? "project", job: this.jobs.get(project.id) ?? null,
    }
    if (facts.kind === "none" || facts.kind === "nested") return base
    const unsaved = (await gitText(project.path, ["status", "--porcelain", "-z", "--untracked-files=all"]) ?? "").split("\0").filter(Boolean).length
    if (!facts.hasVersions) return { ...base, unsaved }
    const remoteRef = facts.branch ? `refs/remotes/origin/${facts.branch}` : null
    const sent = remoteRef !== null && (await gitText(project.path, ["rev-parse", "--verify", "-q", remoteRef])) !== null
    const [ahead, behind] = await Promise.all([
      count(project.path, sent ? [`${remoteRef}..HEAD`] : ["HEAD", "--not", "--remotes=origin"]),
      sent ? count(project.path, [`HEAD..${remoteRef}`]) : Promise.resolve(0),
    ])
    return { ...base, unsaved, sent, ahead, behind }
  }

  async outgoing(project: PublishProject): Promise<OutgoingReport> {
    const facts = await readFolder(project.path)
    if (facts.kind === "nested") return { files: 0, bytes: 0, savedFiles: 0, savedBytes: 0, versions: 0, unsaved: 0, secrets: [], tooBig: [], partial: false }
    const { ignore: _ignore, unsavedPaths: _paths, ...report } = await describeOutgoing(project.path, facts.kind !== "none")
    return report
  }

  /** Asks the service what is new there. The answer of a failed check is thrown as a coded error. */
  async refresh(project: PublishProject): Promise<ProjectRepoState> {
    const facts = await readFolder(project.path)
    if (facts.kind === "linked") {
      const result = await withGitLock(project.path, () => runGitNetwork(project.path, ["fetch", "--prune", "origin"], { timeoutMs: 60_000 }))
      if (result.code !== 0) throw fail(result.stderr)
    }
    return this.state(project)
  }

  publish(project: PublishProject, input: PublishInput): PublishJob {
    const target = { owner: input.owner?.trim() ?? "", name: input.name }
    return this.run(project, "publish", async (stage) => {
      if (!isValidRepoName(input.name)) throw new PublishFailure("badName")
      const owner = input.owner?.trim() || await this.deps.login()
      if (!owner) throw new PublishFailure("signIn")
      target.owner = owner
      stage("saving")
      let facts = await readFolder(project.path)
      if (facts.kind === "nested") throw new PublishFailure("nested")
      // The repository was made by an attempt whose sending failed: nothing to create, only to send.
      const linked = facts.kind === "linked" ? parseRemoteUrl(facts.remoteUrl ?? "") : null
      await this.checkAndSave(project, facts, { includeUnsaved: input.includeUnsaved || !facts.hasVersions, allow: input.allow })
      facts = await readFolder(project.path)
      if (!facts.hasVersions) throw new PublishFailure("nothing")
      if (!facts.branch) throw new PublishFailure("detached")

      if (!linked) {
        stage("creating")
        if (!input.useExisting) await this.createRepository(owner, input.name, input.visibility)
        const added = await runGitWriting(project.path, ["remote", "add", "origin", `https://${GITHUB_HOST}/${owner}/${input.name}.git`])
        if (added.code !== 0) throw fail(added.stderr)
        await this.deps.onLinked(project.id)
      }

      stage("sending")
      await this.push(project.path, facts.branch, stage)
      return { url: linked ? linked.webUrl : `https://${GITHUB_HOST}/${owner}/${input.name}` }
    }, target)
  }

  send(project: PublishProject, input: SendInput): PublishJob {
    return this.run(project, "send", async (stage) => {
      stage("saving")
      let facts = await readFolder(project.path)
      if (facts.kind !== "linked") throw new PublishFailure("noRemote")
      if (input.includeUnsaved || facts.hasVersions) await this.checkAndSave(project, facts, input)
      facts = await readFolder(project.path)
      if (!facts.hasVersions) throw new PublishFailure("nothing")
      if (!facts.branch) throw new PublishFailure("detached")
      const url = facts.remoteUrl ? parseRemoteUrl(facts.remoteUrl)?.webUrl ?? null : null
      if (input.receiveFirst) {
        stage("receiving")
        await this.receive(project.path, facts.branch)
        // Nothing of our own on top of what came: there is nothing to send, and «отправлены» would not be true.
        if (await count(project.path, ["FETCH_HEAD..HEAD"]) === 0) return { url, received: true }
      }
      stage("sending")
      await this.push(project.path, facts.branch, stage)
      return { url }
    })
  }

  /** The last job's result has been read: the next open of the window starts clean. */
  forget(projectId: string): void {
    if (this.jobs.get(projectId)?.status !== "running") this.jobs.delete(projectId)
  }

  private run(project: PublishProject, kind: "publish" | "send", work: (stage: (stage: PublishStage, percent?: number | null) => void) => Promise<{ url: string | null; received?: boolean }>, target?: { owner: string; name: string }): PublishJob {
    const current = this.jobs.get(project.id)
    if (current?.status === "running") return current
    let at: PublishStage = "saving"
    const stage = (next: PublishStage, percent: number | null = null) => {
      at = next
      this.jobs.set(project.id, { status: "running", kind, stage: next, percent })
    }
    stage("saving")
    void withGitLock(project.path, () => work(stage)).then(
      ({ url, received }) => { this.jobs.set(project.id, { status: "done", kind: received ? "receive" : kind, url, at: this.now() }) },
      (error: unknown) => {
        const failure = error instanceof PublishFailure ? error : fail(error instanceof Error ? error.message : String(error))
        this.warn(`${kind} stopped at ${at}: ${failure.code}${failure.detail ? ` (${failure.detail.split("\n").pop()})` : ""}`)
        if (failure.code === "signIn") this.deps.onSignInRefused?.()
        this.jobs.set(project.id, { status: "failed", kind, stage: at, code: failure.code, detail: failure.detail, at: this.now(), ...(target ? { target } : {}) })
      },
    ).finally(() => {
      gitCache.invalidateStatus(project.path)
      gitCache.invalidateParsedDiff(project.path)
    })
    return this.jobs.get(project.id)!
  }

  /** Keys first, then the version: a file with a key the owner did not allow is written to `.gitignore` and stays here. */
  private async checkAndSave(project: PublishProject, facts: FolderFacts, input: { includeUnsaved: boolean; allow?: string[] }): Promise<void> {
    const { path } = project
    const allowed = new Set(input.allow ?? [])
    const report = await describeOutgoing(path, facts.kind !== "none")
    if (blockingSecrets(report.secrets, allowed).length > 0) throw new PublishFailure("secrets", report.secrets.map((secret) => secret.path).slice(0, 6).join("\n"))
    if (report.tooBig.some((file) => file.where !== "unsaved")) throw new PublishFailure("tooBig", report.tooBig.map((file) => file.path).slice(0, 6).join("\n"))
    if (!input.includeUnsaved || report.unsaved === 0) return

    const stay = [...report.secrets.filter((secret) => secret.where === "unsaved" && !allowed.has(secret.path)).map((secret) => secret.path), ...report.tooBig.map((file) => file.path)]
    if (report.unsavedPaths.every((file) => stay.includes(file))) return
    let created = false
    if (facts.kind === "none") {
      const init = await runGit(path, ["-c", "init.defaultBranch=main", "init", "-q"])
      if (init.code !== 0) throw fail(init.stderr)
      created = true
    }
    try {
      // A file no version holds yet is ignored from now on; a known one keeps its last saved version and stays changed here.
      const known = new Set((facts.hasVersions ? await gitText(path, ["ls-tree", "-r", "--name-only", "-z", "HEAD"]) ?? "" : "").split("\0"))
      await this.ignore(path, [...report.ignore, ...stay.filter((file) => !known.has(file)).map((file) => `/${escapeIgnore(file)}`)])
      const config = await commitConfig(path)
      const add = await runGitWriting(path, ["add", "-A"], { timeoutMs: 5 * 60_000 })
      if (add.code !== 0) throw fail(add.stderr)
      const keep = stay.filter((file) => known.has(file))
      if (keep.length > 0) {
        const reset = await runGitWriting(path, ["--literal-pathspecs", "reset", "-q", "HEAD", "--", ...keep])
        if (reset.code !== 0) throw fail(reset.stderr)
      }
      if ((await runGit(path, ["diff", "--cached", "--quiet"])).code === 0 && facts.hasVersions) return
      const commit = await runGitWriting(path, [...config, "commit", "-q", "--no-verify", "-m", tm("publish.commitMessage")], { timeoutMs: 5 * 60_000 })
      if (commit.code !== 0) throw fail(commit.stderr || commit.stdout)
    } catch (error) {
      // An unborn repository would break the next chat's working copy: a plain folder stays a plain folder.
      if (created) await rm(join(path, ".git"), { recursive: true, force: true }).catch(() => {})
      throw error
    }
  }

  private async ignore(path: string, patterns: readonly string[]): Promise<void> {
    if (patterns.length === 0) return
    const file = join(path, ".gitignore")
    const before = await readFile(file, "utf8").catch(() => "")
    const known = new Set(before.split("\n").map((line) => line.trim()))
    const missing = patterns.filter((pattern) => !known.has(pattern))
    if (missing.length === 0) return
    await appendFile(file, `${before && !before.endsWith("\n") ? "\n" : ""}${missing.join("\n")}\n`)
  }

  private async createRepository(owner: string, name: string, visibility: "private" | "public"): Promise<void> {
    const result = await this.deps.gh.run(["repo", "create", `${owner}/${name}`, `--${visibility}`], { timeoutMs: 60_000 })
    if (result.code === 0) return
    if (result.missing) throw new PublishFailure("notInstalled")
    const text = `${result.stderr}\n${result.stdout}${result.timedOut ? "\nOperation timed out" : ""}`
    const failure = fail(text)
    if (failure.code !== "nameTaken") throw failure
    // The usual cause: the owner made an empty repository by hand first. That one can be used as it is.
    const existing = await this.deps.gh.run(["api", "--hostname", GITHUB_HOST, `repos/${owner}/${name}/commits?per_page=1`], { timeoutMs: 30_000 })
    const empty = existing.code !== 0 && /HTTP 409|is empty/i.test(`${existing.stderr}\n${existing.stdout}`)
    throw new PublishFailure(empty ? "nameTakenEmpty" : "nameTaken", failure.detail)
  }

  private async push(path: string, branch: string, stage: (stage: PublishStage, percent?: number | null) => void): Promise<void> {
    const result = await runGitNetwork(path, ["push", "--progress", "--set-upstream", "origin", `HEAD:refs/heads/${branch}`], {
      onStderr: (chunk) => {
        const percent = [...chunk.matchAll(/Writing objects:\s+(\d{1,3})%/g)].pop()?.[1]
        if (percent) stage("sending", Math.min(100, Number(percent)))
      },
    })
    if (result.code !== 0) throw fail(result.stderr)
  }

  /** Joins the service's versions with the ones made here. Anything that does not fit together (or touches unsaved edits) leaves the folder as it was. */
  private async receive(path: string, branch: string): Promise<void> {
    const config = await commitConfig(path)
    const fetched = await runGitNetwork(path, ["fetch", "origin", branch])
    if (fetched.code !== 0) throw fail(fetched.stderr)
    const merged = await runGitWriting(path, [...config, "merge", "--no-edit", "--allow-unrelated-histories", "FETCH_HEAD"], { timeoutMs: 5 * 60_000 })
    if (merged.code === 0) return
    await runGit(path, ["merge", "--abort"])
    throw fail(`${merged.stderr}\n${merged.stdout}`)
  }
}

/** A path as a literal `.gitignore` pattern. */
function escapeIgnore(path: string): string {
  return path.replace(/([\\*?[\]!# ])/g, "\\$1")
}

/** Codes of a refused `refresh`, for the router. */
export function publishFailureOf(error: unknown): { code: PublishErrorCode; detail: string } {
  if (error instanceof PublishFailure) return { code: error.code, detail: error.detail }
  const text = error instanceof Error ? error.message : String(error)
  return { code: classifyGitFailure(text), detail: gitFailureDetail(text) }
}
