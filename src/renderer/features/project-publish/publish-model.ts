/** Small rules of the publish window and of every place that words a refusal of git: no React, no requests. */
import { classifyGitFailure } from "../../../shared/git-failure"
import type { Translate } from "../../../shared/i18n"
import { blockingSecrets, type OutgoingReport, type OutgoingSecret, type ProjectRemote, type PublishErrorCode } from "../../../shared/project-publish"

const SERVICE_NAMES = { github: "GitHub", gitlab: "GitLab", bitbucket: "Bitbucket" } as const

/** How a service is called on the screen: its name, or its address for a server of one's own. */
export function serviceName(remote: Pick<ProjectRemote, "service" | "host"> | null): string {
  if (!remote) return SERVICE_NAMES.github
  return remote.service === "other" ? remote.host || "git" : SERVICE_NAMES[remote.service]
}

export function serviceOfHost(host: string | null | undefined): string {
  if (!host || host === "github.com") return SERVICE_NAMES.github
  return host === "gitlab.com" ? SERVICE_NAMES.gitlab : host === "bitbucket.org" ? SERVICE_NAMES.bitbucket : host
}

export type PublishAction = "signIn" | "rename" | "useExisting" | "receive" | "retry" | "open"

/** What gets the owner past a refusal; null when nothing here can (the text says what to do). */
export function errorAction(code: PublishErrorCode, github: boolean): PublishAction | null {
  switch (code) {
    case "signIn": case "scope": case "noAccess": case "sshKey": return github ? "signIn" : null
    case "nameTaken": case "badName": return "rename"
    case "nameTakenEmpty": return "useExisting"
    case "remoteAhead": return "receive"
    case "protectedBranch": return "open"
    case "network": case "timeout": case "busy": case "noSpace": case "failed": case "secretBlocked": case "tooBig": case "conflict": case "unsaved": return "retry"
    default: return null
  }
}

/** A refusal of the older `changes.*` calls (they answer with git's own words) in the words of the screen. */
export function gitErrorText(t: Translate, message: string, service: string): { code: PublishErrorCode; text: string } {
  const code = classifyGitFailure(message)
  return { code, text: t(`publish.error.${code}`, { service }) }
}

export function secretKindLabel(t: Translate, kind: string): string {
  if (kind === "key" || kind === "file" || kind === "password") return t(`publish.secrets.kind.${kind}`)
  return t("publish.secrets.kind.service", { name: kind })
}

export interface OutgoingView {
  /** The files with keys that matter for this sending (those only in the folder matter when unsaved files go too). */
  secrets: OutgoingSecret[]
  /** A saved version holds a key that is not allowed, or a file GitHub refuses: nothing can be sent until that changes. */
  blocked: boolean
  bigStay: string[]
  bigBlocked: string[]
}

export function outgoingView(report: OutgoingReport, includeUnsaved: boolean, allowed: ReadonlySet<string>): OutgoingView {
  const secrets = report.secrets.filter((secret) => secret.where !== "unsaved" || includeUnsaved)
  const bigStay = report.tooBig.filter((file) => file.where === "unsaved" && includeUnsaved).map((file) => file.path)
  const bigBlocked = report.tooBig.filter((file) => file.where !== "unsaved").map((file) => file.path)
  return { secrets, bigStay, bigBlocked, blocked: bigBlocked.length > 0 || blockingSecrets(secrets, allowed).length > 0 }
}
