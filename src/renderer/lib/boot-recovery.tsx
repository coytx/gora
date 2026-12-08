import { Component, useState, type ComponentType, type ReactNode } from "react"
import { translate, useLocale } from "./i18n"
import { reportBootFailure } from "../features/bug-report/bug-report-env"
import { STARTUP_WINDOW_MS, pageUptimeMs, renderCrashGuard, type CrashGuard } from "./crash-guard"

type BootPhase = "target" | "interface" | "lifecycle" | "render"
interface BootFailure { readonly phase: BootPhase; readonly errorClass: string }
interface BootDependencies {
  loadTarget(): Promise<unknown>
  loadApp(): Promise<{ App: ComponentType }>
  loadLifecycle(): Promise<{ installDocumentLifecycle(): void }>
  render(node: ReactNode): void
  /** Drops the restored UI state when startup crashed twice in a row; defaults to the window's own guard. */
  crashGuard?: CrashGuard
}
const errorClasses = new Set(["Error", "TypeError", "ReferenceError", "SyntaxError", "RangeError", "EvalError", "URIError", "AggregateError", "DOMException"])
function failure(phase: BootPhase, error: unknown): BootFailure {
  let errorClass = "Other"
  try {
    const name = error && typeof error === "object" ? (error as { name?: unknown }).name : null
    if (typeof name === "string" && errorClasses.has(name)) errorClass = name
  } catch { /* An arbitrary thrown value must not break the fallback. */ }
  return Object.freeze({ phase, errorClass })
}

const reloadWindow = () => { try { window.location.reload() } catch { /* Nothing else to do. */ } }

function BootStatus({ failure: problem, retry }: { failure?: BootFailure; retry?: () => void }) {
  const locale = useLocale()
  const help = {
    target: translate("core.boot.target"),
    interface: translate("core.boot.interface"),
    lifecycle: translate("core.boot.lifecycle"),
    render: translate("core.boot.render"),
  }
  return (
    <div role={problem ? "alert" : "status"} data-boot-phase={problem?.phase ?? "loading"} data-error-class={problem?.errorClass}
      style={{ minHeight: "100vh", display: "grid", placeContent: "center", gap: 12, padding: 24, textAlign: "center", fontFamily: "system-ui, sans-serif", background: "var(--loading-bg, #202226)", color: "var(--loading-text, #fafafa)" }}>
      {problem?.phase === "render" && <div style={{ fontSize: 20, fontWeight: 600 }}>{translate("core.boot.crashTitle")}</div>}
      <div>{problem ? help[problem.phase] : translate("core.boot.starting")}</div>
      {locale === "ru" && <div style={{ fontSize: 13, opacity: 0.7 }}>{problem ? "Gora could not start." : "Starting Gora…"}</div>}
      {problem && <button type="button" onClick={retry} style={{ padding: "8px 12px", borderRadius: 8, border: "1px solid currentColor", cursor: "pointer" }}>{translate("core.boot.retry")}</button>}
      {problem && <button type="button" onClick={() => reportBootFailure(problem.phase, problem.errorClass)} style={{ padding: "8px 12px", borderRadius: 8, border: "1px solid currentColor", cursor: "pointer" }}>{translate("uiMisc.bugReport.action")}</button>}
      {problem?.phase === "render" && <button type="button" onClick={reloadWindow} style={{ padding: "8px 12px", borderRadius: 8, border: "1px solid currentColor", cursor: "pointer" }}>{translate("core.boot.reload")}</button>}
    </div>
  )
}

export class BootErrorBoundary extends Component<{ children: ReactNode; retry: () => void }, { failure: BootFailure | null }> {
  state: { failure: BootFailure | null } = { failure: null }
  static getDerivedStateFromError(error: unknown) { return { failure: failure("render", error) } }
  componentDidCatch() { renderCrashGuard.recordCrash(pageUptimeMs()) }
  render() { return this.state.failure ? <BootStatus failure={this.state.failure} retry={this.props.retry} /> : this.props.children }
}

/** Said once after the restored UI state was dropped because it crashed the window twice. */
function StateResetNotice() {
  const [open, setOpen] = useState(true)
  if (!open) return null
  return (
    <div role="status" data-testid="ui-state-reset-notice"
      style={{ position: "fixed", top: 12, left: "50%", transform: "translateX(-50%)", zIndex: 10000, display: "flex", gap: 12, alignItems: "center", maxWidth: 560, padding: "10px 14px", borderRadius: 10, fontSize: 13, fontFamily: "system-ui, sans-serif", background: "var(--loading-text, #09090b)", color: "var(--loading-bg, #fafafa)", boxShadow: "0 6px 24px rgba(0,0,0,0.25)" }}>
      <span>{translate("core.boot.stateReset")}</span>
      <button type="button" onClick={() => setOpen(false)} style={{ padding: "4px 10px", borderRadius: 6, border: "1px solid currentColor", background: "transparent", color: "inherit", cursor: "pointer" }}>{translate("core.boot.stateResetOk")}</button>
    </div>
  )
}

/** Profile discovery stays ahead of every profile-bound App import. */
export function createRendererBoot(deps: BootDependencies) {
  let running: Promise<void> | null = null, attempt = 0
  const guard = deps.crashGuard ?? renderCrashGuard
  const showFailure = (phase: BootPhase, error: unknown) => {
    if (phase === "render") guard.recordCrash(pageUptimeMs())
    deps.render(<BootStatus failure={failure(phase, error)} retry={start} />)
  }
  function start(): Promise<void> {
    if (running) return running
    const key = ++attempt
    running = (async () => {
      let phase: BootPhase = "render"
      try {
        deps.render(<BootStatus />)
        phase = "target"
        await deps.loadTarget()
        phase = "interface"
        const [{ App }, lifecycle] = await Promise.all([deps.loadApp(), deps.loadLifecycle()])
        phase = "lifecycle"
        lifecycle.installDocumentLifecycle()
        phase = "render"
        const dropped = guard.resetIfLooping()
        deps.render(<BootErrorBoundary key={key} retry={start}>{dropped && <StateResetNotice />}<App /></BootErrorBoundary>)
        setTimeout(() => guard.markHealthy(), STARTUP_WINDOW_MS + 1000)
      } catch (error) { showFailure(phase, error) }
    })().finally(() => { running = null })
    return running
  }
  return { start, failRender: (error: unknown) => showFailure("render", error) }
}
