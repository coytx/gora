import { createGoraIcon } from "./create-icon"

// Drawn on Gora's 24px optical grid; shared directional shapes keep each family consistent.
const downChevron = <path d="m7.3 9.7 3.8 3.8q.9.9 1.8 0l3.8-3.8" />
const leftArrow = <><path d="M19.5 12H4.7" /><path d="m10 6.2-5 5q-.8.8 0 1.6l5 5" /></>
const diagonalArrow = <><path d="m5.5 18.5 13-13" /><path d="M9.5 5.5h7.8q1.2 0 1.2 1.2v7.8" /></>
const refreshClockwise = <><path d="M4.7 9.2A7.6 7.6 0 0 1 17.9 6.6L19 8M19.3 14.8A7.6 7.6 0 0 1 6.1 17.4L5 16" /><path d="M19 3.8V8h-4.2M5 20.2V16h4.2" /></>
const rotateBack = <><path d="M5 8a7.8 7.8 0 1 1-.6 7" /><path d="M5 3.8V8h4.2" /></>
const undo = <><path d="m8 6-4.5 4.5L8 15" /><path d="M4 10.5h10a4.5 4.5 0 0 1 0 9h-2" /></>
const magnifier = <><circle cx="10.5" cy="10.5" r="6.5" /><path d="m15.4 15.4 4.6 4.6" /></>
const roundFrame = <circle cx="12" cy="12" r="8.5" />
const focusCorners = <path d="M8 4.5H6.5a2 2 0 0 0-2 2V8m11.5-3.5h1.5a2 2 0 0 1 2 2V8M4.5 16v1.5a2 2 0 0 0 2 2H8m8 0h1.5a2 2 0 0 0 2-2V16" />
const dot = <circle cx="12" cy="16.5" r=".75" fill="currentColor" stroke="none" />

export const X = createGoraIcon("X", <path d="m6.5 6.5 11 11m0-11-11 11" />)
export const Plus = createGoraIcon("Plus", <path d="M12 4.5v15M4.5 12h15" />)
export const Check = createGoraIcon("Check", <path d="m5 12 4.4 4.4q.6.6 1.2-.1L19 7" />)

export const ChevronDown = createGoraIcon("ChevronDown", downChevron)
export const ChevronRight = createGoraIcon("ChevronRight", <g transform="rotate(-90 12 12)">{downChevron}</g>)
export const ChevronUp = createGoraIcon("ChevronUp", <g transform="rotate(180 12 12)">{downChevron}</g>)
export const ChevronLeft = createGoraIcon("ChevronLeft", <g transform="rotate(90 12 12)">{downChevron}</g>)
export const ChevronsUpDown = createGoraIcon("ChevronsUpDown", <><path d="m8 8.5 3.2-3.2q.8-.8 1.6 0L16 8.5" /><path d="m8 15.5 3.2 3.2q.8.8 1.6 0l3.2-3.2" /></>)
export const ChevronsDownUp = createGoraIcon("ChevronsDownUp", <><path d="m8 5.5 3.2 3.2q.8.8 1.6 0L16 5.5" /><path d="m8 18.5 3.2-3.2q.8-.8 1.6 0l3.2 3.2" /></>)
export const ChevronsDown = createGoraIcon("ChevronsDown", <><path d="m7.5 5.8 3.6 3.6q.9.9 1.8 0l3.6-3.6" /><path d="m7.5 13.2 3.6 3.6q.9.9 1.8 0l3.6-3.6" /></>)

export const ArrowLeft = createGoraIcon("ArrowLeft", leftArrow)
export const ArrowRight = createGoraIcon("ArrowRight", <g transform="rotate(180 12 12)">{leftArrow}</g>)
export const ArrowUp = createGoraIcon("ArrowUp", <g transform="rotate(90 12 12)">{leftArrow}</g>)
export const ArrowDown = createGoraIcon("ArrowDown", <g transform="rotate(-90 12 12)">{leftArrow}</g>)
export const ArrowUpRight = createGoraIcon("ArrowUpRight", diagonalArrow)
export const ArrowLeftRight = createGoraIcon("ArrowLeftRight", <><path d="M4.5 8.5h15m-4-4 4 4-4 4" /><path d="M19.5 15.5h-15m4-4-4 4 4 4" /></>)
export const ArrowDownRight = createGoraIcon("ArrowDownRight", <g transform="rotate(90 12 12)">{diagonalArrow}</g>)
export const CornerDownLeft = createGoraIcon("CornerDownLeft", <><path d="M19.5 5.5v5.3a3.2 3.2 0 0 1-3.2 3.2H4.5" /><path d="m9 9.5-4.5 4.5L9 18.5" /></>)
/** Up to the parent: the main chat a task belongs to. */
export const CornerUpLeft = createGoraIcon("CornerUpLeft", <><path d="M19.5 18.5v-5.3a3.2 3.2 0 0 0-3.2-3.2H4.5" /><path d="m9 5.5-4.5 4.5L9 14.5" /></>)
export const MoreHorizontal = createGoraIcon("MoreHorizontal", <g fill="currentColor" stroke="none"><circle cx="5.2" cy="12" r="1.35" /><circle cx="12" cy="12" r="1.35" /><circle cx="18.8" cy="12" r="1.35" /></g>)
export const Search = createGoraIcon("Search", magnifier)

export const Copy = createGoraIcon("Copy", <><rect x="8" y="7" width="11" height="14" rx="2.8" /><path d="M15 7V5.5A2.5 2.5 0 0 0 12.5 3H6a2.5 2.5 0 0 0-2.5 2.5v9A2.5 2.5 0 0 0 6 17h2" /></>)
export const Trash2 = createGoraIcon("Trash2", <><path d="M5 7.5h14M7 7.5l.8 11a2 2 0 0 0 2 1.8h4.4a2 2 0 0 0 2-1.8l.8-11M9 7.5v-2a1.5 1.5 0 0 1 1.5-1.5h3A1.5 1.5 0 0 1 15 5.5v2" /><path d="m10 11.2.4 5.3m3.6-5.3-.4 5.3" /></>)
export const RefreshCw = createGoraIcon("RefreshCw", refreshClockwise)
export const RefreshCcw = createGoraIcon("RefreshCcw", <g transform="translate(24 0) scale(-1 1)">{refreshClockwise}</g>)
export const RotateCcw = createGoraIcon("RotateCcw", rotateBack)
export const RotateCw = createGoraIcon("RotateCw", <g transform="translate(24 0) scale(-1 1)">{rotateBack}</g>)
export const Undo2 = createGoraIcon("Undo2", undo)
export const Redo2 = createGoraIcon("Redo2", <g transform="translate(24 0) scale(-1 1)">{undo}</g>)

export const Download = createGoraIcon("Download", <><path d="M12 3.8v10.4m-4-4 4 4 4-4M4.5 14.5v3.7A2.3 2.3 0 0 0 6.8 20h10.4a2.3 2.3 0 0 0 2.3-1.8v-3.7" /></>)
export const Upload = createGoraIcon("Upload", <><path d="M12 14.2V3.8m-4 4 4-4 4 4M4.5 14.5v3.7A2.3 2.3 0 0 0 6.8 20h10.4a2.3 2.3 0 0 0 2.3-1.8v-3.7" /></>)
export const ExternalLink = createGoraIcon("ExternalLink", <><path d="M10 4.5H6.8a2.3 2.3 0 0 0-2.3 2.3v10.4a2.3 2.3 0 0 0 2.3 2.3h10.4a2.3 2.3 0 0 0 2.3-2.3V14M11 13 20 4m-6 0h6v6" /></>)
export const Link = createGoraIcon("Link", <><path d="m9.1 14.9 5.8-5.8M9.5 7.1l2.1-2.1a5 5 0 0 1 7.1 7.1l-2.1 2.1M14.5 16.9l-2.1 2.1a5 5 0 0 1-7.1-7.1l2.1-2.1" /></>)
export const Link2 = Link
export const Eye = createGoraIcon("Eye", <><path d="M3.2 12s3.1-6.2 8.8-6.2 8.8 6.2 8.8 6.2-3.1 6.2-8.8 6.2S3.2 12 3.2 12Z" /><circle cx="12" cy="12" r="2.8" /></>)
export const EyeOff = createGoraIcon("EyeOff", <><path d="M9.6 6.1c.8-.2 1.6-.3 2.4-.3 5.7 0 8.8 6.2 8.8 6.2a16.1 16.1 0 0 1-2.6 3.4M6.1 7.9A17.8 17.8 0 0 0 3.2 12s3.1 6.2 8.8 6.2c1.5 0 2.9-.4 4.1-1.1M10.1 10.1a2.7 2.7 0 0 0 3.8 3.8M4.5 4.5l15 15" /></>)

export const Play = createGoraIcon("Play", <path d="M9 5.7Q7 4.5 7 6.8v10.4q0 2.3 2 1.1l9-5.3q1.7-1 0-2L9 5.7Z" />)
export const Pause = createGoraIcon("Pause", <><rect x="6.5" y="5" width="3.5" height="14" rx="1.2" /><rect x="14" y="5" width="3.5" height="14" rx="1.2" /></>)
export const SkipForward = createGoraIcon("SkipForward", <><path d="M6.5 6.2Q5 5.2 5 7v10q0 1.8 1.5.8l7.5-5q1.2-.8 0-1.6l-7.5-5Z" /><path d="M18.5 5.5v13" /></>)
export const Square = createGoraIcon("Square", <rect x="5" y="5" width="14" height="14" rx="2.8" />)
export const Circle = createGoraIcon("Circle", roundFrame)
export const CircleDot = createGoraIcon("CircleDot", <>{roundFrame}<circle cx="12" cy="12" r="2.2" fill="currentColor" stroke="none" /></>)
export const CircleOff = createGoraIcon("CircleOff", <><path d="M9.2 4a8.5 8.5 0 0 1 11.3 8 8.4 8.4 0 0 1-1.8 5.2M6.1 5.9a8.5 8.5 0 0 0 12 12M4 4l16 16" /></>)
export const CircleStop = createGoraIcon("CircleStop", <>{roundFrame}<rect x="9" y="9" width="6" height="6" rx="1" /></>)
export const CirclePause = createGoraIcon("CirclePause", <>{roundFrame}<path d="M10 8.5v7m4-7v7" /></>)
export const CirclePlay = createGoraIcon("CirclePlay", <>{roundFrame}<path d="M10 8.3v7.4l6-3.7-6-3.7Z" /></>)
export const CheckCircle2 = createGoraIcon("CheckCircle2", <>{roundFrame}<path d="m7.8 12 2.8 2.8L16.4 9" /></>)
export const XCircle = createGoraIcon("XCircle", <>{roundFrame}<path d="m9 9 6 6m0-6-6 6" /></>)
export const AlertTriangle = createGoraIcon("AlertTriangle", <><path d="M10.3 4.7a2 2 0 0 1 3.4 0l7 12.2a2 2 0 0 1-1.7 3H5a2 2 0 0 1-1.7-3l7-12.2Z" /><path d="M12 9v4.1" />{dot}</>)
export const AlertCircle = createGoraIcon("AlertCircle", <>{roundFrame}<path d="M12 7.4v5.8" />{dot}</>)
export const Ban = createGoraIcon("Ban", <>{roundFrame}<path d="m6 6 12 12" /></>)

// The track stays quiet while the open arc rotates with the consumer's animate-spin class.
export const Loader2 = createGoraIcon("Loader2", <><circle cx="12" cy="12" r="8.2" opacity=".16" /><path d="M12 3.8a8.2 8.2 0 0 1 8.2 8.2" /></>)
export const LoaderCircle = createGoraIcon("LoaderCircle", <><circle cx="12" cy="12" r="8.2" opacity=".16" /><path d="M12 3.8a8.2 8.2 0 1 1-8.2 8.2" /></>)
export const GripVertical = createGoraIcon("GripVertical", <g fill="currentColor" stroke="none"><circle cx="9" cy="5.5" r="1.1" /><circle cx="15" cy="5.5" r="1.1" /><circle cx="9" cy="12" r="1.1" /><circle cx="15" cy="12" r="1.1" /><circle cx="9" cy="18.5" r="1.1" /><circle cx="15" cy="18.5" r="1.1" /></g>)
export const Maximize2 = createGoraIcon("Maximize2", <><path d="M14.5 4.5h5v5m0-5L14 10M9.5 19.5h-5v-5m0 5L10 14" /></>)
export const Minimize2 = createGoraIcon("Minimize2", <><path d="M19.5 4.5 14 10m0-5v5h5M4.5 19.5 10 14m-5 0h5v5" /></>)
export const ZoomIn = createGoraIcon("ZoomIn", <>{magnifier}<path d="M10.5 7.5v6m-3-3h6" /></>)
export const ZoomOut = createGoraIcon("ZoomOut", <>{magnifier}<path d="M7.5 10.5h6" /></>)
export const Focus = createGoraIcon("Focus", <>{focusCorners}<circle cx="12" cy="12" r="3" /></>)
export const Scan = createGoraIcon("Scan", <>{focusCorners}<path d="M4.5 12h15" /></>)
export const MousePointer2 = createGoraIcon("MousePointer2", <path d="m5.1 4.4 3.1 15.3q.2 1 1 .2l4.1-4.4 5.9-1.6q1.1-.3.2-1L6.1 3.8q-1.3-.9-1 .6Z" />)
export const LogOut = createGoraIcon("LogOut", <><path d="M10 4.5H6.5a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2H10M9.5 12h11m-4-4 4 4-4 4" /></>)
export const Pin = createGoraIcon("Pin", <g transform="rotate(35 12 12)"><path d="M8 4.5h8m-7 0v5.7l-3 4.3h12l-3-4.3V4.5M12 14.5v6" /></g>)
export const Star = createGoraIcon("Star", <path d="m12 3.7 2.5 5.1 5.6.8-4.1 4 .9 5.6-4.9-2.6-4.9 2.6.9-5.6-4.1-4 5.6-.8L12 3.7Z" />)
export const History = createGoraIcon("History", <>{rotateBack}<path d="M12 7.5V12l3.3 2" /></>)
export const Clock = createGoraIcon("Clock", <>{roundFrame}<path d="M12 6.8V12l3.7 2.2" /></>)
export const Clock3 = Clock
export const AtSign = createGoraIcon("AtSign", <><circle cx="11.2" cy="12" r="3.3" /><path d="M14.5 8.7v6c0 2.8 5.8 2.4 5.8-3.3a8.2 8.2 0 1 0-3.8 7.4" /></>)
export const Paperclip = createGoraIcon("Paperclip", <path d="m8.6 14.8 6-6a2.1 2.1 0 0 1 3 3l-7.1 7.1a4.1 4.1 0 0 1-5.8-5.8l8-8a5.4 5.4 0 0 1 7.6 7.6l-7.6 7.6" />)
export const Volume2 = createGoraIcon("Volume2", <><path d="M4 9h3.7l4.8-4v14l-4.8-4H4V9Z" /><path d="M16 8.4a5.2 5.2 0 0 1 0 7.2m2.8-10a9.2 9.2 0 0 1 0 12.8" /></>)
