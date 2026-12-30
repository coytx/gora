/**
 * The RRULE subset reminders use (RFC 5545): FREQ=DAILY|WEEKLY|MONTHLY|YEARLY,
 * INTERVAL, BYDAY (weekly), BYMONTHDAY (see pinMonthDay), COUNT, UNTIL. Occurrences keep their wall-clock
 * time in the reminder's IANA time zone across DST changes.
 */
import { addDays, daysInMonth, fromWall, wallIn, weekdayOf, type Wall } from "../../../shared/wall-clock"

export type Freq = "DAILY" | "WEEKLY" | "MONTHLY" | "YEARLY"
export interface ParsedRule { freq: Freq; interval: number; byDay: number[] | null; byMonthDay: number | null; count: number | null; until: number | null }

const WEEKDAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"]

export function parseRRule(raw: string): ParsedRule {
  const fields = new Map<string, string>()
  for (const part of raw.replace(/^RRULE:/i, "").split(";")) {
    const [key, value] = part.split("=")
    if (key && value) fields.set(key.trim().toUpperCase(), value.trim().toUpperCase())
  }
  const freq = fields.get("FREQ") as Freq | undefined
  if (!freq || !["DAILY", "WEEKLY", "MONTHLY", "YEARLY"].includes(freq)) throw new Error("RRULE needs FREQ=DAILY|WEEKLY|MONTHLY|YEARLY")
  const interval = Number(fields.get("INTERVAL") ?? 1)
  if (!Number.isInteger(interval) || interval < 1 || interval > 1000) throw new Error("RRULE INTERVAL must be 1..1000")
  const byDayRaw = fields.get("BYDAY")
  const byDay = byDayRaw ? byDayRaw.split(",").map((d) => WEEKDAYS.indexOf(d.slice(-2))) : null
  if (byDay?.some((d) => d < 0)) throw new Error("RRULE BYDAY must use SU,MO,TU,WE,TH,FR,SA")
  const monthDay = Number(fields.get("BYMONTHDAY"))
  const byMonthDay = Number.isInteger(monthDay) && monthDay >= 1 && monthDay <= 31 ? monthDay : null
  const count = fields.has("COUNT") ? Number(fields.get("COUNT")) : null
  if (count !== null && (!Number.isInteger(count) || count < 1)) throw new Error("RRULE COUNT must be positive")
  const untilRaw = fields.get("UNTIL")
  let until: number | null = null
  if (untilRaw) {
    const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z?)?$/.exec(untilRaw)
    if (!m) throw new Error("RRULE UNTIL must be YYYYMMDD or YYYYMMDDTHHMMSSZ")
    until = Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, m[4] ? +m[4] : 23, m[5] ? +m[5] : 59, m[6] ? +m[6] : 59)
  }
  return { freq, interval, byDay: byDay && byDay.length ? [...new Set(byDay)].sort() : null, byMonthDay, count, until }
}

/** Shorthand recurrences the UI and tools accept, as RRULE strings. */
export function recurrenceToRRule(recurrence: string | null | undefined, weekday?: number): string | null {
  if (!recurrence || recurrence === "none") return null
  if (recurrence === "daily") return "FREQ=DAILY"
  if (recurrence === "weekdays") return "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR"
  if (recurrence === "weekly") return weekday === undefined ? "FREQ=WEEKLY" : `FREQ=WEEKLY;BYDAY=${WEEKDAYS[weekday]}`
  if (recurrence === "monthly") return "FREQ=MONTHLY"
  if (recurrence === "yearly") return "FREQ=YEARLY"
  parseRRule(recurrence)
  return recurrence.replace(/^RRULE:/i, "")
}

/** BYMONTHDAY, but only while `date` is that day (clamped to its month): a due date the owner moved keeps its own day. */
const pinnedDay = (rule: ParsedRule, date: Wall): number | null =>
  rule.byMonthDay !== null && date.d === Math.min(rule.byMonthDay, daysInMonth(date.y, date.mo)) ? rule.byMonthDay : null

/**
 * The rule with its day of month written down, for whoever stores the next due time: a short month clamps that time (31 January
 * becomes 28 February), and the day would be lost with it. Rules that never clamp are returned as they are.
 */
export function pinMonthDay(rule: string, current: number, timeZone = "UTC"): string {
  const r = parseRRule(rule)
  if (r.freq !== "MONTHLY" && r.freq !== "YEARLY") return rule
  const date = wallIn(current, timeZone)
  const day = pinnedDay(r, date) ?? date.d
  if (day <= 28 || (r.freq === "YEARLY" && date.mo !== 2)) return rule
  return `${rule.replace(/;BYMONTHDAY=[^;]*/i, "")};BYMONTHDAY=${day}`
}

/**
 * The occurrence after `current` (the reminder's present due time), or null
 * when the rule is exhausted. `doneCount` = occurrences already completed
 * (including `current`) for COUNT.
 */
export function nextOccurrence(rule: string, current: number, timeZone = "UTC", doneCount = 1, anchor = current): number | null {
  const r = parseRRule(rule)
  if (r.count !== null && doneCount >= r.count) return null
  const base = wallIn(current, timeZone)
  const start = wallIn(anchor, timeZone)
  let next: Wall
  if (r.freq === "DAILY") next = addDays(base, r.interval)
  else if (r.freq === "WEEKLY") {
    if (!r.byDay) next = addDays(base, 7 * r.interval)
    else {
      // Walk forward day by day; weeks are counted from the anchor's week (Monday-based).
      const weekIndex = (w: Wall) => Math.floor((Date.UTC(w.y, w.mo - 1, w.d) - Date.UTC(start.y, start.mo - 1, start.d - ((weekdayOf(start) + 6) % 7))) / 604_800_000)
      next = base
      for (let i = 0; i < 7 * r.interval + 7; i++) {
        next = addDays(next, 1)
        if (r.byDay.includes(weekdayOf(next)) && weekIndex(next) % r.interval === 0) break
      }
    }
  } else {
    // Monthly/yearly keep the pinned or the anchor's day of month, clamped to short months.
    const months = r.freq === "MONTHLY" ? r.interval : 12 * r.interval
    const total = base.y * 12 + (base.mo - 1) + months
    const y = Math.floor(total / 12), mo = (total % 12) + 1
    next = { ...base, y, mo, d: Math.min(pinnedDay(r, base) ?? start.d, daysInMonth(y, mo)) }
  }
  const ms = fromWall(next, timeZone)
  if (r.until !== null && ms > r.until) return null
  return ms
}

/** Occurrences in [from, to] starting at `first` (for upcoming feeds); bounded. */
export function occurrencesBetween(rule: string | null, first: number, from: number, to: number, timeZone = "UTC", limit = 200): number[] {
  if (!rule) return first >= from && first <= to ? [first] : []
  const out: number[] = []
  let current: number | null = first, n = 1
  while (current !== null && current <= to && out.length < limit && n < 5000) {
    if (current >= from) out.push(current)
    current = nextOccurrence(rule, current, timeZone, n, first)
    n++
  }
  return out
}
