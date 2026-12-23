import { useCallback, useEffect, useRef, useState } from "react"

export interface Size { w: number; h: number }
export type Sizes = ReadonlyMap<string, Size>

const PREFIX = "gora.canvasSizes:"
const MAX_REMEMBERED = 600

function readSizes(key: string | undefined): Sizes {
  if (!key) return new Map()
  try {
    const raw = JSON.parse(localStorage.getItem(PREFIX + key) ?? "{}") as Record<string, unknown>
    return new Map(Object.entries(raw).flatMap(([id, v]) => (Array.isArray(v) && v.length === 2 && v.every((n) => typeof n === "number" && n > 0) ? [[id, { w: v[0] as number, h: v[1] as number }] as const] : [])))
  } catch { return new Map() }
}

/**
 * How large the boards come out whose size their content decides (most screens an agent draws have a width and no height): only a drawing
 * tells. What was measured is remembered per project, so the next visit knows at once how far every screen reaches.
 */
export function useBoardSizes(key?: string): [Sizes, (next: Sizes) => void] {
  const [sizes, setSizes] = useState<Sizes>(() => readSizes(key))
  const timer = useRef(0)
  const note = useCallback((next: Sizes) => {
    setSizes(next)
    if (!key) return
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => {
      try { localStorage.setItem(PREFIX + key, JSON.stringify(Object.fromEntries([...next].filter(([, s]) => s.h > 0).slice(-MAX_REMEMBERED).map(([id, s]) => [id, [s.w, s.h]])))) } catch { /* private mode: measured again next time */ }
    }, 800)
  }, [key])
  useEffect(() => () => window.clearTimeout(timer.current), [])
  return [sizes, note]
}
