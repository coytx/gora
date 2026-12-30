/** A project's repository as one settings row: where it is kept, and the way to publish it or send its changes. */
import { ExternalLink } from "../../icons/gora"
import { Button } from "../../components/ui/button"
import { IconAction } from "../../components/ui/icon-action"
import { useT } from "../../lib/i18n"
import { SettingsRow } from "../settings/settings-layout"
import { useIsOwner } from "../structure/design/build/use-owner"
import { openProjectPublish } from "./publish-state"
import { useProjectRepo } from "./use-project-repo"

const WEB_HOSTS: Record<string, string> = { github: "github.com", gitlab: "gitlab.com", bitbucket: "bitbucket.org" }

export function ProjectGithubRow({ projectId, fullName: recorded, provider }: { projectId: string; fullName: string | null; provider: string | null }) {
  const t = useT()
  const isOwner = useIsOwner()
  const recordHost = provider ? WEB_HOSTS[provider] : undefined
  const { fullName, service, webUrl: url } = useProjectRepo(projectId, { fullName: recorded, service: provider, webUrl: recorded && recordHost ? `https://${recordHost}/${recorded}` : null }, isOwner)
  const host = url ? new URL(url).host : undefined
  return (
    <SettingsRow
      label={fullName ? <span className="settings-collection-mono">{fullName}</span> : t("publish.entry.notPublished")}
      description={fullName ? host : t("publish.entry.settingsHint")}
      data-project-github={fullName ? "linked" : "none"}
    >
      {url && <IconAction label={t(service === "github" ? "publish.open" : "publish.openOther")} onClick={() => window.open(url, "_blank")}><ExternalLink /></IconAction>}
      {isOwner && <Button size="sm" variant={fullName ? "secondary" : "default"} onClick={() => openProjectPublish(projectId)}>{t(fullName ? "publish.entry.manage" : "publish.entry.menuPublish")}</Button>}
    </SettingsRow>
  )
}
