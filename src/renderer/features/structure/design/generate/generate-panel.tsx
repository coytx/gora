"use client"

/**
 * «Схема → Экраны → Сгенерировать»: a connected design plugin draws screens from a brief. The owner types what to draw, picks
 * the size and 1–4 directions, sees the results as pictures, opens one (a sandboxed page), picks it, and it lands on the canvas as
 * a board. A pick is the sample for the next screen. The core talks to "a connected design plugin"; which one is the plugin's name.
 */
import { useEffect, useMemo, useState } from "react"
import { toast } from "sonner"
import { ArrowRight, Check, ChevronDown, ChevronRight, Eye, Loader2, Monitor, Smartphone, Sparkles, Trash2, X, RefreshCw, AlertTriangle } from "../../../../icons/gora"
import type { ReactNode } from "react"
import { cn } from "../../../../lib/utils"
import { headerBtn, headerIcon } from "../../text-menu"
import { useT } from "../../../../lib/i18n"
import { trpc } from "../../../../lib/trpc"
import { Button } from "../../../../components/ui/button"
import { IconAction } from "../../../../components/ui/icon-action"
import { SegmentedControl } from "../../../../components/ui/segmented-control"
import { Switch } from "../../../../components/ui/switch"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../../../components/ui/select"
import { Dialog, DialogContent, DialogTitle } from "../../../../components/ui/dialog"
import { basedKey, basedOnOptions, defaultBasedOn, hasPending, parseBased, readPicks, type BasedOn, type GenRunLike } from "./generate-model"

type Device = "m390" | "web1200"
const picksKey = (projectId: string) => `gora.designGen.picks.${projectId}`
const REASONS = ["not_connected", "no_provider", "cap_reached"] as const
const reasonOf = (error: unknown): string => {
  const r = (error as { data?: { reason?: string } } | null)?.data?.reason ?? (error as { message?: string } | null)?.message
  return (REASONS as readonly string[]).includes(r ?? "") ? r! : "generic"
}

function Mark({ icon, name }: { icon: string | null; name: string }) {
  return icon ? <img src={icon} alt="" className="h-5 w-5 shrink-0 rounded-md object-contain" /> : <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-primary/15 text-meta font-semibold text-primary" aria-hidden="true">{name.slice(0, 1).toUpperCase()}</span>
}

/** One direction opened as a page: scripts off, no same-origin (the server already injected a CSP). */
export function PreviewFrame({ html, device }: { html: string; device: Device }) {
  return <iframe title="preview" sandbox="" srcDoc={html} className="h-[70vh] rounded-md border border-border bg-white" style={{ width: device === "m390" ? 390 : "100%", maxWidth: "100%" }} data-gen-frame />
}

function Preview({ projectId, genId, index, device, onClose, onPick, picking }: { projectId: string; genId: string; index: number; device: Device; onClose: () => void; onPick: () => void; picking: boolean }) {
  const t = useT()
  const html = trpc.design.genHtml.useQuery({ projectId, genId, index: index as 0 | 1 | 2 | 3 }, { staleTime: 60_000, retry: false })
  // The dock's own Escape handling can swallow the key before the dialog sees it: close on it here too.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") onClose() }
    window.addEventListener("keydown", onKey, true)
    return () => window.removeEventListener("keydown", onKey, true)
  }, [onClose])
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent className="max-w-[min(1240px,96vw)]" showCloseButton={false}>
        <div className="flex items-center justify-between gap-2">
          <DialogTitle className="text-body font-medium">{t("structure.designGen.preview", { n: index + 1 })} · {device === "m390" ? "390" : "1200"}</DialogTitle>
          <div className="flex items-center gap-1">
            <Button size="sm" className="gap-1.5" disabled={picking} onClick={() => { onPick(); onClose() }} data-gen-preview-pick><Check aria-hidden="true" className="h-3.5 w-3.5" />{t("structure.designGen.pick")}</Button>
            <IconAction label={t("structure.designGen.previewClose")} onClick={onClose}><X aria-hidden="true" className="h-4 w-4" /></IconAction>
          </div>
        </div>
        <div className="flex justify-center overflow-auto">
          {html.data ? <PreviewFrame html={html.data.html} device={device} /> : <Loader2 aria-hidden="true" className="my-10 h-5 w-5 animate-spin text-muted-foreground" />}
        </div>
      </DialogContent>
    </Dialog>
  )
}

function RunCard({ projectId, run, picks, screenName, onPicked, onNext, onChanged }: {
  projectId: string; run: GenRunLike; picks: Record<string, number>; screenName: string
  onPicked: (genId: string, index: number) => void; onNext: (b: BasedOn) => void; onChanged: () => void
}) {
  const t = useT()
  const [open, setOpen] = useState<number | null>(null)
  const status = trpc.design.genStatus.useQuery({ projectId, genId: run.genId }, {
    retry: false,
    refetchInterval: (query: { state: { data?: { state: string; directions: Array<{ state: string }> } } }) => {
      const d = query.state.data
      return !d || hasPending(d.state, d.directions) ? 3000 : false
    },
  })
  const pick = trpc.design.genPick.useMutation({
    onSuccess: (_r, vars) => { toast.success(t("structure.designGen.pickedToast")); onPicked(run.genId, vars.index); onChanged() },
    onError: (error) => toast.error(t("structure.designGen.pickFailed"), { description: error instanceof Error ? error.message : undefined }),
  })
  const discard = trpc.design.genDiscard.useMutation({ onSuccess: onChanged })
  const data = status.data
  const dirs = data?.directions ?? Array.from({ length: run.count }, (_v, index) => ({ index, state: "pending" as const, shotDataUrl: null }))
  const picked = picks[run.genId]
  return (
    <article className="flex flex-col gap-2 rounded-xl bg-foreground/[0.05] p-2.5" data-gen-run={run.genId} data-gen-state={data?.state ?? run.state}>
      <header className="flex items-start gap-2">
        <p className="line-clamp-2 min-w-0 flex-1 text-meta text-foreground">{run.brief}</p>
        {run.pickedBoardId ? <span className="shrink-0 rounded-full bg-primary/15 px-2 py-0.5 text-[11px] text-primary" data-gen-onboard>{t("structure.designGen.picked")}</span> : null}
        {!run.pickedBoardId && <IconAction size="sm" danger label={t("structure.designGen.discard")} disabled={discard.isPending} onClick={() => discard.mutate({ projectId, genId: run.genId })}><Trash2 aria-hidden="true" className="h-3.5 w-3.5" /></IconAction>}
      </header>
      {run.basedOn && <span className="w-fit rounded-full bg-foreground/[0.08] px-2 py-0.5 text-[11px] text-muted-foreground" data-gen-based-chip>{t("structure.designGen.basedChip", { id: run.basedOn.genId.slice(-4), n: run.basedOn.index + 1 })}</span>}
      {data?.state === "failed" && <p className="flex items-center gap-1.5 text-meta text-destructive" role="alert" data-gen-failed><AlertTriangle aria-hidden="true" className="h-3.5 w-3.5" />{data.error ?? t("structure.designGen.failed")}</p>}
      <div className={`grid gap-2 ${dirs.length === 1 ? (run.device === "m390" ? "mx-auto w-3/5 grid-cols-1" : "grid-cols-1") : "grid-cols-2"}`}>
        {dirs.map((d) => (
          <div key={d.index} className="group relative flex flex-col gap-1" data-gen-tile={d.index} data-gen-tile-state={d.state}>
            <div className={`relative flex items-center justify-center overflow-hidden rounded-lg bg-background ring-1 ${picked === d.index && run.pickedBoardId ? "ring-primary" : "ring-border"} ${run.device === "m390" ? "aspect-[9/19]" : "aspect-[3/2]"}`}>
              {d.shotDataUrl
                ? <button type="button" className="h-full w-full" onClick={() => setOpen(d.index)} aria-label={t("structure.designGen.openVariant")}><img src={d.shotDataUrl} alt={t("structure.designGen.variant", { n: d.index + 1 })} className="h-full w-full object-cover object-top" /><span className="absolute right-1 top-1 flex h-6 w-6 items-center justify-center rounded-md bg-background/90 text-foreground shadow-sm ring-1 ring-border"><Eye aria-hidden="true" className="h-3.5 w-3.5" /></span></button>
                : d.state === "failed"
                  ? <span className="flex flex-col items-center gap-1 px-1 text-center text-[11px] text-destructive"><AlertTriangle aria-hidden="true" className="h-4 w-4" />{t("structure.designGen.failed")}</span>
                  : <span className="flex flex-col items-center gap-1 text-[11px] text-muted-foreground"><Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />{t("structure.designGen.pending")}</span>}
            </div>
            {d.state === "ready" && (
              <div className="flex flex-col gap-1">
                <Button size="sm" variant={picked === d.index && run.pickedBoardId ? "outline" : "default"} className="h-7 w-full shrink-0 gap-1.5" disabled={pick.isPending} onClick={() => pick.mutate({ projectId, genId: run.genId, index: d.index as 0 | 1 | 2 | 3, ...(screenName.trim() ? { name: screenName.trim() } : {}) })} data-gen-pick>
                  {pick.isPending && pick.variables?.index === d.index ? <Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin" /> : <Check aria-hidden="true" className="h-3.5 w-3.5" />}
                  {t("structure.designGen.pick")}
                </Button>
                <button type="button" className="flex h-6 items-center justify-center gap-1 rounded-md text-meta text-muted-foreground hover:text-foreground" onClick={() => onNext({ genId: run.genId, index: d.index })} data-gen-next><ArrowRight aria-hidden="true" className="h-3 w-3" />{t("structure.designGen.basedOn")}</button>
              </div>
            )}
            {d.state === "failed" && <IconAction size="sm" label={t("structure.designGen.retry")} onClick={() => void status.refetch()}><RefreshCw aria-hidden="true" className="h-3.5 w-3.5" /></IconAction>}
          </div>
        ))}
      </div>
      {open !== null && <Preview projectId={projectId} genId={run.genId} index={open} device={run.device as Device} onClose={() => setOpen(null)} picking={pick.isPending} onPick={() => pick.mutate({ projectId, genId: run.genId, index: open as 0 | 1 | 2 | 3, ...(screenName.trim() ? { name: screenName.trim() } : {}) })} />}
    </article>
  )
}

export function GeneratePanel({ projectId, plugin, onClose }: { projectId: string; plugin: { pluginId: string; name: string; iconDataUrl: string | null; connected: boolean }; onClose: () => void }) {
  const t = useT()
  const utils = trpc.useUtils()
  const [brief, setBrief] = useState("")
  const [device, setDevice] = useState<Device>("m390")
  const [count, setCount] = useState<1 | 2 | 3 | 4>(2)
  const [screenName, setScreenName] = useState("")
  const [based, setBased] = useState<string | null>(null)
  const [picks, setPicks] = useState<Record<string, number>>(() => { try { return readPicks(localStorage.getItem(picksKey(projectId))) } catch { return {} } })
  const list = trpc.design.genList.useQuery({ projectId }, { retry: false, refetchInterval: 6000 })
  const settings = trpc.design.providerSettings.useQuery({ projectId }, { retry: false })
  const account = trpc.plugins.account.useQuery({ pluginId: plugin.pluginId }, { enabled: plugin.connected, staleTime: 60_000, retry: false })
  const setSettings = trpc.design.providerSetSettings.useMutation({ onSuccess: () => void utils.design.providerSettings.invalidate() })
  const runs = (list.data ?? []) as GenRunLike[]
  const options = useMemo(() => basedOnOptions(runs, picks), [runs, picks])
  // The sample defaults to the last pick until the owner chooses: a chain of screens follows one look.
  const effective = based ?? basedKey(defaultBasedOn(runs, picks))
  // The form folds into a one-line summary once there are results, so the results are what the owner sees.
  const [formOpen, setFormOpen] = useState<boolean | null>(null)
  const formShown = formOpen ?? runs.length === 0
  const [dailyCap, setDailyCap] = useState<number | null>(null)
  useEffect(() => { if (settings.data && dailyCap === null) setDailyCap(settings.data.dailyCap) }, [settings.data, dailyCap])
  const refresh = () => { void utils.design.genList.invalidate(); void utils.design.canvasRev.invalidate() }
  const start = trpc.design.genStart.useMutation({
    onSuccess: () => { setBrief(""); setScreenName(""); setFormOpen(false); refresh() },
    onError: (error) => toast.error(t(`structure.designGen.reason.${reasonOf(error)}` as "structure.designGen.reason.generic")),
  })
  const onPicked = (genId: string, index: number) => {
    const next = { ...picks, [genId]: index }
    setPicks(next)
    setBased(basedKey({ genId, index }))
    try { localStorage.setItem(picksKey(projectId), JSON.stringify(next)) } catch { /* private mode */ }
    void utils.design.canvasRev.invalidate()
  }
  const submit = () => {
    if (!brief.trim() || start.isPending || !plugin.connected) return
    start.mutate({ projectId, brief: brief.trim(), count, device, basedOn: parseBased(effective) })
  }
  const credits = account.data?.credits
  const lowBalance = typeof credits === "number" && credits < 0.6
  const used = settings.data?.usedToday ?? 0
  const cap = settings.data?.dailyCap ?? 0
  return (
    <aside className="relative z-30 flex h-full w-[340px] shrink-0 flex-col border-l border-border bg-background max-[760px]:absolute max-[760px]:inset-y-0 max-[760px]:right-0 max-[760px]:w-full" data-gen-panel aria-label={t("structure.designGen.open")}>
      <header className="flex items-center gap-2 border-b border-border px-3 py-2">
        <Mark icon={plugin.iconDataUrl} name={plugin.name} />
        <span className="min-w-0 flex-1 truncate text-body font-medium">{plugin.name}</span>
        {typeof credits === "number" && <span className="text-meta text-muted-foreground" data-gen-credits>{t("structure.designGen.credits", { count: credits.toFixed(2) })}</span>}
        <IconAction label={t("structure.designGen.close")} onClick={onClose}><X aria-hidden="true" className="h-4 w-4" /></IconAction>
      </header>
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
        {!plugin.connected && <p className="rounded-lg bg-foreground/[0.05] p-2.5 text-meta text-muted-foreground" data-gen-notconnected>{t("structure.designGen.notConnected", { name: plugin.name })}</p>}
        {formShown ? (
          <>
        <label className="flex flex-col gap-1">
          <span className="text-meta text-muted-foreground">{t("structure.designGen.brief")}</span>
          <textarea value={brief} onChange={(e) => setBrief(e.target.value)} rows={3} maxLength={4000} placeholder={t("structure.designGen.briefPlaceholder")} className="resize-none rounded-lg border border-border bg-background px-2.5 py-2 text-body outline-none focus-visible:ring-2 focus-visible:ring-ring/60" data-gen-brief />
        </label>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <SegmentedControl size="sm" aria-label={t("structure.designGen.device")} value={device} onChange={(v) => setDevice(v)} options={[{ value: "m390", label: t("structure.designGen.phone"), icon: <Smartphone aria-hidden="true" className="h-3.5 w-3.5" /> }, { value: "web1200", label: t("structure.designGen.web"), icon: <Monitor aria-hidden="true" className="h-3.5 w-3.5" /> }]} />
          <div className="flex items-center gap-2">
            <span className="text-meta text-muted-foreground">{t("structure.designGen.count")}</span>
            <SegmentedControl size="sm" aria-label={t("structure.designGen.count")} value={String(count) as "1" | "2" | "3" | "4"} onChange={(v) => setCount(Number(v) as 1 | 2 | 3 | 4)} options={(["1", "2", "3", "4"] as const).map((n) => ({ value: n, label: n }))} />
          </div>
        </div>
        <div className="flex flex-col gap-1">
          <span className="text-meta text-muted-foreground">{t("structure.designGen.basedOn")}</span>
          <Select value={effective || "none"} onValueChange={(v) => setBased(v === "none" ? "" : v)}>
            <SelectTrigger aria-label={t("structure.designGen.basedOn")} className="h-8 w-full px-2.5 text-body [&>span]:line-clamp-1 [&>span]:text-left" data-gen-based data-value={effective}><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="none">{t("structure.designGen.basedNone")}</SelectItem>
              {options.map((o) => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}
              {effective && !options.some((o) => o.value === effective) && <SelectItem value={effective}>{t("structure.designGen.basedLabel")} {effective.split(":")[0]!.slice(0, 6)} · {Number(effective.split(":")[1]) + 1}</SelectItem>}
            </SelectContent>
          </Select>
        </div>
        <label className="flex flex-col gap-1">
          <span className="text-meta text-muted-foreground">{t("structure.designGen.screen")}</span>
          <input value={screenName} onChange={(e) => setScreenName(e.target.value)} maxLength={120} className="h-8 rounded-lg border border-border bg-background px-2.5 text-body outline-none focus-visible:ring-2 focus-visible:ring-ring/60" data-gen-screen />
        </label>
        <div className="flex items-center gap-3">
        <Button size="sm" className="h-8 shrink-0 gap-2" disabled={!brief.trim() || start.isPending || !plugin.connected} onClick={submit} data-gen-start>
          {start.isPending ? <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" /> : <Sparkles aria-hidden="true" className="h-4 w-4" />}
          {start.isPending ? t("structure.designGen.starting") : t("structure.designGen.start")}
        </Button>
        <span className={`text-meta ${lowBalance ? "text-destructive" : "text-muted-foreground"}`} data-gen-cost>{lowBalance ? t("structure.designGen.lowBalance") : t("structure.designGen.costHint")}</span>
        </div>

          </>
        ) : (
          <button type="button" className="flex items-center gap-2 rounded-lg bg-foreground/[0.05] px-2.5 py-2 text-left text-meta" onClick={() => setFormOpen(true)} data-gen-summary aria-expanded={false}>
            <ChevronRight aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 flex-1 truncate text-foreground">{[...runs].sort((x, y) => y.createdAt - x.createdAt)[0]?.brief ?? t("structure.designGen.brief")}</span>
            <span className="shrink-0 text-muted-foreground">{device === "m390" ? "390" : "1200"} · ×{count}</span>
          </button>
        )}
        {formShown && runs.length > 0 && <button type="button" className="flex items-center gap-1 self-start text-meta text-muted-foreground hover:text-foreground" onClick={() => setFormOpen(false)}><ChevronDown aria-hidden="true" className="h-3.5 w-3.5" />{t("structure.designGen.collapse")}</button>}

        <h3 className="text-meta font-medium text-muted-foreground">{t("structure.designGen.runs")}</h3>
        {runs.length === 0 && !list.isLoading && <p className="text-meta text-muted-foreground" data-gen-noruns>{t("structure.designGen.noRuns")}</p>}
        {[...runs].sort((a, b) => b.createdAt - a.createdAt).map((run) => (
          <RunCard key={run.genId} projectId={projectId} run={run} picks={picks} screenName={screenName} onPicked={onPicked} onNext={(b) => setBased(basedKey(b))} onChanged={refresh} />
        ))}
        <section className="flex flex-col gap-2 rounded-xl bg-foreground/[0.05] p-2.5" aria-label={t("structure.designGen.agents")} data-gen-settings>
          <div className="flex items-center justify-between gap-2">
            <span className="text-meta text-foreground" title={t("structure.designGen.agentsHint")}>{t("structure.designGen.agents")}</span>
            <Switch aria-label={t("structure.designGen.agents")} checked={settings.data?.agentsMayGenerate ?? false} disabled={!settings.data || setSettings.isPending} onCheckedChange={(on) => settings.data && setSettings.mutate({ projectId, agentsMayGenerate: on, dailyCap: settings.data.dailyCap })} />
          </div>
          <div className="flex items-center gap-2 text-meta text-muted-foreground">
            <label className="flex items-center gap-1.5">{t("structure.designGen.dailyCap")}
              <input type="number" min={0} max={200} value={dailyCap ?? 0} onChange={(e) => setDailyCap(Math.max(0, Math.min(200, Math.floor(Number(e.target.value) || 0))))}
                onBlur={() => settings.data && dailyCap !== null && dailyCap !== settings.data.dailyCap && setSettings.mutate({ projectId, agentsMayGenerate: settings.data.agentsMayGenerate, dailyCap })}
                className="h-7 w-14 rounded-md border border-border bg-background px-1.5 text-body text-foreground" data-gen-cap />
            </label>
            <span className={`ml-auto ${used >= cap && cap > 0 ? "text-destructive" : ""}`} data-gen-used>{t("structure.designGen.usedToday", { used, cap })}</span>
          </div>
        </section>
      </div>
    </aside>
  )
}

/**
 * The entry on the «Экраны» surface and the panel, as two parts of one state: the entry is an icon among the tools of the canvas, the panel is a
 * column BESIDE them (it never covers the board that just landed). Not attached to the project yet the entry reads «Подключить {name}»
 * and attaches on click; attached it reads «Сгенерировать» and opens the panel.
 */
export function useDesignGenerate({ projectId, owner }: { projectId: string; owner: boolean }): { entry: ReactNode; panel: ReactNode } {
  const t = useT()
  const utils = trpc.useUtils()
  const providers = trpc.design.providerList.useQuery({ projectId }, { enabled: owner, retry: false, staleTime: 15_000 })
  const attach = trpc.design.providerAttach.useMutation({ onSuccess: () => { void utils.design.providerList.invalidate(); setOpen(true) } })
  const [open, setOpen] = useState(false)
  const list = (providers.data ?? []) as Array<{ pluginId: string; name: string; iconDataUrl: string | null; connected: boolean; attached: boolean }>
  if (!owner || list.length === 0) return { entry: null, panel: null }
  const current = list.find((p) => p.attached)
  const target = current ?? list[0]!
  const word = current ? t("structure.designGen.open") : t("structure.designGen.attach", { name: target.name })
  const entry = open ? null : (
    <button type="button" title={word} aria-label={word} className={cn(headerBtn, "w-7")} disabled={attach.isPending} onClick={() => (current ? setOpen(true) : attach.mutate({ projectId, pluginId: target.pluginId }))} {...(current ? { "data-gen-open": "" } : { "data-gen-attach": "" })}>
      {current ? <Sparkles {...headerIcon} /> : <Mark icon={target.iconDataUrl} name={target.name} />}
    </button>
  )
  return { entry, panel: open && current ? <GeneratePanel projectId={projectId} plugin={current} onClose={() => setOpen(false)} /> : null }
}

/** The entry and the panel together, for a host that has no column of its own for the panel. */
export function DesignGenerate(props: { projectId: string; owner: boolean }) {
  const { entry, panel } = useDesignGenerate(props)
  return <>{entry}{panel}</>
}
