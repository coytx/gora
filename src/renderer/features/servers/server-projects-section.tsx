import { toast } from "sonner"
import { trpc, trpcClient } from "../../lib/trpc"
import { translate, useT } from "../../lib/i18n"
import { Checkbox } from "../../components/ui/checkbox"
import { SettingsGroup, SettingsRow, SettingsSection, SettingsStatus } from "../settings/settings-layout"

/** Which projects' agents may use a server. None checked = private: no agent sees it at all. */
export function ServerProjectsSection({ serverId }: { serverId: string }) {
  const t = useT()
  const utils = trpc.useUtils()
  const projects = trpc.projects.list.useQuery()
  const linked = trpc.servers.projectsForServer.useQuery({ id: serverId })
  const ids = new Set(linked.data ?? [])
  const list = projects.data ?? []

  const toggle = async (projectId: string, on: boolean) => {
    try {
      if (on) await trpcClient.servers.attach.mutate({ projectId, serverId })
      else await trpcClient.servers.detach.mutate({ projectId, serverId })
    } catch (e) { toast.error(e instanceof Error ? e.message : translate("settings.servers.projectPane.toggleError")) }
    finally {
      void utils.servers.projectsForServer.invalidate({ id: serverId })
      void utils.servers.listForProject.invalidate({ projectId })
    }
  }

  const summary = linked.isLoading ? null : ids.size === 0
    ? <SettingsStatus tone="neutral">{t("settings.servers.pane.private")}</SettingsStatus>
    : <SettingsStatus tone="ok">{t("settings.servers.pane.projectsCount", { count: ids.size })}</SettingsStatus>

  return (
    <SettingsSection title={t("settings.servers.pane.projects")} description={t("settings.servers.pane.projectsHint")} actions={summary}>
      <SettingsGroup>
        {list.length === 0 && <SettingsStatus tone="neutral">{t("settings.servers.pane.noProjects")}</SettingsStatus>}
        {list.map(p => (
          <SettingsRow key={p.id} label={<label htmlFor={`server-project-${p.id}`} className="cursor-pointer">{p.name}</label>}>
            <Checkbox id={`server-project-${p.id}`} aria-label={t("settings.servers.pane.allowProject", { name: p.name })} checked={ids.has(p.id)} onCheckedChange={(v) => void toggle(p.id, v === true)} />
          </SettingsRow>
        ))}
      </SettingsGroup>
    </SettingsSection>
  )
}
