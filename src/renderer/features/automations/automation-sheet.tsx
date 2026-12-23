"use client"

/**
 * The sheet of one automation, docked to the right edge: «Новая автоматизация» (empty or prefilled from a template) and
 * the detail of an existing one. The same editable fields in both; an existing automation also shows «Запустить сейчас»,
 * its webhook address and the history of its runs, each leading to the chat with the result.
 */
import * as DialogPrimitive from "@radix-ui/react-dialog"
import { useEffect, useId, useState, type ReactNode } from "react"
import { useAtom, useSetAtom } from "jotai"
import { toast } from "sonner"
import { Button } from "../../components/ui/button"
import { confirmDialog } from "../../components/ui/confirm-dialog"
import { TimePicker } from "../../components/ui/date-picker"
import { Input } from "../../components/ui/input"
import { NumberInput } from "../../components/ui/number-input"
import { SearchableSelect } from "../../components/ui/search-combobox"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../components/ui/select"
import { Switch } from "../../components/ui/switch"
import { Textarea } from "../../components/ui/textarea"
import { Copy, Play, Trash2, X } from "../../icons/gora"
import { formatDate, useIntlLocale, useT } from "../../lib/i18n"
import { trpc } from "../../lib/trpc"
import { cn } from "../../lib/utils"
import { HOUR_STEPS, SCHEDULE_KINDS, WEEK_ORDER, type ScheduleKind } from "../../../shared/automations/schedule"
import { AUTOMATION_DAILY_RUNS, AUTOMATION_DAILY_RUNS_MAX, AUTOMATION_NAME_MAX, AUTOMATION_PROMPT_MAX, PROJECT_TRIGGERS, type AutomationRunView } from "../../../shared/automations/types"
import { dashboardSectionAtom, desktopViewAtom, rootViewAtom } from "../agents/atoms"
import { useOpenChat } from "../sidebar/use-open-chat"
import { durationLine, formFromAutomation, formProblem, formToInput, needsProtectedConfirm, previewLine, type AutomationForm, type EventKind } from "./automations-model"
import { automationSheetAtom } from "./automations-state"

const DEFAULT_ENGINE = "__settings"
const EVENTS: readonly EventKind[] = ["commit", "preview_error", "file", "webhook"]
const WEEKDAY_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const
const control = "h-8 rounded-[12px] border-0 bg-fill-1 px-3 text-caption shadow-none"
const RUN_DOT: Record<AutomationRunView["status"], string> = { running: "bg-wait", done: "bg-positive", failed: "bg-negative", cancelled: "bg-foreground/25" }

function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: (id: string) => ReactNode }) {
  const id = useId()
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-meta font-medium text-ink-secondary">{label}</label>
      {children(id)}
      {hint && <p className="text-meta text-muted-foreground">{hint}</p>}
    </div>
  )
}

function Pills<T extends string>({ value, options, onChange, label }: { value: T; options: ReadonlyArray<{ value: T; label: string }>; onChange: (value: T) => void; label: string }) {
  return (
    <div role="radiogroup" aria-label={label} className="flex w-fit rounded-[12px] bg-fill-1 p-[3px]">
      {options.map((option) => (
        <button key={option.value} type="button" role="radio" aria-checked={value === option.value} onClick={() => onChange(option.value)}
          className={cn("h-[26px] rounded-[9px] px-3 text-caption transition-colors", value === option.value ? "bg-fill-3 text-foreground" : "text-ink-secondary hover:text-foreground")}>
          {option.label}
        </button>
      ))}
    </div>
  )
}

export function AutomationSheet() {
  const [sheet, setSheet] = useAtom(automationSheetAtom)
  return (
    <DialogPrimitive.Root open={sheet !== null} onOpenChange={(open) => { if (!open) setSheet(null) }}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/40 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0" />
        <DialogPrimitive.Content
          aria-describedby={undefined}
          data-automation-sheet=""
          className="fixed inset-y-2 right-2 z-50 flex w-[480px] max-w-[calc(100vw-16px)] flex-col overflow-hidden rounded-[24px] bg-panel text-foreground outline-none duration-200 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:slide-out-to-right data-[state=open]:slide-in-from-right"
        >
          {sheet && <SheetBody key={sheet.form.id ?? `new:${sheet.form.templateId ?? ""}`} initial={sheet.form} />}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}

function SheetBody({ initial }: { initial: AutomationForm }) {
  const t = useT()
  const locale = useIntlLocale()
  const setSheet = useSetAtom(automationSheetAtom)
  const [form, setForm] = useState(initial)
  const [shownProblem, setShownProblem] = useState(false)
  const [address, setAddress] = useState<string | null>(null)
  const patch = (next: Partial<AutomationForm>) => setForm((current) => ({ ...current, ...next }))
  const utils = trpc.useUtils()
  const id = form.id
  const saved = trpc.automations.get.useQuery({ id: id ?? "" }, { enabled: id !== null, refetchInterval: 10_000 })
  const runs = trpc.automations.runs.useQuery({ id: id ?? "", limit: 30 }, { enabled: id !== null, refetchInterval: 10_000 })
  const projects = trpc.projects.list.useQuery()
  const catalog = trpc.models.catalog.useQuery(undefined, { staleTime: 60_000 })
  const refresh = () => { void utils.automations.invalidate() }
  const fail = (error: { message: string }) => toast.error(t("automations.toast.failed"), { description: error.message })
  const create = trpc.automations.create.useMutation()
  const update = trpc.automations.update.useMutation()
  const remove = trpc.automations.delete.useMutation({ onSuccess: () => { refresh(); toast.success(t("automations.toast.deleted")); setSheet(null) }, onError: fail })
  const runNow = trpc.automations.runNow.useMutation({
    onSuccess: ({ result }) => {
      refresh()
      if (result === "started") toast.success(t("automations.toast.started"))
      else if (result === "busy") toast.info(t("automations.toast.busy"))
      else toast.error(t("automations.toast.notStarted"))
    },
    onError: fail,
  })
  const rotate = trpc.automations.rotateWebhook.useMutation({ onSuccess: ({ path }) => { setAddress(path); refresh() }, onError: fail })
  const revoke = trpc.automations.revokeWebhook.useMutation({ onSuccess: () => { setAddress(null); refresh() }, onError: fail })
  const openChat = useOpenChat()
  const setDesktop = useSetAtom(desktopViewAtom)
  const setRoot = useSetAtom(rootViewAtom)
  const setSection = useSetAtom(dashboardSectionAtom)

  const problem = formProblem(form)
  const preview = previewLine(form, Date.now(), t, locale)
  const inProject = form.target === "project"
  const needsProject = form.mode === "event" && PROJECT_TRIGGERS.has(form.event) && !inProject
  const busy = create.isPending || update.isPending
  const providers = (catalog.data?.providers ?? []).filter((p) => p.available && p.kind !== "local" && p.purposes.includes("tasks"))
  const provider = providers.find((p) => p.id === form.provider) ?? null

  const save = async () => {
    if (problem) { setShownProblem(true); return }
    const previous = saved.data ?? null
    let confirmed = false
    const askProtected = () => confirmDialog({ title: t("automations.confirm.protected.title"), description: t("automations.confirm.protected.description"), confirmText: t("automations.confirm.protected.confirm") })
    if (needsProtectedConfirm(form, previous)) {
      if (!(await askProtected())) return
      confirmed = true
    }
    const send = (confirmProtected: boolean) => id ? update.mutateAsync({ id, ...formToInput(form, confirmProtected) }) : create.mutateAsync(formToInput(form, confirmProtected))
    try {
      let view
      try { view = await send(confirmed) } catch (error) {
        // The server keeps its own list of protected projects: its refusal asks the same question.
        if ((error as { data?: { code?: string } }).data?.code !== "FORBIDDEN" || confirmed || !(await askProtected())) throw error
        view = await send(true)
      }
      refresh()
      toast.success(t(id ? "automations.toast.saved" : "automations.toast.created"))
      // A new webhook automation stays open: its address is created next.
      if (!id && view.trigger.kind === "webhook") setSheet({ form: formFromAutomation(view) })
      else setSheet(null)
    } catch (error) {
      fail(error as { message: string })
    }
  }

  const confirmDelete = async () => {
    if (!id) return
    if (await confirmDialog({ title: t("automations.confirm.delete.title", { name: form.name }), description: t("automations.confirm.delete.description"), confirmText: t("automations.confirm.delete.confirm"), destructive: true })) remove.mutate({ id })
  }
  const newAddress = async () => {
    if (!id) return
    if (saved.data?.webhook?.set && !(await confirmDialog({ title: t("automations.webhook.replaceConfirm.title"), description: t("automations.webhook.replaceConfirm.description"), confirmText: t("automations.webhook.replaceConfirm.confirm") }))) return
    rotate.mutate({ id })
  }
  const dropAddress = async () => {
    if (!id) return
    if (await confirmDialog({ title: t("automations.webhook.revokeConfirm.title"), description: t("automations.webhook.revokeConfirm.description"), confirmText: t("automations.webhook.revokeConfirm.confirm"), destructive: true })) revoke.mutate({ id })
  }
  const openRun = (run: AutomationRunView) => {
    if (!run.chatId) return
    setSheet(null)
    if (run.projectId) void openChat(run.chatId)
    else { setDesktop(null); setRoot("dashboard"); setSection("chat") }
  }

  // The time zone line only matters for a schedule.
  useEffect(() => { if (shownProblem && !problem) setShownProblem(false) }, [problem, shownProblem])

  const webhookSaved = saved.data?.trigger.kind === "webhook"

  return (
    <>
      <header className="flex h-[52px] flex-none items-center gap-2 pl-5 pr-3">
        <DialogPrimitive.Title className="min-w-0 flex-1 truncate text-body font-medium">{id ? form.name || t("automations.form.editTitle") : t("automations.form.newTitle")}</DialogPrimitive.Title>
        {id && (
          <Button variant="ghost" className="h-7 gap-1.5 rounded-full border-0 bg-fill-2 px-3 text-caption font-medium text-foreground hover:bg-fill-3" disabled={runNow.isPending || saved.data?.running} onClick={() => runNow.mutate({ id })}>
            <Play className="size-3.5" />{saved.data?.running ? t("automations.status.running") : t("automations.actions.runNow")}
          </Button>
        )}
        <DialogPrimitive.Close className="flex size-8 shrink-0 items-center justify-center rounded-[12px] text-muted-foreground transition-colors hover:bg-fill-1 hover:text-foreground" aria-label={t("automations.actions.close")}><X className="size-4" /></DialogPrimitive.Close>
      </header>

      <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-5 pb-6 pt-1">
        {saved.data?.pausedReason && (
          <div className="flex flex-col gap-1 rounded-[14px] bg-fill-1 px-3 py-2.5" role="status" data-automation-capped="">
            <p className="flex items-center gap-2 text-caption font-medium text-foreground"><span className="size-[6px] shrink-0 rounded-full bg-wait" aria-hidden="true" />{t("automations.list.capped", { count: saved.data.pausedReason.count })}</p>
            <p className="text-meta text-muted-foreground">{t("automations.form.cappedNote")}</p>
          </div>
        )}
        <Field label={t("automations.form.name")}>
          {(fid) => <Input id={fid} className={control} value={form.name} maxLength={AUTOMATION_NAME_MAX} placeholder={t("automations.form.namePlaceholder")} onChange={(event) => patch({ name: event.target.value })} />}
        </Field>
        <Field label={t("automations.form.prompt")}>
          {(fid) => <Textarea id={fid} className="min-h-[120px] resize-y rounded-[12px] border-0 bg-fill-1 px-3 py-2 text-caption shadow-none" value={form.prompt} maxLength={AUTOMATION_PROMPT_MAX} placeholder={t("automations.form.promptPlaceholder")} onChange={(event) => patch({ prompt: event.target.value })} />}
        </Field>

        <Field label={t("automations.form.where")}>
          {() => (
            <div className="flex flex-col gap-2">
              <Pills label={t("automations.form.where")} value={form.target} onChange={(target) => patch({ target })} options={[{ value: "hub", label: t("automations.target.hub") }, { value: "project", label: t("automations.target.project") }]} />
              {inProject && (
                <>
                  <SearchableSelect
                    aria-label={t("automations.form.project")}
                    className={control}
                    size="sm"
                    value={form.projectId}
                    onChange={(projectId) => patch({ projectId })}
                    options={(projects.data ?? []).map((project) => ({ value: project.id, label: project.name }))}
                    placeholder={t("automations.form.pickProject")}
                    emptyMessage={t("automations.form.noProjects")}
                  />
                  <Pills label={t("automations.form.chatMode")} value={form.chat} onChange={(chat) => patch({ chat })} options={[{ value: "new", label: t("automations.form.chatNew") }, { value: "single", label: t("automations.form.chatSingle") }]} />
                </>
              )}
            </div>
          )}
        </Field>

        <Field label={t("automations.form.whenLabel")} hint={form.mode === "schedule" ? t("automations.form.timeZone", { zone: form.timeZone }) : undefined}>
          {() => (
            <div className="flex flex-col gap-2">
              <Pills label={t("automations.form.whenLabel")} value={form.mode} onChange={(mode) => patch({ mode })} options={[{ value: "schedule", label: t("automations.form.bySchedule") }, { value: "event", label: t("automations.form.byEvent") }]} />
              {form.mode === "schedule" ? (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    <Select value={form.scheduleKind} onValueChange={(kind) => patch({ scheduleKind: kind as ScheduleKind })}>
                      <SelectTrigger className={cn(control, "w-[220px]")} aria-label={t("automations.form.scheduleKind")}><SelectValue /></SelectTrigger>
                      <SelectContent>{SCHEDULE_KINDS.map((kind) => <SelectItem key={kind} value={kind}>{t(`automations.form.kinds.${kind}`)}</SelectItem>)}</SelectContent>
                    </Select>
                    {form.scheduleKind === "hours" && (
                      // Only steps that divide the day: the gap is the same across midnight
                      <Select value={String(form.everyHours)} onValueChange={(value) => patch({ everyHours: Number(value) })}>
                        <SelectTrigger className={cn(control, "w-[120px]")} aria-label={t("automations.form.everyHours")}><SelectValue /></SelectTrigger>
                        <SelectContent>{HOUR_STEPS.map((step) => <SelectItem key={step} value={String(step)}>{t("automations.form.hoursOption", { count: step })}</SelectItem>)}</SelectContent>
                      </Select>
                    )}
                    {form.scheduleKind === "monthly" && (
                      <NumberInput aria-label={t("automations.form.dayOfMonth")} size="sm" className="w-[104px]" min={1} max={31} step={1} value={form.dayOfMonth} onChange={(value) => patch({ dayOfMonth: value ?? 1 })} />
                    )}
                    {form.scheduleKind !== "cron" && (
                      <TimePicker size="sm" step={1} value={form.time} onChange={(time) => patch({ time: time ?? "" })} placeholder={t(form.scheduleKind === "hours" ? "automations.form.startFrom" : "automations.form.time")} />
                    )}
                  </div>
                  {form.scheduleKind === "weekly" && (
                    <div role="group" aria-label={t("automations.form.days")} className="flex gap-1">
                      {WEEK_ORDER.map((day) => {
                        const on = form.days.includes(day)
                        return (
                          <button key={day} type="button" aria-pressed={on} onClick={() => patch({ days: on ? form.days.filter((d) => d !== day) : [...form.days, day] })}
                            className={cn("h-7 min-w-[36px] rounded-full px-2 text-caption transition-colors", on ? "bg-fill-3 text-foreground" : "bg-fill-1 text-ink-secondary hover:text-foreground")}>
                            {t(`automations.weekdayShort.${WEEKDAY_KEYS[day]}`)}
                          </button>
                        )
                      })}
                    </div>
                  )}
                  {form.scheduleKind === "cron" && (
                    <>
                      <Input aria-label={t("automations.form.cron")} className={cn(control, "font-mono")} value={form.cron} onChange={(event) => patch({ cron: event.target.value })} />
                      <p className="text-meta text-muted-foreground">{t("automations.form.cronHint")}</p>
                    </>
                  )}
                </>
              ) : (
                <>
                  <Select value={form.event} onValueChange={(event) => patch({ event: event as EventKind })}>
                    <SelectTrigger className={control} aria-label={t("automations.form.eventKind")}><SelectValue /></SelectTrigger>
                    <SelectContent>{EVENTS.map((event) => <SelectItem key={event} value={event}>{t(`automations.form.events.${event}`)}</SelectItem>)}</SelectContent>
                  </Select>
                  {needsProject && <p className="text-meta text-wait">{t("automations.form.needsProject")}</p>}
                  {form.event === "commit" && <Input aria-label={t("automations.form.branch")} className={control} value={form.branch} placeholder={t("automations.form.branchPlaceholder")} onChange={(event) => patch({ branch: event.target.value })} />}
                  {form.event === "file" && (
                    <>
                      <Input aria-label={t("automations.form.folder")} className={control} value={form.folder} placeholder={t("automations.form.folder")} onChange={(event) => patch({ folder: event.target.value })} />
                      <p className="text-meta text-muted-foreground">{t(inProject ? "automations.form.folderProjectHint" : "automations.form.folderHubHint")}</p>
                    </>
                  )}
                  {form.event === "webhook" && (
                    <div className="flex flex-col gap-2 rounded-[14px] bg-fill-1 p-3" data-automation-webhook="">
                      <p className="text-meta text-ink-secondary">
                        {!id || !webhookSaved ? t("automations.webhook.saveFirst") : address ? t("automations.webhook.once") : saved.data?.webhook?.set ? t("automations.webhook.exists", { hint: saved.data.webhook.hint ?? "" }) : t("automations.webhook.none")}
                      </p>
                      {address && (
                        <div className="flex items-start gap-2 rounded-[10px] bg-fill-2 p-2">
                          <code className="min-w-0 flex-1 select-all break-all font-mono text-meta">{address}</code>
                          <button type="button" className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:text-foreground" aria-label={t("automations.actions.copy")} onClick={() => { void navigator.clipboard.writeText(address).then(() => toast.success(t("automations.webhook.copied"))) }}><Copy className="size-3.5" /></button>
                        </div>
                      )}
                      {id && webhookSaved && (
                        <div className="flex gap-2">
                          <Button variant="ghost" className="h-7 rounded-full border-0 bg-fill-2 px-3 text-caption font-medium hover:bg-fill-3" disabled={rotate.isPending} onClick={() => void newAddress()}>{t(saved.data?.webhook?.set ? "automations.webhook.replace" : "automations.webhook.create")}</Button>
                          {saved.data?.webhook?.set && <Button variant="ghost" className="h-7 rounded-full px-3 text-caption font-normal text-muted-foreground hover:bg-fill-1 hover:text-foreground" disabled={revoke.isPending} onClick={() => void dropAddress()}>{t("automations.webhook.revoke")}</Button>}
                        </div>
                      )}
                    </div>
                  )}
                </>
              )}
              {preview && <p className="rounded-[12px] bg-fill-1 px-3 py-2 text-caption tabular-nums text-foreground" data-automation-preview="">{preview}</p>}
            </div>
          )}
        </Field>

        <Field label={t("automations.form.model")} hint={inProject ? t(form.provider ? "automations.form.modelPinned" : "automations.form.modelFallback") : t("automations.form.modelHubNote")}>
          {() => inProject ? (
            <div className="flex flex-wrap gap-2">
              <Select value={form.provider ?? DEFAULT_ENGINE} onValueChange={(value) => patch({ provider: value === DEFAULT_ENGINE ? null : value, model: null, effort: null })}>
                <SelectTrigger className={cn(control, "w-[200px]")} aria-label={t("automations.form.model")}><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value={DEFAULT_ENGINE}>{t("automations.form.modelDefault")}</SelectItem>
                  {providers.map((p) => <SelectItem key={p.id} value={p.id}>{p.label}</SelectItem>)}
                  {form.provider && !provider && <SelectItem value={form.provider}>{form.provider}</SelectItem>}
                </SelectContent>
              </Select>
              {provider && provider.models.length > 0 && (
                <Select value={form.model ?? DEFAULT_ENGINE} onValueChange={(value) => patch({ model: value === DEFAULT_ENGINE ? null : value, effort: null })}>
                  <SelectTrigger className={cn(control, "min-w-[180px] flex-1")} aria-label={t("automations.form.modelPick")}><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value={DEFAULT_ENGINE}>{t("automations.form.modelPick")}</SelectItem>
                    {provider.models.map((model) => <SelectItem key={model.id} value={model.id}>{model.name}</SelectItem>)}
                    {form.model && !provider.models.some((model) => model.id === form.model) && <SelectItem value={form.model}>{form.model}</SelectItem>}
                  </SelectContent>
                </Select>
              )}
            </div>
          ) : <p className={cn(control, "flex items-center text-muted-foreground")}>{t("automations.form.modelDefault")}</p>}
        </Field>

        <Field label={t("automations.form.delivery")} hint={t("automations.form.deliveryNote")}>
          {() => (
            <div className="flex flex-col rounded-[14px] bg-fill-1 px-3">
              {([["desktop", "automations.form.desktop"], ["mobile", "automations.form.mobile"], ["active", "automations.form.active"]] as const).map(([key, label]) => (
                <label key={key} className="flex h-10 items-center gap-3 text-caption">
                  <span className="min-w-0 flex-1">{t(label)}</span>
                  <Switch checked={form[key]} onCheckedChange={(on) => patch({ [key]: on })} />
                </label>
              ))}
            </div>
          )}
        </Field>

        <Field label={t("automations.form.dailyCap")} hint={t("automations.form.dailyCapHint")}>
          {(fid) => <NumberInput id={fid} size="sm" className="w-[120px]" min={1} max={AUTOMATION_DAILY_RUNS_MAX} step={1} value={form.maxRunsPerDay} onChange={(value) => patch({ maxRunsPerDay: value ?? AUTOMATION_DAILY_RUNS })} />}
        </Field>

        {id && (
          <section aria-label={t("automations.history.title")} data-automation-history="">
            <h3 className="mb-1.5 text-meta font-medium text-ink-secondary">{t("automations.history.title")}</h3>
            {(runs.data ?? []).length === 0 ? (
              <p className="text-caption text-muted-foreground">{t("automations.history.empty")}</p>
            ) : (
              <ul className="flex flex-col gap-1">
                {(runs.data ?? []).map((run) => (
                  <li key={run.id}>
                    <button type="button" disabled={!run.chatId} onClick={() => openRun(run)} title={run.chatId ? t("automations.actions.openChat") : undefined}
                      className="flex w-full flex-col gap-0.5 rounded-[12px] px-2.5 py-2 text-left transition-colors enabled:hover:bg-fill-1">
                      <span className="flex items-center gap-2 text-meta tabular-nums text-muted-foreground">
                        <span className={cn("size-[6px] shrink-0 rounded-full", RUN_DOT[run.status])} aria-hidden="true" />
                        <span className="text-foreground">{t(`automations.history.status.${run.status}`)}</span>
                        <span>{formatDate(run.startedAt, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}</span>
                        <span>{t(`automations.history.reason.${run.reason}`)}</span>
                        <span className="ml-auto">{durationLine(run.durationMs, t)}</span>
                      </span>
                      <span className={cn("line-clamp-2 text-caption", run.status === "failed" ? "text-negative" : "text-ink-secondary")}>{run.result ?? t("automations.history.noResult")}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}
      </div>

      <footer className="flex flex-none items-center gap-2 px-5 pb-4 pt-3">
        {id && (
          <Button variant="ghost" className="h-7 gap-1.5 rounded-full px-3 text-caption font-normal text-muted-foreground hover:bg-fill-1 hover:text-negative" disabled={remove.isPending} onClick={() => void confirmDelete()}>
            <Trash2 className="size-3.5" />{t("automations.actions.delete")}
          </Button>
        )}
        <span className="min-w-0 flex-1 truncate text-right text-meta text-negative" role="alert">{shownProblem && problem ? t(`automations.problems.${problem}`) : ""}</span>
        <Button variant="ghost" className="h-7 rounded-full border-0 bg-fill-2 px-3 text-caption font-medium text-foreground hover:bg-fill-3" onClick={() => setSheet(null)}>{t("automations.actions.cancel")}</Button>
        <Button className="h-7 rounded-full px-3.5 text-caption font-medium" disabled={busy} onClick={() => void save()}>{t(id ? "automations.actions.save" : "automations.actions.create")}</Button>
      </footer>
    </>
  )
}
