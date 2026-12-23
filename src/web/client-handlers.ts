/**
 * Procedures the browser answers itself (`client` decisions of ./route-decisions.ts).
 */
import { translate } from "../renderer/lib/i18n"
import { exportMarkdown, importMarkdown } from "./diary-portable"
import { webClientError } from "./errors"
import type { DirectUploads } from "./files/direct-uploads"
import type { WebTarget } from "./target"

export type ClientHandler =
  | { type: "query" | "mutation"; run: (input: unknown) => unknown | Promise<unknown> }
  | { type: "subscription"; run: (input: unknown, sink: { next: (value: unknown) => void; error: (error: unknown) => void }) => () => void }

export interface ClientHandlerDeps {
  target: WebTarget
  /** A call to the server (for substitutes that need one answer from it first). */
  call: (type: "query" | "mutation", path: string, input?: unknown) => Promise<unknown>
  openWindow?: (url: string) => void
  /** Uploads of a dropped File as a «path» (chat attachments, Studio audio): ./files/direct-uploads.ts. */
  uploads?: () => DirectUploads
  /** The sandboxed preview's mount for a server port (`POST /tickets`): ./tickets.ts. */
  previewTicket?: (port: number) => Promise<{ mount: string }>
  origin?: () => string
}

const defaultOpen = (url: string): void => {
  window.open(url, "_blank", "noopener,noreferrer")
}

/** Only web links and mail links leave Gora (no javascript:, data:, file:, gora-asset:). */
export function isSafeExternalUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === "https:" || url.protocol === "http:" || url.protocol === "mailto:"
  } catch {
    return false
  }
}

export function createClientHandlers(deps: ClientHandlerDeps): Record<string, ClientHandler> {
  const open = deps.openWindow ?? defaultOpen
  return {
    "target.get": { type: "query", run: () => deps.target.getStatus() },
    "target.subscribe": {
      type: "subscription",
      run: (_input, sink) => {
        sink.next(deps.target.getStatus())
        return deps.target.subscribe((status) => sink.next(status))
      },
    },
    "target.capabilities": {
      type: "query",
      run: () => {
        const status = deps.target.getStatus()
        return {
          kind: status.kind,
          status: status.status,
          nativeOps: [],
          unavailableProcedures: [],
          serverDirectoryBrowser: true,
          folderUpload: false,
          localDatabase: false,
        }
      },
    },
    "target.reconnect": {
      type: "mutation",
      run: async () => {
        await deps.target.probe()
        return deps.target.getStatus()
      },
    },
    // «Папка на сервере»: the renderer's directory browser picks the path, the Mac half only forwards it to the server.
    "projects.openFolder": {
      type: "mutation",
      run: async (input) => {
        const path = (input as { path?: string } | null | undefined)?.path
        if (!path) throw webClientError("WEB_UNAVAILABLE", translate("srvConnection.conn.directoryRequired", { what: translate("srvConnection.projectImport.actionAdd") }))
        return deps.call("mutation", "projects.create", { path })
      },
    },
    "projects.pickCloneDestination": {
      type: "mutation",
      run: async (input) => {
        const { suggestedName, destination } = (input ?? {}) as { suggestedName?: string; destination?: string }
        if (!destination || !suggestedName) throw webClientError("WEB_UNAVAILABLE", translate("srvConnection.conn.directoryRequired", { what: translate("srvConnection.projectImport.actionClone") }))
        // Listing the destination proves it exists under an approved root without creating anything.
        await deps.call("query", "projects.listServerDirectories", { path: destination })
        return { success: true as const, targetPath: `${destination.replace(/\/+$/, "")}/${suggestedName}` }
      },
    },
    // A dropped File is a registry path (src/web/files/registry.ts); the bytes go through the resumable upload API.
    "fileManager.upload": { type: "mutation", run: (input) => deps.uploads!().upload(input as { dir: string; localPath: string; key: string }) },
    "fileManager.uploadProgress": { type: "query", run: (input) => deps.uploads!().progress(((input as { keys?: string[] } | null)?.keys) ?? []) },
    // Notes as Markdown: a file picker instead of the native dialog, a download instead of the save dialog.
    "diary.markdownImport": { type: "mutation", run: (input) => importMarkdown(deps.call, input) },
    "diary.markdownExport": { type: "mutation", run: (input) => exportMarkdown(deps.call, input) },
    "studio.uploadAudioInput": { type: "mutation", run: (input) => deps.uploads!().uploadStudioAudio(input as { localPath: string }) },
    // The dock preview of a dev server on the server: a ticket mount of Gora's own origin instead of this Mac's local proxy.
    "preview.open": {
      type: "mutation",
      run: async (input) => {
        const { port } = (input ?? {}) as { port?: number; leaseId?: string }
        if (typeof port !== "number") throw webClientError("WEB_UNAVAILABLE", "port required")
        const { mount } = await deps.previewTicket!(port)
        return { port, url: `${deps.origin?.() ?? window.location.origin}${mount}` }
      },
    },
    "preview.release": { type: "mutation", run: () => ({ ok: true }) },
    "external.openExternal": {
      type: "mutation",
      run: (input) => {
        const url = typeof input === "string" ? input : ""
        if (!isSafeExternalUrl(url)) return { success: false }
        open(url)
        return { success: true }
      },
    },
    // The Mac half opens the sign-in link the server-side login session printed; the browser opens it itself.
    "providerConnect.openUrl": {
      type: "mutation",
      run: async (input) => {
        const { id, index = 0 } = (input ?? {}) as { id?: string; index?: number }
        const session = (await deps.call("query", "providerConnect.getSession", { id })) as { urls?: string[] } | null
        const url = session?.urls?.[index]
        if (!url || !isSafeExternalUrl(url)) throw new Error("No sign-in link yet.")
        open(url)
        return { opened: true }
      },
    },
  }
}
