import { type ContextReport, normalizeContextReport } from "../../../shared/context-breakdown"

/**
 * Asks a live SDK query for its context usage (the data of /context). Newer SDK versions answer `getContextUsage()`; the
 * pinned one has no such method, and then the panel estimates instead. Never throws and never waits long: the turn must end.
 */
export async function readContextReport(query: unknown, timeoutMs = 1500): Promise<ContextReport | null> {
  const ask = (query as { getContextUsage?: () => Promise<unknown> } | null)?.getContextUsage
  if (typeof ask !== "function") return null
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const answer = await Promise.race([
      ask.call(query),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs) }),
    ])
    return normalizeContextReport(answer)
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}
