import type { Board } from "../../../../../shared/design-canvas/model"
import { qaRev } from "../../../../../shared/design-canvas/qa"

export type QaState = "ok" | "warn" | "bad" | "stale" | "none"
export interface QaLine { id: "check" | "light" | "dark" | "critic"; state: QaState; count?: number }

/**
 * What the board's record of checks (qa.ts) says, for the owner: the layout check, the picture in each theme and the critic, each
 * «в порядке», with a count, stale (the board changed after it) or missing. The critic's line appears only when the critic ran.
 */
export function boardQaLines(board: Board): QaLine[] {
  const rev = qaRev(board)
  const qa = board.header.qa
  const out: QaLine[] = []
  const c = qa?.check
  if (!c || !c.measured) out.push({ id: "check", state: "none" })
  else if (c.rev !== rev) out.push({ id: "check", state: "stale" })
  else if (c.errors > 0) out.push({ id: "check", state: "bad", count: c.errors })
  else if (c.warns > 0) out.push({ id: "check", state: "warn", count: c.warns })
  else out.push({ id: "check", state: "ok" })
  for (const theme of ["light", "dark"] as const) {
    const s = qa?.shots?.[theme]
    out.push({ id: theme, state: !s ? "none" : s.rev !== rev ? "stale" : "ok" })
  }
  const k = qa?.critic
  if (k) out.push(k.rev !== rev ? { id: "critic", state: "stale" } : k.blockers > 0 ? { id: "critic", state: "bad", count: k.blockers } : k.majors > 0 ? { id: "critic", state: "warn", count: k.majors } : { id: "critic", state: "ok" })
  return out
}

/** Nothing recorded at all: the panel says so in one line instead of four «нет». */
export const qaEmpty = (lines: readonly QaLine[]): boolean => lines.every((l) => l.state === "none")
