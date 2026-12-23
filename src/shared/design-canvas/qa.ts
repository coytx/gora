/**
 * The record of a board's checks and the gate on «done» (HARNESS-DIAG П5): `status=review` is refused unless the board carries a layout
 * check without errors AND a picture in both themes, both taken at the CURRENT content (`qaRev`), and the critic (when it ran at this
 * content) found no blocker. Any edit changes the content rev, so every record goes stale by itself and nothing has to clear it.
 * Pure: no clock, no files; the caller passes `now`.
 */
import { nodeLine } from "./format"
import type { Board, BoardQa, CanvasNode } from "./model"
import { componentRevs } from "./uikit"

/** A hash of what is drawn (the nodes), not of where the board stands on the canvas, its status or its record. */
export const qaRev = (board: Board): string => nodesRev(board.nodes)
export function nodesRev(nodes: readonly CanvasNode[]): string {
  const text = nodes.map(nodeLine).join("\n")
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 2654435761)
    h2 = Math.imul(h2 ^ c, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return ((h2 >>> 0).toString(16).padStart(8, "0") + (h1 >>> 0).toString(16).padStart(8, "0")).slice(0, 12)
}

/** The components of the board as they are now, remembered as seen (`light`, `dark`) or judged (`critic`). */
const seen = (board: Board, how: "light" | "dark" | "critic"): Pick<BoardQa, "comps"> => {
  const revs = componentRevs(board, nodesRev)
  return Object.keys(revs).length ? { comps: { ...(board.header.qa?.comps ?? {}), [how]: revs } } : {}
}
const withQa = (board: Board, qa: BoardQa): Board => ({ ...board, header: { ...board.header, qa } })

export function recordCheck(board: Board, r: { errors: number; warns: number; measured: boolean }, now: number): Board {
  return withQa(board, { ...(board.header.qa ?? {}), check: { rev: qaRev(board), errors: r.errors, warns: r.warns, measured: r.measured, at: now } })
}
export function recordShot(board: Board, theme: "light" | "dark", scale: number, now: number): Board {
  const old = board.header.qa
  return withQa(board, { ...(old ?? {}), shots: { ...(old?.shots ?? {}), [theme]: { rev: qaRev(board), scale, at: now } }, ...seen(board, theme) })
}
export function recordCritic(board: Board, r: { blockers: number; majors: number; summary: string }, now: number): Board {
  return withQa(board, { ...(board.header.qa ?? {}), critic: { rev: qaRev(board), blockers: r.blockers, majors: r.majors, at: now, summary: r.summary.slice(0, 4000), rounds: (board.header.qa?.critic?.rounds ?? 0) + 1 }, ...seen(board, "critic") })
}

export interface Gate { ok: boolean; reasons: string[] }

/** Whether a board may go to `review`. The reasons say what to do, in the order to do it. */
export function reviewGate(board: Board): Gate {
  const rev = qaRev(board)
  const qa = board.header.qa
  const reasons: string[] = []
  const c = qa?.check
  if (!c) reasons.push("no layout check is recorded: run check {board} (it needs the headless browser)")
  else if (c.rev !== rev) reasons.push("the board changed after the last check: run check {board} again")
  else if (!c.measured) reasons.push("the last check could not lay the board out (no browser): the layout rules did not run, so it does not count")
  else if (c.errors > 0) reasons.push(`the last check found ${c.errors} error${c.errors > 1 ? "s" : ""}: fix them (check {board, fix:\"safe\"} repairs some) and check again`)
  for (const theme of ["light", "dark"] as const) {
    const s = qa?.shots?.[theme]
    if (!s) reasons.push(`no picture in the ${theme} theme: shot {board} and look at it`)
    else if (s.rev !== rev) reasons.push(`the ${theme} picture is older than the last edit: shot {board} again and look at it`)
  }
  const k = qa?.critic
  if (k && k.rev === rev && k.blockers > 0) reasons.push(`the critic found ${k.blockers} blocker${k.blockers > 1 ? "s" : ""}: ${k.summary.slice(0, 300)}`)
  return { ok: reasons.length === 0, reasons }
}
