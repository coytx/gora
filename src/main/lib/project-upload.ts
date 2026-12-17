/**
 * Files from the owner's Mac into a project folder on the machine the project lives on («Файлы» tab: a drop of
 * Finder files on the tree, the Upload button). The bytes come in chunks through tRPC (a few MiB is the most a
 * request or a socket frame should carry), so the same path serves the desktop app, the web version and a phone.
 *
 * Every call carries the project folder (`projectPath`) and the folder inside it (`dir`, relative; `relativeDir`
 * for the folders of a dropped directory, created on the way). Nothing leaves the project: segments never hold
 * `..`, `\0` or a separator, and the real path of the target must stay inside the real path of the project (a
 * symlink out of it is refused). The chunks land in a hidden partial file next to the target; the last one
 * renames it to its name (`keepBoth` numbers a clash, `replace` overwrites, `skip` drops the upload).
 */
import { TRPCError } from "@trpc/server"
import { mkdir, open, realpath, rename, rm, stat } from "node:fs/promises"
import { join, sep } from "node:path"

/** The largest file one upload carries. */
export const PROJECT_UPLOAD_MAX_BYTES = 200 * 1024 * 1024
/** The largest chunk one call accepts (the app sends 1 MiB). */
export const PROJECT_UPLOAD_MAX_CHUNK_BYTES = 4 * 1024 * 1024

export type UploadConflict = "keepBoth" | "replace" | "skip"

export interface ProjectUploadChunk {
  projectPath: string
  /** Relative to the project ("" = its root). */
  dir: string
  /** Folders of a dropped directory below `dir`, created as needed. */
  relativeDir?: string
  name: string
  /** One id per file of one upload: the partial file is named after it. */
  uploadId: string
  offset: number
  /** The whole file's size. */
  size: number
  data: Buffer
  onConflict?: UploadConflict
}

export interface ProjectUploadResult {
  /** Bytes the server holds after this chunk. */
  received: number
  done: boolean
  /** Set when done: the name it got (a clash is numbered) and its path relative to the project. */
  name?: string
  path?: string
  skipped?: boolean
}

const UPLOAD_ID = /^[A-Za-z0-9_-]{8,64}$/

function bad(message: string): never {
  throw new TRPCError({ code: "BAD_REQUEST", message })
}

/** The path segments of a relative folder; throws on anything that could leave the project. */
export function safeSegments(value: string | undefined, label: string): string[] {
  if (!value) return []
  if (value.includes("\0") || value.includes("\\") || value.startsWith("/")) bad(`Invalid ${label}`)
  const parts = value.split("/").filter((part) => part.length > 0)
  for (const part of parts) {
    if (part === "." || part === ".." || part === ".git" || part.length > 255) bad(`Invalid ${label}`)
  }
  return parts
}

export function safeUploadName(name: string): string {
  if (!name || name.length > 255 || name.includes("/") || name.includes("\\") || name.includes("\0") || name === "." || name === "..") bad("Invalid file name")
  return name
}

/** `name`, `name (2)`, `name (3).ext`, … that does not exist in `dir` yet. */
async function freeName(dir: string, name: string): Promise<string> {
  const dot = name.lastIndexOf(".")
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""]
  for (let n = 1; n < 10_000; n++) {
    const candidate = n === 1 ? name : `${stem} (${n})${ext}`
    try { await stat(join(dir, candidate)) } catch { return candidate }
  }
  return `${stem} (${Date.now()})${ext}`
}

async function exists(path: string): Promise<boolean> {
  try { await stat(path); return true } catch { return false }
}

export async function writeProjectUploadChunk(input: ProjectUploadChunk): Promise<ProjectUploadResult> {
  const name = safeUploadName(input.name)
  if (!UPLOAD_ID.test(input.uploadId)) bad("Invalid upload id")
  if (!Number.isInteger(input.size) || input.size < 0 || input.size > PROJECT_UPLOAD_MAX_BYTES) {
    throw new TRPCError({ code: "PAYLOAD_TOO_LARGE", message: `A file may be at most ${Math.floor(PROJECT_UPLOAD_MAX_BYTES / 1024 / 1024)} MB` })
  }
  const { data, offset } = input
  if (!Number.isInteger(offset) || offset < 0 || data.length > PROJECT_UPLOAD_MAX_CHUNK_BYTES || offset + data.length > input.size) bad("Invalid chunk")

  const rootReal = await realpath(input.projectPath).catch(() => bad("Project folder not found"))
  if (!(await stat(rootReal)).isDirectory()) bad("Project folder not found")
  const dirParts = safeSegments(input.dir, "folder")
  const nested = safeSegments(input.relativeDir, "folder")
  const base = join(rootReal, ...dirParts)
  // The folder the file goes to exists; the folders of a dropped directory are made.
  const baseReal = await realpath(base).catch(() => bad("Folder not found"))
  if (baseReal !== rootReal && !baseReal.startsWith(rootReal + sep)) bad("Folder is outside the project")
  const target = join(baseReal, ...nested)
  if (nested.length) await mkdir(target, { recursive: true })
  const targetReal = await realpath(target)
  if (targetReal !== rootReal && !targetReal.startsWith(rootReal + sep)) bad("Folder is outside the project")
  if (!(await stat(targetReal)).isDirectory()) bad("Folder not found")

  const partial = join(targetReal, `.${input.uploadId}.gora-upload`)
  if (offset === 0) {
    const handle = await open(partial, "w", 0o644)
    try { if (data.length) await handle.write(data) } finally { await handle.close() }
  } else {
    const held = await stat(partial).then((s) => s.size, () => -1)
    if (held !== offset) throw new TRPCError({ code: "CONFLICT", message: `Upload out of step: the server holds ${Math.max(held, 0)} bytes` })
    const handle = await open(partial, "a")
    try { await handle.write(data) } finally { await handle.close() }
  }
  const received = offset + data.length
  if (received < input.size) return { received, done: false }

  const conflict = input.onConflict ?? "keepBoth"
  const relativeFolder = [...dirParts, ...nested]
  try {
    if (conflict === "skip" && (await exists(join(targetReal, name)))) {
      await rm(partial, { force: true })
      return { received, done: true, name, skipped: true }
    }
    const finalName = conflict === "replace" ? name : await freeName(targetReal, name)
    await rename(partial, join(targetReal, finalName))
    return { received, done: true, name: finalName, path: [...relativeFolder, finalName].join("/") }
  } catch (error) {
    await rm(partial, { force: true }).catch(() => {})
    throw error
  }
}

/** Drop a partial file of an upload that was abandoned. */
export async function discardProjectUpload(input: { projectPath: string; dir: string; relativeDir?: string; uploadId: string }): Promise<void> {
  if (!UPLOAD_ID.test(input.uploadId)) return
  try {
    const root = await realpath(input.projectPath)
    const target = await realpath(join(root, ...safeSegments(input.dir, "folder"), ...safeSegments(input.relativeDir, "folder")))
    if (target !== root && !target.startsWith(root + sep)) return
    await rm(join(target, `.${input.uploadId}.gora-upload`), { force: true })
  } catch { /* nothing to drop */ }
}
