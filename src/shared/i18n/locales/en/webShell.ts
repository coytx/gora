import type { Messages } from "../../index"
import type { webShell as source } from "../ru/webShell"

export const webShell: Messages<typeof source> = {
  browserLabel: "Browser {platform}",
  login: {
    title: "Sign in to Gora",
    hint: "Sign in with the owner's approval or a one-time code.",
    revoked: "Access was revoked by the owner. Request it again.",
    request: "Request access",
    or: "or",
    haveCode: "One-time code",
    connect: "Sign in",
    checking: "Checking…",
    waitTitle: "Confirm sign-in",
    waitHint: "Open Gora on your computer: Settings → Devices & access → Browsers. The code on screen must match this one.",
    waitInvite: "Invitation for {name}. The owner will confirm this browser on the computer.",
    cancel: "Cancel",
  },
  errors: {
    "invalid-code": "The code did not work or was already used.",
    "invalid-invite": "The invitation did not work or was already used.",
    locked: "Too many attempts. Wait a few minutes.",
    unreachable: "The server is not responding.",
    rejected: "The server did not accept this browser.",
    "device-limit": "The device limit for this member has been reached.",
    denied: "The owner declined the sign-in.",
    expired: "The request timed out. Request access again.",
    unsupported: "The server does not support web sign-in.",
  },
  bootstrap: {
    title: "Connect to Gora",
    hint: "Enter the server's one-time connection code.",
    placeholder: "Connection code",
    submit: "Connect",
  },
  pwa: {
    install: "Install Gora as an app",
    installAction: "Install",
    installIos: "To install Gora: tap Share, then Add to Home Screen.",
    update: "A new version of Gora is available",
    updateAction: "Update",
    stale: "Gora has been updated. Reload the page.",
    close: "Close",
  },
}
