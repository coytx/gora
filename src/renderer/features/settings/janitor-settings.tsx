import { toast } from "sonner"
import { trpc } from "../../lib/trpc"
import { useT } from "../../lib/i18n"
import { SettingsGroup, SettingsRow } from "./settings-layout"
import { Select, SelectContent, SelectItem, SelectTrigger } from "../../components/ui/select"
import { Switch } from "../../components/ui/switch"
import { Button } from "../../components/ui/button"

type Settings = {
  nightly: boolean; nightlyHour: number; taskResources: boolean; taskIdleHours: number; stoppedRemoveHours: number; localModelIdleMinutes: number
  worktrees: boolean; worktreeIdleDays: number; artifacts: boolean; artifactDays: number; dockerPrune: boolean; dockerKeepHours: number
  caches: boolean; cacheCapGb: number; zombies: boolean
}

/**
 * Settings → Агенты → «Уборка»: what Gora cleans up after agents by itself (containers and dev servers of ended or idle tasks,
 * the idle local model, old worktrees, task artifacts, build caches, agent caches, zombie processes), when, and a button
 * to run it now. The self-cleaning agent (Автоматизации) runs the same pass nightly.
 */
export function JanitorSettings() {
  const t = useT()
  const query = trpc.janitor.settings.useQuery(undefined, { staleTime: 5_000, retry: false })
  const status = trpc.janitor.status.useQuery(undefined, { staleTime: 5_000, retry: false })
  const save = trpc.janitor.setSettings.useMutation({
    onSuccess: () => { void query.refetch() },
    onError: () => toast.error(t("settingsAgents.janitor.saveFailed")),
  })
  const run = trpc.janitor.run.useMutation({
    onSuccess: (result) => { toast.success(result.line); void status.refetch() },
    onError: () => toast.error(t("settingsAgents.janitor.runFailed")),
  })
  if (!query.data) return null
  const s = query.data.settings as Settings
  const o = query.data.options as Record<string, readonly number[]>
  const disabled = save.isPending
  const set = (patch: Partial<Settings>) => save.mutate(patch)
  const unit = {
    hours: (n: number) => (n === 0 ? t("settingsAgents.janitor.onlyAtEnd") : t("settingsAgents.janitor.hours", { count: n })),
    minutes: (n: number) => (n === 0 ? t("settingsAgents.janitor.never") : t("settingsAgents.janitor.minutes", { count: n })),
    days: (n: number) => t("settingsAgents.janitor.days", { count: n }),
    gb: (n: number) => t("settingsAgents.janitor.gb", { count: n }),
    hour: (n: number) => `${String(n).padStart(2, "0")}:30`,
  }
  const pick = (key: keyof Settings, values: readonly number[], label: (n: number) => string, aria: string) => {
    const value = s[key] as number
    const list = values.includes(value) ? values : [...values, value].sort((a, b) => a - b)
    return (
      <Select value={String(value)} disabled={disabled} onValueChange={(next) => set({ [key]: Number(next) } as Partial<Settings>)}>
        <SelectTrigger aria-label={aria} className="w-auto px-2"><span className="text-meta">{label(value)}</span></SelectTrigger>
        <SelectContent>{list.map((n) => <SelectItem key={n} value={String(n)}>{label(n)}</SelectItem>)}</SelectContent>
      </Select>
    )
  }
  const toggle = (key: keyof Settings, aria: string) => <Switch aria-label={aria} checked={s[key] as boolean} disabled={disabled} onCheckedChange={(on) => set({ [key]: on } as Partial<Settings>)} />
  const hours = Array.from({ length: 24 }, (_, i) => i)
  const last = status.data?.last
  return (
    <SettingsGroup>
      <SettingsRow label={t("settingsAgents.janitor.nightly")} description={t("settingsAgents.janitor.nightlyHint")}>
        <div className="flex items-center gap-2">
          {s.nightly && pick("nightlyHour", hours, unit.hour, t("settingsAgents.janitor.nightlyHour"))}
          {toggle("nightly", t("settingsAgents.janitor.nightly"))}
        </div>
      </SettingsRow>
      <SettingsRow label={t("settingsAgents.janitor.taskResources")} description={t("settingsAgents.janitor.taskResourcesHint")}>
        {toggle("taskResources", t("settingsAgents.janitor.taskResources"))}
      </SettingsRow>
      {s.taskResources && (
        <>
          <SettingsRow label={t("settingsAgents.janitor.taskIdle")} description={t("settingsAgents.janitor.taskIdleHint")}>
            {pick("taskIdleHours", o.taskIdleHours!, unit.hours, t("settingsAgents.janitor.taskIdle"))}
          </SettingsRow>
          <SettingsRow label={t("settingsAgents.janitor.stoppedRemove")} description={t("settingsAgents.janitor.stoppedRemoveHint")}>
            {pick("stoppedRemoveHours", o.stoppedRemoveHours!, unit.hours, t("settingsAgents.janitor.stoppedRemove"))}
          </SettingsRow>
          <SettingsRow label={t("settingsAgents.janitor.localModel")} description={t("settingsAgents.janitor.localModelHint")}>
            {pick("localModelIdleMinutes", o.localModelIdleMinutes!, unit.minutes, t("settingsAgents.janitor.localModel"))}
          </SettingsRow>
        </>
      )}
      <SettingsRow label={t("settingsAgents.janitor.worktrees")} description={t("settingsAgents.janitor.worktreesHint")}>
        <div className="flex items-center gap-2">
          {s.worktrees && pick("worktreeIdleDays", o.worktreeIdleDays!, unit.days, t("settingsAgents.janitor.worktrees"))}
          {toggle("worktrees", t("settingsAgents.janitor.worktrees"))}
        </div>
      </SettingsRow>
      <SettingsRow label={t("settingsAgents.janitor.artifacts")} description={t("settingsAgents.janitor.artifactsHint")}>
        <div className="flex items-center gap-2">
          {s.artifacts && pick("artifactDays", o.artifactDays!, unit.days, t("settingsAgents.janitor.artifacts"))}
          {toggle("artifacts", t("settingsAgents.janitor.artifacts"))}
        </div>
      </SettingsRow>
      <SettingsRow label={t("settingsAgents.janitor.docker")} description={t("settingsAgents.janitor.dockerHint")}>
        {toggle("dockerPrune", t("settingsAgents.janitor.docker"))}
      </SettingsRow>
      <SettingsRow label={t("settingsAgents.janitor.caches")} description={t("settingsAgents.janitor.cachesHint")}>
        <div className="flex items-center gap-2">
          {s.caches && pick("cacheCapGb", o.cacheCapGb!, unit.gb, t("settingsAgents.janitor.caches"))}
          {toggle("caches", t("settingsAgents.janitor.caches"))}
        </div>
      </SettingsRow>
      <SettingsRow label={t("settingsAgents.janitor.zombies")} description={t("settingsAgents.janitor.zombiesHint")}>
        {toggle("zombies", t("settingsAgents.janitor.zombies"))}
      </SettingsRow>
      <SettingsRow label={t("settingsAgents.janitor.now")} description={last ? t("settingsAgents.janitor.last", { line: last.line }) : t("settingsAgents.janitor.nowHint")}>
        <div className="flex items-center gap-2">
          <Button size="sm" variant="ghost" disabled={run.isPending} onClick={() => run.mutate({ dryRun: true })}>{t("settingsAgents.janitor.preview")}</Button>
          <Button size="sm" disabled={run.isPending} onClick={() => run.mutate({ dryRun: false })}>{t("settingsAgents.janitor.runNow")}</Button>
        </div>
      </SettingsRow>
    </SettingsGroup>
  )
}
