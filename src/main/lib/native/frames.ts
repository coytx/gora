/**
 * The frames between the server and `gora-core` (native/crates/proto):
 * `u32 LE head length | u32 LE body length | head (JSON) | body (raw bytes)`.
 */
export const PROTOCOL_VERSION = 2
export const FRAME_LIMITS = { head: 64 * 1024 * 1024, body: 512 * 1024 * 1024 }

export class FrameError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "FrameError"
  }
}

/** The bytes to write, in order; the body is not copied. */
export function encodeFrame(head: object, body?: Uint8Array, limits = FRAME_LIMITS): Uint8Array[] {
  const json = Buffer.from(JSON.stringify(head))
  const size = body?.byteLength ?? 0
  if (json.length > limits.head || size > limits.body) throw new FrameError("a frame over the size limit")
  const start = Buffer.alloc(8 + json.length)
  start.writeUInt32LE(json.length, 0)
  start.writeUInt32LE(size, 4)
  json.copy(start, 8)
  return size > 0 ? [start, body!] : [start]
}

/**
 * Takes what the pipe delivers, however it is cut, and calls `onFrame` for every whole frame. Chunks are joined only when a
 * frame is complete, so a large body costs one copy. Throws on a frame over the limits or a head that is not an object.
 */
export function createFrameReader(onFrame: (head: Record<string, unknown>, body: Buffer) => void, limits = FRAME_LIMITS): (chunk: Buffer) => void {
  let chunks: Buffer[] = []
  let have = 0
  let need = 8
  let lengths: { head: number; body: number } | null = null

  const take = (size: number): Buffer => {
    const first = chunks[0]!
    if (first.length >= size) {
      chunks[0] = first.subarray(size)
      if (chunks[0].length === 0) chunks.shift()
      have -= size
      return first.subarray(0, size)
    }
    const out = Buffer.allocUnsafe(size)
    let at = 0
    while (at < size) {
      const chunk = chunks[0]!
      const used = Math.min(chunk.length, size - at)
      chunk.copy(out, at, 0, used)
      at += used
      if (used === chunk.length) chunks.shift()
      else chunks[0] = chunk.subarray(used)
    }
    have -= size
    return out
  }

  return (chunk) => {
    if (chunk.length === 0) return
    chunks.push(chunk)
    have += chunk.length
    while (have >= need) {
      if (!lengths) {
        const start = take(8)
        lengths = { head: start.readUInt32LE(0), body: start.readUInt32LE(4) }
        if (lengths.head > limits.head || lengths.body > limits.body) {
          chunks = []
          have = 0
          throw new FrameError("a frame over the size limit")
        }
        need = lengths.head + lengths.body
        continue
      }
      const headBytes = take(lengths.head)
      const body = lengths.body > 0 ? take(lengths.body) : Buffer.alloc(0)
      lengths = null
      need = 8
      let head: unknown
      try {
        head = JSON.parse(headBytes.toString("utf8"))
      } catch {
        throw new FrameError("a frame head that is not JSON")
      }
      if (!head || typeof head !== "object") throw new FrameError("a frame head that is not an object")
      onFrame(head as Record<string, unknown>, body)
    }
  }
}
