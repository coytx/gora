/**
 * «GitHub проекта»: what the server tells the publish window about a project's repository, what would leave the server,
 * and the job that sends it. Pure types and small rules shared by the server, the screens and the tests.
 */
import type { GitFailureCode } from "./git-failure"

export type GitService = "github" | "gitlab" | "bitbucket" | "other"

export interface ProjectRemote {
  service: GitService
  host: string
  /** `owner/name` as the service shows it; null for an address that is not of that form. */
  fullName: string | null
  /** The page of the repository in a browser; null when the address is not a web host. */
  webUrl: string | null
}

export type PublishStage = "saving" | "creating" | "sending" | "receiving"

/** `secrets`: saved versions hold keys the owner has not allowed. The rest are git's and the service's refusals. */
export type PublishErrorCode = GitFailureCode | "secrets" | "nameTakenEmpty" | "nested" | "detached" | "nothing"

export type PublishJob =
  | { status: "running"; kind: "publish" | "send"; stage: PublishStage; percent: number | null }
  | { status: "done"; /** `receive`: only the service had something new. */ kind: "publish" | "send" | "receive"; url: string | null; at: number }
  | { status: "failed"; kind: "publish" | "send"; stage: PublishStage; code: PublishErrorCode; detail: string; at: number; /** Where a first publication was going: the form opens with it again. */ target?: { owner: string; name: string } }

export interface ProjectRepoState {
  /** `none`: a plain folder. `local`: versions are kept, no service. `linked`: has an address. `nested`: the folder is part of another repository. */
  kind: "none" | "local" | "linked" | "nested"
  branch: string | null
  remote: ProjectRemote | null
  /** Saved versions the service does not have (all of them before the first publication). */
  ahead: number
  /** Versions on the service that are not here, as of the last check. */
  behind: number
  /** Changed or new files that no version holds yet. */
  unsaved: number
  /** The current branch exists on the service. */
  sent: boolean
  suggestedName: string
  job: PublishJob | null
}

export interface OutgoingSecret {
  path: string
  /** A product name («GitHub», «AWS»), `key` for a private key, `file` for a file that is a secret by its name. */
  kind: string
  /** `unsaved`: only in the folder, can simply stay out. `saved`: in the current version. `history`: only in older versions. */
  where: "unsaved" | "saved" | "history"
  /** An unsaved file no version holds yet: when it stays here, the service does not get it at all. */
  isNew?: boolean
}

export interface OutgoingBigFile { path: string; bytes: number; where: "unsaved" | "saved" | "history"; isNew?: boolean }

export interface OutgoingReport {
  /** Files of the version that will be on the service, the unsaved ones included. */
  files: number
  bytes: number
  /** The same without the unsaved ones. */
  savedFiles: number
  savedBytes: number
  /** Saved versions that will be sent (without the one made from unsaved files). */
  versions: number
  unsaved: number
  secrets: OutgoingSecret[]
  tooBig: OutgoingBigFile[]
  /** The history was too large to read whole: only the newest part was checked. */
  partial: boolean
}

/** GitHub refuses a file above this size. */
export const GITHUB_MAX_FILE_BYTES = 100 * 1024 * 1024
export const REPO_NAME_MAX = 100

/** What GitHub makes of a repository name: letters, digits, `.`, `-`, `_`. Empty when nothing is left. */
export function cleanRepoName(raw: string): string {
  return raw.trim().replace(/[^A-Za-z0-9._-]+/g, "-").replace(/-{2,}/g, "-").replace(/^-+|-+$/g, "").slice(0, REPO_NAME_MAX)
}

export function isValidRepoName(name: string): boolean {
  return /^[A-Za-z0-9._-]{1,100}$/.test(name) && name !== "." && name !== ".." && !/\.git$/i.test(name)
}

/** Secrets that stop the sending until the owner allows them: a key only in the folder just stays there. */
export function blockingSecrets(secrets: readonly OutgoingSecret[], allowed: ReadonlySet<string>): OutgoingSecret[] {
  return secrets.filter((secret) => secret.where !== "unsaved" && !allowed.has(secret.path))
}

/** What really goes: without the files that stay here (keys not allowed, files GitHub refuses) and, when they are left out, without the unsaved ones. */
export function outgoingTotals(report: OutgoingReport, includeUnsaved: boolean, allowed: ReadonlySet<string>): { files: number; bytes: number; unsaved: number } {
  const stay = new Map<string, { isNew: boolean; bytes: number }>()
  for (const secret of report.secrets) if (secret.where === "unsaved" && !allowed.has(secret.path)) stay.set(secret.path, { isNew: secret.isNew === true, bytes: 0 })
  for (const file of report.tooBig) if (file.where === "unsaved") stay.set(file.path, { isNew: file.isNew === true, bytes: file.bytes })
  const staying = [...stay.values()]
  return {
    files: includeUnsaved ? report.files - staying.filter((file) => file.isNew).length : report.savedFiles,
    bytes: includeUnsaved ? report.bytes - staying.reduce((sum, file) => sum + file.bytes, 0) : report.savedBytes,
    unsaved: Math.max(0, report.unsaved - stay.size),
  }
}

/** The address of a remote, split for the screens. Never carries a user name or a password. */
export function parseRemoteUrl(raw: string): ProjectRemote | null {
  const url = raw.trim()
  if (!url) return null
  const web = /^https?:\/\/(?:[^\s/@]+@)?([^\s/:]+)(?::\d+)?\/(.+?)(?:\.git)?\/*$/i.exec(url)
  const ssh = web ? null : /^(?:ssh:\/\/)?(?:[^\s/@]+@)([^\s/:]+)(?::\d+)?[:/](.+?)(?:\.git)?\/*$/i.exec(url)
  const match = web ?? ssh
  if (!match) return { service: "other", host: "", fullName: null, webUrl: null }
  const host = match[1]!.toLowerCase()
  const path = match[2]!.replace(/^\/+/, "")
  const fullName = /^[^/\s]+(?:\/[^/\s]+)+$/.test(path) ? path : null
  const service: GitService = host === "github.com" ? "github" : host === "gitlab.com" ? "gitlab" : host === "bitbucket.org" ? "bitbucket" : "other"
  return { service, host, fullName, webUrl: fullName ? `https://${host}/${fullName}` : null }
}
