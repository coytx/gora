import { toast } from "sonner"
import { trpc } from "../../lib/trpc"
import { useT } from "../../lib/i18n"
import { SettingsGroup, SettingsRow } from "./settings-layout"
import { Select, SelectContent, SelectItem, SelectTrigger } from "../../components/ui/select"

/**
 * Settings → Уборка и место: how long a quiet chat keeps the dev servers its agents started, and how many a project may keep.
 * Gora stops them by itself afterwards (they would otherwise run forever and fill the server's process slots).
 */
export function AgentProcessSettings() {
  const t = useT()
  const query = trpc.agentProcesses.settings.useQuery(undefined, { staleTime: 5_000, retry: false })
  const save = trpc.agentProcesses.setSettings.useMutation({
    onSuccess: () => { void query.refetch() },
    onError: () => toast.error(t("settingsAgents.processes.saveFailed")),
  })
  const data = query.data
  if (!data) return null
  const disabled = save.isPending
  const idleLabel = (minutes: number) => (minutes === 0 ? t("settingsAgents.processes.never") : minutes >= 60 ? t("settingsAgents.processes.hours", { count: minutes / 60 }) : t("settingsAgents.processes.minutes", { count: minutes }))
  return (
    <SettingsGroup>
      <SettingsRow label={t("settingsAgents.processes.idle")} description={t("settingsAgents.processes.idleHint")}>
        <Select value={String(data.idleMinutes)} disabled={disabled} onValueChange={(value) => save.mutate({ idleMinutes: Number(value) })}>
          <SelectTrigger aria-label={t("settingsAgents.processes.idle")} className="w-auto px-2"><span className="text-meta">{idleLabel(data.idleMinutes)}</span></SelectTrigger>
          <SelectContent>{data.idleOptions.map((minutes) => <SelectItem key={minutes} value={String(minutes)}>{idleLabel(minutes)}</SelectItem>)}</SelectContent>
        </Select>
      </SettingsRow>
      <SettingsRow label={t("settingsAgents.processes.cap")} description={t("settingsAgents.processes.capHint")}>
        <Select value={String(data.capPerProject)} disabled={disabled} onValueChange={(value) => save.mutate({ capPerProject: Number(value) })}>
          <SelectTrigger aria-label={t("settingsAgents.processes.cap")} className="w-auto px-2"><span className="text-meta">{data.capPerProject}</span></SelectTrigger>
          <SelectContent>{((data.capOptions as number[]).includes(data.capPerProject) ? (data.capOptions as number[]) : [...(data.capOptions as number[]), data.capPerProject].sort((a, b) => a - b)).map((count) => <SelectItem key={count} value={String(count)}>{count}</SelectItem>)}</SelectContent>
        </Select>
      </SettingsRow>
    </SettingsGroup>
  )
}
