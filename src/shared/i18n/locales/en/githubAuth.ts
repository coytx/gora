import type { Messages } from "../../index"
import type { githubAuth as ru } from "../ru/githubAuth"

/** English strings of «githubAuth». */
export const githubAuth: Messages<typeof ru> = {
  title: "GitHub",
  description: "One sign-in for git and gh: cloning and pushing private repositories works for Gora and every agent on the server.",
  signIn: "Sign in with GitHub",
  signedInAs: "Signed in as @{login}",
  scopes: "Access: {scopes}",
  signOut: "Sign out",
  signOutHint: "Signing out removes the login from the server. The token itself is revoked in GitHub settings.",
  revoke: "GitHub application settings",
  codeLabel: "Confirmation code",
  copyCode: "Copy code",
  openDevice: "Open github.com/login/device",
  waiting: "Waiting for approval…",
  waitingHint: "Open the page on any device, enter the code and approve. The code is valid for 15 minutes.",
  cancel: "Cancel sign-in",
  starting: "Requesting a code…",
  startFailed: "Could not start the sign-in",
  error: {
    notInstalled: "The server has no GitHub CLI (gh). It arrives with the next server update.",
    noCode: "GitHub gave no code. Check that the server reaches github.com and try again.",
    expired: "The code expired before it was entered. Start again.",
    denied: "The sign-in was declined on the GitHub page.",
    failed: "The sign-in failed. Try again.",
  },
  repos: {
    tab: "From GitHub",
    search: "Find a repository",
    empty: "No repositories found.",
    noMatch: "Nothing matches.",
    private: "Private",
    loading: "Loading repositories…",
    loadFailed: "Could not get the repository list",
    refresh: "Refresh the list",
    needLogin: "Sign in to GitHub first: Settings → Providers.",
    cloneOne: "Clone {name}",
  },
}
