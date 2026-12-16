/**
 * Shared styles for overlay components (Popover, Dropdown, Select, ContextMenu, Command)
 *
 * Design specs:
 * - Container: rounded-lg (12px), hairline border, shadow-float, text-body, max-height viewport-aware
 * - Items: rounded-md (8px), gap-2, padding py-1 px-2, margin 4px horizontal
 */

// =============================================================================
// Container Styles (Popover, Dropdown, Select, ContextMenu content)
// =============================================================================

/** Base container styles for all overlay content */
export const overlayContentBase =
  "gora-glass-pop z-50 overflow-auto rounded-lg border border-[hsl(var(--popover-border))] bg-popover text-body text-popover-foreground shadow-float"

/** Max height to stay within viewport */
export const overlayMaxHeight = "max-h-[calc(100vh-32px)]"

/** Animation classes for overlay open/close */
export const overlayAnimation =
  "data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0"

/** Slide-in animation based on side */
export const overlaySlideIn =
  "data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2"

/** Combined container styles */
export const overlayContent = `${overlayContentBase} ${overlayMaxHeight} ${overlayAnimation} ${overlaySlideIn}`

// =============================================================================
// Item Styles (DropdownMenuItem, SelectItem, CommandItem, ContextMenuItem)
// =============================================================================

/** Base item layout - margin creates spacing from container edges */
export const overlayItemBase =
  "flex items-center gap-2 min-h-[32px] py-1 px-2 mx-1 rounded-md text-body cursor-default select-none outline-none"

/** Item hover state */
export const overlayItemHover = "hover:bg-popover-foreground/10"

/** Item focus state (keyboard navigation) */
export const overlayItemFocus =
  "focus:bg-popover-foreground/10"

/** Radix data-highlighted state (used by DropdownMenu, Select, ContextMenu) */
export const overlayItemHighlighted =
  "data-[highlighted]:bg-popover-foreground/10"

/** Item disabled state */
export const overlayItemDisabled =
  "data-[disabled]:pointer-events-none data-[disabled]:opacity-50"

/** Item transition */
export const overlayItemTransition = "transition-colors"

/** Combined item styles */
export const overlayItem = `${overlayItemBase} ${overlayItemHover} ${overlayItemFocus} ${overlayItemHighlighted} ${overlayItemDisabled} ${overlayItemTransition}`

/** Item with icon styles (includes svg handling) */
export const overlayItemWithIcon = `${overlayItem} [&_svg]:pointer-events-none [&_svg]:shrink-0`

// =============================================================================
// Sub-trigger Styles (for nested menus)
// =============================================================================

/** Sub-trigger open state */
export const overlaySubTriggerOpen =
  "data-[state=open]:bg-popover-foreground/10"

/** Combined sub-trigger styles */
export const overlaySubTrigger = `${overlayItemWithIcon} ${overlaySubTriggerOpen}`

// =============================================================================
// Checkbox/Radio Item Styles
// =============================================================================

/** Checkbox/Radio item base (with left padding for indicator) */
export const overlayCheckableItem =
  "relative flex items-center gap-2 min-h-[32px] py-1 pl-7 pr-2 mx-1 rounded-md text-body cursor-default select-none outline-none transition-colors hover:bg-popover-foreground/10 focus:bg-popover-foreground/10 data-[highlighted]:bg-popover-foreground/10 data-[disabled]:pointer-events-none data-[disabled]:opacity-50"

/** Indicator container (positioned left) */
export const overlayItemIndicator =
  "absolute left-2 flex h-4 w-4 items-center justify-center"

// =============================================================================
// Supporting Elements
// =============================================================================

/** Separator styles - full width with vertical margin */
export const overlaySeparator = "my-1 h-px bg-popover-foreground/10 mx-1"

/** Label styles */
export const overlayLabel = "px-2 py-1 mx-1 text-meta font-medium text-muted-foreground"

/** Shortcut styles */
export const overlayShortcut = "ml-auto text-meta text-muted-foreground"

/** Chevron icon for sub-menus */
export const overlayChevron = "ml-auto h-4 w-4 text-muted-foreground"
