/**
 * Resumable uploads and asset creation (server-runtime slice S15) against an
 * in-memory repository and temp roots. Plain vitest, no SQLite.
 */
import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { AssetStore, createMemoryAssetRepository, MAX_UPLOAD_BYTES, UploadError } from "../service"

const T0 = 1_800_000_000_000
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex")
const body = (bytes: Buffer) => Readable.from([bytes])

let root: string
let repo: ReturnType<typeof createMemoryAssetRepository>
let store: AssetStore

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "gora-upload-"))
  repo = createMemoryAssetRepository()
  store = new AssetStore({
    roots: () => ({ assets: join(root, "data", "assets"), staging: join(root, "staging") }),
    repo,
    now: () => T0,
  })
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe("resumable uploads", () => {
  it("resumes at `received`, refuses wrong offsets and publishes exactly one asset", async () => {
    const data = Buffer.from("0123456789abcdefghij")
    const input = {
      kind: "diary-attachment",
      ownerType: "diary-entry",
      ownerId: "entry-1",
      name: "clip.bin",
      size: data.length,
      sha256: sha(data),
    }
    const begun = store.beginUpload(input)
    expect(begun).toMatchObject({ received: 0, size: 20, committedAssetId: null })

    let status = await store.appendUpload(begun.uploadId, body(data.subarray(0, 8)), { start: 0, end: 7, total: 20 })
    expect(status.received).toBe(8)

    // A chunk retried from the wrong offset is refused with the offset to resume from.
    await expect(
      store.appendUpload(begun.uploadId, body(data.subarray(0, 8)), { start: 0, end: 7, total: 20 }),
    ).rejects.toMatchObject({ code: "range_mismatch", status: 409, extra: { received: 8 } })

    // A retried POST for the same file resumes the pending upload instead of staging a second one.
    expect(store.beginUpload(input)).toMatchObject({ uploadId: begun.uploadId, received: 8, committedAssetId: null })

    await expect(store.commitUpload(begun.uploadId)).rejects.toMatchObject({
      code: "incomplete",
      status: 409,
      extra: { received: 8, size: 20 },
    })

    // A chunk shorter than its Content-Range is rolled back to the last good offset.
    await expect(
      store.appendUpload(begun.uploadId, body(data.subarray(8, 12)), { start: 8, end: 19, total: 20 }),
    ).rejects.toMatchObject({ code: "length_mismatch", status: 400 })
    expect(store.getUpload(begun.uploadId)?.received).toBe(8)

    status = await store.appendUpload(begun.uploadId, body(data.subarray(8)), { start: 8, end: 19, total: 20 })
    expect(status.received).toBe(20)

    const { asset } = await store.commitUpload(begun.uploadId)
    expect(asset.id).toBe(begun.uploadId)
    expect(asset).toMatchObject({
      kind: "diary-attachment",
      ownerType: "diary-entry",
      ownerId: "entry-1",
      name: "clip.bin",
      size: 20,
      sha256: sha(data),
      relativePath: `diary-attachment/${asset.id}/clip.bin`,
      externalPath: null,
      createdAt: T0,
      deletedAt: null,
    })
    expect(readFileSync(join(root, "data", "assets", "diary-attachment", asset.id, "clip.bin"))).toEqual(data)
    expect(existsSync(join(root, "staging", `${asset.id}.part`))).toBe(false)
    expect(store.resolveFile(asset.id)).toMatchObject({ size: 20, external: false })

    // Idempotent commit and dedupe: never a second asset for the same bytes.
    expect((await store.commitUpload(begun.uploadId)).asset.id).toBe(asset.id)
    expect(store.beginUpload(input)).toMatchObject({ uploadId: asset.id, received: 20, committedAssetId: asset.id })
    expect(store.getUpload(asset.id)).toMatchObject({ received: 20, committedAssetId: asset.id })
    await expect(store.appendUpload(begun.uploadId, body(data))).rejects.toMatchObject({ code: "already_committed" })
    expect(repo.rows.size).toBe(1)
  })

  it("refuses corrupt or oversized bytes without publishing and restarts the part", async () => {
    const data = Buffer.from("hello world!")
    const begun = store.beginUpload({ kind: "space-source", name: "a.txt", size: data.length, sha256: sha(Buffer.from("other")) })
    await store.appendUpload(begun.uploadId, body(data))
    await expect(store.commitUpload(begun.uploadId)).rejects.toMatchObject({ code: "sha256_mismatch", status: 422 })
    expect(store.getUpload(begun.uploadId)?.received).toBe(0)
    expect(repo.rows.size).toBe(0)
    expect(existsSync(join(root, "data", "assets", "space-source"))).toBe(false)

    const other = store.beginUpload({ kind: "space-source", name: "b.txt", size: 4, sha256: sha(Buffer.from("abcd")) })
    await expect(store.appendUpload(other.uploadId, body(Buffer.from("abcde")))).rejects.toMatchObject({
      code: "too_large",
      status: 413,
    })
    expect(store.getUpload(other.uploadId)?.received).toBe(0)
    await expect(
      store.appendUpload(other.uploadId, body(Buffer.from("ab")), { start: 0, end: 1, total: 99 }),
    ).rejects.toMatchObject({ code: "size_mismatch", status: 400 })

    expect(() => store.beginUpload({ kind: "space-source", name: "c", size: MAX_UPLOAD_BYTES + 1, sha256: sha(data) })).toThrow(
      UploadError,
    )
    expect(() => store.beginUpload({ kind: "space-source", name: "c", size: 0, sha256: sha(data) })).toThrow(UploadError)
    expect(() => store.beginUpload({ kind: "../evil", name: "c", size: 1, sha256: sha(data) })).toThrow(UploadError)
    expect(() => store.beginUpload({ kind: "space-source", name: "c", size: 1, sha256: "nope" })).toThrow(UploadError)

    expect(store.abortUpload(other.uploadId)).toBe(true)
    expect(store.getUpload(other.uploadId)).toBeNull()
    await expect(store.appendUpload(other.uploadId, body(data))).rejects.toMatchObject({ code: "not_found", status: 404 })
  })
})

describe("an upload whose asset is gone", () => {
  it("is sent again instead of answering with the deleted asset", async () => {
    const data = Buffer.from("again")
    const input = { kind: "space-source", name: "again.txt", size: data.length, sha256: sha(data) }
    const publish = async () => {
      const begun = store.beginUpload(input)
      await store.appendUpload(begun.uploadId, body(data))
      return (await store.commitUpload(begun.uploadId)).asset.id
    }
    const first = await publish()
    store.remove(first)
    expect(store.beginUpload(input)).toMatchObject({ committedAssetId: null, received: 0 })
    store.abortUpload(store.beginUpload(input).uploadId)
    // Tombstoned without `remove` (its manifest is still there): the same answer
    const second = await publish()
    repo.markDeleted(second, T0)
    const again = store.beginUpload(input)
    expect(again.uploadId).not.toBe(second)
    expect(again.committedAssetId).toBeNull()
  })
})

describe("asset creation and removal", () => {
  it("writes buffers and files under <kind>/<id>/<safeName>, confines reads and tombstones on remove", () => {
    const record = store.createFromBufferSync({
      kind: "project-icon",
      ownerType: "project",
      ownerId: "p1",
      name: "../../icon.png",
      data: Buffer.from("png-bytes"),
    })
    expect(record.relativePath).toBe(`project-icon/${record.id}/icon.png`)
    expect(record.mime).toBe("image/png")
    expect(record.sha256).toBe(sha(Buffer.from("png-bytes")))
    const dir = join(root, "data", "assets", "project-icon", record.id)
    expect(store.resolveFile(record.id)?.path).toBe(realpathSync(join(dir, "icon.png")))
    expect(store.list({ ownerType: "project", ownerId: "p1" }).map((row) => row.id)).toEqual([record.id])

    // A tampered relative path never escapes the assets root.
    repo.rows.get(record.id)!.relativePath = "../../../etc/passwd"
    expect(store.resolveFile(record.id)).toBeNull()
    repo.rows.get(record.id)!.relativePath = `project-icon/${record.id}/icon.png`

    expect(store.remove(record.id)).toBe(true)
    expect(existsSync(dir)).toBe(false)
    expect(store.resolveFile(record.id)).toBeNull()
    expect(repo.get(record.id)?.deletedAt).toBe(T0)
    expect(store.list({ ownerType: "project", ownerId: "p1" })).toEqual([])
    expect(store.remove("unknownid0000")).toBe(false)

    writeFileSync(join(root, "src.txt"), "moved")
    const moved = store.createFromFileSync({ kind: "space-source", sourcePath: join(root, "src.txt"), move: true })
    expect(existsSync(join(root, "src.txt"))).toBe(false)
    expect(readFileSync(store.resolveFile(moved.id)!.path, "utf8")).toBe("moved")
    expect(moved).toMatchObject({ name: "src.txt", mime: "text/plain", size: 5, sha256: sha(Buffer.from("moved")) })

    writeFileSync(join(root, "copy.bin"), "copied")
    const copied = store.createFromFileSync({ kind: "space-source", sourcePath: join(root, "copy.bin") })
    expect(readFileSync(join(root, "copy.bin"), "utf8")).toBe("copied")
    expect(readFileSync(store.resolveFile(copied.id)!.path, "utf8")).toBe("copied")
    expect(() => store.createFromFileSync({ kind: "space-source", sourcePath: join(root, "absent.bin") })).toThrow("Source file not found")
  })
})
