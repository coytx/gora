"use client"

import { useState } from "react"
import { useSetAtom } from "jotai"
import { SnakeTile } from "../../components/ui/snake"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../../components/ui/dropdown-menu"
import { Tooltip, TooltipContent, TooltipTrigger } from "../../components/ui/tooltip"
import { KeyboardIcon, SettingsIcon } from "../../components/ui/icons"
import { agentsSettingsDialogActiveTabAtom, agentsSidebarOpenAtom } from "../../lib/atoms"
import { desktopViewAtom } from "../agents/atoms"
import { useT } from "../../lib/i18n"

export type RailBrandUser = { id: string; email: string; name?: string | null } | null

/**
 * The Gora mark at the top of the rail: the app's identity in the Hub and in the projects
 * workspace. A click opens the application menu (profile, settings, keyboard shortcuts).
 */
const BRAND = "Gora"

export function RailBrand({ user = null, showName = false, hidden = false }: { user?: RailBrandUser; /** The name beside the mark (expanded sidebar) */ showName?: boolean; /** Out of the tab order while the mark has faded (folded sidebar) */ hidden?: boolean }) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const setSettingsTab = useSetAtom(agentsSettingsDialogActiveTabAtom)
  const setDesktopView = useSetAtom(desktopViewAtom)
  const setSidebarOpen = useSetAtom(agentsSidebarOpenAtom)
  // Settings is a full view; the tab atom is read by the settings router (legacy names are aliased).
  const openSettings = (tab: "preferences" | "keyboard") => {
    setOpen(false)
    setSettingsTab(tab)
    setSidebarOpen(true)
    setDesktopView("settings")
  }
  return (
    <div className="gora-rail-brand" data-hidden={hidden || undefined}>
      <DropdownMenu open={open} onOpenChange={setOpen}>
        <Tooltip>
          <TooltipTrigger asChild>
            <DropdownMenuTrigger asChild>
              <button type="button" aria-label={t("shell.rail.menu")} aria-haspopup="menu" tabIndex={hidden ? -1 : undefined}>
                <SnakeTile size={32} className="gora-rail-brand-mark" />
                {showName ? <span className="gora-sb-lb gora-sb-brand">{BRAND}</span> : null}
              </button>
            </DropdownMenuTrigger>
          </TooltipTrigger>
          {!open && !showName && <TooltipContent side="right" sideOffset={8}>{t("shell.rail.menu")}</TooltipContent>}
        </Tooltip>
        <DropdownMenuContent side="right" align="start" sideOffset={8} className="w-52 pt-0">
          <div className="flex min-w-0 items-center gap-2 border-b border-hairline px-2 py-2">
            <SnakeTile size={32} />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-body font-medium text-foreground">{user?.name || "Gora"}</span>
              {user?.email && <span className="block truncate text-meta text-muted-foreground">{user.email}</span>}
            </span>
          </div>
          <DropdownMenuItem className="mt-1 gap-2" onSelect={() => openSettings("preferences")}>
            <SettingsIcon className="h-4 w-4 text-muted-foreground" />
            {t("common.settings")}
          </DropdownMenuItem>
          <DropdownMenuItem className="gap-2" onSelect={() => openSettings("keyboard")}>
            <KeyboardIcon className="h-4 w-4 text-muted-foreground" />
            {t("shell.rail.shortcuts")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}
