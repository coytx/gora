/**
 * Portable asset identities (server-runtime slice S15, plan §7).
 *
 * An asset is a managed file addressed by a stable id instead of a Mac path.
 * Bytes live under `${paths.data}/assets/<kind>/<id>/<safeName>` (migration
 * 0041 keeps the metadata in `assets`), every read goes through
 * `resolveInsideRootSync` (realpath + prefix confinement) and callers hand out
 * `gora-asset://<id>` URLs — the Electron protocol handler and the server's
 * `GET /assets/:id` turn those into bytes with Range support.
 *
 * Uploads are resumable: `beginUpload` stages a manifest, `appendUpload`
 * appends `Content-Range` chunks into `${paths.staging}/<uploadId>.part`,
 * `commitUpload` verifies length + sha256 and publishes atomically (rename);
 * a retry of the same uploadId resumes at `received`, and the uploadId
 * becomes the asset id so a repeated commit cannot create a second asset.
 *
 * `AssetStore` takes its roots and repository as injectables: the process-wide
 * instance (`getAssetStore()`) uses the installed runtime and Drizzle, tests
 * use temp roots and `createMemoryAssetRepository()`. Nothing here imports
 * `electron`.
 */
import { createHash } from "node:crypto"
import {
  closeSync,
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { copyFile, mkdir, open, rename, stat, truncate, unlink, writeFile } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { and, eq, isNull } from "drizzle-orm"
import { getRuntime } from "../../runtime"
import { getDatabase } from "../db"
import { assets as assetsTable } from "../db/schema"
import {
  ASSET_ID_PATTERN,
  ASSET_KIND_PATTERN,
  assertSafeRelativePath,
  assetRelativePath,
  ConfinementError,
  isRegularFileSync,
  resolveInsideRootSync,
} from "./confine"
import { assetUrl, createAssetId, GORA_ASSET_SCHEME, parseAssetUrl } from "./ids"
import { mimeFromName } from "./mime"

export { assetUrl, createAssetId, GORA_ASSET_SCHEME, parseAssetUrl }
export { DIARY_ATTACHMENT_KIND, PROJECT_ICON_KIND, SPACE_SOURCE_KIND } from "./ids"
/** Default cap of a single staged upload: 2 GiB. */
export const DEFAULT_MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024
/**
 * The cap of a single staged upload (declared and actual): `GORA_MAX_UPLOAD_BYTES`
 * (bytes, or with a K/M/G/T suffix, e.g. `20G`) when set to a sane value
 * (1 MiB – 1 TiB), otherwise 2 GiB. Read once at startup.
 */
export function resolveMaxUploadBytes(raw: string | undefined): number {
  const match = /^\s*(\d+(?:\.\d+)?)\s*([kmgt]i?b?)?\s*$/i.exec(raw ?? "")
  if (!match) return DEFAULT_MAX_UPLOAD_BYTES
  const unit = (match[2] ?? "").charAt(0).toLowerCase()
  const factor = unit === "k" ? 1024 : unit === "m" ? 1024 ** 2 : unit === "g" ? 1024 ** 3 : unit === "t" ? 1024 ** 4 : 1
  const value = Math.floor(Number(match[1]) * factor)
  return Number.isSafeInteger(value) && value >= 1024 ** 2 && value <= 1024 ** 4 ? value : DEFAULT_MAX_UPLOAD_BYTES
}
export const MAX_UPLOAD_BYTES = resolveMaxUploadBytes(process.env.GORA_MAX_UPLOAD_BYTES)
export const MAX_ASSET_NAME_LENGTH = 255
const SHA256_PATTERN = /^[0-9a-f]{64}$/
const STAGING_PART_SUFFIX = ".part"
const STAGING_MANIFEST_SUFFIX = ".upload.json"

export interface AssetRecord {
  id: string
  kind: string
  ownerType: string | null
  ownerId: string | null
  name: string
  mime: string
  size: number
  sha256: string | null
  /** `<kind>/<id>/<safeName>` under the assets root; null for external references. */
  relativePath: string | null
  /** Absolute path outside the profile recorded by the backfill; never copied. */
  externalPath: string | null
  createdAt: number
  deletedAt: number | null
}

/** What procedures and the renderer may see: identity and metadata, never a path. */
export interface PublicAsset {
  id: string
  kind: string
  ownerType: string | null
  ownerId: string | null
  name: string
  mime: string
  size: number
  sha256: string | null
  url: string
  external: boolean
  createdAt: number
  deletedAt: number | null
}

export interface AssetListFilter {
  kind?: string
  ownerType?: string
  ownerId?: string
  includeDeleted?: boolean
}

export interface AssetRepository {
  insert(record: AssetRecord): void
  get(id: string): AssetRecord | null
  list(filter: AssetListFilter): AssetRecord[]
  markDeleted(id: string, at: number): void
  setSha256(id: string, sha256: string): void
}

export interface AssetRoots {
  /** `${paths.data}/assets`. */
  assets: string
  /** `${paths.staging}`: upload parts and manifests. */
  staging: string
}

/** A resolved, confined asset file. */
export interface AssetFile {
  record: AssetRecord
  path: string
  size: number
  /** True when the bytes live outside the profile (backfilled reference). */
  external: boolean
}

export interface UploadStatus {
  uploadId: string
  received: number
  size: number
  committedAssetId: string | null
}

interface UploadManifest {
  uploadId: string
  kind: string
  ownerType: string | null
  ownerId: string | null
  name: string
  mime: string
  size: number
  sha256: string
  createdAt: number
  committedAssetId: string | null
}

export interface BeginUploadInput {
  kind: string
  ownerType?: string | null
  ownerId?: string | null
  name: string
  mime?: string | null
  size: number
  sha256: string
}

/** Upload protocol failure; `status` is the HTTP status the server answers with. */
export class UploadError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message)
    this.name = "UploadError"
  }
}

export function toPublicAsset(record: AssetRecord): PublicAsset {
  return {
    id: record.id,
    kind: record.kind,
    ownerType: record.ownerType,
    ownerId: record.ownerId,
    name: record.name,
    mime: record.mime,
    size: record.size,
    sha256: record.sha256,
    url: assetUrl(record.id),
    external: record.relativePath === null,
    createdAt: record.createdAt,
    deletedAt: record.deletedAt,
  }
}

function sha256Hex(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex")
}

/** Chunked synchronous hash (bounded memory; used on the sync creation paths). */
export function hashFileSync(path: string): string {
  const hash = createHash("sha256")
  const fd = openSync(path, "r")
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024)
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null)
      if (read === 0) break
      hash.update(buffer.subarray(0, read))
    }
  } finally {
    closeSync(fd)
  }
  return hash.digest("hex")
}

export function hashFile(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256")
    createReadStream(path)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", reject)
      .on("end", () => resolve(hash.digest("hex")))
  })
}

function isCrossDevice(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "EXDEV"
}

/** Atomic publish: rename within one volume, else copy next to the target and rename. */
function moveFileSync(from: string, to: string): void {
  try {
    renameSync(from, to)
  } catch (error) {
    if (!isCrossDevice(error)) throw error
    const tmp = `${to}.tmp`
    copyFileSync(from, tmp)
    renameSync(tmp, to)
    unlinkSync(from)
  }
}

async function moveFile(from: string, to: string): Promise<void> {
  try {
    await rename(from, to)
  } catch (error) {
    if (!isCrossDevice(error)) throw error
    const tmp = `${to}.tmp`
    await copyFile(from, tmp)
    await rename(tmp, to)
    await unlink(from)
  }
}

function validateKind(kind: string): void {
  if (!ASSET_KIND_PATTERN.test(kind)) throw new UploadError("invalid_kind", 400, `Invalid asset kind "${kind}"`)
}

function normaliseName(name: string): string {
  const trimmed = (name ?? "").trim()
  if (!trimmed || trimmed.length > MAX_ASSET_NAME_LENGTH) {
    throw new UploadError("invalid_name", 400, `Asset name must be 1-${MAX_ASSET_NAME_LENGTH} characters`)
  }
  return trimmed
}

export interface AssetStoreOptions {
  roots: () => AssetRoots
  repo: AssetRepository
  now?: () => number
}

export class AssetStore {
  private readonly rootsOf: () => AssetRoots
  private readonly repo: AssetRepository
  private readonly now: () => number
  /** Upload ids with an append in flight (one writer per upload). */
  private readonly busyUploads = new Set<string>()

  constructor(options: AssetStoreOptions) {
    this.rootsOf = options.roots
    this.repo = options.repo
    this.now = options.now ?? Date.now
  }

  roots(): AssetRoots {
    return this.rootsOf()
  }

  // ── Creation ─────────────────────────────────────────────────────────────

  private prepareDestination(input: { kind: string; id?: string; name: string }): {
    id: string
    name: string
    relativePath: string
    destination: string
  } {
    validateKind(input.kind)
    const id = input.id ?? createAssetId()
    if (!ASSET_ID_PATTERN.test(id)) throw new UploadError("invalid_id", 400, "Invalid asset id")
    const name = normaliseName(input.name)
    const relativePath = assetRelativePath(input.kind, id, name)
    const destination = join(this.roots().assets, ...relativePath.split("/"))
    return { id, name, relativePath, destination }
  }

  private insertRecord(input: {
    id: string
    kind: string
    ownerType?: string | null
    ownerId?: string | null
    name: string
    mime?: string | null
    size: number
    sha256: string | null
    relativePath: string | null
    externalPath?: string | null
  }): AssetRecord {
    const record: AssetRecord = {
      id: input.id,
      kind: input.kind,
      ownerType: input.ownerType ?? null,
      ownerId: input.ownerId ?? null,
      name: input.name,
      mime: mimeFromName(input.name, input.mime),
      size: input.size,
      sha256: input.sha256,
      relativePath: input.relativePath,
      externalPath: input.externalPath ?? null,
      createdAt: this.now(),
      deletedAt: null,
    }
    this.repo.insert(record)
    return record
  }

  /** Write an in-memory payload as a new asset (sync: usable inside a SQLite transaction). */
  createFromBufferSync(input: {
    kind: string
    ownerType?: string | null
    ownerId?: string | null
    name: string
    mime?: string | null
    data: Buffer
    id?: string
  }): AssetRecord {
    const { id, name, relativePath, destination } = this.prepareDestination(input)
    mkdirSync(dirname(destination), { recursive: true })
    const tmp = `${destination}.tmp`
    writeFileSync(tmp, input.data)
    renameSync(tmp, destination)
    try {
      return this.insertRecord({
        ...input,
        id,
        name,
        size: input.data.length,
        sha256: sha256Hex(input.data),
        relativePath,
      })
    } catch (error) {
      rmSync(dirname(destination), { recursive: true, force: true })
      throw error
    }
  }

  async createFromBuffer(input: {
    kind: string
    ownerType?: string | null
    ownerId?: string | null
    name: string
    mime?: string | null
    data: Buffer
    id?: string
  }): Promise<AssetRecord> {
    const { id, name, relativePath, destination } = this.prepareDestination(input)
    await mkdir(dirname(destination), { recursive: true })
    const tmp = `${destination}.tmp`
    await writeFile(tmp, input.data)
    await rename(tmp, destination)
    try {
      return this.insertRecord({
        ...input,
        id,
        name,
        size: input.data.length,
        sha256: sha256Hex(input.data),
        relativePath,
      })
    } catch (error) {
      rmSync(dirname(destination), { recursive: true, force: true })
      throw error
    }
  }

  /**
   * Copy (or, with `move`, rename) an existing file into the store. Sync so
   * callers inside a database transaction (video diary) stay atomic.
   */
  createFromFileSync(input: {
    kind: string
    ownerType?: string | null
    ownerId?: string | null
    sourcePath: string
    name?: string
    mime?: string | null
    move?: boolean
    id?: string
  }): AssetRecord {
    if (!isRegularFileSync(input.sourcePath)) throw new Error("Source file not found")
    const { id, name, relativePath, destination } = this.prepareDestination({
      kind: input.kind,
      id: input.id,
      name: input.name ?? basename(input.sourcePath),
    })
    mkdirSync(dirname(destination), { recursive: true })
    if (input.move) {
      moveFileSync(input.sourcePath, destination)
    } else {
      const tmp = `${destination}.tmp`
      copyFileSync(input.sourcePath, tmp)
      renameSync(tmp, destination)
    }
    try {
      return this.insertRecord({
        ...input,
        id,
        name,
        size: statSync(destination).size,
        sha256: hashFileSync(destination),
        relativePath,
      })
    } catch (error) {
      if (input.move) {
        try {
          moveFileSync(destination, input.sourcePath)
        } catch {
          // keep the bytes where they are rather than losing them
        }
      }
      rmSync(dirname(destination), { recursive: true, force: true })
      throw error
    }
  }

  /** Async copy on the libuv pool so large files never block the main process. */
  async createFromFile(input: {
    kind: string
    ownerType?: string | null
    ownerId?: string | null
    sourcePath: string
    name?: string
    mime?: string | null
    id?: string
  }): Promise<AssetRecord> {
    const source = await stat(input.sourcePath).catch(() => null)
    if (!source?.isFile()) throw new Error("Source file not found")
    const { id, name, relativePath, destination } = this.prepareDestination({
      kind: input.kind,
      id: input.id,
      name: input.name ?? basename(input.sourcePath),
    })
    await mkdir(dirname(destination), { recursive: true })
    const tmp = `${destination}.tmp`
    try {
      await copyFile(input.sourcePath, tmp)
      await rename(tmp, destination)
      return this.insertRecord({
        ...input,
        id,
        name,
        size: (await stat(destination)).size,
        sha256: await hashFile(destination),
        relativePath,
      })
    } catch (error) {
      rmSync(dirname(destination), { recursive: true, force: true })
      throw error
    }
  }

  // ── Lookup ───────────────────────────────────────────────────────────────

  get(id: string): AssetRecord | null {
    if (!ASSET_ID_PATTERN.test(id)) return null
    return this.repo.get(id)
  }

  list(filter: AssetListFilter = {}): AssetRecord[] {
    return this.repo.list(filter)
  }

  /**
   * The confined file of a live asset, or null when the asset is unknown,
   * deleted, its bytes are missing, or (defensively) its recorded path does
   * not resolve strictly inside the assets root.
   */
  resolveFile(id: string): AssetFile | null {
    const record = this.get(id)
    if (!record || record.deletedAt !== null) return null
    if (record.relativePath === null) {
      const external = record.externalPath
      if (!external || !isRegularFileSync(external)) return null
      return { record, path: external, size: statSync(external).size, external: true }
    }
    try {
      const path = resolveInsideRootSync(this.roots().assets, record.relativePath)
      if (!isRegularFileSync(path)) return null
      return { record, path, size: statSync(path).size, external: false }
    } catch (error) {
      if (error instanceof ConfinementError) return null
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
      throw error
    }
  }

  /** Backfilled rows carry no hash yet; compute and persist it on first use. */
  async ensureSha256(file: AssetFile): Promise<string> {
    if (file.record.sha256) return file.record.sha256
    const sha256 = await hashFile(file.path)
    if (!file.external) this.repo.setSha256(file.record.id, sha256)
    file.record.sha256 = sha256
    return sha256
  }

  /** Delete the bytes (managed assets only) and tombstone the row. False when unknown. */
  remove(id: string): boolean {
    const record = this.get(id)
    if (!record) return false
    if (record.relativePath !== null) this.discardFiles(record.kind, record.id)
    if (record.deletedAt === null) this.repo.markDeleted(id, this.now())
    // The upload that made it (same id) is over: its manifest would only answer retries with a deleted asset.
    if (ASSET_ID_PATTERN.test(record.id)) rmSync(this.manifestPath(record.id), { force: true })
    return true
  }

  /** Remove `<assets>/<kind>/<id>` without touching the database (transaction rollbacks). */
  discardFiles(kind: string, id: string): void {
    if (!ASSET_KIND_PATTERN.test(kind) || !ASSET_ID_PATTERN.test(id)) return
    rmSync(join(this.roots().assets, kind, id), { recursive: true, force: true })
  }

  // ── Resumable uploads ────────────────────────────────────────────────────

  private manifestPath(uploadId: string): string {
    return join(this.roots().staging, `${uploadId}${STAGING_MANIFEST_SUFFIX}`)
  }

  private partPath(uploadId: string): string {
    return join(this.roots().staging, `${uploadId}${STAGING_PART_SUFFIX}`)
  }

  private readManifest(uploadId: string): UploadManifest | null {
    if (!ASSET_ID_PATTERN.test(uploadId)) return null
    const path = this.manifestPath(uploadId)
    if (!existsSync(path)) return null
    try {
      return JSON.parse(readFileSync(path, "utf8")) as UploadManifest
    } catch {
      return null
    }
  }

  private writeManifest(manifest: UploadManifest): void {
    const path = this.manifestPath(manifest.uploadId)
    mkdirSync(dirname(path), { recursive: true })
    const tmp = `${path}.tmp`
    writeFileSync(tmp, JSON.stringify(manifest), { mode: 0o600 })
    renameSync(tmp, path)
  }

  private receivedBytes(uploadId: string): number {
    try {
      return statSync(this.partPath(uploadId)).size
    } catch {
      return 0
    }
  }

  private statusOf(manifest: UploadManifest): UploadStatus {
    return {
      uploadId: manifest.uploadId,
      received: manifest.committedAssetId ? manifest.size : this.receivedBytes(manifest.uploadId),
      size: manifest.size,
      committedAssetId: manifest.committedAssetId,
    }
  }

  private fingerprint(input: {
    kind: string
    ownerType?: string | null
    ownerId?: string | null
    name: string
    size: number
    sha256: string
  }): string {
    return JSON.stringify([input.kind, input.ownerType ?? null, input.ownerId ?? null, input.name, input.size, input.sha256])
  }

  /**
   * Stage a new upload, or hand back the pending/committed upload with the
   * same fingerprint (kind, owner, name, size, sha256) so a retried request
   * never creates a duplicate.
   */
  beginUpload(input: BeginUploadInput): UploadStatus {
    validateKind(input.kind)
    const name = normaliseName(input.name)
    const sha256 = (input.sha256 ?? "").toLowerCase()
    if (!SHA256_PATTERN.test(sha256)) throw new UploadError("invalid_sha256", 400, "sha256 must be 64 hex characters")
    if (!Number.isSafeInteger(input.size) || input.size <= 0) {
      throw new UploadError("invalid_size", 400, "size must be a positive integer")
    }
    if (input.size > MAX_UPLOAD_BYTES) {
      throw new UploadError("too_large", 413, `Uploads are limited to ${MAX_UPLOAD_BYTES} bytes`, { max: MAX_UPLOAD_BYTES })
    }
    const wanted = this.fingerprint({ ...input, name, sha256 })
    const staging = this.roots().staging
    mkdirSync(staging, { recursive: true })
    for (const entry of readdirSync(staging)) {
      if (!entry.endsWith(STAGING_MANIFEST_SUFFIX)) continue
      const manifest = this.readManifest(entry.slice(0, -STAGING_MANIFEST_SUFFIX.length))
      if (!manifest || this.fingerprint(manifest) !== wanted) continue
      // A published upload answers only while its asset is still there: one removed since is sent again.
      if (!manifest.committedAssetId || this.get(manifest.committedAssetId)?.deletedAt === null) return this.statusOf(manifest)
      rmSync(this.manifestPath(manifest.uploadId), { force: true })
    }
    // An identical asset already published for this owner: nothing to upload.
    const existing = this.repo
      .list({ kind: input.kind, ownerType: input.ownerType ?? undefined, ownerId: input.ownerId ?? undefined })
      .find((record) => record.sha256 === sha256 && record.size === input.size && record.name === name)
    if (existing) {
      return { uploadId: existing.id, received: existing.size, size: existing.size, committedAssetId: existing.id }
    }
    const manifest: UploadManifest = {
      uploadId: createAssetId(),
      kind: input.kind,
      ownerType: input.ownerType ?? null,
      ownerId: input.ownerId ?? null,
      name,
      mime: mimeFromName(name, input.mime),
      size: input.size,
      sha256,
      createdAt: this.now(),
      committedAssetId: null,
    }
    this.writeManifest(manifest)
    writeFileSync(this.partPath(manifest.uploadId), Buffer.alloc(0), { mode: 0o600 })
    return this.statusOf(manifest)
  }

  getUpload(uploadId: string): UploadStatus | null {
    const manifest = this.readManifest(uploadId)
    if (manifest) return this.statusOf(manifest)
    // A committed upload whose manifest was cleaned up: the asset is the answer.
    const record = this.get(uploadId)
    if (record && record.deletedAt === null) {
      return { uploadId, received: record.size, size: record.size, committedAssetId: record.id }
    }
    return null
  }

  /**
   * Append one chunk. `range` is the request's `Content-Range`; its start must
   * equal `received` (else 409 with the current offset so the client resumes
   * from there). Byte counts are enforced against the declared size.
   */
  async appendUpload(
    uploadId: string,
    body: AsyncIterable<Uint8Array>,
    range: { start: number; end?: number; total?: number | null } | null = null,
  ): Promise<UploadStatus> {
    const manifest = this.readManifest(uploadId)
    if (!manifest) throw new UploadError("not_found", 404, "Unknown upload")
    if (manifest.committedAssetId) {
      throw new UploadError("already_committed", 409, "Upload already committed", { assetId: manifest.committedAssetId })
    }
    if (this.busyUploads.has(uploadId)) throw new UploadError("upload_busy", 409, "Another chunk of this upload is being written")
    const received = this.receivedBytes(uploadId)
    if (range) {
      if (range.total !== undefined && range.total !== null && range.total !== manifest.size) {
        throw new UploadError("size_mismatch", 400, "Content-Range total differs from the declared size", { size: manifest.size })
      }
      if (range.start !== received) {
        throw new UploadError("range_mismatch", 409, "Chunk does not start at the next expected byte", { received })
      }
    }
    const expected = range?.end !== undefined ? range.end - range.start + 1 : null
    if (expected !== null && received + expected > manifest.size) {
      throw new UploadError("too_large", 413, "Chunk exceeds the declared size", { received, size: manifest.size })
    }

    this.busyUploads.add(uploadId)
    const part = this.partPath(uploadId)
    let written = 0
    try {
      const handle = await open(part, "a")
      try {
        for await (const chunk of body) {
          written += chunk.byteLength
          if (received + written > manifest.size) {
            throw new UploadError("too_large", 413, "Upload exceeds the declared size", { received, size: manifest.size })
          }
          await handle.write(chunk)
        }
      } finally {
        await handle.close()
      }
      if (expected !== null && written !== expected) {
        throw new UploadError("length_mismatch", 400, "Chunk body length differs from Content-Range", { received })
      }
    } catch (error) {
      // Roll the part back to the last good offset so the client can resume.
      await truncate(part, received).catch(() => undefined)
      throw error
    } finally {
      this.busyUploads.delete(uploadId)
    }
    return this.statusOf(manifest)
  }

  /**
   * Verify length and sha256, publish the staged bytes atomically and insert
   * the row (id = uploadId). Idempotent: a second commit returns the asset.
   */
  async commitUpload(uploadId: string): Promise<{ asset: AssetRecord; status: UploadStatus }> {
    const manifest = this.readManifest(uploadId)
    if (!manifest) throw new UploadError("not_found", 404, "Unknown upload")
    if (manifest.committedAssetId) {
      const asset = this.get(manifest.committedAssetId)
      if (asset) return { asset, status: this.statusOf(manifest) }
    }
    if (this.busyUploads.has(uploadId)) throw new UploadError("upload_busy", 409, "A chunk of this upload is still being written")
    const received = this.receivedBytes(uploadId)
    if (received !== manifest.size) {
      throw new UploadError("incomplete", 409, "Upload is incomplete", { received, size: manifest.size })
    }
    const part = this.partPath(uploadId)
    const actual = await hashFile(part)
    if (actual !== manifest.sha256) {
      // Corrupt bytes: start over rather than publish something else.
      await truncate(part, 0).catch(() => undefined)
      throw new UploadError("sha256_mismatch", 422, "Uploaded bytes do not match the declared sha256", { received: 0 })
    }
    const { id, name, relativePath, destination } = this.prepareDestination({
      kind: manifest.kind,
      id: manifest.uploadId,
      name: manifest.name,
    })
    await mkdir(dirname(destination), { recursive: true })
    await moveFile(part, destination)
    let asset: AssetRecord
    try {
      asset = this.insertRecord({
        id,
        kind: manifest.kind,
        ownerType: manifest.ownerType,
        ownerId: manifest.ownerId,
        name,
        mime: manifest.mime,
        size: manifest.size,
        sha256: manifest.sha256,
        relativePath,
      })
    } catch (error) {
      await moveFile(destination, part).catch(() => undefined)
      rmSync(dirname(destination), { recursive: true, force: true })
      throw error
    }
    manifest.committedAssetId = asset.id
    this.writeManifest(manifest)
    return { asset, status: this.statusOf(manifest) }
  }

  /** Drop a pending upload's part and manifest. No-op for unknown/committed ids. */
  abortUpload(uploadId: string): boolean {
    const manifest = this.readManifest(uploadId)
    if (!manifest || manifest.committedAssetId) return false
    rmSync(this.partPath(uploadId), { force: true })
    rmSync(this.manifestPath(uploadId), { force: true })
    return true
  }
}

// ── Repositories ───────────────────────────────────────────────────────────

function toMillis(value: Date | number | null | undefined): number | null {
  if (value === null || value === undefined) return null
  return value instanceof Date ? value.getTime() : value
}

/** Drizzle-backed repository over the `assets` table of the open database. */
export function createDrizzleAssetRepository(getDb: () => ReturnType<typeof getDatabase> = getDatabase): AssetRepository {
  const toRecord = (row: typeof assetsTable.$inferSelect): AssetRecord => ({
    id: row.id,
    kind: row.kind,
    ownerType: row.ownerType ?? null,
    ownerId: row.ownerId ?? null,
    name: row.name,
    mime: row.mime,
    size: row.size,
    sha256: row.sha256 ?? null,
    relativePath: row.relativePath ?? null,
    externalPath: row.externalPath ?? null,
    createdAt: toMillis(row.createdAt) ?? 0,
    deletedAt: toMillis(row.deletedAt),
  })
  return {
    insert(record) {
      getDb()
        .insert(assetsTable)
        .values({
          id: record.id,
          kind: record.kind,
          ownerType: record.ownerType,
          ownerId: record.ownerId,
          name: record.name,
          mime: record.mime,
          size: record.size,
          sha256: record.sha256,
          relativePath: record.relativePath,
          externalPath: record.externalPath,
          createdAt: new Date(record.createdAt),
          deletedAt: record.deletedAt === null ? null : new Date(record.deletedAt),
        })
        .run()
    },
    get(id) {
      const row = getDb().select().from(assetsTable).where(eq(assetsTable.id, id)).get()
      return row ? toRecord(row) : null
    },
    list(filter) {
      const conditions = []
      if (filter.kind) conditions.push(eq(assetsTable.kind, filter.kind))
      if (filter.ownerType) conditions.push(eq(assetsTable.ownerType, filter.ownerType))
      if (filter.ownerId) conditions.push(eq(assetsTable.ownerId, filter.ownerId))
      if (!filter.includeDeleted) conditions.push(isNull(assetsTable.deletedAt))
      const query = getDb().select().from(assetsTable)
      const rows = conditions.length > 0 ? query.where(and(...conditions)).all() : query.all()
      return rows.map(toRecord)
    },
    markDeleted(id, at) {
      getDb().update(assetsTable).set({ deletedAt: new Date(at) }).where(eq(assetsTable.id, id)).run()
    },
    setSha256(id, sha256) {
      getDb().update(assetsTable).set({ sha256 }).where(eq(assetsTable.id, id)).run()
    },
  }
}

/** In-memory repository for vitest (no SQLite needed). */
export function createMemoryAssetRepository(): AssetRepository & { rows: Map<string, AssetRecord> } {
  const rows = new Map<string, AssetRecord>()
  return {
    rows,
    insert(record) {
      if (rows.has(record.id)) throw new Error(`UNIQUE constraint failed: assets.id (${record.id})`)
      rows.set(record.id, { ...record })
    },
    get(id) {
      const row = rows.get(id)
      return row ? { ...row } : null
    },
    list(filter) {
      return [...rows.values()]
        .filter((row) => (filter.kind ? row.kind === filter.kind : true))
        .filter((row) => (filter.ownerType ? row.ownerType === filter.ownerType : true))
        .filter((row) => (filter.ownerId ? row.ownerId === filter.ownerId : true))
        .filter((row) => (filter.includeDeleted ? true : row.deletedAt === null))
        .map((row) => ({ ...row }))
    },
    markDeleted(id, at) {
      const row = rows.get(id)
      if (row) row.deletedAt = at
    },
    setSha256(id, sha256) {
      const row = rows.get(id)
      if (row) row.sha256 = sha256
    },
  }
}

// ── Process-wide store ─────────────────────────────────────────────────────

/** Where the installed runtime keeps assets and upload staging. */
export function runtimeAssetRoots(): AssetRoots {
  const paths = getRuntime().host.paths
  return { assets: join(paths.data, "assets"), staging: paths.staging }
}

let store: AssetStore | null = null

/**
 * The store of the running process: roots from the installed runtime (read
 * at call time, so tests may re-point the profile) and rows in the open
 * database (local file or the "server only" connection alike).
 */
export function getAssetStore(): AssetStore {
  if (!store) store = new AssetStore({ roots: runtimeAssetRoots, repo: createDrizzleAssetRepository() })
  return store
}

/** Validate a relative path recorded in the database before trusting it (backfill, tests). */
export function assertAssetRelativePath(rel: string): void {
  assertSafeRelativePath(rel)
}
