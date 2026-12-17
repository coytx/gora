/**
 * Writes `src/shared/design-canvas/canvas-icons.ts` from the desktop's Gora icons (`src/renderer/icons/gora`): every canvas name is
 * one real icon, rendered to static markup, so the editor, the server PNG and the app draw the same glyph. A few names the app has no
 * icon for (bell, menu, wifi ...) are drawn here by hand on the same 24 grid.
 *   node_modules/.bin/tsx scripts/gen-canvas-icons.tsx
 * `canvas-icons.test.tsx` fails when the file drifts from the icons.
 */
import { writeFileSync } from "node:fs"
import * as React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import * as Gora from "../src/renderer/icons/gora"

/** canvas name -> Gora export. Order = the order of the catalog (groups of the `get` listing). */
export const ICON_SOURCES: Record<string, string> = {
  // navigation
  "home": "Home", "search": "Search", "plus": "Plus", "minus": "Minus", "check": "Check", "x": "X",
  "arrow-left": "ArrowLeft", "arrow-right": "ArrowRight", "arrow-up": "ArrowUp", "arrow-down": "ArrowDown", "arrow-up-right": "ArrowUpRight", "arrow-left-right": "ArrowLeftRight",
  "chevron-right": "ChevronRight", "chevron-left": "ChevronLeft", "chevron-down": "ChevronDown", "chevron-up": "ChevronUp", "chevrons-up-down": "ChevronsUpDown",
  "more": "MoreHorizontal", "external-link": "ExternalLink", "link": "Link", "log-out": "LogOut", "grid": "LayoutGrid", "dashboard": "LayoutDashboard", "panel-left": "PanelLeft", "panel-right": "PanelRight",
  // people and communication
  "user": "UserRound", "user-circle": "CircleUserRound", "user-plus": "UserPlus", "users": "Users", "mail": "Mail", "phone": "Phone", "message": "MessageCircle", "message-square": "MessageSquare", "message-plus": "MessageSquarePlus", "messages": "MessagesSquare",
  "send": "Send", "at-sign": "AtSign", "mic": "Microphone", "volume": "Volume2", "video": "Video", "globe": "Globe", "share": "Share2",
  // agents and AI
  "bot": "Bot", "agent": "AgentCard", "brain": "Brain", "sparkles": "Sparkles", "zap": "Zap", "workflow": "Workflow", "cpu": "Cpu", "target": "Target", "lightbulb": "Lightbulb", "rocket": "Rocket", "subagents": "Subagents",
  // files and data
  "folder": "Folder", "folder-open": "FolderOpen", "folder-plus": "FolderPlus", "file": "FileIcon", "file-text": "FileText", "file-code": "FileCode2", "files": "Files", "image": "Image", "paperclip": "Paperclip", "archive": "Archive", "inbox": "Inbox", "download": "Download", "upload": "Upload",
  "database": "Database", "server": "Server", "hard-drive": "HardDrive", "cloud": "Cloud", "table": "Table", "clipboard": "Clipboard", "clipboard-check": "ClipboardCheck", "save": "Save", "copy": "Copy", "trash": "Trash2", "book-open": "BookOpen", "notebook": "NotebookText", "sticky-note": "StickyNote",
  // lists and structure
  "list": "List", "list-todo": "ListTodo", "list-checks": "ListChecks", "filter": "ListFilter", "sliders": "SlidersHorizontal", "kanban": "KanbanSquare", "layers": "Layers3", "box": "Box", "boxes": "Boxes", "check-square": "CheckSquare", "square": "Square", "circle": "Circle",
  // status
  "check-circle": "CheckCircle2", "x-circle": "XCircle", "alert": "AlertTriangle", "alert-circle": "AlertCircle", "info": "Info", "help": "HelpCircle", "ban": "Ban", "loader": "Loader2", "wifi-off": "WifiOff", "shield": "Shield", "shield-check": "ShieldCheck", "lock": "Lock", "lock-open": "LockOpen", "key": "Key", "eye": "Eye", "eye-off": "EyeOff", "star": "Star", "bookmark": "Bookmark", "flag": "Flag", "flame": "Flame",
  // actions
  "pencil": "Pencil", "refresh": "RefreshCw", "undo": "Undo2", "redo": "Redo2", "repeat": "Repeat", "play": "Play", "pause": "Pause", "history": "History", "zoom-in": "ZoomIn", "zoom-out": "ZoomOut", "maximize": "Maximize2", "minimize": "Minimize2", "scan": "Scan", "plug": "Plug",
  // time, place, money
  "clock": "Clock", "calendar": "Calendar", "calendar-days": "CalendarDays", "pin": "MapPin", "map": "Map", "receipt": "Receipt", "wallet": "Wallet", "credit-card": "CreditCard", "trending-up": "TrendingUp", "activity": "Activity", "landmark": "Landmark",
  // devices, system, code
  "smartphone": "Smartphone", "monitor": "Monitor", "laptop": "Laptop", "camera": "Camera", "sun": "Sun", "moon": "Moon", "settings": "Settings2", "terminal": "Terminal", "code": "Code", "git-branch": "GitBranch", "git-merge": "GitMerge", "bug": "Bug", "wrench": "Wrench", "command": "Command", "keyboard": "Keyboard", "spaces": "SpacesExplorer", "network": "Network",
}

/** Names the app has no icon for: drawn by hand on the same grid (24, round caps, 1.75). */
export const HAND_DRAWN: Record<string, string> = {
  "bell": '<path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 1.5h-15L6 16.5Z"></path><path d="M10 20.5a2.2 2.2 0 0 0 4 0"></path>',
  "menu": '<path d="M4.5 7h15M4.5 12h15M4.5 17h15"></path>',
  "more-vertical": '<g fill="currentColor" stroke="none"><circle cx="12" cy="5.2" r="1.35"></circle><circle cx="12" cy="12" r="1.35"></circle><circle cx="12" cy="18.8" r="1.35"></circle></g>',
  "wifi": '<path d="M3.5 9.2a12.5 12.5 0 0 1 17 0M6.5 12.6a8.2 8.2 0 0 1 11 0M9.5 16a4 4 0 0 1 5 0"></path><circle cx="12" cy="19" r=".75" fill="currentColor" stroke="none"></circle>',
  "signal": '<path d="M5 19v-3m5 3v-6m5 3.5V19m0-14v9m5 5V8"></path>',
  "battery": '<rect x="3" y="7.5" width="16" height="9" rx="2.5"></rect><path d="M21.5 10.5v3M6.5 11v2m3-2v2"></path>',
  "logo": '<path d="M12 3.5a8.5 8.5 0 1 0 8.5 8.5"></path><path d="M12 7.5a4.5 4.5 0 1 0 4.5 4.5"></path><circle cx="12" cy="12" r="1.2" fill="currentColor" stroke="none"></circle>',
}

const inner = (name: string): string => {
  const C = (Gora as unknown as Record<string, React.ComponentType<{ size?: number }>>)[name]
  if (!C) throw new Error(`no Gora icon ${name}`)
  const m = /^<svg[^>]*>([\s\S]*)<\/svg>$/.exec(renderToStaticMarkup(React.createElement(C, { size: 24 })))
  if (!m) throw new Error(`cannot read ${name}`)
  return m[1]!
}

const esc = (s: string): string => JSON.stringify(s)
const lines: string[] = []
const sources: string[] = []
for (const [canvas, gora] of Object.entries(ICON_SOURCES)) { lines.push(`  ${esc(canvas)}: ${esc(inner(gora))},`); sources.push(`  ${esc(canvas)}: ${esc(gora)},`) }
for (const [canvas, markup] of Object.entries(HAND_DRAWN)) lines.push(`  ${esc(canvas)}: ${esc(markup)},`)

writeFileSync("src/shared/design-canvas/canvas-icons.ts", `/**
 * Icons a frame's \`icon\` element can draw: the inner markup of the Gora icons on their 24px grid (stroke 1.75, round caps), so the
 * editor and the server PNG draw the same glyph. GENERATED by scripts/gen-canvas-icons.tsx from src/renderer/icons/gora (and a few
 * hand-drawn names, listed in CANVAS_ICON_HAND_DRAWN); \`canvas-icons.test.tsx\` fails on drift. Do not edit by hand.
 */
export const CANVAS_ICONS: Record<string, string> = {
${lines.join("\n")}
}

/** The Gora icon each name stands for (checked by the renderer test); the hand-drawn names are not here. */
export const CANVAS_ICON_SOURCES: Record<string, string> = {
${sources.join("\n")}
}

export const CANVAS_ICON_HAND_DRAWN: readonly string[] = ${JSON.stringify(Object.keys(HAND_DRAWN))}

export const CANVAS_ICON_NAMES: readonly string[] = Object.keys(CANVAS_ICONS)
`)
console.log(`icons: ${lines.length}`)
