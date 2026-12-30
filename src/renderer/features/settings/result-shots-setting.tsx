import { toast } from "sonner"
import { Switch } from "../../components/ui/switch"
import { useT } from "../../lib/i18n"
import { trpc } from "../../lib/trpc"
import { SettingsRow } from "./settings-layout"

/** Поведение агентов → pictures «Было / Стало» of finished work. */
export function ResultShotsSetting() {
  const t = useT()
  const shots = trpc.results.captureMode.useQuery(undefined, { staleTime: 5_000, retry: false })
  const save = trpc.results.setAutoShots.useMutation({
    onSuccess: () => { void shots.refetch() },
    onError: () => toast.error(t("settingsAgents.processes.saveFailed")),
  })
  if (!shots.data) return null
  return <SettingsRow label={t("settingsAgents.processes.autoShots")} description={t("settingsAgents.processes.autoShotsHint")}>
    <Switch aria-label={t("settingsAgents.processes.autoShots")} checked={shots.data.autoShots} disabled={save.isPending} onCheckedChange={(on) => save.mutate({ on })} />
  </SettingsRow>
}
