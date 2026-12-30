import type { Messages } from "../../index"
import type { githubAuth as ru } from "../ru/githubAuth"

/** English strings of «githubAuth». */
export const githubAuth: Messages<typeof ru> = {
  title: "GitHub",
  description: "One sign-in for Gora and every agent: private repositories, publishing projects and sending changes.",
  signIn: "Sign in with GitHub",
  signedInAs: "Signed in as @{login}",
  signOut: "Sign out",
  signOutHint: "Signing out removes the login from the server. To close the access completely, use GitHub:",
  revoke: "the list of authorised applications",
  codeLabel: "Code for GitHub",
  copyCode: "Copy code",
  openDevice: "Copy the code and open GitHub",
  waiting: "Waiting for approval…",
  waitingHint: "Paste the code on the GitHub page and approve. Any device works, the code is valid for 15 minutes.",
  cancel: "Cancel sign-in",
  starting: "Requesting a code…",
  ownerOnly: "Only the Gora owner can change the GitHub sign-in.",
  startFailed: "Could not start the sign-in",
  error: {
    notInstalled: "The server has no program for signing in to GitHub (gh). It arrives with the next server update.",
    noCode: "GitHub did not answer. Check the server's internet and try again.",
    expired: "The code expired before it was entered. Start again.",
    denied: "The sign-in was declined on the GitHub page.",
    failed: "The sign-in failed. Try again.",
    revoked: "GitHub no longer accepts this sign-in: it expired or was revoked. Sign in again.",
    offline: "No connection to GitHub, so it is unknown whether you are signed in.",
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
    needLogin: "Sign in to GitHub to see your repositories.",
    cloneOne: "Clone {name}",
  },
}
