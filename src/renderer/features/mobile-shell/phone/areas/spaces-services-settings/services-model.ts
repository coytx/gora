import type { ComponentType } from "react"
import { TaskBoard, Clock } from "../../../../../icons/gora"
import type { DashboardSection } from "../../../../agents/atoms"
import { RAIL_SECTION_META } from "../../../../modules/rail-sections"
import type { PhoneView } from "../../phone-model"

type Icon = ComponentType<{ size?: number | string; className?: string }>

/** One tile of Сервисы: a section page (opened through phoneNav.openSection) or a view (phoneNav.openView). */
export type ServiceTile =
  | { id: string; kind: "section"; section: DashboardSection; labelKey: string; icon: Icon }
  | { id: string; kind: "view"; view: Exclude<PhoneView, "settings">; labelKey: string; icon: Icon }

/** The order of the approved mockup. Sections the owner switched off in Модули и вкладки are left out (the rail decides). */
const ORDER = ["files", "calendar", "agents", "board", "automations", "people", "memory", "goals", "analytics", "finance", "boards", "studio"] as const
/** Not tiles: chat is the Чаты tab, diary is Пространства, «Сегодня» is Главная on a phone. */
const NOT_A_TILE = new Set(["chat", "diary", "today"])

const VIEW_TILES: Record<string, ServiceTile> = {
  board: { id: "board", kind: "view", view: "board", labelKey: "shell.mainSidebar.board", icon: TaskBoard },
  automations: { id: "automations", kind: "view", view: "automations", labelKey: "automations.nav", icon: Clock },
}

/** `rail` is the flattened effectiveRail(): the sections that are on. The task board and automations are views, always listed. */
export function serviceTiles(rail: readonly string[]): ServiceTile[] {
  const on = new Set(rail)
  const section = (id: string): ServiceTile | null => {
    const meta = RAIL_SECTION_META[id]
    return meta && on.has(id) && !NOT_A_TILE.has(id) ? { id, kind: "section", section: id as DashboardSection, labelKey: meta.labelKey, icon: meta.icon } : null
  }
  const tiles: ServiceTile[] = []
  for (const id of ORDER) {
    const tile = VIEW_TILES[id] ?? section(id)
    if (tile) tiles.push(tile)
  }
  // A section a newer Gora added joins the end
  for (const id of rail) if (!ORDER.includes(id as never) && !tiles.some((t) => t.id === id)) { const tile = section(id); if (tile) tiles.push(tile) }
  return tiles
}
