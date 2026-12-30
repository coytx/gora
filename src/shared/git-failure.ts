/**
 * What went wrong when git or gh talked to a git service, as a code the screens word themselves. Pure text in, code out:
 * the server uses it for publishing, the renderer for the older `changes.*` procedures that answer with git's own words.
 */
export const GIT_FAILURE_CODES = [
  "signIn", "noAccess", "scope", "nameTaken", "badName", "network", "timeout", "remoteAhead", "conflict", "secretBlocked",
  "tooBig", "protectedBranch", "sshKey", "noRemote", "noVersions", "unsaved", "stashKept", "busy", "noSpace", "notInstalled", "failed",
] as const
export type GitFailureCode = (typeof GIT_FAILURE_CODES)[number]

/** Order matters: the first match wins, so the specific refusals of the service come before the general ones. */
const RULES: ReadonlyArray<readonly [GitFailureCode, RegExp]> = [
  ["secretBlocked", /GH013[\s\S]*secret|push cannot contain secrets|push protection|secret.{0,20}detected/i],
  ["tooBig", /GH001|exceeds GitHub's file size limit|larger than 100(\.00)? ?MB|pack exceeds maximum allowed size|file size limit/i],
  ["scope", /without `?workflow`? scope|refusing to allow an? (?:OAuth|GitHub|Personal)/i],
  ["protectedBranch", /GH006|protected branch|GH013|repository rule violations|pre-receive hook declined/i],
  ["nameTaken", /name already exists on this account/i],
  ["badName", /repository name|name (?:can only contain|is invalid)|invalid repository/i],
  ["stashKept", /saved in git stash|safe in the stash/i],
  ["conflict", /\bCONFLICT\b|could not apply|failed due to conflicts|merge failed|conflicts? in/i],
  ["remoteAhead", /\(fetch first\)|\(non-fast-forward\)|updates were rejected|tip of your current branch is behind|\(stale info\)/i],
  ["sshKey", /permission denied \(publickey|host key verification failed/i],
  ["network", /could not resolve host|name or service not known|temporary failure in name resolution|failed to connect|couldn't connect|connection (?:timed out|refused|reset)|network is unreachable|error connecting to|check your internet|no such host|i\/o timeout|dial tcp|early eof|remote end hung up|TLS handshake|SSL_|unable to access .*(?:50[0-9])/i],
  ["signIn", /could not read (?:username|password)|terminal prompts disabled|authentication failed|invalid username or (?:password|token)|bad credentials|HTTP 401|not logged in|gh auth login|error: 401/i],
  ["noRemote", /does not appear to be a git repository|no such remote|no configured push destination|no upstream branch|has no upstream/i],
  ["noAccess", /permission to .* denied|write access .* not granted|HTTP 403|error: 403|resource not accessible|must have (?:push|admin)|repository .{0,300}not found|HTTP 404|cannot create a repository|not have permission|does not have the correct permissions|organization.{0,60}(?:forbid|disabled|restrict)|could not read from remote repository/i],
  ["noVersions", /src refspec .* does not match any|does not have any commits yet|ambiguous argument 'HEAD'/i],
  ["unsaved", /uncommitted changes|would be overwritten by (?:merge|checkout)|commit your changes or stash/i],
  ["busy", /index\.lock|\.lock': file exists|another git process|a rebase or merge is in progress|another merge or rebase is in progress/i],
  ["noSpace", /no space left/i],
  ["timeout", /timed? ?out|block timeout reached/i],
  ["notInstalled", /spawn (?:git|gh) ENOENT/i],
]

export function classifyGitFailure(text: string): GitFailureCode {
  for (const [code, pattern] of RULES) if (pattern.test(text)) return code
  return "failed"
}

/** The part of a git message that is safe and useful to show under «Подробнее»: no tokens, no passwords in addresses, last lines only. */
export function gitFailureDetail(text: string): string {
  return text
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,})\b/g, "[token]")
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1")
    .split("\n").map((line) => line.trim()).filter((line) => line && !/^hint:/i.test(line)).slice(-6).join("\n").slice(0, 600)
}
