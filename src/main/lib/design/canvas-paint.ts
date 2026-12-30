/**
 * Board pictures for Node's viewers from the painter in `gora-core` (`paint.*`, switch `paint`). The canvas tool and the design
 * tool running there draw with it by themselves; this is for what is still asked here.
 */
import { nativeCall, NativeError, nativeModeFor } from "../native"
import { noteFallback } from "../native/health"

/** One picture of a stored board: the fields of `paint.draw` (`core/services/paint.rs`). */
export interface PaintAsk {
  root: string
  id: string
  theme: "light" | "dark"
  /** The pictures of every board go into the document, as in `canvas.viewPage`. */
  all?: boolean
  scale?: number
  band?: { top: number; height: number }
  /** The whole board as bands of this height, from one layout. */
  bandHeight?: number
  /** At the root's stored size. */
  stored?: boolean
  /** Only these boards make the document. */
  boards?: string[]
}

export interface Painted { width: number; total: number; parts: Array<{ png: Buffer; height: number }> }

const TIMEOUT_MS = 30_000

/** `null`: the browser draws this one, as before (switch off, something the painter would not draw alike, or it failed). */
export async function paintBoard(ask: PaintAsk): Promise<Painted | null> {
  if (nativeModeFor("paint", "paint.draw") !== "on") return null
  try {
    const { value, body } = await nativeCall<{ declined?: string; width: number; total: number; parts: Array<{ height: number; length: number }> }>("paint.draw", ask, { timeoutMs: TIMEOUT_MS })
    if (value.declined !== undefined) {
      noteFallback("paint")
      return null
    }
    let at = 0
    return { width: value.width, total: value.total, parts: value.parts.map((p) => ({ height: p.height, png: body.subarray(at, (at += p.length)) })) }
  } catch (error) {
    if (!(error instanceof NativeError)) throw error
    noteFallback("paint")
    return null
  }
}

/** Shadow: the painter draws beside the browser's picture `png` and logs how the two compare. It decides how often. */
export function paintShadow(ask: PaintAsk, png: Buffer, ms: number): void {
  if (nativeModeFor("paint", "paint.compare") !== "shadow") return
  void nativeCall("paint.compare", { ...ask, ms: Math.round(ms) }, { body: png, timeoutMs: TIMEOUT_MS }).catch(() => undefined)
}
