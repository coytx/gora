/** Which project the «GitHub проекта» window shows. A module store, like «Новый проект»: toasts and callbacks outside React open it too. */
import { useSyncExternalStore } from "react"

interface PublishRequest { projectId: string | null; open: boolean }
let request: PublishRequest = { projectId: null, open: false }
const listeners = new Set<() => void>()
const set = (next: PublishRequest) => { request = next; for (const listener of listeners) listener() }
const get = () => request
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }

/** «Опубликовать на GitHub» / «GitHub проекта»: one window for both, it knows which one the project needs. */
export function openProjectPublish(projectId: string): void {
  set({ projectId, open: true })
}

/** Hides the window; what it started goes on and reports with a toast. */
export function closeProjectPublish(): void {
  if (request.open) set({ ...request, open: false })
}

export const useProjectPublishRequest = (): PublishRequest => useSyncExternalStore(subscribe, get, get)
