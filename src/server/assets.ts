/**
 * `GET|HEAD /assets/:id` of the headless server (server-runtime slice S15,
 * plan §7). Mounted by `./http.ts` *after* the bearer token was accepted, so
 * this file only has to resolve the asset (confined to the assets root by the
 * store), answer conditional and Range requests, and stream bytes:
 *
 *   200  whole body                       206  `Content-Range: bytes a-b/size`
 *   304  `If-None-Match` matched the ETag  416  `Content-Range: bytes <star>/size`
 *   404  unknown, deleted, missing bytes, or an external (Mac-only) reference
 *
 * `ETag` is the asset's sha256 (computed and persisted on first use for
 * backfilled rows) and `Cache-Control: private, immutable`: an asset id never
 * changes content, so clients may cache it for as long as they like but never
 * share it.
 */
import { createReadStream } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import { ASSET_ID_PATTERN } from "../main/lib/assets/confine"
import { contentRangeHeader, parseRangeHeader, unsatisfiableRangeHeader } from "../main/lib/assets/range"
import type { AssetFile, AssetStore } from "../main/lib/assets/service"
import type { ReservedPathHandler } from "./http"
import { assetOwnerArea, assetProjectFilter } from "../main/lib/trpc/routers/assets"

export const ASSETS_PREFIX = "/assets"
export const ASSET_CACHE_CONTROL = "private, immutable, max-age=31536000"

export interface AssetsHandlerOptions {
  store: AssetStore
  log?: (message: string) => void
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(Buffer.byteLength(payload)),
    "Cache-Control": "no-store",
    ...headers,
  })
  res.end(payload)
}

/** `/assets/<id>` → id when well-formed (anything path-like is refused up front). */
export function assetIdFromPath(pathname: string): string | null {
  if (!pathname.startsWith(`${ASSETS_PREFIX}/`)) return null
  const rest = pathname.slice(ASSETS_PREFIX.length + 1)
  let decoded: string
  try {
    decoded = decodeURIComponent(rest)
  } catch {
    return null
  }
  return ASSET_ID_PATTERN.test(decoded) ? decoded : null
}

function etagMatches(header: string | string[] | undefined, etag: string): boolean {
  const value = Array.isArray(header) ? header.join(",") : header
  if (!value) return false
  return value
    .split(",")
    .map((candidate) => candidate.trim())
    .some((candidate) => candidate === "*" || candidate === etag || candidate === `W/${etag}`)
}

/**
 * Shown in place: pictures (not SVG, which can carry script), PDF, plain text
 * and JSON, audio and video. Everything else, HTML and XML included, is
 * offered as a download.
 */
export function isInlineMime(mime: string): boolean {
  const type = mime.split(";")[0]!.trim().toLowerCase()
  if (type === "image/svg+xml" || type === "text/html" || type === "application/xhtml+xml" || type === "text/xml") return false
  return /^(image|audio|video)\//.test(type) || type === "application/pdf" || type === "application/json" || type.startsWith("text/")
}

export function contentDisposition(name: string, mime = "application/octet-stream"): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_")
  return `${isInlineMime(mime) ? "inline" : "attachment"}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`
}

/** Response headers shared by 200/206/304 answers. */
export function assetHeaders(file: AssetFile, sha256: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": file.record.mime,
    "Accept-Ranges": "bytes",
    "Cache-Control": ASSET_CACHE_CONTROL,
    "Content-Disposition": contentDisposition(file.record.name, file.record.mime),
    "X-Content-Type-Options": "nosniff",
  }
  if (sha256) headers.ETag = `"${sha256}"`
  return headers
}

export function createAssetsHandler(options: AssetsHandlerOptions): ReservedPathHandler {
  const { store } = options
  const log = options.log ?? ((message: string) => console.log(message))

  return async (req, res, pathname, caller) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET, HEAD" })
      return
    }
    const assetId = assetIdFromPath(pathname)
    if (!assetId) {
      sendJson(res, 404, { error: "not_found" })
      return
    }
    const file = store.resolveFile(assetId)
    if (!file) {
      sendJson(res, 404, { error: "not_found" })
      return
    }
    // A restricted device downloads only assets of areas its role reads (404, so an id confirms nothing).
    if (caller && caller.role.preset !== "owner") {
      const area = assetOwnerArea(store.get(assetId)?.ownerType)
      if (!area || caller.permissions.areas[area] === "none") {
        sendJson(res, 404, { error: "not_found" })
        return
      }
    }
    // And, like tRPC, only of projects it may see (a member, a restricted or a code-locked device).
    if (caller) {
      const { memberId } = caller.permissions
      const inProject = assetProjectFilter({ identity: { kind: "device", deviceId: caller.deviceId }, deviceRoleValue: caller.role, member: memberId ? { id: memberId, role: "member" } : null })
      if (!inProject(file.record, true)) {
        sendJson(res, 404, { error: "not_found" })
        return
      }
    }
    if (file.external) {
      // The bytes live on the owner's Mac, not in this profile.
      sendJson(res, 404, { error: "asset_external" })
      return
    }
    const sha256 = await store.ensureSha256(file)
    const headers = assetHeaders(file, sha256)
    if (etagMatches(req.headers["if-none-match"], headers.ETag!)) {
      res.writeHead(304, { ETag: headers.ETag!, "Cache-Control": ASSET_CACHE_CONTROL })
      res.end()
      return
    }

    const range = parseRangeHeader(req.headers.range, file.size)
    if (range.kind === "unsatisfiable") {
      res.writeHead(416, { ...headers, "Content-Range": unsatisfiableRangeHeader(file.size), "Content-Length": "0" })
      res.end()
      return
    }
    const start = range.kind === "range" ? range.start : 0
    const end = range.kind === "range" ? range.end : file.size - 1
    const status = range.kind === "range" ? 206 : 200
    const length = file.size === 0 ? 0 : end - start + 1
    headers["Content-Length"] = String(length)
    if (range.kind === "range") headers["Content-Range"] = contentRangeHeader(start, end, file.size)
    res.writeHead(status, headers)
    if (req.method === "HEAD" || length === 0) {
      res.end()
      return
    }
    const stream = createReadStream(file.path, { start, end })
    stream.on("error", (error) => {
      log(`[server] asset ${assetId} stream failed: ${error.message}`)
      res.destroy(error)
    })
    res.on("close", () => stream.destroy())
    stream.pipe(res)
  }
}
