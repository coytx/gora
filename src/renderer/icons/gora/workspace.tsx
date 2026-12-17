import { createGoraIcon } from './create-icon'
import { Console } from './extras'

// Original Gora workspace glyphs: soft corners, open counters, and short strokes.
const sheet = <path d="M14 3.5H7A2.5 2.5 0 0 0 4.5 6v12A2.5 2.5 0 0 0 7 20.5h10a2.5 2.5 0 0 0 2.5-2.5V9L14 3.5Zm0 0V7a2 2 0 0 0 2 2h3.5" />
const folder = <path d="M3.5 8V6.5a2 2 0 0 1 2-2H9l2.5 3H18a2.5 2.5 0 0 1 2.5 2.5v7.5A2.5 2.5 0 0 1 18 20H6a2.5 2.5 0 0 1-2.5-2.5V8Z" />
const panel = <rect x="3.5" y="4.5" width="17" height="15" rx="3" />
const dot = (cx: number, cy: number) => <circle cx={cx} cy={cy} r="1" fill="currentColor" stroke="none" />

export const AlignJustify = createGoraIcon('AlignJustify', <path d="M4.5 5.5h15m-15 4.3h15m-15 4.4h15m-15 4.3h15" />)
export const FileText = createGoraIcon('FileText', <>{sheet}<path d="M8.5 12.5h7m-7 4h5" /></>)
export const Folder = createGoraIcon('Folder', folder)
export const FolderOpen = createGoraIcon('FolderOpen', <><path d="M4 10V6.5a2 2 0 0 1 2-2h3l2.5 3H18a2 2 0 0 1 2 2" /><path d="M6 20h11a2.5 2.5 0 0 0 2.4-1.8l1.7-6.2H7l-2 6.4A1.3 1.3 0 0 0 6 20Zm-1-1.6L3.5 11" /></>)
export const List = createGoraIcon('List', <>{dot(4.5,6)}{dot(4.5,12)}{dot(4.5,18)}<path d="M9 6h10.5M9 12h10.5M9 18h7" /></>)
export const ListTodo = createGoraIcon('ListTodo', <><rect x="3.5" y="4" width="4" height="4" rx="1.3" /><rect x="3.5" y="15.5" width="4" height="4" rx="1.3" /><path d="m3.5 11.5 1.4 1.4 2.6-2.8M11 6h9m-9 6h7m-7 5.5h9" /></>)
export const Terminal = createGoraIcon('Terminal', <><path d="m5 6 5.5 6L5 18m8-1h6" /><path d="M4 21h16" opacity=".45" /></>)
/** Same glyph as Console: one terminal-in-a-window function, one drawing. */
export const TerminalSquare = Console
export const GitPullRequest = createGoraIcon('GitPullRequest', <><circle cx="6" cy="5.5" r="2" /><circle cx="6" cy="18.5" r="2" /><circle cx="18" cy="18.5" r="2" /><path d="M6 7.5v9m12 0v-6A5 5 0 0 0 13 5.5h-1m2.5-2L12 5.5 14.5 8" /></>)
export const PanelLeft = createGoraIcon('PanelLeft', <>{panel}<path d="M9 4.5v15M6 8h.1m-.1 3h.1" /></>)
export const PanelRight = createGoraIcon('PanelRight', <>{panel}<path d="M15 4.5v15m3-11.5h.1m-.1 3h.1" /></>)
export const Columns3 = createGoraIcon('Columns3', <>{panel}<path d="M9 4.5v15m6-15v15" /></>)
export const Columns2 = createGoraIcon('Columns2', <>{panel}<path d="M12 4.5v15" /></>)
export const Rows2 = createGoraIcon('Rows2', <>{panel}<path d="M3.5 12h17" /></>)
export const GitBranch = createGoraIcon('GitBranch', <><circle cx="6.5" cy="5" r="2" /><circle cx="6.5" cy="19" r="2" /><circle cx="18" cy="6.5" r="2" /><path d="M6.5 7v10m0-3.5h5a6.5 6.5 0 0 0 6.5-5" /></>)
export const FileCode2 = createGoraIcon('FileCode2', <>{sheet}<path d="m9.5 12.5-2 2.5 2 2.5m5-5 2 2.5-2 2.5" /></>)
export const FileCode = FileCode2
export const Bold = createGoraIcon('Bold', <path d="M7 4.5h6a4 4 0 0 1 0 8H7m0-8v15h7a3.5 3.5 0 0 0 0-7" />)
export const Italic = createGoraIcon('Italic', <path d="M10 4.5h8m-12 15h8m.5-15-5 15" />)
export const ListChecks = createGoraIcon('ListChecks', <><path d="m3.5 6 1.8 1.8L8 4.5m-4.5 9 1.8 1.8L8 12m4-6h8m-8 7.5h8M12 20h5" />{dot(5.5,20)}</>)
export const Quote = createGoraIcon('Quote', <><path d="M9.5 5.5h-3A2.5 2.5 0 0 0 4 8v4h5.5v2a5 5 0 0 1-4 5m14-13.5h-3A2.5 2.5 0 0 0 14 8v4h5.5v2a5 5 0 0 1-4 5" /></>)
export const FileJson = createGoraIcon('FileJson', <>{sheet}<path d="M10 12c-2 0-1 2.5-2.5 3C9 15.5 8 18 10 18m4-6c2 0 1 2.5 2.5 3C15 15.5 16 18 14 18" /></>)
export const ListTree = createGoraIcon('ListTree', <><path d="M5 4.5V17a2 2 0 0 0 2 2h3M5 10.5h5m4-6h6m-6 6h6m-6 8.5h6" /><circle cx="5" cy="4.5" r="1.5" /></>)
export const GitCommit = createGoraIcon('GitCommit', <><circle cx="12" cy="12" r="4" /><path d="M3 12h5m8 0h5" /></>)
export const Code = createGoraIcon('Code', <path d="m7 6-4 6 4 6m10-12 4 6-4 6m-4-14-2 16" />)
export const CheckSquare = createGoraIcon('CheckSquare', <><rect x="4" y="4" width="16" height="16" rx="4" /><path d="m8 12 3 3 5-6" /></>)
export const CheckSquare2 = CheckSquare
export const Heading2 = createGoraIcon('Heading2', <><path d="M4 5v14M12 5v14M4 12h8m4-2c0-3 5-3 5 0 0 2-5 4-5 7h5" /></>)
export const Heading1 = createGoraIcon('Heading1', <path d="M4 5v14M12 5v14M4 12h8m4-2 3-2v11m-2.5 0h5" />)
export const Heading3 = createGoraIcon('Heading3', <path d="M4 5v14M12 5v14M4 12h8m4-4h4l-3 4c5-1 5 7-1 6" />)
export const ListOrdered = createGoraIcon('ListOrdered', <path d="m3.5 5 2-1v5m-2 4c0-2 3.5-2 3.5 0 0 1.5-3.5 3-3.5 5H7M11 6h9m-9 6h9m-9 6h9" />)
export const FolderSearch = createGoraIcon('FolderSearch', <>{folder}<circle cx="12" cy="13" r="2.5" /><path d="m14 15 2.5 2.5" /></>)
export const FolderDown = createGoraIcon('FolderDown', <>{folder}<path d="M12 10.5v6m-3-2.5 3 3 3-3" /></>)
export const Archive = createGoraIcon('Archive', <><rect x="3.5" y="4" width="17" height="5" rx="1.8" /><path d="M5 9v9a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9m-9 4h4" /></>)
export const ListFilter = createGoraIcon('ListFilter', <path d="M4 6h16M7 12h10m-7 6h4" />)
export const GitMerge = createGoraIcon('GitMerge', <><circle cx="6" cy="5" r="2" /><circle cx="6" cy="19" r="2" /><circle cx="18" cy="5" r="2" /><path d="M6 7v10m12-10v2a4 4 0 0 1-4 4h-4a4 4 0 0 0-4 4" /></>)
export const FileDiff = createGoraIcon('FileDiff', <>{sheet}<path d="M8.5 12h7m-3.5-2v4m-3.5 3h7" /></>)
export const FolderPlus = createGoraIcon('FolderPlus', <>{folder}<path d="M12 10.5v7m-3.5-3.5h7" /></>)
export const Type = createGoraIcon('Type', <path d="M4 8V5h16v3m-8-3v14m-3 0h6" />)
export const FolderInput = createGoraIcon('FolderInput', <><path d="M3.5 9V6.5a2 2 0 0 1 2-2H9l2.5 3H18a2.5 2.5 0 0 1 2.5 2.5v7.5A2.5 2.5 0 0 1 18 20H6a2.5 2.5 0 0 1-2.5-2.5" /><path d="M3 13h11m-3-3 3 3-3 3" /></>)
export const FileWarning = createGoraIcon('FileWarning', <>{sheet}<path d="M12 11.5v3" />{dot(12,17.5)}</>)
export const WrapText = createGoraIcon('WrapText', <><path d="M4 5.5h16M4 10.5h12a4 4 0 0 1 0 8h-5m2.5-2.5L11 18.5l2.5 2.5M4 16h3" /></>)
export const FileIcon = createGoraIcon('FileIcon', sheet)
export const FileVideo = createGoraIcon('FileVideo', <>{sheet}<path d="m10 12 5 3-5 3v-6Z" /></>)
export const FileAudio = createGoraIcon('FileAudio', <>{sheet}<path d="M10.5 17.5v-5l4-1v5" /><circle cx="9.5" cy="17.5" r="1" /><circle cx="13.5" cy="16.5" r="1" /></>)
export const FileImage = createGoraIcon('FileImage', <>{sheet}<path d="m7.5 18 3-3.5 2 2.2 1.5-1.7 2.5 3" /><circle cx="9.5" cy="11.5" r="1" /></>)
export const ImageOff = createGoraIcon('ImageOff', <><path d="M8 4h9a3 3 0 0 1 3 3v9M4 8v9a3 3 0 0 0 3 3h9m-12-4 4-4 8 8M3 3l18 18" /><circle cx="15.5" cy="8.5" r="1.5" /></>)
export const Strikethrough = createGoraIcon('Strikethrough', <path d="M17 6c-1-1.5-3-2-5-2-6 0-6 6-1.5 7.5M4 12h16m-7 1c6 2 3 7-1.5 7-2 0-4-.5-5-2" />)
export const Files = createGoraIcon('Files', <><path d="M7 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h8" /><path d="M16 3h-5a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V8l-5-5Zm0 0v3a2 2 0 0 0 2 2h3" /></>)
export const ClipboardPaste = createGoraIcon('ClipboardPaste', <><rect x="7.5" y="3" width="7" height="4" rx="1.5" /><path d="M7.5 5H6a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h4M14.5 5H16a2 2 0 0 1 2 2v2" /><rect x="12" y="12" width="8.5" height="9" rx="2" /><path d="M15 15.5h2.5M15 18h2.5" /></>)
export const Group = createGoraIcon('Group', <><rect x="7.5" y="7.5" width="9" height="9" rx="2.5" /><path d="M8 3.5H5.5a2 2 0 0 0-2 2V8m12.5-4.5h2.5a2 2 0 0 1 2 2V8M3.5 16v2.5a2 2 0 0 0 2 2H8m8 0h2.5a2 2 0 0 0 2-2V16" /></>)
export const Ungroup = createGoraIcon('Ungroup', <><rect x="3.5" y="3.5" width="7" height="7" rx="2" /><rect x="13.5" y="13.5" width="7" height="7" rx="2" /><path d="M14 4h6v6m-6 0 6-6M4 14v6h6m-6 0 6-6" /></>)
export const Save = createGoraIcon('Save', <><path d="M6 3.5h10l4.5 4.5V18a2.5 2.5 0 0 1-2.5 2.5H6A2.5 2.5 0 0 1 3.5 18V6A2.5 2.5 0 0 1 6 3.5Z" /><path d="M8 3.5V9h7V3.5M8 20.5V14h8v6.5" /></>)
export const GitFork = createGoraIcon('GitFork', <><circle cx="5.5" cy="5" r="2" /><circle cx="18.5" cy="5" r="2" /><circle cx="12" cy="19" r="2" /><path d="M5.5 7v2A3.5 3.5 0 0 0 9 12.5h6A3.5 3.5 0 0 0 18.5 9V7M12 12.5V17" /></>)
export const Minus = createGoraIcon('Minus', <path d="M5 12h14" />)
export const Keyboard = createGoraIcon('Keyboard', <><rect x="3" y="5" width="18" height="14" rx="3" />{[6.5,10,13.5,17].map(x => <path key={x} d={`M${x} 9h.1m-.1 3h.1`} />)}<path d="M8 15.5h8" /></>)

export const PanelRightOpen = createGoraIcon('PanelRightOpen', <>{panel}<path d="M15 4.5v15M7 12h5m-2-2 2 2-2 2" /></>)
export const PanelRightClose = createGoraIcon('PanelRightClose', <>{panel}<path d="M15 4.5v15M7 12h5m-3-2-2 2 2 2" /></>)
export const PanelLeftOpen = createGoraIcon('PanelLeftOpen', <>{panel}<path d="M9 4.5v15m3-7.5h5m-3-2-2 2 2 2" /></>)
export const PanelBottom = createGoraIcon('PanelBottom', <>{panel}<path d="M3.5 14h17m-12 3h7" /></>)
export const PanelCenter = createGoraIcon('PanelCenter', <>{panel}<path d="M8 4.5v15m8-15v15m-4-10v5" /></>)
export const FullPage = createGoraIcon('FullPage', <><rect x="6" y="3.5" width="12" height="17" rx="2.5" /><path d="M9.5 8h5m-5 4h5m-5 4h3" /></>)
export const LineNumbers = createGoraIcon('LineNumbers', <path d="m3 4 1.5-.5V8M3 12c0-2 3-2 3 0 0 1-3 2-3 3.5h3M3 17.5h3l-1.5 1.3C7 18.5 7 21 3 20.5M10 6h10m-10 6h10m-10 7h10" />)
export const GitFetch = createGoraIcon('GitFetch', <><circle cx="6" cy="5" r="2" /><circle cx="6" cy="19" r="2" /><path d="M6 7v10m0-5h5M18 4v10m-3-3 3 3 3-3" /></>)
export const GitForcePush = createGoraIcon('GitForcePush', <><circle cx="6" cy="19" r="2" /><path d="M6 17v-3a4 4 0 0 1 4-4h4a4 4 0 0 0 4-4V3m-3 3 3-3 3 3m-6 5 3-3 3 3M3 4h6M3 7h6" /></>)
export const Review = createGoraIcon('Review', <><path d="M12 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-6M8 8h3m-3 4h2m-2 4h6" /><path d="m14 6 2 2 4-5" /></>)
export const FileWrite = createGoraIcon('FileWrite', <><path d="M12 3.5H7A2.5 2.5 0 0 0 4.5 6v12A2.5 2.5 0 0 0 7 20.5h10a2.5 2.5 0 0 0 2.5-2.5v-6" /><path d="m11 11 6-6a2.1 2.1 0 0 1 3 3l-6 6-4 1 1-4Zm4.5-4.5 3 3M8.5 17.5h5" /></>)
export const Clipboard = createGoraIcon('Clipboard', <><rect x="8" y="3" width="8" height="4" rx="1.5" /><path d="M8 5H6a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2" /></>)

export const Table = createGoraIcon('Table', <><rect x="3.5" y="4.5" width="17" height="15" rx="3" /><path d="M3.5 9.5h17M3.5 14.5h17M10 9.5v10" /></>)

// «Доска задач»: a task card in front of the one queued behind it, with a progress arc on the front card.
export const TaskBoard = createGoraIcon('TaskBoard', <><path d="M7.5 3.5h10a3 3 0 0 1 3 3v10" /><rect x="3.5" y="7.5" width="13" height="13" rx="3" /><path d="M10 10.75a3.25 3.25 0 1 1-3.25 3.25" /></>)

// «Фоновые задачи»: work that takes its time by itself. An hourglass in a rounded square.
// The running variant turns the hourglass slowly (not with reduced motion); the square stays still.
const taskFrame = <rect x="3.5" y="3.5" width="17" height="17" rx="4.5" />
const hourglass = <path d="M8.75 7.5h6.5L8.75 16.5h6.5L8.75 7.5Z" />
export const BackgroundTasks = createGoraIcon('BackgroundTasks', <>{taskFrame}{hourglass}</>)
export const BackgroundTasksRunning = createGoraIcon(
  'BackgroundTasksRunning',
  <>
    {taskFrame}
    <g
      data-running-arc=""
      className="motion-safe:animate-spin"
      style={{ transformBox: "view-box", transformOrigin: "12px 12px", animationDuration: "3.2s" }}
    >
      {hourglass}
    </g>
  </>,
)

// Sub-agents of the main agent: the main agent (a ring) and the two helpers it sent off on curved legs. Drawn a little
// low so a two-digit count badge does not cover the ring. The running variant fills the helpers solid (no pulse).
const subagentMain = <><circle cx="12" cy="8.2" r="2.9" /><path d="M10 10.6C7.2 12 5.5 14 5.5 16.6M14 10.6C16.8 12 18.5 14 18.5 16.6" /></>
export const Subagents = createGoraIcon('Subagents', <>{subagentMain}<circle cx="5.5" cy="19" r="2.1" /><circle cx="18.5" cy="19" r="2.1" /></>)
export const SubagentsRunning = createGoraIcon(
  'SubagentsRunning',
  <>
    {subagentMain}
    <g data-running-helpers="">
      <circle cx="5.5" cy="19" r="2.1" fill="currentColor" />
      <circle cx="18.5" cy="19" r="2.1" fill="currentColor" />
    </g>
  </>,
)
