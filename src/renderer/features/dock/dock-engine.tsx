"use client"

/**
 * The free layout of the dock area: dockview draws only the geometry (groups, tab strips, sashes, drop targets).
 * The panels themselves never live inside it.
 *
 * Every tab body is rendered once into a stable DOM node (`DockPortalSource`) that sits in an overlay layer of the
 * engine and is laid over the empty slot of whichever group shows the tab (`DockOverlaySlot`). A tab dragged to another
 * group or a group split moves the slot, never the node: a reparented `<webview>` makes Electron restart its guest page,
 * so «Превью» would reload on every move (D2, see docs/dock-layout-d0.md).
 *
 * Our own tree (`dock-layout-v2.ts`) is the saved form. This component converts it to dockview's layout to show it and
 * back to save what the owner did. While a tab or a sash is being dragged the overlay is hidden (the drop targets are
 * drawn by dockview under it and a webview would swallow the drag events).
 */
import { DockviewReact, type DockviewApi, type DockviewTheme, type DockviewReadyEvent, type IDockviewHeaderActionsProps, type IDockviewPanelHeaderProps, type IDockviewPanelProps } from "dockview-react"
import "dockview-react/dist/styles/dockview.css"
import "./dock-engine.css"
import { useAtomValue, useSetAtom } from "jotai"
import { createPortal } from "react-dom"
import { Component, Fragment, createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ErrorInfo, type FunctionComponent, type ReactNode } from "react"
import { toast } from "sonner"
import { Check, ChevronDown, MoreHorizontal, Plus, X } from "../../icons/gora"
import { Button } from "../../components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "../../components/ui/dropdown-menu"
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "../../components/ui/context-menu"
import { Kbd } from "../../components/ui/kbd"
import { Tooltip, TooltipContent, TooltipTrigger } from "../../components/ui/tooltip"
import { useT } from "../../lib/i18n"
import { cn } from "../../lib/utils"
import { DOCK_PANEL_COMPONENT, dockviewToTree, treeToDockview } from "./dock-engine-convert"
import {
  type ChatSide,
  type LayoutNode,
  type ProjectLayoutV2,
  type RailSide,
  MAX_RAILS,
  closeTab,
  closedTabs as closedTabsOf,
  collapseGroup,
  defaultTree,
  expandRail,
  openClosedTab,
  railIndexOf,
  railTabs,
  reconcileTabs,
  resetLayoutV2,
  sameArrangement,
  singleGroupTree,
  treeGroups,
  treeTabs,
  treesEqual,
  withChatSide,
  withRailActive,
  withTree,
} from "./dock-layout-v2"
import { type TabId, isTabId } from "./dock-model"
import { useDockTabMenu } from "./dock-tab-menu"
import {
  DockOverlayLayer,
  DockOverlaySlot,
  DockPortalSource,
  placeAllOverlayNodes,
  releaseDockPortalNode,
} from "./dock-portal-host"
import { DockPeek, peekWidth } from "./dock-peek"
import { DockRail, type DockRailGroup } from "./dock-rails"
import { type DockTabItem } from "./dock-tab-strip"
import { dockV2ActivateAtom, dockV2CollapseAtom, dockV2LayoutAtomFamily, dockV2ShownWriteAtom, dockV2UpdateAtom, takeDamagedFlag } from "./dock-v2-atoms"
import { useEverTrue } from "./tabs/use-lazy-mount"

/** The id of the stable node of a tab body of a scope (a chat). */
const POINTER_LOOP_MAX_MS = 2000

const OCCLUDER_SELECTOR = "[data-radix-popper-content-wrapper], [role=dialog], [role=alertdialog], [role=menu]"

/**
 * A tooltip is not an occluder: it is a label of a button, and it can stay open after a drag (no pointerleave). Counted as
 * one it hid the preview webview and made every tab body ignore clicks for as long as it showed.
 */
export function isOccluder(node: Element): boolean {
  return !(node.matches("[data-radix-popper-content-wrapper]") && node.querySelector("[role=tooltip]"))
}

/** A Radix menu or dialog opened over the preview area: the overlay (a native webview) would paint above it */
export function useOverlayOcclusion(host: HTMLElement | null | undefined) {
  useEffect(() => {
    if (!host || typeof MutationObserver === "undefined") return
    const update = () => {
      const open = Array.from(document.body.querySelectorAll(OCCLUDER_SELECTOR)).some((node) => !host.contains(node) && isOccluder(node))
      host.toggleAttribute("data-occluded", open)
    }
    const observer = new MutationObserver(update)
    // Radix mounts menus, dialogs and poppers through a portal as direct children of <body>, so the direct children are
    // all that has to be watched. A subtree observer re-scanned the whole document on every DOM change of the app.
    observer.observe(document.body, { childList: true })
    update()
    return () => {
      observer.disconnect()
      host.removeAttribute("data-occluded")
    }
  }, [host])
}

function isInside(target: EventTarget | null, selector: string): boolean {
  return target instanceof Element && target.closest(selector) !== null
}

export const dockPortalId = (scopeId: string, tab: TabId) => `dock:${scopeId}:${tab}`

/**
 * dockview paints with `themeAbyss` (a dark navy theme whose class sits on the engine's own shell, below `.gora-dock`)
 * unless it is given a theme. This one has a class and no colors: every `--dv-*` variable comes from `dock-engine.css`.
 */
export const GORA_DOCK_THEME: DockviewTheme = { name: "gora", className: "gora-dock-theme" }

/** Input right after dragstart (Chromium's own pointercancel and a last mousemove) does not end the drag shield. */
export const DRAG_SHIELD_GRACE_MS = 150
/** A drag that nothing reported the end of lets the content back after this long. */
export const DRAG_SHIELD_MAX_MS = 20_000

/** Saved layouts are written this long after the last change. */
const SAVE_AFTER_MS = 150

// ============================================================================
// Context for the panel components (dockview wants component types, not elements)
// ============================================================================

interface EngineContextValue {
  scopeId: string
  /** The dock is on screen (open, not suspended by level C) */
  shown: boolean
  items: Partial<Record<TabId, DockTabItem>>
  /** Controls of the active tab of a group, next to the tabs («Остановить все», «Новый терминал») */
  tabActions?: (tab: TabId) => ReactNode
  /** Controls of the whole dock, drawn once in the group at the top right: ⤢ ✕ */
  frameActions?: ReactNode
  /** Level C switch and other things that belong to the dock's top right */
  frameTrailing?: ReactNode
  chatSide: ChatSide
  onChatSide: (side: ChatSide) => void
  onReset: () => void
  /** Fold the group of a tab to a rail on a side; undefined when the layout does not allow it now */
  onCollapse: (tab: TabId, side: RailSide) => void
  /** More than one group: a group may fold */
  canFold: boolean
  /** The closed tabs that apply to this chat, in strip order: what «+» lists */
  closedTabs: TabId[]
  /** Bring a closed tab back (into the group of `into`, when given) and show it */
  onOpenTab: (tab: TabId, into?: TabId) => void
  /** Close a tab (the last one of the last group hides the dock instead) */
  onCloseTab: (tab: TabId) => void
  /** Move the tab into a new group beside («right») or below («bottom») the one it is in */
  onSplit: (tab: TabId, position: SplitPosition) => void
  /** A normal window (not level C, where everything is one group): the layout may be split */
  canSplit: boolean
}

export type SplitPosition = "right" | "bottom"

/** A tab can leave its group only when the group keeps another one */
export function canSplitGroup(panelCount: number, canSplit: boolean): boolean {
  return canSplit && panelCount >= 2
}

const EngineContext = createContext<EngineContextValue | null>(null)

function useEngine(): EngineContextValue {
  const ctx = useContext(EngineContext)
  if (!ctx) throw new Error("DockEngine context missing")
  return ctx
}

// ============================================================================
// Panel body: an empty slot, the content is laid over it
// ============================================================================

function usePanelVisible(api: IDockviewPanelProps["api"]): boolean {
  const [visible, setVisible] = useState(api.isVisible)
  useLayoutEffect(() => {
    setVisible(api.isVisible)
    const sub = api.onDidVisibilityChange((e) => setVisible(e.isVisible))
    return () => sub.dispose()
  }, [api])
  return visible
}

function DockPanelBody({ api }: IDockviewPanelProps) {
  const { scopeId, shown } = useEngine()
  const visible = usePanelVisible(api)
  const tab = api.id as TabId
  return (
    <div data-dock-panel={tab} className="h-full w-full">
      <DockOverlaySlot id={dockPortalId(scopeId, tab)} shown={visible && shown} />
    </div>
  )
}

// ============================================================================
// Tab
// ============================================================================

function useTabState(api: IDockviewPanelHeaderProps["api"], containerApi: IDockviewPanelHeaderProps["containerApi"]) {
  // Shown = the active tab of its group (`isActive` is only true in the group that has the focus)
  const read = () => ({ active: api.isVisible, count: api.group?.panels.length ?? 1 })
  const [state, setState] = useState(read)
  useLayoutEffect(() => {
    const update = () => {
      const next = read()
      setState((prev) => (prev.active === next.active && prev.count === next.count ? prev : next))
    }
    update()
    const subs = [api.onDidActiveChange(update), api.onDidVisibilityChange(update), api.onDidGroupChange(update), containerApi.onDidLayoutChange(update)]
    return () => subs.forEach((s) => s.dispose())
    // read closes over api only
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, containerApi])
  return state
}

/** The name a tab has in tooltips and menus: the full title («Фоновые задачи»), else the tab's label. */
export function tabName(item: DockTabItem | undefined, tab: TabId): string {
  return item?.title ?? item?.label ?? tab
}

/**
 * A tab is its icon (18 px in a 32×28 button, muted). The active tab is a soft pill: icon, label (13 px, medium) and the ×.
 * A count follows the icon (the label on the active tab), the news dot sits at the icon's top-right corner. Inactive tabs
 * close by middle-click and by the right-click menu. The pill and the button are both 28 px high, so nothing jumps
 * vertically; the strip keeps its own bottom hairline and there is no underline.
 */
function DockEngineTab({ api, containerApi }: IDockviewPanelHeaderProps) {
  const t = useT()
  const { items, onCloseTab, onSplit, onCollapse, canFold, canSplit } = useEngine()
  const tab = api.id as TabId
  const item = items[tab]
  const { active, count } = useTabState(api, containerApi)
  const Icon = item?.icon
  const hasCount = item?.count !== undefined && item.count !== 0 && item.count !== ""
  const name = tabName(item, tab)
  const body = (
    <div
      data-dock-tab={tab}
      aria-label={name}
      data-active={active || undefined}
      onAuxClick={(event) => {
        if (event.button !== 1) return
        event.preventDefault()
        onCloseTab(tab)
      }}
      className={cn(
        "group/tab relative flex h-7 items-center whitespace-nowrap rounded-md text-[13px] transition-colors",
        active
          ? "gap-1.5 bg-foreground/[0.06] pl-[7px] pr-2 font-medium text-foreground"
          : "w-8 justify-center gap-0.5 text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground",
        !active && hasCount && "w-auto px-1.5",
      )}
    >
      <span className="relative flex flex-shrink-0">
        {Icon && <Icon data-tab-icon="" className="size-[18px]" />}
        {item?.dot && <span aria-label={t("macDock.dock.hasNew")} className="absolute -right-0.5 -top-0.5 size-1.5 rounded-full bg-primary" />}
      </span>
      {active && <span data-tab-label="">{item?.label ?? tab}</span>}
      {hasCount && (
        <span data-tab-count="" className="text-meta font-normal tabular-nums text-muted-foreground">
          {item!.count}
        </span>
      )}
      {active && (
        <button
          type="button"
          draggable={false}
          data-dock-tab-close={tab}
          aria-label={t("macDock.dock.closeTab")}
          onPointerDown={(event) => event.stopPropagation()}
          onMouseDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation()
            onCloseTab(tab)
          }}
          className="-mr-0.5 flex size-4 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-foreground/[0.08] hover:text-foreground"
        >
          <X className="size-3" />
        </button>
      )}
    </div>
  )
  const splittable = canSplitGroup(count, canSplit)
  return (
    <ContextMenu>
      <Tooltip delayDuration={300}>
        <TooltipTrigger asChild>
          <ContextMenuTrigger asChild>{body}</ContextMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side="bottom">
          {name}
          {item?.hotkey && <Kbd>{item.hotkey}</Kbd>}
        </TooltipContent>
      </Tooltip>
      <ContextMenuContent>
        <ContextMenuItem disabled={!splittable} data-dock-split-right="" onSelect={() => onSplit(tab, "right")}>
          {t("macDock.dock.layout.splitRight")}
        </ContextMenuItem>
        <ContextMenuItem disabled={!splittable} data-dock-split-down="" onSelect={() => onSplit(tab, "bottom")}>
          {t("macDock.dock.layout.splitDown")}
        </ContextMenuItem>
        <ContextMenuItem data-dock-close-tab="" onSelect={() => onCloseTab(tab)}>
          {t("macDock.dock.closeTab")}
        </ContextMenuItem>
        {canFold && (
          <>
            <ContextMenuSeparator />
            <ContextMenuItem data-dock-fold="" onSelect={() => onCollapse(tab, railSideOf(api.group?.element as HTMLElement | undefined))}>
              {t("macDock.dock.layout.fold")}
            </ContextMenuItem>
          </>
        )}
      </ContextMenuContent>
    </ContextMenu>
  )
}

// ============================================================================
// «+»: the closed tabs, right after the last tab of a group
// ============================================================================

/** Rendered by dockview as the left actions of a group, which sit right after the tabs. */
function DockAddTab({ group }: IDockviewHeaderActionsProps) {
  const t = useT()
  const { items, closedTabs, onOpenTab } = useEngine()
  if (closedTabs.length === 0) return null
  const into = group.activePanel?.id
  // News on a tab that is not in the strip (a new background task, a new plan) shows on «+», where that tab is
  const hasNew = closedTabs.some((id) => items[id]?.dot)
  return (
    <div className="flex h-full flex-shrink-0 items-center pl-0.5">
      <DropdownMenu>
        <Tooltip>
          <TooltipTrigger asChild>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                aria-label={t("macDock.dock.addTab")}
                data-dock-add-tab=""
                className="relative size-7 flex-shrink-0 rounded-sm p-0 text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground"
              >
                <Plus className="size-4" />
                {hasNew && <span data-dock-add-dot="" aria-label={t("macDock.dock.hasNew")} className="absolute right-1 top-1 size-1.5 rounded-full bg-primary" />}
              </Button>
            </DropdownMenuTrigger>
          </TooltipTrigger>
          <TooltipContent side="bottom">{t("macDock.dock.addTab")}</TooltipContent>
        </Tooltip>
        <DropdownMenuContent align="start" className="w-[280px]">
          <DropdownMenuLabel className="text-meta font-normal text-muted-foreground">{t("macDock.dock.addTab")}</DropdownMenuLabel>
          {closedTabs.map((id) => {
            const item = items[id]
            const Icon = item?.icon
            return (
              <DropdownMenuItem key={id} data-dock-add-item={id} className="items-start gap-2.5 py-1.5" onSelect={() => onOpenTab(id, isTabId(into) ? into : undefined)}>
                {Icon && <Icon className="mt-0.5 size-4 flex-shrink-0 text-muted-foreground" />}
                <span className="flex min-w-0 flex-col">
                  <span className="flex items-center gap-1.5 text-caption text-foreground">
                    {tabName(item, id)}
                    {item?.dot && <span aria-label={t("macDock.dock.hasNew")} className="size-1.5 rounded-full bg-primary" />}
                  </span>
                  {item?.description && <span className="text-meta text-muted-foreground">{item.description}</span>}
                </span>
              </DropdownMenuItem>
            )
          })}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}

// ============================================================================
// Header actions of a group
// ============================================================================

/** The group touches the top right corner of the engine: the dock's own controls go there. */
export function touchesTopRight(group: DOMRect, root: DOMRect): boolean {
  return group.top - root.top < 6 && root.right - group.right < 6
}

/**
 * Measured after layout, on every size change of the group or of the engine. dockview's layout event comes before the
 * boxes have their final size (a dock that was closed at one width opens at another): measuring only on that event left
 * the group believing it was not in the corner, and a narrow window then had no «Чат | Панель», no ⤢, no ✕.
 */
function useTouchesTopRight(group: IDockviewHeaderActionsProps["group"], containerApi: IDockviewHeaderActionsProps["containerApi"]): boolean {
  const [yes, setYes] = useState(true)
  useLayoutEffect(() => {
    let frame = 0
    const measure = () => {
      const el = group.element as HTMLElement | undefined
      const root = el?.closest("[data-dock-view]")
      if (!el || !root) return
      const next = touchesTopRight(el.getBoundingClientRect(), root.getBoundingClientRect())
      setYes((prev) => (prev === next ? prev : next))
    }
    const later = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(measure)
    }
    measure()
    later()
    const sub = containerApi.onDidLayoutChange(later)
    window.addEventListener("resize", later)
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(later)
    const el = group.element as HTMLElement | undefined
    if (el) observer?.observe(el)
    const root = el?.closest("[data-dock-view]")
    if (root) observer?.observe(root)
    return () => {
      cancelAnimationFrame(frame)
      observer?.disconnect()
      sub.dispose()
      window.removeEventListener("resize", later)
    }
  }, [group, containerApi])
  return yes
}

/**
 * Fits the tabs of a group to its strip: the tabs that do not fit are hidden in place and listed in the one «˅ N» menu of
 * the header actions. The active tab is never one of the hidden ones. The strip never scrolls (CSS: `overflow: clip`,
 * dockview's own list is off), so a tab keeps its place whatever is clicked.
 */
export function pickHidden(widths: readonly number[], active: number, room: number): boolean[] {
  const hidden = widths.map(() => false)
  let left = room - (widths[active] ?? 0)
  let full = false
  widths.forEach((w, i) => {
    if (i === active) return
    if (!full && w <= left + 0.5) left -= w
    else {
      full = true
      hidden[i] = true
    }
  })
  return hidden
}

function useTabFit(group: IDockviewHeaderActionsProps["group"]): string[] {
  const [hidden, setHidden] = useState<string[]>([])
  useLayoutEffect(() => {
    let frame = 0
    const root = group.element as HTMLElement | undefined
    const list = () => root?.querySelector<HTMLElement>(".dv-tabs-container") ?? null
    const measure = () => {
      const strip = list()
      if (!strip || !root) return
      const tabs = Array.from(strip.querySelectorAll<HTMLElement>(":scope > .dv-tab"))
      for (const tab of tabs) tab.style.display = ""
      const widths = tabs.map((tab) => tab.getBoundingClientRect().width + 2) // + the 2 px gap
      const ids: string[] = []
      if (widths.reduce((sum, w) => sum + w, 0) > strip.clientWidth + 2.5) {
        const activeIndex = Math.max(0, tabs.findIndex((tab) => tab.classList.contains("dv-active-tab")))
        const off = pickHidden(widths, activeIndex, strip.clientWidth + 2)
        tabs.forEach((tab, i) => {
          if (!off[i]) return
          tab.style.display = "none"
          const id = tab.querySelector("[data-dock-tab]")?.getAttribute("data-dock-tab")
          if (id) ids.push(id)
        })
      }
      setHidden((prev) => (prev.length === ids.length && prev.every((id, index) => id === ids[index]) ? prev : ids))
    }
    const later = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(measure)
    }
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(later)
    const watch = () => {
      const strip = list()
      if (!strip) return
      resize?.disconnect()
      resize?.observe(strip)
      if (root) resize?.observe(root)
      strip.querySelectorAll(":scope > .dv-tab").forEach((tab) => resize?.observe(tab))
    }
    // Tabs come and go (a tab moved here, a tab closed or reopened, a count changed): watch the new ones and measure again
    const mutation =
      typeof MutationObserver === "undefined"
        ? null
        : new MutationObserver(() => {
            watch()
            later()
          })
    measure()
    watch()
    later()
    const strip = list()
    if (strip) mutation?.observe(strip, { childList: true, subtree: true, characterData: true })
    const subs = [group.api.onDidActivePanelChange(later)]
    window.addEventListener("resize", later)
    return () => {
      cancelAnimationFrame(frame)
      resize?.disconnect()
      mutation?.disconnect()
      subs.forEach((sub) => sub.dispose())
      window.removeEventListener("resize", later)
    }
  }, [group])
  return hidden
}

/** «˅ 2»: the one menu of the tabs that do not fit; it carries the underline colour when the open tab is one of them. */
function OverflowMenu({ group, hidden }: { group: IDockviewHeaderActionsProps["group"]; hidden: string[] }) {
  const t = useT()
  const { items } = useEngine()
  const activeId = group.activePanel?.id
  const activeHidden = !!activeId && hidden.includes(activeId)
  if (hidden.length === 0) return null
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          aria-label={t("macDock.dock.otherTabs")}
          data-dock-overflow=""
          data-active={activeHidden || undefined}
          className={cn(
            "h-7 flex-shrink-0 gap-0.5 rounded-sm px-1.5 text-meta tabular-nums text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground",
            activeHidden && "text-foreground",
          )}
        >
          <ChevronDown className="size-3.5" />
          {hidden.length}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {hidden.map((id) => {
          const item = items[id as TabId]
          const Icon = item?.icon
          return (
            <DropdownMenuItem key={id} data-dock-overflow-item={id} onSelect={() => group.panels.find((panel) => panel.id === id)?.api.setActive()}>
              {Icon && <Icon className="size-4" />}
              {tabName(item, id as TabId)}
            </DropdownMenuItem>
          )
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** «⋯»: the same menu in every group. Split and close act on the active tab of the group. */
function LayoutMenu({ tab, group }: { tab: TabId | null; group: IDockviewHeaderActionsProps["group"] }) {
  const t = useT()
  const { chatSide, onChatSide, onReset, onSplit, onCollapse, onCloseTab, canFold, canSplit } = useEngine()
  const panelCount = usePanelCount(group)
  const splittable = !!tab && canSplitGroup(panelCount, canSplit)
  const tabMenu = useDockTabMenu(tab)
  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              aria-label={t("macDock.dock.layout.menu")}
              data-dock-menu=""
              className="size-7 flex-shrink-0 rounded-sm p-0 text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground"
            >
              <MoreHorizontal className="size-4" />
            </Button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side="bottom">{t("macDock.dock.layout.menu")}</TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="end" className="min-w-[220px]">
        {tabMenu && (
          <>
            {tabMenu().map((item) => {
              const Icon = item.icon
              return (
                <Fragment key={item.id}>
                  {item.separatorBefore && <DropdownMenuSeparator />}
                  <DropdownMenuItem data-dock-tab-menu-item={item.id} disabled={item.disabled} onSelect={item.onSelect}>
                    {Icon && <Icon className="mr-2 size-4" />}
                    <span className="flex-1">{item.label}</span>
                    {item.checked && <Check className="ml-2 size-3.5" />}
                  </DropdownMenuItem>
                </Fragment>
              )
            })}
            <DropdownMenuSeparator />
          </>
        )}
        <DropdownMenuItem disabled={!splittable} data-dock-split-right="" onSelect={() => tab && onSplit(tab, "right")}>
          {t("macDock.dock.layout.splitRight")}
        </DropdownMenuItem>
        <DropdownMenuItem disabled={!splittable} data-dock-split-down="" onSelect={() => tab && onSplit(tab, "bottom")}>
          {t("macDock.dock.layout.splitDown")}
        </DropdownMenuItem>
        <DropdownMenuItem disabled={!tab} data-dock-close-tab="" onSelect={() => tab && onCloseTab(tab)}>
          {t("macDock.dock.closeTab")}
        </DropdownMenuItem>
        {canFold && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem disabled={!tab} data-dock-fold="" onSelect={() => tab && onCollapse(tab, railSideOf(group.element as HTMLElement))}>
              {t("macDock.dock.layout.fold")}
            </DropdownMenuItem>
          </>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem data-dock-chat-side="" onSelect={() => onChatSide(chatSide === "left" ? "right" : "left")}>
          {chatSide === "left" ? t("macDock.dock.layout.chatRight") : t("macDock.dock.layout.chatLeft")}
        </DropdownMenuItem>
        <DropdownMenuItem data-dock-reset="" onSelect={onReset}>
          {t("macDock.dock.layout.reset")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** How many tabs a group holds now, followed while tabs move between groups. */
function usePanelCount(group: IDockviewHeaderActionsProps["group"]): number {
  const [count, setCount] = useState(group.panels.length)
  useLayoutEffect(() => {
    setCount(group.panels.length)
    const sub = group.api.onDidActivePanelChange(() => setCount(group.panels.length))
    return () => sub.dispose()
  }, [group])
  return count
}

/** Which half of the engine a group is in: where its rail goes when it folds. */
export function railSideOf(el: HTMLElement | undefined | null): RailSide {
  const root = el?.closest("[data-dock-view]")
  if (!el || !root) return "right"
  const r = el.getBoundingClientRect()
  const o = root.getBoundingClientRect()
  return r.left + r.width / 2 < o.left + o.width / 2 ? "left" : "right"
}

/** Right side of a group's header: the tab's own action, then «⋯»; the corner group adds ⤢ and ✕ after it. */
function DockGroupActions({ group, containerApi, activePanel }: IDockviewHeaderActionsProps) {
  const { tabActions, frameActions, frameTrailing } = useEngine()
  const topRight = useTouchesTopRight(group, containerApi)
  const tab = activePanel && isTabId(activePanel.id) ? activePanel.id : null
  const hiddenTabs = useTabFit(group)
  return (
    <div className="flex h-full flex-shrink-0 items-center gap-0.5 pl-1">
      <OverflowMenu group={group} hidden={hiddenTabs} />
      {tab && tabActions?.(tab)}
      {topRight && frameTrailing}
      <LayoutMenu tab={tab} group={group} />
      {topRight && frameActions}
    </div>
  )
}

// ============================================================================
// Error boundary: a broken tree resets the layout instead of taking the chat down
// ============================================================================

class EngineBoundary extends Component<{ onError: (error: unknown) => void; children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  componentDidCatch(error: unknown, _info: ErrorInfo) {
    console.warn("[dock] the layout engine failed, resetting the layout:", error)
    this.props.onError(error)
    // Try again from the default layout on the next frame
    queueMicrotask(() => this.setState({ failed: false }))
  }
  render() {
    return this.state.failed ? null : this.props.children
  }
}

// ============================================================================
// The engine
// ============================================================================

export interface DockEngineProps {
  projectKey: string
  /** The chat: part of the id of every stable node */
  scopeId: string
  /** Tabs that apply to this chat, any order */
  applicable: readonly TabId[]
  /** This chat view is on screen: only it saves, reconciles and publishes (hidden ones just keep their content alive) */
  active: boolean
  /** The dock is on screen */
  shown: boolean
  /** Level C: every tab in one group, whatever the saved layout is (the saved layout is not touched) */
  narrow: boolean
  items: Partial<Record<TabId, DockTabItem>>
  /** Body of a tab. `visible`: it is the active tab of a group on screen */
  renderTab: (tab: TabId, visible: boolean) => ReactNode
  /** Tabs whose body is mounted from the start (the webview of «Превью») */
  alwaysMounted?: readonly TabId[]
  tabActions?: (tab: TabId) => ReactNode
  frameActions?: ReactNode
  frameTrailing?: ReactNode
  /** The last tab of the last group was closed: hide the whole dock */
  onHideDock?: () => void
  /**
   * The dock is maximized: the group with the preview (else the active one) takes the whole dock, so a split layout does
   * not leave the preview a narrow column next to the file tree. The saved layout is not touched.
   */
  maximized?: boolean
  /** The dockview instance, once it is ready (tests and the D0 probe) */
  onApi?: (api: DockviewApi) => void
  /**
   * Where the layers that lay the tab bodies over their slots live. `undefined`: inside the engine. An element: that
   * element (the row, so a peek over the chat can use them too). `null`: not there yet, nothing is mounted.
   */
  overlayHost?: HTMLElement | null
  /** Where the peek is drawn: a layer of the row under the overlay host */
  peekHost?: HTMLElement | null
  /** The folded tab that is peeked now */
  peekTab?: TabId | null
  onPeekTab?: (tab: TabId | null) => void
  /** Distance of the dock's edge toward the chat from the row's edge, and the peek's room */
  peekOffset?: number
  className?: string
}

function sizeOf(api: DockviewApi): { w: number; h: number } {
  return { w: api.width > 1 ? api.width : 1000, h: api.height > 1 ? api.height : 700 }
}

/** Show `tree` in dockview. Throws when dockview refuses it. */
export function applyTree(api: DockviewApi, tree: LayoutNode): void {
  const { w, h } = sizeOf(api)
  api.fromJSON(treeToDockview(tree, w, h))
}

export function DockEngine({
  projectKey,
  scopeId,
  applicable,
  active,
  shown,
  narrow,
  items,
  renderTab,
  alwaysMounted = [],
  tabActions,
  frameActions,
  frameTrailing,
  onHideDock,
  maximized = false,
  onApi,
  overlayHost,
  peekHost = null,
  peekTab = null,
  onPeekTab,
  peekOffset = 0,
  className,
}: DockEngineProps) {
  const t = useT()
  const stored = useAtomValue(dockV2LayoutAtomFamily(projectKey))
  const update = useSetAtom(dockV2UpdateAtom)
  const writeShown = useSetAtom(dockV2ShownWriteAtom)
  const activate = useAtomValue(dockV2ActivateAtom)
  const collapseRequest = useAtomValue(dockV2CollapseAtom)

  const applicableKey = useMemo(() => [...applicable].sort().join("|"), [applicable])
  const applicableTabs = useMemo(() => [...applicable], [applicableKey]) // eslint-disable-line react-hooks/exhaustive-deps

  // What this view shows: the stored layout with the tabs that apply. Parking a tab is not saved by itself (two windows
  // on chats with different tabs would overwrite each other forever); it is saved with the next change the owner makes
  const effective = useMemo(() => reconcileTabs(stored, applicableTabs), [stored, applicableTabs])

  // Folded groups, the tabs that apply only; the entry index stays the layout's own
  const railGroups = useMemo<Array<DockRailGroup & { side: RailSide }>>(() => {
    if (narrow) return []
    return effective.rails
      .map((entry, index) => ({ entry, index, tabs: railTabs(entry, applicableTabs) }))
      .filter((g) => g.tabs.length > 0)
      .map((g) => ({ index: g.index, side: g.entry.side, tabs: g.tabs.map((t) => items[t]).filter((i): i is DockTabItem => !!i) }))
  }, [narrow, effective.rails, applicableTabs, items])
  const railSides = useMemo(() => ({ left: railGroups.filter((g) => g.side === "left"), right: railGroups.filter((g) => g.side === "right") }), [railGroups])
  const peekIndex = peekTab ? railIndexOf(effective, peekTab) : -1
  const peeking = peekTab && peekIndex >= 0 && !narrow && shown && railGroups.some((g) => g.index === peekIndex) ? peekTab : null
  const peekTrigger = useRef<HTMLElement | null>(null)

  const [shownTabs, setShownTabs] = useState<readonly TabId[]>([])
  const apiRef = useRef<DockviewApi | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)

  // The tree to show: one group in a narrow window (on the tab that is on screen), else the saved one
  const lastActive = useRef<TabId | undefined>(undefined)
  const closedKey = effective.closed.join("|")
  const desired = useMemo<LayoutNode | null>(
    () => (narrow ? singleGroupTree(applicableTabs.filter((t) => !effective.closed.includes(t)), lastActive.current) : effective.tree),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [narrow, applicableTabs, closedKey, effective.tree],
  )
  const desiredRef = useRef(desired)
  desiredRef.current = desired
  const latest = useRef({ active, narrow, effective, projectKey, update, applicableTabs, onHideDock })
  latest.current = { active, narrow, effective, projectKey, update, applicableTabs, onHideDock }
  /** A tab to show as soon as dockview has drawn it (a closed tab that was just reopened) */
  const pendingActivate = useRef<TabId | null>(null)

  const resetToDefault = useCallback(
    (message?: string) => {
      const { projectKey: key, update: up } = latest.current
      up({ projectKey: key, update: (prev) => reconcileTabs(resetLayoutV2(prev), applicableTabs) })
      if (message) toast.message(message)
    },
    [applicableTabs],
  )

  /** dockview's current arrangement as our tree */
  const readTree = useCallback((): LayoutNode | null => {
    const api = apiRef.current
    return api ? dockviewToTree(api.toJSON()) : null
  }, [])

  const recomputeShown = useCallback(() => {
    const api = apiRef.current
    if (!api) return
    const tabs = api.groups
      .map((g) => g.activePanel?.id)
      .filter((id): id is TabId => isTabId(id))
    setShownTabs((prev) => (prev.length === tabs.length && prev.every((x, i) => x === tabs[i]) ? prev : tabs))
    if (tabs.length) lastActive.current = tabs[0]
  }, [])

  const applyDesired = useCallback(
    (reason: "ready" | "changed") => {
      const api = apiRef.current
      const tree = desiredRef.current
      if (!api) return
      try {
        if (!tree) {
          if (api.panels.length) api.clear()
          return
        }
        if (reason === "changed") {
          const current = readTree()
          if (current && sameArrangement(current, tree)) return
        }
        applyTree(api, tree)
      } catch (error) {
        console.warn("[dock] could not show the saved layout, resetting it:", error)
        try {
          const fallback = defaultTree(applicableTabs)
          if (fallback) applyTree(api, fallback)
        } catch {
          // The boundary takes it from here
        }
        if (latest.current.active) {
          latest.current.update({ projectKey: latest.current.projectKey, update: (prev) => reconcileTabs(resetLayoutV2(prev), applicableTabs) })
          toast.message(t("macDock.dock.layout.damaged"))
        }
      }
      const pending = pendingActivate.current
      if (pending && api.getPanel(pending)) {
        pendingActivate.current = null
        api.getPanel(pending)?.api.setActive()
      }
      recomputeShown()
      placeAllOverlayNodes()
    },
    [applicableTabs, readTree, recomputeShown, t],
  )

  // Saving what the owner did: debounced, only for the on-screen view and never in a narrow window
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const saveNow = useCallback(() => {
    saveTimer.current = null
    const { active: isActive, narrow: isNarrow, projectKey: key, update: up, applicableTabs: tabs } = latest.current
    if (!isActive || isNarrow) return
    // A maximized group hides the others: what dockview reports then is not the owner's arrangement
    if (apiRef.current?.hasMaximizedGroup()) return
    const tree = readTree()
    if (!tree) return
    up({
      projectKey: key,
      update: (prev) => {
        // The tabs this chat cannot show are parked with the change, so they come back to the same place
        const base = reconcileTabs(prev, tabs)
        // A fold or a pin that dockview has not drawn yet: its tabs differ from the stored ones, the stored layout wins
        const held = new Set(treeTabs(base.tree))
        const seen = treeTabs(tree)
        if (seen.length !== held.size || seen.some((t) => !held.has(t))) return prev
        return treesEqual(base.tree, tree) ? prev : withTree(base, tree)
      },
    })
  }, [readTree])

  const onLayoutChange = useCallback(() => {
    recomputeShown()
    placeAllOverlayNodes()
    if (saveTimer.current) clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(saveNow, SAVE_AFTER_MS)
  }, [recomputeShown, saveNow])
  const subs = useRef<Array<{ dispose: () => void }>>([])
  const onReady = useCallback(
    (event: DockviewReadyEvent) => {
      const api = event.api
      apiRef.current = api
      onApi?.(api)
      subs.current.push(
        api.onDidLayoutChange(onLayoutChange),
        api.onDidActivePanelChange(onLayoutChange),
        api.onDidRemovePanel(onLayoutChange),
      )
      applyDesired("ready")
      if (latest.current.active && takeDamagedFlag()) toast.message(t("macDock.dock.layout.damaged"))
    },
    [applyDesired, onLayoutChange, onApi, t],
  )
  useEffect(
    () => () => {
      for (const s of subs.current) s.dispose()
      subs.current = []
      if (saveTimer.current) clearTimeout(saveTimer.current)
      apiRef.current = null
    },
    [],
  )

  // A maximized dock gives the whole row to one group: the preview's when it is on screen, else the active one
  useEffect(() => {
    const api = apiRef.current
    if (!api) return
    try {
      if (maximized && shown && !narrow) {
        if (!api.hasMaximizedGroup() && api.groups.length > 1) {
          const preview = api.getPanel("preview")
          const group = preview && preview.group.activePanel?.id === "preview" ? preview.group : api.activeGroup
          const panel = group?.activePanel
          if (panel) api.maximizeGroup(panel)
        }
      } else if (api.hasMaximizedGroup()) api.exitMaximizedGroup()
    } catch (error) {
      console.warn("[dock] could not maximize the group:", error)
    }
    placeAllOverlayNodes()
  }, [maximized, shown, narrow, shownTabs])

  // The tree or the tabs changed from outside (another window, a chat with a working copy, a reset, a narrow window)
  const desiredKey = useMemo(() => JSON.stringify(desired), [desired])
  const firstApply = useRef(true)
  useEffect(() => {
    if (firstApply.current) {
      firstApply.current = false
      return
    }
    applyDesired("changed")
  }, [desiredKey, applyDesired])

  // The view came on screen: the layout may have changed while it was hidden
  useEffect(() => {
    if (active) applyDesired("changed")
  }, [active, applyDesired])

  // What is on screen, for «is this tab shown» (toggles, dots)
  useEffect(() => {
    if (!active) return
    const tabs = shown ? (peeking && !shownTabs.includes(peeking) ? [...shownTabs, peeking] : shownTabs) : []
    writeShown({ projectKey, tabs })
  }, [active, shown, shownTabs, peeking, projectKey, writeShown])

  // «Открыть X»: make the tab the active one of its group
  const handledNonce = useRef(activate?.nonce ?? 0)
  /** A tab asked for before it applies (an artifact card writes the chat's record in the same tick; the scope catches up a render later): kept briefly */
  const deferredActivate = useRef<{ tab: TabId; until: number } | null>(null)
  const runActivateImpl = useRef<(tab: TabId) => void>(() => {})
  runActivateImpl.current = (tab: TabId) => {
      const { applicableTabs: tabs, effective: current, narrow: isNarrow } = latest.current
      if (!tabs.includes(tab)) {
        deferredActivate.current = { tab, until: Date.now() + 3000 }
        return
      }
      deferredActivate.current = null
      if (current.closed.includes(tab)) {
        // A closed tab asked for: it comes back to its group and takes the front
        onOpenTab(tab)
        return
      }
      if (railIndexOf(current, tab) >= 0 && !isNarrow) {
        peekTrigger.current = null
        onPeekTab?.(tab)
        return
      }
      const panel = apiRef.current?.getPanel(tab)
      if (panel) panel.api.setActive()
      // Not drawn yet (it has just started to apply): shown as soon as dockview has it
      else pendingActivate.current = tab
  }
  const runActivate = useCallback((tab: TabId) => runActivateImpl.current(tab), [])
  useEffect(() => {
    if (!activate || activate.nonce === handledNonce.current) return
    handledNonce.current = activate.nonce
    if (!active || activate.projectKey !== projectKey) return
    runActivate(activate.tab)
  }, [activate, active, projectKey, runActivate])
  // The deferred tab applies now
  useEffect(() => {
    const wait = deferredActivate.current
    if (!wait || !active) return
    if (Date.now() > wait.until) {
      deferredActivate.current = null
      return
    }
    if (applicableTabs.includes(wait.tab)) runActivate(wait.tab)
  }, [applicableKey, active, applicableTabs, runActivate])

  // Close a tab, bring a closed one back
  const onCloseTab = useCallback((tab: TabId) => {
    const { projectKey: key, update: up, effective: current, applicableTabs: tabs } = latest.current
    const inTree = treeTabs(current.tree)
    // The last tab of the last group: the dock is hidden instead of leaving an empty frame
    if (inTree.length <= 1 && current.rails.length === 0) {
      latest.current.onHideDock?.()
      return
    }
    up({ projectKey: key, update: (prev) => closeTab(reconcileTabs(prev, tabs), tab, tabs) })
  }, [])
  const onOpenTab = useCallback((tab: TabId, into?: TabId) => {
    const { projectKey: key, update: up, applicableTabs: tabs } = latest.current
    pendingActivate.current = tab
    up({ projectKey: key, update: (prev) => openClosedTab(prev, tab, tabs, into) })
    // The layout may already be on screen (a tab dropped into the group it was in): show it now if it is there
    const panel = apiRef.current?.getPanel(tab)
    if (panel) {
      pendingActivate.current = null
      panel.api.setActive()
    }
  }, [])

  // Fold, pin back, peek
  const onCollapse = useCallback(
    (tab: TabId, side: RailSide) => {
      const { projectKey: key, update: up } = latest.current
      onPeekTab?.(null)
      up({ projectKey: key, update: (prev) => collapseGroup(reconcileTabs(prev, latest.current.applicableTabs), tab, side) })
    },
    [onPeekTab],
  )
  /** «Разделить»: the tab goes to a new group beside or below its own; the layout is saved by the layout event. */
  const onSplit = useCallback((tab: TabId, position: SplitPosition) => {
    const panel = apiRef.current?.getPanel(tab)
    if (!panel || panel.group.panels.length < 2 || latest.current.narrow) return
    try {
      panel.api.moveTo({ group: panel.group, position })
    } catch (error) {
      console.warn("[dock] could not split the group:", error)
    }
  }, [])
  const handledCollapse = useRef(collapseRequest?.nonce ?? 0)
  useEffect(() => {
    if (!collapseRequest || collapseRequest.nonce === handledCollapse.current) return
    handledCollapse.current = collapseRequest.nonce
    const api = apiRef.current
    if (!active || collapseRequest.projectKey !== projectKey || !api || latest.current.narrow) return
    const group = api.activeGroup ?? api.groups[0]
    const tab = collapseRequest.tab ?? (isTabId(group?.activePanel?.id) ? (group!.activePanel!.id as TabId) : undefined)
    if (tab) onCollapse(tab, railSideOf(group?.element as HTMLElement | undefined))
  }, [collapseRequest, active, projectKey, onCollapse])
  const onPin = useCallback(
    (index: number) => {
      const { projectKey: key, update: up } = latest.current
      onPeekTab?.(null)
      up({ projectKey: key, update: (prev) => expandRail(reconcileTabs(prev, latest.current.applicableTabs), index) })
    },
    [onPeekTab],
  )
  const onPeek = useCallback(
    (tab: TabId, trigger: HTMLElement) => {
      peekTrigger.current = trigger
      if (peeking === tab) {
        onPeekTab?.(null)
        return
      }
      const { projectKey: key, update: up } = latest.current
      const index = railIndexOf(latest.current.effective, tab)
      if (index >= 0) up({ projectKey: key, update: (prev) => withRailActive(prev, railIndexOf(prev, tab), tab) })
      onPeekTab?.(tab)
    },
    [onPeekTab, peeking],
  )

  // The peek goes away with the dock, a narrow window, or the tab leaving its rail
  useEffect(() => {
    if (peekTab && !peeking) onPeekTab?.(null)
  }, [peekTab, peeking, onPeekTab])

  // A click outside closes it (menus portaled out of the peek's tab do not count as outside)
  useEffect(() => {
    if (!peeking) return
    const onDown = (event: PointerEvent) => {
      const target = event.target as Element | null
      if (!target?.closest) return
      if (target.closest("[data-dock-peek], [data-dock-rail], [data-radix-popper-content-wrapper], [role=menu], [role=dialog], [data-sonner-toast]")) return
      // The peeked tab's own node is laid over the panel from a layer outside it
      if (target.closest(`[data-dock-overlay-layer="${dockPortalId(scopeId, peeking)}"]`)) return
      onPeekTab?.(null)
    }
    document.addEventListener("pointerdown", onDown, true)
    return () => document.removeEventListener("pointerdown", onDown, true)
  }, [peeking, onPeekTab, scopeId])

  // Closed: the focus goes back to the icon that opened it, unless the owner already put it somewhere else
  const wasPeeking = useRef<TabId | null>(null)
  useEffect(() => {
    const before = wasPeeking.current
    wasPeeking.current = peeking
    if (!before || peeking) return
    const frame = requestAnimationFrame(() => {
      const current = document.activeElement
      if (current && current !== document.body && current !== document.documentElement) return
      const trigger = peekTrigger.current
      if (trigger?.isConnected) trigger.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [peeking])

  // Reset with a way back, and the side of the chat
  const onReset = useCallback(() => {
    const before = latest.current.effective
    const { projectKey: key, update: up } = latest.current
    up({ projectKey: key, update: (prev) => reconcileTabs(resetLayoutV2(prev), applicableTabs) })
    toast.message(t("macDock.dock.layout.resetDone"), {
      action: {
        label: t("macDock.dock.layout.undo"),
        onClick: () => up({ projectKey: key, update: (prev) => ({ ...before, rev: prev.rev + 1 }) }),
      },
    })
  }, [applicableTabs, t])
  const onChatSide = useCallback(
    (side: ChatSide) => update({ projectKey, update: (prev) => withChatSide(prev, side) }),
    [update, projectKey],
  )

  // Overlay nodes follow their slots while a sash or a tab is dragged, and hide so dockview's drop targets show
  const [dragging, setDragging] = useState(false)
  const dragSource = useRef<Element | null>(null)
  useEffect(() => {
    if (!dragging) return
    const stop = () => setDragging(false)
    // Chromium fires pointercancel right after dragstart, so a pointer event cannot end the drag by itself ...
    const started = performance.now()
    const afterGrace = () => {
      if (performance.now() - started > DRAG_SHIELD_GRACE_MS) stop()
    }
    const ends = ["dragend", "drop"] as const
    // ... but a native drag sends no pointer, mouse, wheel or key events at all while it runs, so the first one after the
    // grace means it is over (a drop re-renders the tab: its dragend then goes to a node that left the page)
    const resumes = ["pointermove", "pointerdown", "mousemove", "mousedown", "keydown", "wheel"] as const
    for (const e of ends) window.addEventListener(e, stop, true)
    for (const e of resumes) window.addEventListener(e, afterGrace, true)
    let frame = requestAnimationFrame(function watch() {
      const source = dragSource.current
      if (source && !source.isConnected) return stop()
      frame = requestAnimationFrame(watch)
    })
    const safety = setTimeout(stop, DRAG_SHIELD_MAX_MS)
    return () => {
      for (const e of ends) window.removeEventListener(e, stop, true)
      for (const e of resumes) window.removeEventListener(e, afterGrace, true)
      cancelAnimationFrame(frame)
      clearTimeout(safety)
    }
  }, [dragging])
  useEffect(() => {
    if (!overlayHost) return
    overlayHost.toggleAttribute("data-dock-dragging", dragging)
    return () => overlayHost.removeAttribute("data-dock-dragging")
  }, [overlayHost, dragging])
  useOverlayOcclusion(overlayHost)
  const pointerLoop = useRef<number | null>(null)
  const onPointerDownCapture = useCallback((event: React.PointerEvent) => {
    // Portaled tab bodies bubble through this root in the React tree: only a sash press follows the slots
    if (!isInside(event.nativeEvent.target, ".dv-sash")) return
    if (pointerLoop.current !== null) return
    const started = performance.now()
    const tick = () => {
      placeAllOverlayNodes()
      if (performance.now() - started > POINTER_LOOP_MAX_MS) return stop()
      pointerLoop.current = requestAnimationFrame(tick)
    }
    function stop() {
      if (pointerLoop.current !== null) cancelAnimationFrame(pointerLoop.current)
      pointerLoop.current = null
      placeAllOverlayNodes()
      window.removeEventListener("pointerup", stop, true)
      window.removeEventListener("pointercancel", stop, true)
      document.removeEventListener("visibilitychange", stop)
    }
    pointerLoop.current = requestAnimationFrame(tick)
    window.addEventListener("pointerup", stop, true)
    window.addEventListener("pointercancel", stop, true)
    document.addEventListener("visibilitychange", stop)
  }, [])
  useEffect(
    () => () => {
      if (pointerLoop.current !== null) cancelAnimationFrame(pointerLoop.current)
    },
    [],
  )

  // Stable nodes are forgotten with the chat
  const tabIds = applicableTabs
  useEffect(
    () => () => {
      for (const tab of tabIds) releaseDockPortalNode(dockPortalId(scopeId, tab))
    },
    // tabIds change with the chat's working copy; the nodes of a tab that stops applying are dropped below
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [scopeId],
  )

  const canFold = !narrow && treeGroups(effective.tree).length > 1 && effective.rails.length < MAX_RAILS
  const closedList = useMemo(() => closedTabsOf(effective, applicableTabs), [effective, applicableTabs])
  const context = useMemo<EngineContextValue>(
    () => ({
      scopeId,
      shown,
      items,
      tabActions,
      frameActions,
      frameTrailing,
      chatSide: effective.chatSide,
      onChatSide,
      onReset,
      onCollapse,
      canFold,
      closedTabs: closedList,
      onOpenTab,
      onCloseTab,
      onSplit,
      canSplit: !narrow,
    }),
    [scopeId, shown, items, tabActions, frameActions, frameTrailing, effective.chatSide, onChatSide, onReset, onCollapse, canFold, closedList, onOpenTab, onCloseTab, onSplit, narrow],
  )
  const rowWidth = useHostWidth(peekHost)
  const peekItem = peeking ? items[peeking] : undefined

  const components = COMPONENTS
  const visibleSet = useMemo(() => new Set(shownTabs), [shownTabs])

  return (
    <EngineContext.Provider value={context}>
      <div
        ref={rootRef}
        data-dock-engine=""
        data-dock-dragging={dragging || undefined}
        onDragStartCapture={(event) => {
          if (isInside(event.nativeEvent.target, ".dv-tab, .dv-tabs-and-actions-container")) {
            dragSource.current = event.nativeEvent.target as Element
            setDragging(true)
          }
        }}
        onPointerDownCapture={onPointerDownCapture}
        className={cn("gora-dock relative flex h-full min-h-0 w-full min-w-0 overflow-hidden", className)}
      >
        <DockRail side="left" groups={railSides.left} peekTab={peeking} onPeek={onPeek} onPin={onPin} />
        <div data-dock-view="" className="relative h-full min-h-0 min-w-0 flex-1 overflow-hidden">
          <EngineBoundary onError={() => resetToDefault(t("macDock.dock.layout.damaged"))}>
            <DockviewReact
              className="gora-dock-view h-full w-full"
              theme={GORA_DOCK_THEME}
              components={components}
              defaultTabComponent={DockEngineTab}
              disableTabsOverflowList
              leftHeaderActionsComponent={DockAddTab}
              rightHeaderActionsComponent={DockGroupActions}
              onReady={onReady}
              disableFloatingGroups
              hideBorders
              singleTabMode="default"
            />
          </EngineBoundary>
        </div>
        <DockRail side="right" groups={railSides.right} peekTab={peeking} onPeek={onPeek} onPin={onPin} />

        {overlayHost !== null &&
          applicableTabs.map((tab) => (
            <TabHost
              key={tab}
              tab={tab}
              scopeId={scopeId}
              visible={shown && (visibleSet.has(tab) || peeking === tab)}
              keepMounted={alwaysMounted.includes(tab)}
              renderTab={renderTab}
              layerHost={overlayHost}
            />
          ))}

        {peekHost &&
          peekItem &&
          peeking &&
          createPortal(
            <DockPeek
              item={peekItem}
              portalId={dockPortalId(scopeId, peeking)}
              chatSide={effective.chatSide}
              offset={peekOffset}
              width={peekWidth(peekOffset > 0 ? peekOffset : 0, rowWidth || 1000)}
              onPin={() => onPin(railIndexOf(effective, peeking))}
              onClose={() => onPeekTab?.(null)}
            />,
            peekHost,
          )}
      </div>
    </EngineContext.Provider>
  )
}

const COMPONENTS: Record<string, FunctionComponent<IDockviewPanelProps>> = { [DOCK_PANEL_COMPONENT]: DockPanelBody }

/** A tab body in its stable node, with the layer that lays it over its slot. Mounted at the first show and kept. */
function TabHost({
  tab,
  scopeId,
  visible,
  keepMounted,
  renderTab,
  layerHost,
}: {
  tab: TabId
  scopeId: string
  visible: boolean
  keepMounted: boolean
  renderTab: (tab: TabId, visible: boolean) => ReactNode
  layerHost?: HTMLElement
}) {
  const id = dockPortalId(scopeId, tab)
  const ever = useEverTrue(visible)
  const layer = <DockOverlayLayer id={id} rightDock />
  return (
    <>
      {(ever || keepMounted) && <DockPortalSource id={id}>{renderTab(tab, visible)}</DockPortalSource>}
      {layerHost ? createPortal(layer, layerHost) : layer}
    </>
  )
}

/** The width of an element, followed (the row the peek is drawn in). 0 until it is measured. */
function useHostWidth(host: HTMLElement | null): number {
  const [width, setWidth] = useState(0)
  useLayoutEffect(() => {
    if (!host) return
    const read = () => setWidth(Math.round(host.getBoundingClientRect().width))
    read()
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(read)
    observer.observe(host)
    return () => observer.disconnect()
  }, [host])
  return width
}
