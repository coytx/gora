/**
 * Note saves through the shared-file index (`readVersion` + `writeIfVersion`,
 * i.e. the Samba-cooperating posix-commit helper).
 *
 * The helper keeps the replaced inode under `Gora-conflict-<id>--<name>` so a
 * late write from an already-open SMB handle is never lost. Autosave commits
 * often, so a retained copy that nobody wrote to within `graceMs` is the
 * pre-save version we already replaced: it is removed. A copy whose bytes
 * changed meanwhile (a real late edit) is kept for the owner.
 *
 * `commitExistingFile` is the same path for a whole file saved on the Mac
 * («Открыть в приложении»): the new bytes are streamed into the helper.
 */
import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { lstat, readdir, realpath, unlink } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import type { SharedFileIndex } from "../finder/shared-files"
import type { SharedIndex } from "../finder/shared-files-native"

const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex")
/** The name part posix-commit.py keeps in a retained copy's name: the first 120 UTF-8 bytes, whole characters only. */
export const retainedSuffix = (name: string) => Buffer.from(name, "utf8").subarray(0, 120).toString("utf8").replace(/\uFFFD+$/, "")

async function sha256OfFile(path: string): Promise<string | null> {
  try {
    const hash = createHash("sha256")
    for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
    return hash.digest("hex")
  } catch { return null }
}

export function createIndexNoteCommit(options: {
  index: Pick<SharedIndex, "readVersion" | "writeIfVersion"> & Partial<Pick<SharedIndex, "getByPath" | "refresh"> & Pick<SharedFileIndex, "snapshot">>
  rootPath: (rootId: string) => string | null
  graceMs?: number
  log?: (message: string) => void
}) {
  const graceMs = options.graceMs ?? 15_000
  const log = options.log ?? (() => {})
  /** Retained copies waiting for their grace period: the file manager does not list them. */
  const pending = new Set<string>()

  async function retainedCopies(dir: string, name: string, inode: number): Promise<string[]> {
    const found: string[] = []
    // Canonical paths: the file manager lists realpath'd directories.
    dir = await realpath(dir).catch(() => dir)
    for (const entry of await readdir(dir).catch(() => [] as string[])) {
      if (!entry.startsWith("Gora-conflict-") || !entry.endsWith(`--${retainedSuffix(name)}`)) continue
      const info = await lstat(join(dir, entry)).catch(() => null)
      if (info?.isFile() && info.ino === inode) found.push(join(dir, entry))
    }
    return found
  }

  // One lookup, not a copy of the whole index (millions of records) per saved file.
  const recordOf = (rootId: string, relativePath: string) => options.index.getByPath
    ? options.index.getByPath(rootId, relativePath)
    : options.index.snapshot?.().find((r) => r.state === "present" && r.rootId === rootId && r.relativePath === relativePath)

  /** Retained copies of the replaced inode wait `graceMs`; untouched ones (still `expectedSha256`) go. */
  async function settleRetained(absolute: string, inode: number, expectedSha256: string) {
    for (const copy of await retainedCopies(dirname(absolute), basename(absolute), inode)) {
      pending.add(copy)
      const timer = setTimeout(() => {
        void (async () => {
          const hash = await sha256OfFile(copy)
          if (hash === expectedSha256) await unlink(copy).catch(() => {})
          else if (hash) log(`[file-manager] kept ${basename(copy)}: it changed after the file was saved`)
          pending.delete(copy)
        })()
      }, graceMs)
      timer.unref?.()
    }
  }

  async function commitExisting(input: { rootId: string; relativePath: string; expectedSha256: string; data: Buffer }): Promise<"written" | "conflict" | "unindexed"> {
    const record = await recordOf(input.rootId, input.relativePath)
    const root = options.rootPath(input.rootId)
    if (!record || !root) return "unindexed"
    const absolute = join(root, input.relativePath)
    try {
      const current = await options.index.readVersion(record.id)
      if (sha256(current.data) !== input.expectedSha256) return "conflict"
      const before = await lstat(absolute)
      await options.index.writeIfVersion(record.id, current.version, input.data)
      await settleRetained(absolute, before.ino, input.expectedSha256)
      return "written"
    } catch (error) {
      const code = (error as { code?: string }).code
      if (code === "FILE_CONFLICT") return "conflict"
      if (code === "SOURCE_MISSING") return "unindexed"
      throw error
    }
  }

  /** A whole file (streamed), when the file there is still the writer's base (`isBase`). */
  async function commitExistingFile(input: { rootId: string; relativePath: string; isBase: () => Promise<boolean>; content: () => AsyncIterable<Uint8Array> }): Promise<"written" | "conflict" | "unindexed"> {
    const root = options.rootPath(input.rootId)
    if (!root) return "unindexed"
    const absolute = join(root, input.relativePath)
    try {
      // The index's version of the file as it is now (its record may lag behind a recent write, or not exist yet).
      await options.index.refresh?.([{ rootId: input.rootId, relativePath: input.relativePath }])
      const record = await recordOf(input.rootId, input.relativePath)
      if (!record) return "unindexed"
      if (!(await input.isBase())) return "conflict"
      const before = await lstat(absolute)
      await options.index.writeIfVersion(record.id, record.version, input.content())
      await settleRetained(absolute, before.ino, record.sha256)
      return "written"
    } catch (error) {
      const code = (error as { code?: string }).code
      if (code === "FILE_CONFLICT") return "conflict"
      if (code === "SOURCE_MISSING") return "unindexed"
      throw error
    }
  }

  return { commitExisting, commitExistingFile, hiddenPaths: (): ReadonlySet<string> => pending }
}
