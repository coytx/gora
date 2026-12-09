/** Resumable artifact download into a staging directory, verified by size and sha256 before it counts. */
import { createReadStream, createWriteStream } from "node:fs"
import { mkdir, rename, rm, stat } from "node:fs/promises"
import { dirname } from "node:path"
import { createHash } from "node:crypto"

export type ResourceFetch = (path: string, init?: { method?: string; headers?: Record<string, string>; signal?: AbortSignal }) => Promise<Response>

export class DownloadError extends Error {
  constructor(readonly code: "http" | "size" | "sha256" | "aborted", message: string) {
    super(message)
    this.name = "DownloadError"
  }
}

export interface DownloadOptions {
  fetchResource: ResourceFetch
  path: string
  dest: string
  size: number
  sha256: string
  signal?: AbortSignal
  /** Abort when no byte arrives for this long (a stalled connection). Off by default. */
  idleTimeoutMs?: number
  onProgress?: (received: number, total: number) => void
}

/**
 * Downloads to `<dest>.part`, resuming with `Range` when a partial file exists
 * (206 appends; 200 restarts; 416 means the partial is complete or bogus). On
 * success the file is renamed to `dest`. A wrong size or hash deletes the partial.
 */
export async function downloadArtifact(options: DownloadOptions): Promise<void> {
  const { dest, size } = options
  const part = `${dest}.part`
  await mkdir(dirname(dest), { recursive: true })
  let have = (await stat(part).catch(() => null))?.size ?? 0
  if (have > size) { await rm(part, { force: true }); have = 0 }

  if (have < size) {
    let response = await options.fetchResource(options.path, { headers: have > 0 ? { Range: `bytes=${have}-` } : {}, signal: options.signal })
    if (response.status === 416) {
      await rm(part, { force: true })
      have = 0
      response = await options.fetchResource(options.path, { signal: options.signal })
    }
    if (response.status !== 200 && response.status !== 206) throw new DownloadError("http", `server answered ${response.status}`)
    if (response.status === 200) have = 0
    if (!response.body) throw new DownloadError("http", "empty response")
    const out = createWriteStream(part, { flags: have > 0 ? "a" : "w", mode: 0o600 })
    let received = have
    try {
      const reader = response.body.getReader()
      for (;;) {
        if (options.signal?.aborted) throw new DownloadError("aborted", "download cancelled")
        const { done, value } = await readWithIdleTimeout(reader, options.idleTimeoutMs)
        if (done) break
        received += value.byteLength
        if (received > size) throw new DownloadError("size", "download is larger than the manifest says")
        if (!out.write(value)) await new Promise<void>((resolve) => out.once("drain", resolve))
        options.onProgress?.(received, size)
      }
    } finally {
      await new Promise<void>((resolve) => out.end(resolve))
    }
  }

  const finalSize = (await stat(part).catch(() => null))?.size ?? 0
  if (finalSize !== size) throw new DownloadError("size", `got ${finalSize} bytes, expected ${size}`)
  if ((await sha256File(part)) !== options.sha256) {
    await rm(part, { force: true })
    throw new DownloadError("sha256", "downloaded file does not match the signed hash")
  }
  await rename(part, dest)
  options.onProgress?.(size, size)
}

async function readWithIdleTimeout(reader: ReadableStreamDefaultReader<Uint8Array>, idleMs: number | undefined): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (!idleMs) return reader.read()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => { reject(new DownloadError("http", `no data for ${Math.round(idleMs / 1000)} s`)); void reader.cancel().catch(() => {}) }, idleMs) }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
  return hash.digest("hex")
}
