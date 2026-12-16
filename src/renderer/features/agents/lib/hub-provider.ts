import type { ModelCatalog } from "../../../../shared/model-config"

/**
 * The provider a Hub turn goes out with: exactly what the picker shows (the chat's choice, else the settings the server
 * resolved), never an older pin kept in local storage. A local pin only stands when nothing is shown and the catalog still
 * lists that provider; one the catalog no longer has is dropped (null).
 */
export function reconcileHubProvider(input: { local: string | undefined; shown: string | null | undefined; catalog: ModelCatalog | null | undefined }): string | null {
  if (input.shown) return input.shown
  if (!input.local) return null
  if (!input.catalog) return input.local
  return input.catalog.providers.some((p) => p.id === input.local) ? input.local : null
}

/** The pin map with this chat's pin set to `next` (null removes it); the same object when nothing changes. */
export function migrateHubPins<T extends Record<string, string>>(pins: T, subChatId: string, next: string | null): T {
  if (next === null) {
    if (!(subChatId in pins)) return pins
    const { [subChatId]: _dropped, ...rest } = pins
    return rest as T
  }
  return pins[subChatId] === next ? pins : { ...pins, [subChatId]: next }
}
