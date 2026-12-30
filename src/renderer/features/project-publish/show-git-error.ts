/** A refusal of git (`changes.*` answer with git's own words) as a sentence, with a way into «GitHub проекта» where that window can help. */
import { toast } from "sonner"
import { gitFailureDetail } from "../../../shared/git-failure"
import { translate } from "../../lib/i18n"
import { errorAction, gitErrorText, serviceOfHost } from "./publish-model"
import { openProjectPublish } from "./publish-state"

export function showGitError(message: string, context: { projectId?: string | null; remoteHost?: string | null } = {}): void {
  const { projectId, remoteHost } = context
  const { code, text } = gitErrorText(translate, message, serviceOfHost(remoteHost))
  const helps = projectId && (code === "noRemote" || ["signIn", "receive"].includes(errorAction(code, !remoteHost || remoteHost === "github.com") ?? ""))
  toast.error(text, {
    description: code === "failed" ? gitFailureDetail(message) : undefined,
    duration: 10_000,
    ...(helps ? { action: { label: translate("common.open"), onClick: () => openProjectPublish(projectId) } } : {}),
  })
}
