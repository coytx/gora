import { useCallback, useEffect, useState } from "react"
import type { UpdaterStatus } from "../../../main/updater/updater"

/** The desktop updater's live status; null where the preload bridge is absent (browser, tests). */
export function useUpdaterStatus(): UpdaterStatus | null {
  const [status, setStatus] = useState<UpdaterStatus | null>(null)
  useEffect(() => {
    const api = window.desktopApi?.updater
    if (!api) return
    let alive = true
    void api.status().then((value) => { if (alive) setStatus(value) }).catch(() => {})
    const off = api.onChanged((value) => { if (alive) setStatus(value) })
    return () => { alive = false; off() }
  }, [])
  return status
}

export function useUpdaterActions() {
  return {
    check: useCallback(() => window.desktopApi?.updater?.check(), []),
    install: useCallback(() => window.desktopApi?.updater?.install(), []),
    rollback: useCallback(() => window.desktopApi?.updater?.rollback(), []),
    setChannel: useCallback((channel: "stable" | "beta" | "server") => window.desktopApi?.updater?.setChannel(channel), []),
    setSource: useCallback((source: "auto" | "server" | "github") => window.desktopApi?.updater?.setSource(source), []),
    openReleasePage: useCallback((url: string) => { if (/^https:\/\/github\.com\//.test(url)) void window.desktopApi?.openExternal(url) }, []),
    setInstallOnQuit: useCallback((value: boolean) => window.desktopApi?.updater?.setInstallOnQuit(value), []),
  }
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`
  if (bytes >= 1e6) return `${Math.round(bytes / 1e6)} MB`
  return `${Math.max(1, Math.round(bytes / 1e3))} KB`
}
