/** A release lock target is a short name the project picks («crm-prod»): lower-case letters, digits and . _ : / -. */
const LOCK_TARGET_MAX = 60

export function normalizeLockTarget(raw: unknown): string | null {
  if (typeof raw !== "string") return null
  const target = raw.trim().toLowerCase().replace(/\s+/g, "-")
  return /^[a-z0-9][a-z0-9._:/-]*$/.test(target) && target.length <= LOCK_TARGET_MAX ? target : null
}
