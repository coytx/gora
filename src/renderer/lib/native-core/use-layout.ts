/**
 * A drawing's layout behind the switch. «off»: computed while drawing, as it always was. «on»: computed in the worker; until the
 * answer is there the previous one stays, with the inputs it was made from, so nothing moves; an answer for inputs that are gone
 * is dropped. «shadow»: «off», and the worker's answer is compared and timed.
 */
import { useEffect, useMemo, useRef, useState } from "react"
import { runLayoutJob, type LayoutAnswer, type LayoutEngines, type LayoutJob } from "../../features/structure/canvas/layout-job"
import { layoutClient, StaleLayout } from "./layout-client"
import { nativeMode } from "./mode"
import { firstDifference, reportFailure, reportShadow, timed } from "./report"

export interface Laid<T> extends LayoutAnswer {
  key: string
  inputs: T
  /** How long the computation took. */
  ms: number
}

/**
 * `key` says when to lay out again (null: not yet). Returns the layout and the inputs to draw it with: the current ones when the
 * layout is theirs, else those it was made from.
 */
export function useLayout<T>(key: string | null, inputs: T, jobOf: (inputs: T) => LayoutJob, engines: LayoutEngines): { laid: Laid<T> | null; inputs: T } {
  const [mode] = useState(nativeMode)
  const client = mode === "off" ? null : layoutClient()
  const apart = mode === "on" && !client!.dead
  const channel = useRef({})
  const here = (of: T, forKey: string, job = jobOf(of)): Laid<T> => {
    const { value, ms } = timed(() => runLayoutJob(job, engines))
    return { key: forKey, inputs: of, ...value, ms }
  }
  // what the key stands for is folded into it
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const now = useMemo(() => (apart || key === null ? null : here(inputs, key)), [key, apart])
  const [done, setDone] = useState<Laid<T> | null>(null)
  useEffect(() => {
    if (!apart || key === null) return
    let current = true
    const job = jobOf(inputs)
    client!.run(job, channel.current).then(
      ({ answer, ms }) => { if (current) setDone({ key, inputs, ...answer, ms }) },
      (error) => {
        if (!current || error instanceof StaleLayout) return
        reportFailure("layout", error)
        setDone(here(inputs, key, job))
      },
    )
    return () => { current = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, apart])
  useEffect(() => {
    if (mode !== "shadow" || !now || client!.dead) return
    client!.run(jobOf(now.inputs), channel.current).then(
      ({ answer, ms }) => reportShadow(now.grid ? "layoutGrid" : "layoutStructure", now.ms, ms, firstDifference({ result: now.result, grid: now.grid }, answer)),
      (error) => { if (!(error instanceof StaleLayout)) reportFailure("layout", error) },
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [now])
  const laid = key === null ? null : apart ? done : now
  return { laid, inputs: !laid || laid.key === key ? inputs : laid.inputs }
}
