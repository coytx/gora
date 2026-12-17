"use client"

import { useCallback, useMemo, useRef, useState } from "react"
import { toast } from "sonner"
import { trpcClient } from "@/lib/trpc"
import { useT } from "../../../lib/i18n"
import { UPLOAD_MAX_BYTES, uploadItems, type UploadItem, type UploadSummary, type UploadTransport } from "./project-upload-client"

/**
 * Upload from this device into a folder of the project (the Files tab): one toast with the progress and a Cancel,
 * then a result. `dir` is relative to the project ("" = its root). `onDone` runs when something was written, so the
 * tree lists the folder again.
 */
export function useProjectUpload(projectPath: string | null, onDone: () => void) {
  const t = useT()
  const [busy, setBusy] = useState(false)
  const running = useRef(false)

  const transport = useMemo<UploadTransport | null>(() => {
    if (!projectPath) return null
    return {
      chunk: (request) => trpcClient.files.uploadChunk.mutate({ projectPath, ...request }),
      discard: (request) => trpcClient.files.uploadDiscard.mutate({ projectPath, ...request }),
    }
  }, [projectPath])

  const run = useCallback(
    async (items: UploadItem[], dir: string, folderName: string): Promise<UploadSummary | null> => {
      if (!transport || items.length === 0) return null
      if (running.current) {
        toast.error(t("shell.filesTab.upload.busy"))
        return null
      }
      running.current = true
      setBusy(true)
      const controller = new AbortController()
      const id = toast.loading(t("shell.filesTab.upload.starting", { name: folderName }), {
        duration: Infinity,
        cancel: { label: t("shell.filesTab.upload.cancel"), onClick: () => controller.abort() },
      })
      try {
        const summary = await uploadItems(items, {
          dir,
          transport,
          signal: controller.signal,
          onProgress: (p) => {
            const percent = p.bytes > 0 ? Math.min(100, Math.round((p.bytesSent / p.bytes) * 100)) : 0
            toast.loading(t("shell.filesTab.upload.progress", { name: folderName, done: Math.min(p.filesDone + 1, p.files), total: p.files, percent }), {
              id,
              duration: Infinity,
              cancel: { label: t("shell.filesTab.upload.cancel"), onClick: () => controller.abort() },
            })
          },
        })
        toast.dismiss(id)
        const tooBig = summary.failed.filter((f) => f.reason === "tooBig")
        const failed = summary.failed.filter((f) => f.reason === "error")
        if (summary.uploaded.length > 0) {
          toast.success(t("shell.filesTab.upload.done", { count: summary.uploaded.length, name: folderName }))
          onDone()
        } else if (summary.cancelled) {
          toast(t("shell.filesTab.upload.cancelled"))
        }
        for (const file of tooBig) toast.error(t("shell.filesTab.upload.tooBig", { name: file.name, limit: Math.round(UPLOAD_MAX_BYTES / 1024 / 1024) }))
        for (const file of failed.slice(0, 3)) toast.error(t("shell.filesTab.upload.failed", { name: file.name }), { description: file.message })
        return summary
      } catch (error) {
        toast.dismiss(id)
        toast.error(t("shell.filesTab.upload.failed", { name: "" }), { description: error instanceof Error ? error.message : String(error) })
        return null
      } finally {
        running.current = false
        setBusy(false)
      }
    },
    [transport, t, onDone],
  )

  /** The system's file picker; what is chosen goes into `dir`. */
  const pick = useCallback(
    (dir: string, folderName: string) => {
      const input = document.createElement("input")
      input.type = "file"
      input.multiple = true
      input.onchange = () => {
        const files = Array.from(input.files ?? [])
        if (files.length) void run(files.map((file) => ({ file, relativeDir: "" })), dir, folderName)
      }
      input.click()
    },
    [run],
  )

  return { busy, run, pick, enabled: transport !== null }
}
