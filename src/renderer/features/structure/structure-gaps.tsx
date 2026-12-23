import { useMemo, useRef, useState } from "react"
import { toast } from "sonner"
import type { ScannerGapExample, ScannerGapView } from "../../../shared/structure-gaps"
import { Button } from "../../components/ui/button"
import { SegmentedControl } from "../../components/ui/segmented-control"
import { Switch } from "../../components/ui/switch"
import { ArrowLeft, ChevronDown, ChevronRight, Copy, Eye, EyeOff, Loader2, Send } from "../../icons/gora"
import { useLocale, useT } from "../../lib/i18n"
import { trpc } from "../../lib/trpc"
import { cn } from "../../lib/utils"
import { relativeTime } from "./structure-style"

type Scope = "project" | "all"

/** Open patterns first, then the ones seen most. */
export function sortGaps(gaps: readonly ScannerGapView[]): ScannerGapView[] {
  return [...gaps].sort((a, b) => Number(a.status !== "open") - Number(b.status !== "open") || b.count - a.count || b.lastSeen - a.lastSeen)
}

/** What leaves the machine with an example: the file's base name only, never its folder. */
export const baseName = (file: string): string => file.split(/[\\/]/).pop() ?? file

const STATUS_DOT: Record<ScannerGapView["status"], string> = {
  open: "bg-amber-500",
  fixed: "bg-emerald-500",
  ignored: "bg-muted-foreground/40",
}
const chip = "flex-shrink-0 rounded-md bg-foreground/[0.06] px-1.5 text-[11px] leading-5 text-muted-foreground"
const textAction = "flex h-7 items-center gap-1.5 rounded-md px-2 text-meta text-foreground hover:bg-foreground/[0.06] disabled:pointer-events-none disabled:text-muted-foreground"

function GapRow({ gap, canSend, onChanged }: { gap: ScannerGapView; canSend: boolean; onChanged: () => void }) {
  const t = useT()
  const locale = useLocale()
  const utils = trpc.useUtils()
  const statusMutation = trpc.structure.setScannerGapStatus.useMutation()
  const sendMutation = trpc.structure.sendScannerGapExample.useMutation()
  const [open, setOpen] = useState(false)
  /** Index of the example awaiting the «send it?» answer. */
  const [confirming, setConfirming] = useState<number | null>(null)
  /** The report, shown selected when the clipboard refused it. */
  const [manualCopy, setManualCopy] = useState<string | null>(null)
  const copyRef = useRef<HTMLTextAreaElement | null>(null)
  const now = Date.now()

  const copy = async () => {
    let markdown = ""
    try {
      markdown = (await utils.structure.scannerGapReport.fetch({ id: gap.id })).markdown
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("structure.gaps.copyFailed"))
      return
    }
    try {
      await navigator.clipboard.writeText(markdown)
      setManualCopy(null)
      toast.success(t("structure.gaps.copied"))
    } catch {
      // No clipboard access: show the text selected, to be copied by hand
      setManualCopy(markdown)
      requestAnimationFrame(() => copyRef.current?.select())
    }
  }
  const setStatus = async (status: "open" | "ignored") => {
    try {
      await statusMutation.mutateAsync({ id: gap.id, status })
      onChanged()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    }
  }
  const send = async (exampleIndex: number) => {
    try {
      await sendMutation.mutateAsync({ id: gap.id, exampleIndex })
      setConfirming(null)
      toast.success(t("structure.gaps.sent"))
      onChanged()
    } catch (error) {
      toast.error(t("structure.gaps.sendFailed", { error: error instanceof Error ? error.message : String(error) }))
    }
  }
  const examples: ScannerGapExample[] = gap.examples.slice(0, 5)

  return (
    <li className={cn("flex min-w-0 flex-col rounded-xl bg-foreground/[0.04]", gap.status !== "open" && "opacity-70")} data-testid="gap-row" data-id={gap.id} data-status={gap.status}>
      <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} className="flex min-w-0 flex-col gap-1 rounded-xl px-3 py-2.5 text-left hover:bg-foreground/[0.03]" data-testid="gap-toggle">
        <span className="flex min-w-0 items-center gap-2">
          {open ? <ChevronDown className="h-3.5 w-3.5 flex-shrink-0 text-muted-foreground" /> : <ChevronRight className="h-3.5 w-3.5 flex-shrink-0 text-muted-foreground" />}
          <span className="flex-shrink-0 text-body font-medium text-foreground">{t(`structure.kind.${gap.kind}`)}</span>
          <span className={chip}>{gap.language}</span>
          {gap.stacks.map((s) => <span key={s} className={chip}>{s}</span>)}
          <span className="flex-1" />
          <span className="flex flex-shrink-0 items-center gap-1.5 text-meta text-muted-foreground" data-testid="gap-status">
            <span className={cn("h-1.5 w-1.5 rounded-full", STATUS_DOT[gap.status])} aria-hidden="true" />
            {t(`structure.gaps.status.${gap.status}`)}
          </span>
        </span>
        <span className="min-w-0 truncate pl-[22px] font-mono text-meta text-foreground/80" title={gap.signature} data-testid="gap-signature">{gap.signature}</span>
        <span className="min-w-0 truncate pl-[22px] text-meta text-muted-foreground" data-testid="gap-meta">
          {[
            t("structure.gaps.count", { count: gap.count }),
            t("structure.gaps.projects", { count: gap.projects }),
            gap.installs ? t("structure.gaps.installs", { count: gap.installs }) : null,
            t("structure.gaps.firstSeen", { time: relativeTime(gap.firstSeen, now, locale) }),
            t("structure.gaps.lastSeen", { time: relativeTime(gap.lastSeen, now, locale) }),
          ].filter(Boolean).join(" · ")}
        </span>
      </button>
      {open ? (
        <div className="flex min-w-0 flex-col gap-2 px-3 pb-3 pl-[34px]" data-testid="gap-body">
          {examples.length === 0 ? <p className="text-meta text-muted-foreground">{t("structure.gaps.noExamples")}</p> : null}
          <ul className="flex min-w-0 flex-col gap-2">
            {examples.map((example, index) => (
              <li key={`${example.file}:${example.line ?? ""}:${index}`} className="flex min-w-0 flex-col gap-1" data-testid="gap-example">
                <span className="flex min-w-0 items-center gap-2">
                  <span className="min-w-0 flex-1 truncate font-mono text-meta text-muted-foreground" title={example.file}>{example.line ? `${example.file}:${example.line}` : example.file}</span>
                  <button type="button" className={textAction} disabled={!canSend || sendMutation.isPending} title={canSend ? undefined : t("structure.gaps.sendUnavailable")} onClick={() => setConfirming(index)} data-testid="gap-send">
                    <Send className="h-3.5 w-3.5 text-muted-foreground" />
                    {t("structure.gaps.send")}
                  </button>
                </span>
                <pre className="min-w-0 overflow-x-auto whitespace-pre-wrap break-words rounded-lg bg-foreground/[0.05] px-2.5 py-1.5 font-mono text-[12px] leading-5 text-foreground">{example.snippet}</pre>
                {confirming === index ? (
                  <div className="flex min-w-0 flex-col gap-2 rounded-lg bg-foreground/[0.07] p-2.5" role="group" aria-label={t("structure.gaps.confirmTitle")} data-testid="gap-confirm">
                    <p className="text-meta font-medium text-foreground">{t("structure.gaps.confirmTitle")}</p>
                    <p className="text-meta text-muted-foreground">{t("structure.gaps.confirmHint")}</p>
                    <dl className="flex min-w-0 flex-col gap-1 text-meta">
                      <div className="flex min-w-0 gap-2"><dt className="w-16 flex-shrink-0 text-muted-foreground">{t("structure.gaps.confirmFile")}</dt><dd className="min-w-0 truncate font-mono text-foreground" data-testid="gap-confirm-file">{baseName(example.file)}</dd></div>
                      <div className="flex min-w-0 gap-2"><dt className="w-16 flex-shrink-0 text-muted-foreground">{t("structure.gaps.confirmSnippet")}</dt><dd className="min-w-0 whitespace-pre-wrap break-words font-mono text-foreground" data-testid="gap-confirm-snippet">{example.snippet}</dd></div>
                    </dl>
                    <div className="flex items-center gap-2">
                      <Button size="sm" className="h-7 px-3 text-meta" disabled={sendMutation.isPending} onClick={() => void send(index)} data-testid="gap-confirm-send">{t("structure.gaps.confirmSend")}</Button>
                      <Button variant="ghost" size="sm" className="h-7 px-3 text-meta" onClick={() => setConfirming(null)} data-testid="gap-confirm-cancel">{t("structure.gaps.cancel")}</Button>
                    </div>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
          <div className="-ml-2 flex flex-wrap items-center gap-1">
            <button type="button" className={textAction} onClick={() => void copy()} data-testid="gap-copy">
              <Copy className="h-3.5 w-3.5 text-muted-foreground" />
              {t("structure.gaps.copy")}
            </button>
            {gap.status === "open" ? (
              <button type="button" className={textAction} disabled={statusMutation.isPending} onClick={() => void setStatus("ignored")} data-testid="gap-hide">
                <EyeOff className="h-3.5 w-3.5 text-muted-foreground" />
                {t("structure.gaps.hide")}
              </button>
            ) : gap.status === "ignored" ? (
              <button type="button" className={textAction} disabled={statusMutation.isPending} onClick={() => void setStatus("open")} data-testid="gap-restore">
                <Eye className="h-3.5 w-3.5 text-muted-foreground" />
                {t("structure.gaps.restore")}
              </button>
            ) : null}
          </div>
          {manualCopy !== null ? (
            <div className="flex min-w-0 flex-col gap-1" data-testid="gap-manual-copy">
              <p className="text-meta text-muted-foreground">{t("structure.gaps.copyManual")}</p>
              <textarea ref={copyRef} readOnly value={manualCopy} rows={6} onFocus={(event) => event.currentTarget.select()} className="min-w-0 resize-y rounded-lg bg-foreground/[0.05] p-2 font-mono text-[12px] leading-5 text-foreground outline-none" />
            </div>
          ) : null}
        </div>
      ) : null}
    </li>
  )
}

function Upstream() {
  const t = useT()
  const locale = useLocale()
  const utils = trpc.useUtils()
  const query = trpc.structure.scannerGapsUpstream.useQuery(undefined, { retry: false })
  const mutation = trpc.structure.setScannerGapsUpstream.useMutation()
  const view = query.data
  if (!view) return null
  const toggle = async (enabled: boolean) => {
    try {
      await mutation.mutateAsync({ enabled })
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      void utils.structure.scannerGapsUpstream.invalidate()
    }
  }
  return (
    <section className="flex min-w-0 flex-col gap-1.5 rounded-xl bg-foreground/[0.04] p-3" data-testid="gaps-upstream">
      <label className="flex min-w-0 items-center gap-3">
        <span className="min-w-0 flex-1 text-body text-foreground">{t("structure.gaps.upstream.toggle")}</span>
        <Switch checked={view.enabled} disabled={mutation.isPending} onCheckedChange={(v) => void toggle(v)} aria-label={t("structure.gaps.upstream.toggle")} data-testid="gaps-upstream-switch" />
      </label>
      <p className="text-meta text-muted-foreground">{t("structure.gaps.upstream.what")}</p>
      {view.endpoint === null ? (
        <p className="text-meta text-muted-foreground" data-testid="gaps-upstream-noendpoint">{t("structure.gaps.upstream.noEndpoint")}</p>
      ) : (
        <p className="text-meta text-muted-foreground" data-testid="gaps-upstream-state">
          {[
            view.lastSentAt ? t("structure.gaps.upstream.lastSent", { time: relativeTime(view.lastSentAt, Date.now(), locale) }) : t("structure.gaps.upstream.neverSent"),
            t("structure.gaps.upstream.pending", { count: view.pending }),
          ].join(" · ")}
        </p>
      )}
      {view.endpoint !== null && view.lastError ? <p className="break-words text-meta text-amber-600 dark:text-amber-400" data-testid="gaps-upstream-error">{t("structure.gaps.upstream.error", { error: view.lastError })}</p> : null}
    </section>
  )
}

/**
 * «Пробелы сканера»: the patterns an AI agent found in code that the static scanner did not see, one row per
 * pattern, for this project or for all of them. A row opens its examples; from there the owner copies a ready task
 * text, hides the pattern, or sends one masked example to the vendor after seeing exactly what goes out. The block
 * at the bottom is the switch of the anonymous pattern reports.
 */
export function StructureGaps({ projectId, notes = [], onClose }: { projectId: string; /** What the scanner said while reading the code. */ notes?: readonly string[]; onClose: () => void }) {
  const t = useT()
  const utils = trpc.useUtils()
  const [scope, setScope] = useState<Scope>("project")
  const query = trpc.structure.scannerGaps.useQuery(scope === "project" ? { projectId } : {}, { retry: false })
  const upstream = trpc.structure.scannerGapsUpstream.useQuery(undefined, { retry: false })
  const gaps = useMemo(() => sortGaps(query.data?.gaps ?? []), [query.data])
  const canSend = !!upstream.data?.endpoint
  const changed = () => void utils.structure.scannerGaps.invalidate()
  return (
    <div className="flex min-w-0 flex-col gap-3" data-testid="structure-gaps">
      <header className="flex min-w-0 items-center gap-2">
        <button type="button" className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground" onClick={onClose} aria-label={t("structure.gaps.back")} title={t("structure.gaps.back")} data-testid="gaps-back">
          <ArrowLeft className="h-3.5 w-3.5" />
        </button>
        <h3 className="min-w-0 flex-1 truncate text-body font-medium text-foreground">{t("structure.gaps.title")}</h3>
        <SegmentedControl<Scope>
          size="sm"
          aria-label={t("structure.gaps.scope")}
          value={scope}
          onChange={setScope}
          options={[{ value: "project", label: t("structure.gaps.scopeProject") }, { value: "all", label: t("structure.gaps.scopeAll") }]}
        />
      </header>
      <p className="max-w-2xl text-meta text-muted-foreground">{t("structure.gaps.hint")}</p>
      {query.isLoading && !query.data ? (
        <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
      ) : gaps.length === 0 ? (
        <p className="py-3 text-meta text-muted-foreground" data-testid="gaps-empty">{t("structure.gaps.empty")}</p>
      ) : (
        <ul className="flex min-w-0 flex-col gap-1.5">
          {gaps.map((gap) => <GapRow key={gap.id} gap={gap} canSend={canSend} onChanged={changed} />)}
        </ul>
      )}
      {notes.length > 0 ? (
        <details className="min-w-0 text-meta text-muted-foreground" data-testid="structure-warnings">
          <summary className="cursor-pointer hover:text-foreground">{t("structure.state.warnings", { count: notes.length })}</summary>
          <ul className="mt-1.5 flex flex-col gap-1" data-testid="structure-warnings-list">{notes.map((n, i) => <li key={i} className="break-words">{n}</li>)}</ul>
        </details>
      ) : null}
      <Upstream />
    </div>
  )
}
