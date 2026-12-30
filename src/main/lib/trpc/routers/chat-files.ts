/**
 * `chatFiles.*` (CONTRACT C2): turns a plain path the agent wrote into an
 * asset a client can open, and stores documents the owner attaches in the
 * composer. Bytes never travel back over tRPC: clients load
 * `gora-asset://<id>` / `GET /assets/:id`.
 */
import { z } from "zod"
import { readFileSync } from "node:fs"
import { getAssetStore } from "../../assets/service"
import { OFFICE_LIMITS } from "../../office/limits"
import type { OfficePreview } from "../../office/preview"
import { previewOfficeLimited } from "../../office/preview-runner"
// electron-vite bundles this as its own file and gives its path; under vitest it is not a path and the preview runs in-process.
import previewWorkerModule from "../../office/preview-worker?modulePath"
import { getChatFiles, type ChatFileFailure } from "../../chat-files"
import { storeComposerUpload } from "../../chat-files/composer-upload"
import { router, publicProcedure } from "../index"
import { assetProjectFilter } from "./assets"

export type ResolvePathResult =
  | { assetId: string; name: string; mime: string; size: number }
  | { error: ChatFileFailure }

export async function resolveChatPath(chatId: string, path: string): Promise<ResolvePathResult> {
  const result = await getChatFiles().importFile(chatId, path)
  if (!result.ok) return { error: result.error }
  const { assetId, name, mime, size } = result.file
  return { assetId, name, mime, size }
}

/** Whether a path an agent wrote names a file the chat may hand out (nothing is imported). */
export function checkChatPath(chatId: string, path: string): { exists: boolean; name: string; size: number } {
  const found = getChatFiles().locate(chatId, path)
  if (!found.ok) return { exists: false, name: "", size: 0 }
  return { exists: true, name: found.real.split("/").pop() ?? "", size: found.size }
}

const previewWorkerPath = typeof previewWorkerModule === "string" && /\.c?js$/.test(previewWorkerModule) ? previewWorkerModule : null

export type OfficePreviewResult = OfficePreview | { error: "not_found" | "too_large" | "failed"; message: string }

/** The built-in viewer's picture of a docx/xlsx/pptx asset: HTML pages (sandboxed on the client), never bytes of the file. */
export async function officePreviewOfAsset(assetId: string): Promise<OfficePreviewResult> {
  const file = getAssetStore().resolveFile(assetId)
  if (!file) return { error: "not_found", message: "The file was not found" }
  if (file.size > OFFICE_LIMITS.readBytes) return { error: "too_large", message: `File is over ${OFFICE_LIMITS.readBytes / 1048576} MB` }
  try { return await previewOfficeLimited(readFileSync(file.path), file.record.name, { workerPath: previewWorkerPath }) } catch (error) {
    return { error: "failed", message: error instanceof Error ? error.message : String(error) }
  }
}

export const chatFilesRouter = router({
  officePreview: publicProcedure
    .input(z.object({ assetId: z.string().min(1).max(200) }))
    .query(({ ctx, input }): Promise<OfficePreviewResult> => {
      const record = getAssetStore().get(input.assetId)
      if (record && !assetProjectFilter(ctx)(record, true)) return Promise.resolve({ error: "not_found", message: "The file was not found" })
      return officePreviewOfAsset(input.assetId)
    }),

  /** Does this absolute or project-relative path name a file the viewer may open? Same confinement as `resolvePath`. */
  check: publicProcedure
    .input(z.object({ chatId: z.string().min(1).max(200), path: z.string().min(1).max(4096) }))
    .query(({ input }) => checkChatPath(input.chatId, input.path)),

  /** Import a file that lies inside the chat's folders into the asset store (deduplicated by sha256). */
  resolvePath: publicProcedure
    .input(z.object({ chatId: z.string().min(1).max(200), path: z.string().min(1).max(4096) }))
    .mutation(({ input }) => resolveChatPath(input.chatId, input.path)),

  /** A document attached in the composer; the message then carries its asset id. */
  upload: publicProcedure
    .input(z.object({
      name: z.string().min(1).max(255),
      mime: z.string().max(150).optional(),
      dataBase64: z.string().min(1).max(280_000_000),
    }))
    .mutation(({ input }) => storeComposerUpload(getAssetStore(), { name: input.name, mime: input.mime, data: Buffer.from(input.dataBase64, "base64") })),
})
