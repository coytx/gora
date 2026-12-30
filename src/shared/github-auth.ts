/**
 * «Войти через GitHub»: what the server tells the Settings card and the clone list, and the parser of `gh auth login`
 * output. Pure (no node imports): the renderer and the tests use it as well.
 */

/** The only host Gora signs in to. */
export const GITHUB_HOST = "github.com"
/** Where the owner types the one-time code; the same address gh prints. */
export const GITHUB_DEVICE_URL = "https://github.com/login/device"
/** Revoking the token itself is done in GitHub's settings, not by signing out here. */
export const GITHUB_APPLICATIONS_URL = "https://github.com/settings/applications"
/** gh's scopes for private repos, orgs and workflow files. */
export const GITHUB_LOGIN_SCOPES = "repo,read:org,workflow"
/** GitHub's device codes live 15 minutes. */
export const GITHUB_DEVICE_CODE_TTL_MS = 15 * 60_000

export type GithubAuthPhase = "signedOut" | "waiting" | "signedIn"

/** A failure the card words itself (the raw gh text never reaches the screen). */
export type GithubAuthErrorCode = "notInstalled" | "noCode" | "expired" | "denied" | "failed" | "revoked" | "offline"

export interface GithubAuthView {
  phase: GithubAuthPhase
  /** gh is installed on the server. */
  available: boolean
  login: string | null
  scopes: string[]
  /** `waiting` only: the one-time code, where to type it and when it stops working. */
  code: string | null
  url: string | null
  expiresAt: number | null
  /** The last attempt ended badly (cleared by the next start), or GitHub no longer accepts the login / does not answer. */
  error: GithubAuthErrorCode | null
  /** What is shown is the last known answer and GitHub is being asked again. */
  checking?: boolean
}

export interface GithubRepo {
  nameWithOwner: string
  isPrivate: boolean
  updatedAt: string | null
  description: string | null
}

// eslint-disable-next-line no-control-regex -- terminal escape sequences
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g

export function stripAnsi(text: string): string {
  return text.replace(ANSI, "")
}

/**
 * The one-time code and the URL from the output of `gh auth login --web`:
 *   ! First copy your one-time code: ABCD-1234
 *   Open this URL to continue in your web browser: https://github.com/login/device
 * Null until the code has appeared; the URL falls back to the standard device page.
 */
export function parseDeviceOutput(output: string): { code: string; url: string } | null {
  const text = stripAnsi(output)
  const code = /one-time code:\s*([A-Z0-9]{4}-[A-Z0-9]{4})\b/i.exec(text)?.[1]
  if (!code) return null
  const url = /(https:\/\/github\.com\/login\/device[^\s]*)/i.exec(text)?.[1]
  return { code: code.toUpperCase(), url: url ?? GITHUB_DEVICE_URL }
}

/** Token shapes (classic, fine-grained, OAuth, app) never leave the server in a message or a log. */
export function redactTokens(text: string): string {
  return text.replace(/\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "[token]")
}

/** Why `gh auth login` ended without success, from its output. */
export function classifyLoginFailure(output: string): GithubAuthErrorCode {
  const text = stripAnsi(output)
  if (/expired|timed out|timeout/i.test(text)) return "expired"
  if (/access_denied|denied|cancel/i.test(text)) return "denied"
  return "failed"
}

/** `X-OAuth-Scopes: repo, read:org, workflow` from `gh api -i`. */
export function parseScopesHeader(headers: string): string[] {
  const line = /^x-oauth-scopes:\s*(.*)$/im.exec(headers)?.[1] ?? ""
  return line.split(",").map((scope) => scope.trim()).filter(Boolean)
}

/** Splits `gh api -i user` output into its header block and body. */
export function splitHttpResponse(output: string): { status: number | null; headers: string; body: string } {
  const normal = output.replace(/\r\n/g, "\n")
  const at = normal.indexOf("\n\n")
  const headers = at === -1 ? normal : normal.slice(0, at)
  const body = at === -1 ? "" : normal.slice(at + 2)
  const status = /^HTTP\/[\d.]+\s+(\d{3})/m.exec(headers)?.[1]
  return { status: status ? Number(status) : null, headers, body }
}

/** `owner/repo` of the clone list, as git understands it. */
export function repoCloneUrl(nameWithOwner: string): string {
  return `https://${GITHUB_HOST}/${nameWithOwner}.git`
}

/** Search of «Из GitHub»: every word must be in the name or the description. */
export function filterRepos(repos: readonly GithubRepo[], query: string): GithubRepo[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) return [...repos]
  return repos.filter((repo) => {
    const haystack = `${repo.nameWithOwner} ${repo.description ?? ""}`.toLowerCase()
    return words.every((word) => haystack.includes(word))
  })
}
