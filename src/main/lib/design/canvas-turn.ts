/** Turns at writing the canvas of a working copy: the agents' tool and the owner's own changes of the layout stand in one line. */

// one writer per working copy at a time (the store's own lock is taken inside each write, so it cannot wrap the whole call)
const mutex = new Map<string, Promise<unknown>>()
/** A call that has not ended in this time is lost (its own limits are far shorter): the ones behind it go on instead of waiting for ever. */
export const CANVAS_TURN_MS = 5 * 60_000
export function exclusive<T>(root: string, fn: () => Promise<T>, turnMs = CANVAS_TURN_MS): Promise<T> {
  const prev = mutex.get(root) ?? Promise.resolve()
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<void>((resolve) => { timer = setTimeout(resolve, turnMs); timer.unref?.() })
  const turn = Promise.race([prev, late]).then(() => clearTimeout(timer), () => clearTimeout(timer))
  const next = turn.then(fn)
  mutex.set(root, next.catch(() => undefined))
  return next
}

/** Waits for the writes already asked for, without taking a turn: pictures and reads never hold up the calls behind them. */
export async function writesDone(root: string, turnMs = CANVAS_TURN_MS): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<void>((resolve) => { timer = setTimeout(resolve, turnMs); timer.unref?.() })
  await Promise.race([mutex.get(root), late])
  clearTimeout(timer)
}
