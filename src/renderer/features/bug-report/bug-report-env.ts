import { currentLocale } from "../../lib/i18n"
import { isElectronApp, isPhoneShell } from "../mobile-shell/viewport"
import { DEFAULT_ISSUES_URL, buildIssue, osLabel, platformOf, type BugEnvironment, type BugSurface } from "../../../shared/bug-report"

interface EnvSources {
  electron: boolean
  phone: boolean
  nodePlatform: string
  arch: string
  userAgent: string
  android: boolean
  appVersion: string
  serverVersion: string | null
  language: string
}

/** Pure part of the environment: what the dialog fills in on its own. */
export function environmentFrom(src: EnvSources): BugEnvironment {
  const surface: BugSurface = src.electron ? "desktop" : src.phone ? "phone" : "web"
  const os = src.electron ? osLabel(src.nodePlatform) : osLabel("", src.userAgent)
  const arch = src.electron ? src.arch : "unknown"
  return {
    appVersion: src.appVersion || "unknown",
    os,
    arch,
    serverVersion: src.serverVersion || "unknown",
    surface,
    language: src.language,
    platform: platformOf(os, arch, surface, src.android),
  }
}

export async function collectEnvironment(serverVersion: string | null): Promise<BugEnvironment> {
  const api = typeof window === "undefined" ? undefined : window.desktopApi
  let appVersion = ""
  try { appVersion = (await api?.getVersion?.()) ?? "" } catch { /* the dialog shows «unknown» */ }
  const cap = (typeof window === "undefined" ? undefined : (window as { Capacitor?: { getPlatform?: () => string } }).Capacitor)
  return environmentFrom({
    electron: isElectronApp(),
    phone: isPhoneShell(),
    nodePlatform: api?.platform ?? "",
    arch: api?.arch ?? "",
    userAgent: typeof navigator === "undefined" ? "" : navigator.userAgent,
    android: cap?.getPlatform?.() === "android",
    appVersion,
    serverVersion,
    language: currentLocale(),
  })
}

/** Issues URL of the public repository; the desktop app passes GORA_ISSUES_URL through the preload. */
export function issuesBaseUrl(): string {
  const custom = typeof window === "undefined" ? undefined : window.desktopApi?.issuesUrl
  return custom && /^https:\/\//.test(custom) ? custom : DEFAULT_ISSUES_URL
}

export async function openIssueUrl(url: string): Promise<void> {
  const api = typeof window === "undefined" ? undefined : window.desktopApi
  if (api?.openExternal) { await api.openExternal(url); return }
  window.open(url, "_blank", "noopener,noreferrer")
}

/** For the start-up failure screen, which has no app around it: opens the form with the phase and the error class (no error text). */
export function reportBootFailure(phase: string, errorClass: string): void {
  void collectEnvironment(null).then((env) => {
    const built = buildIssue({ title: `Gora did not start (${phase})`, whatHappened: `The start-up screen showed an error in the "${phase}" phase (${errorClass}).`, steps: "", env }, issuesBaseUrl())
    return openIssueUrl(built.url)
  })
}
