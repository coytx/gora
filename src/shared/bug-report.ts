/**
 * «Сообщить об ошибке»: turns what the owner wrote and the environment into a prefilled GitHub «new issue» URL
 * (the bug_report.yml issue form of the public repository). Pure: nothing is sent by the app, the owner's browser
 * opens the URL and the owner presses «Submit new issue» on GitHub.
 */
import { redactSecrets } from "./secret-patterns"

/** Where issues are opened. Overridable with GORA_ISSUES_URL (main process env, exposed to the renderer as `desktopApi.issuesUrl`). */
export const DEFAULT_ISSUES_URL = "https://github.com/coytx/gora/issues/new"

/** The issue form: its file name in .github/ISSUE_TEMPLATE and the option labels of its «platform» dropdown. */
export const BUG_TEMPLATE = "bug_report.yml"
export const PLATFORM_OPTIONS = {
  "desktop-mac-arm": "Desktop: macOS (Apple Silicon)",
  "desktop-mac-intel": "Desktop: macOS (Intel)",
  windows: "Desktop: Windows",
  linux: "Desktop: Linux",
  web: "Web (browser)",
  android: "Android app",
  server: "Server (gora-server)",
} as const
export type BugPlatform = keyof typeof PLATFORM_OPTIONS

export const AREA_OPTIONS = {
  desktop: "Desktop app",
  web: "Web version",
  android: "Android app",
  server: "Server",
  installer: "Installer and updates",
  other: "Other",
} as const
export type BugArea = keyof typeof AREA_OPTIONS

/** A GitHub URL is refused above ~8 KB; stay well under it (the encoded length of the whole URL). */
export const MAX_URL_LENGTH = 7000
/** The longest error text kept before the URL budget is even looked at. */
export const MAX_ERROR_LENGTH = 6000

export type BugSurface = "desktop" | "web" | "phone"

export interface BugEnvironment {
  appVersion: string
  /** «macOS 15.2», «Windows 11», «Linux»: what the platform string says, no host names. */
  os: string
  arch: string
  /** The gora-server version, or "unknown" (an older server, or a role that cannot read it). */
  serverVersion: string
  surface: BugSurface
  language: string
  platform: BugPlatform
}

export interface BugReportInput {
  title: string
  whatHappened: string
  steps: string
  env: BugEnvironment
  /** The last error text, only when the owner ticked the checkbox. */
  errorText?: string | null
}

const TRUNCATED = "\n[…truncated, {n} more characters not sent]"

/** Home folders with a user name, IPs, addresses and key-shaped strings out of a text that is about to leave the app. */
export function scrubReportText(text: string): string {
  let out = redactSecrets(text)
  out = out
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [token]")
    .replace(/\b((?:access_|refresh_|api_|auth_|id_)?(?:token|secret|password|passwd|apikey|api_key|key|sig|signature)=)[^\s&"'<>]{4,}/gi, "$1[token]")
    .replace(/(["']?(?:token|secret|password|authorization|api[_-]?key)["']?\s*[:=]\s*["'])[^"'\s]{6,}(["'])/gi, "$1[token]$2")
    .replace(/\/Users\/[^/\s"'`:]+/g, "/Users/~")
    .replace(/\/home\/[^/\s"'`:]+/g, "/home/~")
    .replace(/([A-Za-z]:[\\/]+Users[\\/]+)[^\\/\s"'`:]+/gi, "$1~")
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "[email]")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "[ip]")
    .replace(/\b(?:[0-9a-f]{1,4}:){3,7}[0-9a-f]{1,4}\b/gi, "[ip]")
    .replace(/\b([a-z0-9-]+\.)*[a-z0-9-]+\.ts\.net\b/gi, "[host].ts.net")
  return out
}

/** Free text typed by the owner: only key-shaped strings are replaced (they would be public on GitHub). */
export function scrubTyped(text: string): string {
  return redactSecrets(text)
}

export function clip(text: string, max: number): string {
  if (text.length <= max) return text
  return text.slice(0, max) + TRUNCATED.replace("{n}", String(text.length - max))
}

/** The platform of the dropdown from what the app knows about itself. */
export function platformOf(os: string, arch: string, surface: BugSurface, android = false): BugPlatform {
  if (android) return "android"
  if (surface !== "desktop") return "web"
  const name = os.toLowerCase()
  if (name.startsWith("mac") || name === "darwin") return arch === "x64" || arch === "x86_64" || arch === "intel" ? "desktop-mac-intel" : "desktop-mac-arm"
  if (name.startsWith("win")) return "windows"
  return "linux"
}

export function areaOf(platform: BugPlatform): BugArea {
  if (platform === "web") return "web"
  if (platform === "android") return "android"
  if (platform === "server") return "server"
  return "desktop"
}

/** A readable OS name from a Node platform id (the desktop app) or, with an empty id, a browser user agent. */
export function osLabel(platformId: string, userAgent = ""): string {
  const id = platformId.toLowerCase()
  if (id === "darwin") return "macOS"
  if (id === "win32") return "Windows"
  if (id === "linux") return "Linux"
  const ua = userAgent
  if (/android/i.test(ua)) return "Android"
  if (/iphone|ipad|ipod/i.test(ua)) return "iOS"
  if (/mac os x|macintosh/i.test(ua)) return "macOS"
  if (/windows/i.test(ua)) return "Windows"
  if (/linux|x11/i.test(ua)) return "Linux"
  return "unknown"
}

export function environmentBlock(env: BugEnvironment): string {
  return [
    `Gora: ${env.appVersion}`,
    `Server: ${env.serverVersion}`,
    `OS: ${env.os} (${env.arch})`,
    `Surface: ${env.surface}`,
    `UI language: ${env.language}`,
  ].join("\n")
}

export interface IssueFields {
  title: string
  version: string
  platform: string
  area: string
  environment: string
  steps: string
  expected: string
  actual: string
  logs: string
}

export interface BuiltIssue {
  url: string
  fields: IssueFields
  /** True when something was cut to fit the URL. */
  truncated: boolean
}

function fieldsOf(input: BugReportInput): IssueFields {
  const { env } = input
  const error = input.errorText ? clip(scrubReportText(input.errorText), MAX_ERROR_LENGTH) : ""
  return {
    title: scrubTyped(input.title).trim(),
    version: env.appVersion,
    platform: PLATFORM_OPTIONS[env.platform],
    area: AREA_OPTIONS[areaOf(env.platform)],
    environment: environmentBlock(env),
    steps: scrubTyped(input.steps).trim(),
    expected: "",
    actual: scrubTyped(input.whatHappened).trim(),
    logs: error,
  }
}

function toUrl(base: string, fields: IssueFields): string {
  const params = new URLSearchParams()
  params.set("template", BUG_TEMPLATE)
  if (fields.title) params.set("title", fields.title)
  for (const key of ["version", "platform", "area", "environment", "steps", "expected", "actual", "logs"] as const) {
    if (fields[key]) params.set(key, fields[key])
  }
  const sep = base.includes("?") ? "&" : "?"
  // URLSearchParams writes spaces as «+», which GitHub reads back as «+» in textareas: use %20
  return base + sep + params.toString().replace(/\+/g, "%20")
}

/** Cuts `text` to `max` characters (keeping the head) and says how much was left out. */
function shrink(text: string, max: number): string {
  const note = TRUNCATED.replace("{n}", "0000")
  const cut = text.indexOf("\n[…truncated") >= 0 ? text.slice(0, text.indexOf("\n[…truncated")) : text
  if (max <= note.length) return ""
  return clip(cut, Math.max(0, max - note.length))
}

/** The issue URL. Long texts are cut (the error text first) until the URL fits GitHub's limit. */
export function buildIssue(input: BugReportInput, base: string = DEFAULT_ISSUES_URL): BuiltIssue {
  const fields = fieldsOf(input)
  let truncated = fields.logs.includes("[…truncated")
  let url = toUrl(base, fields)
  // Longest of the three long fields shrinks by a quarter each round, never below a short stub
  const order = ["logs", "actual", "steps"] as const
  let guard = 60
  while (url.length > MAX_URL_LENGTH && guard-- > 0) {
    const key = [...order].sort((a, b) => fields[b].length - fields[a].length)[0]!
    if (fields[key].length <= 0) break
    const next = fields[key].length > 400 ? Math.floor(fields[key].length * 0.75) : 0
    fields[key] = next === 0 ? "" : shrink(fields[key], next)
    truncated = true
    url = toUrl(base, fields)
  }
  return { url, fields, truncated }
}

/** True when a title and a description were written (the only things the form insists on). */
export function isReportReady(input: Pick<BugReportInput, "title" | "whatHappened">): boolean {
  return input.title.trim().length >= 3 && input.whatHappened.trim().length >= 3
}
