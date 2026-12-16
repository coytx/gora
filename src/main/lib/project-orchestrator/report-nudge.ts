/**
 * A light check on a completed task report: when its own nextSteps name a defect that sounds like it sits in
 * the task's scope (overlap, failing, red, broken, не работает ...), the agent gets ONE nudge back to fix it or
 * to say why it is not its own. The check never repeats for the same task, so a report is never blocked forever.
 */
// i18n-ignore: patterns over agent report text, not interface text
const OWN_DEFECT_WORDS = /overlap|\bfail(s|ed|ing)?\b|\bred\b|broken|\bbroke\b|doesn'?t work|not working|не работа|перекрыва|перекрыт|сломан|падает|падают|упал/i
/** Items that already say why they are not the task's own are left alone. */
// i18n-ignore: patterns over agent report text, not interface text
const OWN_DEFECT_JUSTIFIED = /out of scope|outside (my|the|this) (task'?s? )?scope|not (mine|my scope)|blocked on|belongs to|pre-?existing|вне (моей |зоны|скоупа|задачи)|не моя|не в моей|блокиру|ждёт|ждет/i

const nudged = new Set<string>()

export function ownDefectNudge(taskId: string, nextSteps: unknown): Record<string, unknown> | null {
  if (nudged.has(taskId) || !Array.isArray(nextSteps)) return null
  const hits = nextSteps.filter((item): item is string =>
    typeof item === "string" && OWN_DEFECT_WORDS.test(item) && !OWN_DEFECT_JUSTIFIED.test(item))
  if (hits.length === 0) return null
  nudged.add(taskId)
  return {
    ok: false,
    recorded: false,
    error: "The report was not recorded. Your nextSteps name defects that look like they are in your own scope: " +
      hits.slice(0, 5).map((item) => `«${item.slice(0, 160)}»`).join("; ") +
      ". A defect your own checks found inside your scope is fixed before you report completed. Fix it and report again; or, if it is really outside your scope or blocked on someone else, call task_report again with each such item saying why it is not yours (or use status partial). This check runs once: the next report is accepted as it is.",
  }
}

export function resetOwnDefectNudge(): void {
  nudged.clear()
}
