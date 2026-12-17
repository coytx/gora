/**
 * Sending files from this device into a project folder on the machine the project lives on (Files tab: a drop of
 * Finder files on the tree, the Upload button). The server side is `files.uploadChunk` (main/lib/project-upload.ts):
 * the file goes in 1 MiB chunks, so one request stays small whatever the file, and a file over the limit is
 * refused here before a byte is sent.
 */

/** Bytes per request (raw; base64 makes it a third more). */
export const UPLOAD_CHUNK_BYTES = 1024 * 1024
/** Same limit as the server's (main/lib/project-upload.ts). */
export const UPLOAD_MAX_BYTES = 200 * 1024 * 1024
/** A dropped folder is cut off after this many files. */
export const UPLOAD_MAX_FILES = 2000

export interface UploadItem {
  file: File
  /** Folders of a dropped directory above the file ("set/inner"), "" for a loose file. */
  relativeDir: string
}

export interface UploadChunkRequest {
  dir: string
  relativeDir?: string
  name: string
  uploadId: string
  offset: number
  size: number
  base64: string
}

export interface UploadTransport {
  chunk(request: UploadChunkRequest): Promise<{ received: number; done: boolean; name?: string; skipped?: boolean }>
  discard(request: { dir: string; relativeDir?: string; uploadId: string }): Promise<unknown>
}

export interface UploadProgress {
  /** Files finished so far (sent whole). */
  filesDone: number
  files: number
  bytesSent: number
  bytes: number
  /** The file in flight. */
  current: string
}

export interface UploadSummary {
  uploaded: string[]
  /** Files refused or failed, with the reason. */
  failed: Array<{ name: string; reason: "tooBig" | "error"; message?: string }>
  cancelled: boolean
}

export function toBase64(bytes: Uint8Array): string {
  let binary = ""
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(binary)
}

function uploadIdOf(): string {
  const random = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID().replace(/-/g, "") : `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`
  return `up_${random}`.slice(0, 40)
}

/** Send every item into `dir` (relative to the project, "" = its root), one file after another. */
export async function uploadItems(
  items: UploadItem[],
  options: { dir: string; transport: UploadTransport; onProgress?: (progress: UploadProgress) => void; signal?: AbortSignal; chunkBytes?: number; retries?: number },
): Promise<UploadSummary> {
  const chunkBytes = options.chunkBytes ?? UPLOAD_CHUNK_BYTES
  const retries = options.retries ?? 2
  const summary: UploadSummary = { uploaded: [], failed: [], cancelled: false }
  const sendable = items.filter((item) => {
    if (item.file.size <= UPLOAD_MAX_BYTES) return true
    summary.failed.push({ name: item.file.name, reason: "tooBig" })
    return false
  })
  const bytes = sendable.reduce((sum, item) => sum + item.file.size, 0)
  let bytesSent = 0
  let filesDone = 0
  const report = (current: string) => options.onProgress?.({ filesDone, files: sendable.length, bytesSent, bytes, current })
  report(sendable[0]?.file.name ?? "")

  for (const item of sendable) {
    const { file } = item
    const uploadId = uploadIdOf()
    const base = { dir: options.dir, ...(item.relativeDir ? { relativeDir: item.relativeDir } : {}), name: file.name, uploadId, size: file.size }
    let sent = 0
    try {
      // An empty file is one call with no bytes.
      do {
        if (options.signal?.aborted) { summary.cancelled = true; throw new DOMException("Cancelled", "AbortError") }
        const end = Math.min(file.size, sent + chunkBytes)
        const base64 = toBase64(new Uint8Array(await file.slice(sent, end).arrayBuffer()))
        let attempt = 0
        for (;;) {
          try {
            await options.transport.chunk({ ...base, offset: sent, base64 })
            break
          } catch (error) {
            // An out-of-step upload (CONFLICT) or a refusal does not get better by repeating.
            const code = (error as { data?: { code?: string } })?.data?.code
            if (attempt >= retries || code === "CONFLICT" || code === "BAD_REQUEST" || code === "FORBIDDEN" || code === "PAYLOAD_TOO_LARGE") throw error
            attempt += 1
          }
        }
        bytesSent += end - sent
        sent = end
        report(file.name)
      } while (sent < file.size)
      filesDone += 1
      summary.uploaded.push(item.relativeDir ? `${item.relativeDir}/${file.name}` : file.name)
      report(file.name)
    } catch (error) {
      void options.transport.discard({ dir: options.dir, ...(item.relativeDir ? { relativeDir: item.relativeDir } : {}), uploadId }).catch(() => {})
      if (summary.cancelled) break
      bytesSent -= sent
      summary.failed.push({ name: file.name, reason: "error", message: error instanceof Error ? error.message : String(error) })
    }
  }
  return summary
}

// ── What a drop holds ──

interface EntryLike { isFile: boolean; isDirectory: boolean; name: string; file?: (ok: (file: File) => void, fail: (error: unknown) => void) => void; createReader?: () => { readEntries: (ok: (entries: EntryLike[]) => void, fail: (error: unknown) => void) => void } }

async function walkEntry(entry: EntryLike, relativeDir: string, out: UploadItem[]): Promise<void> {
  if (out.length >= UPLOAD_MAX_FILES) return
  if (entry.isFile && entry.file) {
    const file = await new Promise<File>((ok, fail) => entry.file!(ok, fail))
    out.push({ file, relativeDir })
    return
  }
  if (entry.isDirectory && entry.createReader) {
    const reader = entry.createReader()
    const here = relativeDir ? `${relativeDir}/${entry.name}` : entry.name
    for (;;) {
      const batch = await new Promise<EntryLike[]>((ok, fail) => reader.readEntries(ok, fail))
      if (batch.length === 0) break
      for (const child of batch) await walkEntry(child, here, out)
    }
  }
}

/** The files (and the files inside dropped folders) of a drop, with the folders they sit in. */
export async function collectDropped(transfer: Pick<DataTransfer, "items" | "files">): Promise<UploadItem[]> {
  // The entries must be taken while the event is still being handled: the list empties after it.
  const entries: EntryLike[] = []
  for (const item of Array.from(transfer.items ?? [])) {
    if (item.kind !== "file") continue
    const entry = (item as DataTransferItem & { webkitGetAsEntry?: () => EntryLike | null }).webkitGetAsEntry?.()
    if (entry) entries.push(entry)
  }
  const loose = Array.from(transfer.files ?? [])
  const out: UploadItem[] = []
  if (entries.length === 0) return loose.map((file) => ({ file, relativeDir: "" }))
  for (const entry of entries) {
    try { await walkEntry(entry, "", out) } catch { /* an unreadable entry is left out */ }
  }
  return out
}

/** The folder a drop or the button fills: the one under the pointer, the cursor's, else the project's root. */
export function uploadTargetDir(target: { path: string; type: "file" | "folder" } | null): string {
  if (!target) return ""
  if (target.type === "folder") return target.path
  const slash = target.path.lastIndexOf("/")
  return slash < 0 ? "" : target.path.slice(0, slash)
}

/** True when a drag carries files from outside the app (not a drag of the tree's own rows). */
export function dragHasFiles(types: ReadonlyArray<string> | DOMStringList | undefined): boolean {
  return Array.from(types ?? []).includes("Files")
}
