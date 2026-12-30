/**
 * The turn at `.gora/design` between this process and `gora-core`. While the sidecar writes there (`canvas` and `design`
 * on), a read-change-write step of TypeScript holds the sidecar's own turn (`canvas.turn`); else it waits for what the
 * sidecar has not finished: a call given up on, or one under way when a switch or a pause moved the work here.
 */
import { AsyncResource } from "node:async_hooks"
import { coreTurn, inCoreTurn, nativeAvailable, nativeCall, nativeCore, nativeUnfinished, registerHostHandler } from "../native"
import { inHostCall } from "../native/client"
import { paused } from "../native/health"
import { watched } from "../native/heartbeat"
import { nativeMode } from "../native/switches"
import { folderGate } from "./canvas-turn"

const DESIGN_METHOD = /^(canvas|canvas_tool|design)\./
/** A whole agent call may run here when gora-core could not take it. */
const TURN_MS = 20 * 60_000

const unfinished = (): Promise<unknown> | null => nativeUnfinished((method) => DESIGN_METHOD.test(method))
const sidecarWrites = (): boolean => nativeMode("canvas") === "on" && nativeAvailable("canvas.turn") && !paused("canvas")
/** A step that already stands in the line, or is part of a call of gora-core that waits for it. */
const inside = (): boolean => inCoreTurn() || inHostCall()

const steps = new Map<number, () => Promise<unknown>>()
let tokens = 0
let registered = false

async function inTurn<T>(root: string, step: () => Promise<T>): Promise<T> {
  if (!registered) {
    registerHostHandler("canvas.turn.held", async (call) => { await steps.get((call.params as { call: number }).call)?.(); return { value: null } })
    registered = true
  }
  const token = ++tokens
  const scope = { open: true }
  let run: Promise<T> | undefined
  // in the caller's own context, or a lock it holds here would not be seen as held
  const go = AsyncResource.bind((): Promise<T> => (run ??= coreTurn.run(scope, async () => { try { return await step() } finally { scope.open = false } })))
  steps.set(token, () => go().catch(() => undefined))
  try {
    await watched(nativeCore(), () => nativeCall("canvas.turn", { root, call: token }, { feature: "canvas", timeoutMs: TURN_MS }))
  } catch {
    // the turn was never held, or ended with its process: the step is TypeScript's to do, after whatever still runs there
    if (!run) await unfinished()
  } finally {
    steps.delete(token)
  }
  return go()
}

folderGate.before = () => (inside() || sidecarWrites() ? null : unfinished())
folderGate.step = (root, step) => {
  if (inside()) return step()
  if (sidecarWrites()) return inTurn(root, step)
  const wait = unfinished()
  return wait ? wait.then(step) : step()
}
