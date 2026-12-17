"use client"

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { ArrowLeft, Check, ChevronDown, ChevronRight, FigmaImport, Laptop, Link2, Loader2, Monitor, Smartphone } from "../../icons/gora"
import { Checkbox } from "../../components/ui/checkbox"
import { Popover, PopoverContent, PopoverTrigger } from "../../components/ui/popover"
import { currentIntlLocale, useT } from "../../lib/i18n"
import { trpc } from "../../lib/trpc"
import type { FigmaReceived, FigmaReceiverStarted } from "../../../shared/figma-import"
import { FigmaReportDialog } from "./figma-report-dialog"
import { uploadToInbox } from "./figma-inbox-upload"
import { Tip } from "./structure-tip"

type Phase =
  | { name: "idle" }
  | { name: "waiting"; started: FigmaReceiverStarted }
  | { name: "saving"; received: FigmaReceived; percent: number }
  | { name: "done"; frames: number; images: number; stamp: string }
  | { name: "failed"; message: string }
  /** The file arrived but the server refused it: kept here so «Повторить» does not need a new export from Figma. */
  | { name: "saveFailed"; received: FigmaReceived }

type Source = { kind: "inbox"; stamp: string } | { kind: "link"; url: string }
type View = { name: "home" } | { name: "pick"; source: Source } | { name: "run"; jobId: string } | { name: "result"; jobId: string }

const clock = (ms: number) => { const s = Math.max(0, Math.ceil(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}` }
const mb = (bytes: number) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`)

const small = "text-meta text-muted-foreground"
const button = "flex h-7 items-center justify-center rounded-md bg-foreground/[0.08] px-3 text-meta text-foreground hover:bg-foreground/[0.12]"
const primary = "flex h-7 items-center justify-center gap-1.5 rounded-md bg-primary px-3 text-meta font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50 dark:bg-[#5b7dff] dark:text-[#0b1230] dark:hover:bg-[#5b7dff]/90"

/**
 * «Импорт из Figma»: a small icon in the header of the interface layer. Home lists what the plugin sent and takes a link; a picker chooses
 * pages and frames (with the device each would get); the import runs as a job on the server with a progress bar; the result says what came,
 * what was kept of Gora's own layer, and opens the fidelity report. The plugin's one-time receiver lives in a fold on home.
 */
export function FigmaImportPopover({ projectId, anchored }: { projectId: string; /** No button of its own: opened from outside (a menu row), the panel hangs from where this is rendered. */ anchored?: { open: boolean; onOpenChange: (open: boolean) => void } }) {
  const t = useT()
  const [ownOpen, setOwnOpen] = useState(false)
  const open = anchored ? anchored.open : ownOpen
  const setOpen = anchored ? anchored.onOpenChange : setOwnOpen
  const [view, setView] = useState<View>({ name: "home" })
  const [reportOpen, setReportOpen] = useState(false)
  const inbox = trpc.designFigma.inboxList.useQuery({ projectId }, { enabled: open && view.name === "home", refetchInterval: open && view.name === "home" ? 4000 : false })
  const [received, setReceived] = useState(0)

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        {anchored ? <PopoverTrigger asChild><span className="pointer-events-none absolute right-0 top-full h-0 w-0" aria-hidden="true" /></PopoverTrigger> : (
        <Tip label={t("structure.figmaImport.label")}>
          <PopoverTrigger asChild>
            <button type="button" className="relative flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground data-[state=open]:bg-foreground/[0.06] data-[state=open]:text-foreground" aria-label={t("structure.figmaImport.label")} data-testid="figma-import">
              <FigmaImport className="h-3.5 w-3.5" />
              {received > 0 && view.name === "home" ? <span className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-primary dark:bg-[#5b7dff]" data-testid="figma-import-dot" /> : null}
            </button>
          </PopoverTrigger>
        </Tip>
        )}
        <PopoverContent align="end" side="bottom" className="flex max-h-[min(640px,calc(100vh-80px))] w-[360px] max-w-[calc(100vw-24px)] flex-col gap-3 overflow-y-auto p-3" data-testid="figma-import-panel">
          {view.name === "home" ? (
            <Home projectId={projectId} entries={inbox.data ?? []} loading={inbox.isLoading} onOpen={(source) => setView({ name: "pick", source })} onReceived={() => { setReceived((n) => n + 1); void inbox.refetch() }} />
          ) : view.name === "pick" ? (
            <Pick projectId={projectId} source={view.source} onBack={() => setView({ name: "home" })} onStarted={(jobId) => setView({ name: "run", jobId })} />
          ) : (
            <Run projectId={projectId} jobId={view.jobId} onFinished={() => setView({ name: "result", jobId: view.jobId })} result={view.name === "result"} onAgain={() => setView({ name: "home" })} onReport={() => setReportOpen(true)} />
          )}
        </PopoverContent>
      </Popover>
      {reportOpen ? <FigmaReportDialog projectId={projectId} open onOpenChange={setReportOpen} /> : null}
    </>
  )
}

// ---- home ----
function Home({ projectId, entries, loading, onOpen, onReceived }: { projectId: string; entries: Array<{ stamp: string; name: string; bytes: number; at: string }>; loading: boolean; onOpen: (s: Source) => void; onReceived: () => void }) {
  const t = useT()
  const token = trpc.designFigma.tokenStatus.useQuery(undefined, { retry: false })
  const [url, setUrl] = useState("")
  const valid = /^https:\/\/(www\.)?figma\.com\/(file|design|proto|board)\/[A-Za-z0-9]{10,40}/.test(url.trim())
  const fmt = useMemo(() => new Intl.DateTimeFormat(currentIntlLocale(), { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }), [])
  return (
    <>
      <h3 className="px-0.5 text-meta font-medium text-foreground">{t("structure.figmaImport.flow.title")}</h3>
      <section className="flex flex-col gap-1.5" data-testid="figma-inbox">
        <span className={small}>{t("structure.figmaImport.flow.received")}</span>
        {entries.length === 0 ? (
          <p className="px-0.5 text-meta text-muted-foreground" data-testid="figma-inbox-empty">{loading ? "…" : t("structure.figmaImport.flow.receivedEmpty")}</p>
        ) : (
          <ul className="flex flex-col">
            {entries.slice(0, 5).map((e) => (
              <li key={e.stamp}>
                <button type="button" className="flex h-8 w-full items-center gap-2 rounded-md px-1.5 text-left hover:bg-foreground/[0.06]" onClick={() => onOpen({ kind: "inbox", stamp: e.stamp })} data-testid="figma-inbox-row">
                  <span className="min-w-0 flex-1 truncate text-meta text-foreground">{e.name}</span>
                  <span className="flex-shrink-0 text-meta text-muted-foreground">{fmt.format(new Date(e.at))} · {mb(e.bytes)}</span>
                  <ChevronRight className="h-3 w-3 flex-shrink-0 text-muted-foreground" />
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
      <section className="flex flex-col gap-1.5">
        <span className={small}>{t("structure.figmaImport.flow.link")}</span>
        <div className="flex items-center gap-1.5">
          <div className="relative min-w-0 flex-1">
            <Link2 className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-muted-foreground" />
            <input
              value={url} onChange={(e) => setUrl(e.target.value)} placeholder={t("structure.figmaImport.flow.linkPlaceholder")} spellCheck={false}
              onKeyDown={(e) => { if (e.key === "Enter" && valid && token.data?.configured) onOpen({ kind: "link", url: url.trim() }) }}
              className="h-7 w-full rounded-md border border-hairline bg-transparent pl-7 pr-2 text-meta text-foreground placeholder:text-muted-foreground focus:border-hairline-strong focus:outline-none" data-testid="figma-link-input"
            />
          </div>
          <button type="button" className={primary} disabled={!valid || !token.data?.configured} onClick={() => onOpen({ kind: "link", url: url.trim() })} data-testid="figma-link-go">{t("structure.figmaImport.flow.find")}</button>
        </div>
        {token.data && !token.data.configured ? <p className="px-0.5 text-meta text-muted-foreground" data-testid="figma-link-notoken">{t("structure.figmaImport.flow.noToken")}</p> : null}
      </section>
      <Fold title={t("structure.figmaImport.flow.plugin")} testId="figma-plugin-fold">
        <div className="mt-2 flex flex-col gap-3"><Receiver projectId={projectId} onReceived={onReceived} /></div>
      </Fold>
    </>
  )
}

// ---- the picker ----
export function Pick({ projectId, source, onBack, onStarted }: { projectId: string; source: Source; onBack: () => void; onStarted: (jobId: string) => void }) {
  const t = useT()
  const inboxQ = trpc.designFigma.inboxOutline.useQuery({ projectId, stamp: source.kind === "inbox" ? source.stamp : "20000101-000000" }, { enabled: source.kind === "inbox", retry: false })
  const linkQ = trpc.designFigma.linkOutline.useQuery({ projectId, url: source.kind === "link" ? source.url : "" }, { enabled: source.kind === "link", retry: false })
  const q = source.kind === "inbox" ? inboxQ : linkQ
  const outline = source.kind === "inbox" ? inboxQ.data : linkQ.data?.outline
  const extra = source.kind === "inbox" ? inboxQ.data : null
  const [picked, setPicked] = useState<ReadonlySet<string> | null>(null)
  const [fonts, setFonts] = useState(true)
  const [fidelity, setFidelity] = useState(true)
  const start = trpc.designFigma.importStart.useMutation()
  // everything is chosen at first, except what a link's node-id points at (only that frame)
  const seeded = useRef(false)
  useEffect(() => {
    if (!outline || seeded.current) return
    seeded.current = true
    const all = outline.pages.flatMap((p) => p.frames.map((f) => f.id))
    const only = source.kind === "link" ? linkQ.data?.nodeId : null
    setPicked(new Set(only && all.includes(only) ? [only] : all))
  }, [outline, source.kind, linkQ.data?.nodeId])
  const toggle = (id: string, on: boolean) => setPicked((p) => { const n = new Set(p ?? []); if (on) n.add(id); else n.delete(id); return n })
  const count = picked?.size ?? 0
  const go = () => {
    if (!picked || picked.size === 0) return
    start.mutate({ projectId, source: source.kind === "inbox" ? { kind: "inbox", stamp: source.stamp } : { kind: "link", url: source.url }, frames: [...picked], options: { fonts, fidelity } }, { onSuccess: (r) => onStarted(r.jobId) })
  }
  const error = (q.error?.message ?? start.error?.message) || null
  return (
    <>
      <div className="flex items-center gap-1.5">
        <button type="button" className="flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground hover:bg-foreground/[0.08] hover:text-foreground" onClick={onBack} aria-label={t("structure.figmaImport.flow.back")} data-testid="figma-pick-back"><ArrowLeft className="h-3.5 w-3.5" /></button>
        <h3 className="min-w-0 flex-1 truncate text-meta font-medium text-foreground" data-testid="figma-pick-title">{outline?.name || t("structure.figmaImport.flow.title")}</h3>
      </div>
      {q.isLoading ? <p className={`${small} flex items-center gap-1.5`}><Loader2 className="h-3 w-3 animate-spin" />{t("structure.figmaImport.flow.finding")}</p> : null}
      {error ? <p className="break-words text-meta text-destructive" data-testid="figma-pick-error">{error}</p> : null}
      {outline ? (
        <>
          <p className={small} data-testid="figma-pick-summary">
            {t("structure.figmaImport.flow.summary", { frames: outline.frames, images: extra?.images ?? "–", variables: extra?.variables ?? "–" })}
            {extra && extra.libraryComponents ? ` · ${t("structure.figmaImport.flow.library", { n: extra.libraryComponents })}` : ""}
          </p>
          {outline.frames === 0 ? <p className={small}>{t("structure.figmaImport.flow.noFrames")}</p> : (
            <div className="flex max-h-64 flex-col gap-2 overflow-y-auto pr-0.5" data-testid="figma-pick-list">
              {outline.pages.filter((p) => p.frames.length > 0).map((page) => {
                const ids = page.frames.map((f) => f.id)
                const all = ids.every((id) => picked?.has(id))
                const some = ids.some((id) => picked?.has(id))
                return (
                  <div key={page.id} className="flex flex-col">
                    <label className="flex h-7 cursor-pointer items-center gap-2 px-0.5">
                      <Checkbox checked={all ? true : some ? "indeterminate" : false} onCheckedChange={(v) => setPicked((p) => { const n = new Set(p ?? []); for (const id of ids) { if (v === true) n.add(id); else n.delete(id) } return n })} aria-label={page.name} />
                      <span className="min-w-0 flex-1 truncate text-meta font-medium text-foreground">{page.name}</span>
                      <span className="text-meta text-muted-foreground">{page.frames.length}</span>
                    </label>
                    {page.frames.map((f) => (
                      <label key={f.id} className="flex h-7 cursor-pointer items-center gap-2 rounded-md pl-6 pr-1 hover:bg-foreground/[0.05]" data-testid="figma-pick-frame">
                        <Checkbox checked={picked?.has(f.id) ?? false} onCheckedChange={(v) => toggle(f.id, v === true)} aria-label={f.name} />
                        <span className="min-w-0 flex-1 truncate text-meta text-foreground">{f.name}</span>
                        <DeviceChip dev={f.dev} />
                        <span className="w-[68px] flex-shrink-0 text-right text-meta tabular-nums text-muted-foreground">{t("structure.figmaImport.flow.frameMeta", { w: String(f.w), h: String(f.h) })}</span>
                      </label>
                    ))}
                  </div>
                )
              })}
            </div>
          )}
          <div className="flex flex-col gap-1">
            <label className="flex h-6 cursor-pointer items-center gap-2 px-0.5 text-meta text-foreground"><Checkbox checked={fonts} onCheckedChange={(v) => setFonts(v === true)} />{t("structure.figmaImport.flow.fonts")}</label>
            <label className="flex h-6 cursor-pointer items-center gap-2 px-0.5 text-meta text-foreground"><Checkbox checked={fidelity} onCheckedChange={(v) => setFidelity(v === true)} />{t("structure.figmaImport.flow.fidelity")}</label>
          </div>
          <button type="button" className={primary} disabled={count === 0 || start.isPending} onClick={go} data-testid="figma-import-go">
            {start.isPending ? <Loader2 className="h-3 w-3 animate-spin" /> : null}{count === 0 ? t("structure.figmaImport.flow.nothing") : t("structure.figmaImport.flow.importN", { n: count })}
          </button>
        </>
      ) : null}
    </>
  )
}

// ---- the job ----
function Run({ projectId, jobId, result, onFinished, onAgain, onReport }: { projectId: string; jobId: string; result: boolean; onFinished: () => void; onAgain: () => void; onReport: () => void }) {
  const t = useT()
  const utils = trpc.useUtils()
  const q = trpc.designFigma.importProgress.useQuery({ projectId, jobId }, { refetchInterval: (query) => (query.state.data?.state === "running" || !query.state.data ? 500 : false), retry: false })
  const state = q.data?.state
  useEffect(() => {
    if (state === "done" || state === "failed") { if (!result) onFinished(); void utils.design.canvasRev.invalidate(); void utils.designFigma.fontCss.invalidate() }
  }, [state, result, onFinished, utils])
  const p = q.data?.progress
  const s = q.data?.summary
  if (state === "failed" || q.error) return (
    <>
      <p className="break-words text-meta text-destructive" data-testid="figma-import-failed">{t("structure.figmaImport.flow.failed", { message: q.data?.error ?? q.error?.message ?? "" })}</p>
      <button type="button" className={button} onClick={onAgain}>{t("structure.figmaImport.flow.back")}</button>
    </>
  )
  if (state === "done" && s) return (
    <>
      <p className="flex items-center gap-1.5 text-meta font-medium text-foreground" data-testid="figma-import-result"><Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />{t("structure.figmaImport.flow.done", { boards: s.boards })}</p>
      <ul className="flex flex-col gap-0.5 text-meta text-muted-foreground">
        <li>{t("structure.figmaImport.flow.detail", { nodes: s.nodes, images: s.images })}</li>
        {!s.fonts.skipped && s.fonts.found.length ? <li>{t("structure.figmaImport.flow.fontsFound", { n: s.fonts.found.length })}</li> : null}
        {s.fonts.missing.length ? <li className="text-amber-700 dark:text-amber-300">{t("structure.figmaImport.flow.fontsMissing", { list: s.fonts.missing.join(", ") })}</li> : null}
        {s.merge.goraKept + s.merge.nodesAdded + s.merge.linksKept > 0 ? <li>{t("structure.figmaImport.flow.kept", { n: s.merge.goraKept + s.merge.nodesAdded + s.merge.linksKept })}</li> : null}
        {s.merge.lost.length ? <li className="text-amber-700 dark:text-amber-300">{t("structure.figmaImport.flow.lost", { n: s.merge.lost.length })}</li> : null}
        {s.warnings.length ? <li>{t("structure.figmaImport.flow.warnings", { n: s.warnings.length })}</li> : null}
        {s.score !== null ? <li className="font-medium text-foreground" data-testid="figma-import-score">{t("structure.figmaImport.flow.score", { n: s.score })}</li> : null}
      </ul>
      <div className="flex gap-1.5">
        {s.score !== null ? <button type="button" className={primary} onClick={onReport} data-testid="figma-import-report">{t("structure.figmaImport.flow.report")}</button> : null}
        <button type="button" className={button} onClick={onAgain}>{t("structure.figmaImport.flow.again")}</button>
      </div>
    </>
  )
  const ratio = p && p.total > 0 ? p.done / p.total : 0
  return (
    <>
      <p className="flex items-center gap-1.5 text-meta text-foreground" data-testid="figma-import-running"><Loader2 className="h-3 w-3 animate-spin" />{t(`structure.figmaImport.flow.phase.${p?.phase ?? "read"}`)}{p && p.total > 1 ? ` ${p.done}/${p.total}` : ""}</p>
      <div className="h-1 overflow-hidden rounded-full bg-foreground/[0.1]"><div className="h-full bg-primary transition-[width] dark:bg-[#5b7dff]" style={{ width: `${Math.max(4, Math.round(ratio * 100))}%` }} /></div>
    </>
  )
}

// ---- the plugin's one-time receiver ----
function Receiver({ projectId, onReceived }: { projectId: string; onReceived: () => void }) {
  const t = useT()
  const bridge = typeof window === "undefined" ? undefined : window.goraFigmaImport
  const [phase, setPhase] = useState<Phase>({ name: "idle" })
  const [copied, setCopied] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const [missing, setMissing] = useState(false)
  const write = trpc.designImportInbox.write.useMutation()
  const writeRef = useRef(write.mutateAsync)
  writeRef.current = write.mutateAsync
  const doneRef = useRef(onReceived)
  doneRef.current = onReceived

  const save = useCallback((received: FigmaReceived) => {
    setPhase({ name: "saving", received, percent: 0 })
    uploadToInbox((input) => writeRef.current({ projectId, ...input }), received, (done, total) => setPhase((p) => (p.name === "saving" ? { ...p, percent: Math.round((done / Math.max(1, total)) * 100) } : p)))
      .then((stamp) => { setPhase({ name: "done", frames: received.frames, images: received.images, stamp }); doneRef.current() })
      .catch(() => setPhase({ name: "saveFailed", received }))
  }, [projectId])

  useEffect(() => {
    if (!bridge) return
    const offReceived = bridge.onReceived(save)
    const offClosed = bridge.onClosed((reason) => {
      if (reason === "expired" || reason === "too_many_attempts" || reason === "error") setPhase({ name: "failed", message: t(`structure.figmaImport.closed.${reason}`) })
    })
    return () => { offReceived(); offClosed() }
  }, [bridge, save, t])

  // leaving the tab while the door is open would take an upload nobody hears: close the door then
  const waitingRef = useRef(false)
  waitingRef.current = phase.name === "waiting"
  useEffect(() => () => { if (waitingRef.current) void bridge?.stop() }, [bridge])
  useEffect(() => {
    if (phase.name !== "waiting") return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [phase.name])

  const begin = useCallback(async () => {
    if (!bridge) return
    try { const started = await bridge.start(); setNow(Date.now()); setPhase({ name: "waiting", started }) } catch { setPhase({ name: "failed", message: t("structure.figmaImport.startFailed") }) }
  }, [bridge, t])
  const end = useCallback(() => { void bridge?.stop(); setPhase({ name: "idle" }) }, [bridge])
  const copy = (code: string) => { void navigator.clipboard?.writeText(code.replace("-", "")); setCopied(true); setTimeout(() => setCopied(false), 1500) }
  const reveal = () => { void bridge?.revealPlugin().then((ok) => setMissing(!ok), () => setMissing(true)) }

  if (!bridge) return <p className={small} data-testid="figma-import-nodesktop">{t("structure.figmaImport.desktopOnly")}</p>
  if (phase.name === "idle" || phase.name === "failed") return (
    <>
      <ol className="flex list-decimal flex-col gap-1 pl-4 text-meta text-foreground">
        <li>{t("structure.figmaImport.step1")}</li>
        <li>{t("structure.figmaImport.step2")}</li>
        <li>{t("structure.figmaImport.step3")}</li>
      </ol>
      {phase.name === "failed" ? <p className="break-words text-meta text-destructive" data-testid="figma-import-error">{phase.message}</p> : null}
      <button type="button" className={primary} onClick={() => void begin()} data-testid="figma-import-start">{t("structure.figmaImport.show")}</button>
      <Fold title={t("structure.figmaImport.notInstalled")} testId="figma-import-install">
        <div className="mt-2 flex flex-col gap-2">
          <ol className="flex list-decimal flex-col gap-1 pl-4 text-foreground">
            <li>{t("structure.figmaImport.install1")}</li>
            <li>{t("structure.figmaImport.install2")}</li>
          </ol>
          <p className="text-muted-foreground">{t("structure.figmaImport.install3")}</p>
          <button type="button" className={button} onClick={reveal} data-testid="figma-import-reveal">{t("structure.figmaImport.reveal")}</button>
          {missing ? <p className="text-destructive">{t("structure.figmaImport.revealMissing")}</p> : null}
        </div>
      </Fold>
    </>
  )
  if (phase.name === "waiting") return (
    <>
      <div className="flex items-center justify-between gap-2 rounded-md bg-foreground/[0.06] px-3 py-2">
        <span className="font-mono text-lg font-semibold tracking-[0.12em] text-foreground" data-testid="figma-import-code">{phase.started.code}</span>
        <button type="button" className="flex h-6 items-center gap-1 rounded-md px-2 text-meta text-muted-foreground hover:bg-foreground/[0.08] hover:text-foreground" onClick={() => copy(phase.started.code)} data-testid="figma-import-copy">
          {copied ? <Check className="h-3 w-3" /> : null}{t(copied ? "structure.figmaImport.copied" : "structure.figmaImport.copy")}
        </button>
      </div>
      <p className={small} data-testid="figma-import-waiting">{t("structure.figmaImport.waiting", { left: clock(phase.started.expiresAt - now) })}</p>
      <button type="button" className={button} onClick={end} data-testid="figma-import-stop">{t("structure.figmaImport.stop")}</button>
    </>
  )
  if (phase.name === "saving") return (
    <>
      <p className="text-meta text-foreground">{t("structure.figmaImport.saving", { frames: phase.received.frames, images: phase.received.images })}</p>
      <div className="h-1 overflow-hidden rounded-full bg-foreground/[0.1]"><div className="h-full bg-primary transition-[width] dark:bg-[#5b7dff]" style={{ width: `${Math.max(4, phase.percent)}%` }} /></div>
    </>
  )
  if (phase.name === "saveFailed") return (
    <>
      <p className="break-words text-meta text-destructive" data-testid="figma-import-error">{t("structure.figmaImport.saveFailed")}</p>
      <button type="button" className={primary} onClick={() => save(phase.received)} data-testid="figma-import-retry">{t("structure.figmaImport.retry")}</button>
    </>
  )
  return (
    <>
      <p className="text-meta text-foreground" data-testid="figma-import-done">{t("structure.figmaImport.done", { frames: phase.frames, images: phase.images })}</p>
      <button type="button" className={button} onClick={() => setPhase({ name: "idle" })}>{t("structure.figmaImport.again")}</button>
    </>
  )
}

/** A folded block with Gora's chevron (the system triangle of <details> is not part of the set). */
function Fold({ title, testId, children }: { title: string; testId: string; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="text-meta" data-testid={testId} data-open={open}>
      <button type="button" className="flex h-6 items-center gap-1 text-muted-foreground hover:text-foreground" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? <ChevronDown className="h-3 w-3" aria-hidden /> : <ChevronRight className="h-3 w-3" aria-hidden />}
        {title}
      </button>
      {open ? children : null}
    </div>
  )
}

/** The device a frame gets: a phone, a laptop or a monitor with its width («m390» is for the machine, not for the owner). */
function DeviceChip({ dev }: { dev: string }) {
  const Icon = dev.startsWith("web") ? Monitor : dev.startsWith("t") ? Laptop : Smartphone
  return <span className="flex flex-shrink-0 items-center gap-0.5 text-meta tabular-nums text-muted-foreground" title={dev}><Icon className="h-3 w-3" aria-hidden />{dev.replace(/\D+/g, "")}</span>
}
