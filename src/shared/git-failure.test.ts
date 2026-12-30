import { describe, expect, it } from "vitest"
import { catalogs } from "./i18n/catalogs"
import { GIT_FAILURE_CODES, classifyGitFailure, gitFailureDetail, type GitFailureCode } from "./git-failure"
import { cleanRepoName, isValidRepoName, parseRemoteUrl } from "./project-publish"

/** What git and gh really print, one or two per code. */
const SAID: Array<[GitFailureCode, string]> = [
  ["signIn", "fatal: could not read Username for 'https://github.com': terminal prompts disabled"],
  ["signIn", "remote: Invalid username or token. Password authentication is not supported for Git operations.\nfatal: Authentication failed for 'https://github.com/octo/site.git/'"],
  ["signIn", "HTTP 401: Bad credentials (https://api.github.com/graphql)\nTry authenticating with:  gh auth login"],
  ["noAccess", "remote: Permission to acme/site.git denied to octo.\nfatal: unable to access 'https://github.com/acme/site.git/': The requested URL returned error: 403"],
  ["noAccess", "remote: Repository not found.\nfatal: repository 'https://github.com/acme/site.git/' not found"],
  ["noAccess", "ERROR: Repository not found.\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists."],
  ["noAccess", "GraphQL: octo does not have the correct permissions to execute `CreateRepository` (createRepository)"],
  ["scope", "! [remote rejected] main -> main (refusing to allow an OAuth App to create or update workflow `.github/workflows/ci.yml` without `workflow` scope)"],
  ["nameTaken", "GraphQL: Name already exists on this account (createRepository)"],
  ["network", "fatal: unable to access 'https://github.com/octo/site.git/': Could not resolve host: github.com"],
  ["network", "error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com"],
  ["network", "ssh: connect to host github.com port 22: Connection timed out\nfatal: Could not read from remote repository."],
  ["timeout", "Operation timed out"],
  ["remoteAhead", " ! [rejected]        main -> main (fetch first)\nerror: failed to push some refs to 'https://github.com/octo/site.git'"],
  ["remoteAhead", " ! [rejected]        main -> main (non-fast-forward)\nhint: Updates were rejected because the tip of your current branch is behind"],
  ["conflict", "CONFLICT (content): Merge conflict in index.html\nAutomatic merge failed; fix conflicts and then commit the result."],
  ["stashKept", "Pull succeeded but failed to restore your stashed changes. Your changes are saved in git stash. Run 'git stash pop' to restore them."],
  ["secretBlocked", "remote: error: GH013: Repository rule violations found for refs/heads/main.\nremote: - GITHUB PUSH PROTECTION\nremote:   Push cannot contain secrets"],
  ["tooBig", "remote: error: File video.mov is 143.20 MB; this exceeds GitHub's file size limit of 100.00 MB\nremote: error: GH001: Large files detected."],
  ["protectedBranch", "remote: error: GH006: Protected branch update failed for refs/heads/main."],
  ["sshKey", "git@gitlab.com: Permission denied (publickey).\nfatal: Could not read from remote repository."],
  ["noRemote", "fatal: 'origin' does not appear to be a git repository\nfatal: Could not read from remote repository."],
  ["noRemote", "fatal: No configured push destination."],
  ["noVersions", "error: src refspec main does not match any"],
  ["unsaved", "error: Your local changes to the following files would be overwritten by merge:\n\tindex.html"],
  ["busy", "fatal: Unable to create '/srv/x/.git/index.lock': File exists."],
  ["noSpace", "fatal: write error: No space left on device"],
  ["notInstalled", "spawn git ENOENT"],
  ["failed", "something nobody has seen"],
]

describe("git failures", () => {
  it.each(SAID)("%s: %s", (code, text) => expect(classifyGitFailure(text)).toBe(code))

  it("has a sentence for every code in both languages", () => {
    for (const locale of ["ru", "en"] as const) {
      const errors = (catalogs[locale] as { publish: { error: Record<string, string> } }).publish.error
      for (const code of GIT_FAILURE_CODES) expect(errors[code], `${locale} ${code}`).toBeTruthy()
    }
  })

  it("the detail keeps no token and no password from an address", () => {
    const detail = gitFailureDetail("hint: try again\nfatal: unable to access 'https://octo:ghp_abcdefghijklmnopqrst123456@github.com/octo/site.git/'\ntoken gho_abcdefghijklmnopqrst123456")
    expect(detail).not.toMatch(/gh[po]_/)
    expect(detail).toContain("https://github.com/octo/site.git/")
    expect(detail).not.toContain("hint:")
  })
})

describe("repository addresses and names", () => {
  it("reads every form of an address without its user and password", () => {
    expect(parseRemoteUrl("https://octo:secret@github.com/octo/site.git")).toEqual({ service: "github", host: "github.com", fullName: "octo/site", webUrl: "https://github.com/octo/site" })
    expect(parseRemoteUrl("git@github.com:octo/site.git")).toMatchObject({ service: "github", fullName: "octo/site" })
    expect(parseRemoteUrl("ssh://git@git.example.org:2222/team/sub/app.git")).toMatchObject({ service: "other", host: "git.example.org", fullName: "team/sub/app" })
    expect(parseRemoteUrl("https://gitlab.com/team/app")).toMatchObject({ service: "gitlab" })
    expect(parseRemoteUrl("/srv/git/app.git")).toMatchObject({ service: "other", host: "", webUrl: null })
    expect(parseRemoteUrl("  ")).toBeNull()
  })

  it("makes a name GitHub accepts", () => {
    expect(cleanRepoName(" My  site! ")).toBe("My-site")
    expect(cleanRepoName("Сайт")).toBe("")
    expect(isValidRepoName("my-site.2")).toBe(true)
    for (const bad of ["", ".", "..", "a b", "site.git", "x".repeat(101), "сайт"]) expect(isValidRepoName(bad), bad).toBe(false)
  })
})
