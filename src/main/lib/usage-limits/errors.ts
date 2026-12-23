import type { LimitFamily } from "../../../shared/usage-limits"
import { parseLimitError, withLimitTag, type LimitErrorInfo } from "../../../shared/usage-limits-parse"

/**
 * `debugInfo.limit` for an error chunk that is a provider's limit: parsed
 * here, where the provider printed its clock times (Codex prints this
 * machine's local time), so a client in another zone gets the right moment.
 */
export function limitErrorDebugInfo(text: string | null | undefined, family?: LimitFamily): { limit?: LimitErrorInfo } {
  const limit = parseLimitError(text, { now: Date.now() })
  if (!limit) return {}
  return { limit: { ...limit, family: limit.family ?? family ?? null } }
}

/**
 * A provider stopped on its limit, as agents read it (system prompt, tool
 * answers, task updates): English, the reset in the owner's time zone.
 * "limited until 10 Nov, 20:00 (Europe/Moscow): usage limit reached".
 */
export function limitedText(until: number | null, timeZone?: string | null): string {
  if (until == null) return "limited: usage limit reached, the provider did not say when it resets"
  const format = (zone: string) =>
    new Intl.DateTimeFormat("en-GB", { timeZone: zone, day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(until))
  let zone = timeZone || process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
  let at: string
  try {
    at = format(zone)
  } catch {
    zone = "UTC"
    at = format(zone)
  }
  return `limited until ${at} (${zone}): usage limit reached`
}

/**
 * An engine refused the owner's account itself (not a usage window): the subscription has no access to it, the login is
 * gone or the key is invalid. Such an engine takes no work until the owner fixes it, so routing leaves it for a while.
 */
export function isEngineAccessRefusal(text: string | null | undefined): boolean {
  if (!text) return false
  return /authentication required|subscription does not have access|does not have access to .{0,40}(right now|code)|upgrade your (plan|subscription)|(not|isn't) (logged|signed) in|log ?in required|invalid api key|api key (is )?(missing|invalid)/i.test(text)
}

/**
 * What a failed child run reports instead of a generic line: the provider's
 * own error text, with its limit (when it is one) tagged so the run row, the
 * parent's tool answer and the task list all read the same reset moment.
 * `fallback` is used when the provider printed nothing.
 */
export function childFailureText(providerText: string | null | undefined, fallback: string): string {
  const text = providerText?.replace(/\s+/g, " ").trim()
  if (!text) return fallback
  return withLimitTag(text, parseLimitError(text, { now: Date.now() }))
}
