/**
 * «Настроить VDS автоматически»: the pure part (steps, errors, input checks) shared by the settings page and the
 * server job in `src/main/lib/egress-proxy/vds`. No I/O here.
 */

/** The steps of a setup, in the order the page shows them. */
export const VDS_SETUP_STEPS = ["connect", "proxy", "firewall", "key", "verify", "done"] as const
/** The steps of «Отключить и удалить с VDS». */
export const VDS_REMOVE_STEPS = ["connect", "proxy", "firewall", "local"] as const
export type VdsStepId = (typeof VDS_SETUP_STEPS)[number] | (typeof VDS_REMOVE_STEPS)[number]
export type VdsStepStatus = "pending" | "running" | "done" | "error"
export type VdsJobKind = "setup" | "remove"

/** Bare codes: the page translates them (`egress.vds.errors.<code>`), the server never sends prose. */
export const VDS_ERROR_CODES = [
  "BUSY", "BAD_HOST", "BAD_PORT", "BAD_USER", "NO_AUTH", "BAD_KEY", "KEY_ENCRYPTED", "NO_ENCRYPTION",
  "UNREACHABLE", "AUTH_FAILED", "HOSTKEY_CHANGED", "NOT_ROOT", "OS_UNSUPPORTED", "NO_EGRESS_IP",
  "PROXY_FAILED", "PORT_BUSY", "FIREWALL_FAILED", "KEY_INSTALL_FAILED", "KEY_LOGIN_FAILED", "SSHD_FAILED",
  "PASSWORD_STILL_ON", "CHECK_FAILED", "STORE_FAILED", "NOT_CONFIGURED", "OTHER_VDS", "REMOVE_FAILED", "INTERNAL",
] as const
export type VdsErrorCode = (typeof VDS_ERROR_CODES)[number]

export class VdsError extends Error {
  constructor(readonly code: VdsErrorCode, readonly detail: string = "") {
    super(code)
    this.name = "VdsError"
  }
}

export interface VdsStepView {
  id: VdsStepId
  status: VdsStepStatus
  /** Short facts the step learned (OS, ports, IP): shown muted under the step. */
  info: string
}

export interface VdsJobView {
  kind: VdsJobKind
  running: boolean
  host: string
  steps: VdsStepView[]
  error: { step: VdsStepId; code: VdsErrorCode; detail: string } | null
  startedAt: number
  finishedAt: number | null
}

/** What is known about the VDS this server set up (never a secret). */
export interface VdsConfiguredView {
  host: string
  port: number
  user: string
  proxyPort: number
  osName: string
  egressIp: string
  hostKeyFingerprint: string
  /** The proxy is installed and was verified; false after a failed or interrupted run. */
  ready: boolean
  updatedAt: number
}

export interface VdsStatusView {
  job: VdsJobView | null
  configured: VdsConfiguredView | null
  encryptionAvailable: boolean
}

export interface VdsSetupInput {
  host: string
  port: number
  user: string
  /** Used once and dropped; never stored. */
  password?: string
  /** An OpenSSH/PEM private key without a passphrase, used instead of the password. */
  privateKey?: string
}

const HOSTNAME = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i
const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/
const IPV6 = /^[0-9a-f:]+$/i

/** The host without brackets, or null when it is neither an IP nor a host name. */
export function normalizeVdsHost(raw: string): string | null {
  const text = raw.trim().replace(/^\[|\]$/g, "")
  if (!text) return null
  if (IPV4.test(text)) return text
  if (text.includes(":")) return IPV6.test(text) && text.length <= 45 ? text.toLowerCase() : null
  return HOSTNAME.test(text) ? text.toLowerCase() : null
}

export function isValidVdsUser(user: string): boolean {
  return /^[a-z_][a-z0-9_-]{0,31}$/i.test(user)
}

/** `socks5h://host:port` the egress proxy setting gets (IPv6 in brackets). */
export function vdsProxyUrl(host: string, port: number): string {
  return `socks5h://${host.includes(":") ? `[${host}]` : host}:${port}`
}
