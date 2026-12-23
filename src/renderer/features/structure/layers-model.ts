/** The layers of the Схема tab (Blueprint) and the modes inside them; what is remembered per project. */
export const STRUCTURE_LAYERS = ["server", "interface", "links"] as const
export type StructureLayer = (typeof STRUCTURE_LAYERS)[number]

export const INTERFACE_MODES = ["screens", "layout"] as const
export type InterfaceMode = (typeof INTERFACE_MODES)[number]

export const LINKS_MODE = "links"

export const LAYER_MODES: Record<StructureLayer, readonly string[]> = {
  server: ["map", "data", "processes", "list", "branches"],
  interface: INTERFACE_MODES,
  links: [LINKS_MODE],
}

const layerKey = (projectId: string) => `gora:structure:layer:${projectId}`
const ifModeKey = (projectId: string) => `gora:structure:ifmode:${projectId}`

function load<T extends string>(key: string, allowed: readonly T[]): T | null {
  try {
    const raw = window.localStorage.getItem(key)
    return raw !== null && (allowed as readonly string[]).includes(raw) ? (raw as T) : null
  } catch {
    return null
  }
}

function save(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value)
  } catch {
    // storage unavailable: the pick is simply not remembered
  }
}

export const loadLayer = (projectId: string): StructureLayer | null => load(layerKey(projectId), STRUCTURE_LAYERS)
export const saveLayer = (projectId: string, layer: StructureLayer): void => save(layerKey(projectId), layer)
export const loadInterfaceMode = (projectId: string): InterfaceMode | null => load(ifModeKey(projectId), INTERFACE_MODES)
export const saveInterfaceMode = (projectId: string, mode: InterfaceMode): void => save(ifModeKey(projectId), mode)

/** The server layer always has something to show; the others show an empty state until the project has a client app or design files. */
export function layerHasContent({ layer, hasClientApp, hasDesignFiles }: { layer: StructureLayer; hasClientApp: boolean; hasDesignFiles: boolean }): boolean {
  return layer === "server" ? true : hasClientApp || hasDesignFiles
}

/** The interface mode to open when none is remembered: the mockups (the brand and the UI kit stand there too); the layout once the UX stage is approved and there is nothing on the canvas. */
export function homeInterfaceMode({ uxApproved, screens }: { uxApproved: boolean; screens: number }): InterfaceMode {
  return uxApproved && screens === 0 ? "layout" : "screens"
}
