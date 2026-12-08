import { atom } from "jotai"
import { appStore } from "../../lib/jotai-store"

/** Open = the «Сообщить об ошибке» dialog is shown; `error` is the error text the screen that opened it offers to attach. */
export interface BugReportRequest { error: string | null }
export const bugReportRequestAtom = atom<BugReportRequest | null>(null)

const MAX_KEPT = 4000
let lastError: string | null = null
let installed = false

function describe(value: unknown): string {
  if (value instanceof Error) return value.stack || `${value.name}: ${value.message}`
  if (typeof value === "string") return value
  try { return JSON.stringify(value) ?? String(value) } catch { return String(value) }
}

/** Remembers the latest uncaught error of this window so the dialog can offer it (never sent without the owner's tick). */
export function noteBugReportError(value: unknown): void {
  const text = describe(value).slice(0, MAX_KEPT)
  if (text) lastError = text
}

export function lastBugReportError(): string | null {
  return lastError
}

export function installBugReportErrorCapture(target: Pick<Window, "addEventListener"> = window): void {
  if (installed) return
  installed = true
  target.addEventListener("error", (event) => noteBugReportError((event as ErrorEvent).error ?? (event as ErrorEvent).message))
  target.addEventListener("unhandledrejection", (event) => noteBugReportError((event as PromiseRejectionEvent).reason))
}

/** Opens the dialog. `error` is the text of the error on screen; without it the latest uncaught error of the window is offered. */
export function openBugReport(error?: string | null): void {
  appStore.set(bugReportRequestAtom, { error: error?.trim() ? error : lastError })
}

export function resetBugReportStateForTest(): void {
  lastError = null
  installed = false
}
