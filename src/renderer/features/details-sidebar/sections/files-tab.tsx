"use client"

import { useState, useEffect, useCallback, useRef, useMemo, memo, forwardRef, useImperativeHandle, type ComponentType, type ReactNode } from "react"
import { useAtom, useAtomValue, useSetAtom } from "jotai"
import { atom } from "jotai"
import { toast } from "sonner"
import { cn } from "@/lib/utils"
import { useQueries, useQueryClient } from "@tanstack/react-query"
import { getQueryKey } from "@trpc/react-query"
import { trpc, trpcClient } from "@/lib/trpc"
import { useT } from "../../../lib/i18n"
import { isWebBuild } from "../../../lib/utils/platform"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import { RenameDialog } from "@/components/rename-dialog"
import { preferredEditorAtom } from "@/lib/atoms"
import { getAppOption } from "@/components/open-in-button"
import { ChevronRight, FileAudio, FileCode, FileIcon, FileImage, FileJson, FileText, FileVideo, FileWarning, Folder, FolderOpen, FolderSearch, MoreHorizontal } from "../../../icons/gora"
import { fileSearchDialogOpenAtom } from "../../agents/atoms"
import { fileTreeExpandedAtomFamily } from "../atoms"
import { collectDropped, dragHasFiles, uploadTargetDir } from "./project-upload-client"
import { useProjectUpload } from "./use-project-upload"
import { confirmDialog } from "../../../components/ui/confirm-dialog"
import { SkeletonRows } from "../../../components/ui/skeleton-list"
import {
  DEFAULT_FILES_VIEW,
  ancestorsOf,
  buildLazyTree,
  dirsToList,
  fileKind,
  matchRange,
  treeListingState,
  type DirEntry,
  type FileKind,
  type FileTreeNode,
  type FilesView,
} from "./files-tree-lazy"

// ============================================================================
// Types
// ============================================================================


interface FilesTabProps {
  worktreePath: string | null
  onSelectFile: (filePath: string) => void
  onExpandedStateChange?: (allExpanded: boolean) => void
  /** Absolute path of the file currently open in file viewer (for highlight sync) */
  currentViewerFilePath?: string | null
  className?: string
  /** The owner's order of a level and whether service entries are listed */
  view?: FilesView
  /** A name to look for: while it is not empty the matches (the whole project) replace the tree */
  filter?: string
  /** Rows a finger can hit (44 px) and the row's «⋯» always on screen */
  touch?: boolean
  /** The entry the cursor is on, relative to the project (null: none): the breadcrumbs follow it */
  onCursorChange?: (path: string | null) => void
  /** A folder was picked among the matches: the tree shows it, so the filter should go */
  onLeaveFilter?: () => void
  /** An entry went away here (deleted or renamed): its absolute path, so a viewer showing it can close */
  onPathRemoved?: (absolutePath: string) => void
}

export interface FilesTabHandle {
  toggleExpandCollapse: () => void
  openSearch: () => void
  /** true when all folders are expanded */
  isAllExpanded: boolean
  /** Open the folders above an entry, put the cursor on it and scroll to it ("" = the top of the tree) */
  reveal: (path: string) => void
  /** Close every folder */
  collapseAll: () => void
  /** List the open folders again */
  refresh: () => void
  /** Open the file picker; what is chosen goes into the folder the cursor is in (the project's root without one) */
  upload: () => void
  /** Keys typed in the filter field that belong to the list of matches (↑ ↓ Enter). True when the key was used */
  filterKey: (key: string) => boolean
}

/** One step of the tree's indent; the row's own padding comes first */
const INDENT_PX = 14
const ROW_PAD_PX = 6
/** At most this many matches are listed: enough to see that the name is too short, few enough to scan */
const MAX_MATCHES = 200

// Static noop atom to avoid creating a family entry for "__noop__"
const noopExpandedAtom = atom<string[] | null, [string[]], void>(
  null,
  () => {}, // noop write
)

const KIND_ICONS: Record<FileKind, ComponentType<{ className?: string }>> = {
  code: FileCode,
  data: FileJson,
  text: FileText,
  image: FileImage,
  audio: FileAudio,
  video: FileVideo,
  other: FileIcon,
}

// ============================================================================
// Helpers
// ============================================================================

function collectAllFolderPaths(nodes: FileTreeNode[]): Set<string> {
  const s = new Set<string>()
  ;(function walk(list: FileTreeNode[]) {
    for (const n of list) {
      if (n.type === "folder" && n.children) {
        s.add(n.path)
        walk(n.children)
      }
    }
  })(nodes)
  return s
}

function collectRootFolderPaths(nodes: FileTreeNode[]): Set<string> {
  const s = new Set<string>()
  for (const n of nodes) if (n.type === "folder") s.add(n.path)
  return s
}

interface VisibleRow {
  node: FileTreeNode
  depth: number
}

/** Flatten tree into visible-order list respecting expanded state */
function flattenVisible(
  nodes: FileTreeNode[],
  expanded: Set<string>,
): VisibleRow[] {
  const out: VisibleRow[] = []
  ;(function walk(list: FileTreeNode[], depth: number) {
    for (const n of list) {
      out.push({ node: n, depth })
      if (n.type === "folder" && n.children && expanded.has(n.path))
        walk(n.children, depth + 1)
    }
  })(nodes, 0)
  return out
}

function parentPath(p: string): string | null {
  const i = p.lastIndexOf("/")
  return i > 0 ? p.slice(0, i) : null
}

// ============================================================================
// Rows
// ============================================================================

const ROW_BASE = "group/row relative mx-1.5 flex cursor-pointer select-none items-center gap-1.5 rounded-md pr-1"

function rowTone(focused: boolean, active: boolean, muted: boolean | undefined): string {
  return cn(
    focused ? "bg-foreground/[0.08]" : active ? "bg-foreground/[0.06]" : "hover:bg-foreground/[0.04]",
    active ? "font-medium text-foreground" : muted ? "text-muted-foreground" : "text-foreground",
  )
}

/** The row's «⋯»: opens the same menu as a right click, at the button (a phone and the web have no right click). */
function RowMenuButton({ label, touch }: { label: string; touch: boolean }) {
  return (
    <button
      type="button"
      tabIndex={-1}
      aria-label={label}
      data-files-row-menu=""
      onMouseDown={(e) => e.preventDefault()}
      onClick={(e) => {
        e.stopPropagation()
        const box = e.currentTarget.getBoundingClientRect()
        e.currentTarget.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: box.left, clientY: box.bottom }))
      }}
      className={cn(
        "ml-auto flex flex-shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-foreground/[0.08] hover:text-foreground",
        touch ? "size-9 opacity-60" : "size-5 opacity-0 focus-visible:opacity-100 group-hover/row:opacity-100 group-data-[cursor]/row:opacity-100",
      )}
    >
      <MoreHorizontal className="size-4" />
    </button>
  )
}

const TreeRow = memo(function TreeRow({
  node,
  depth,
  focused,
  active,
  expanded,
  touch,
  menuLabel,
  dropTarget,
  onRowClick,
}: {
  node: FileTreeNode
  depth: number
  focused: boolean
  active: boolean
  expanded: boolean
  touch: boolean
  menuLabel: string
  /** A drop of files would land in this folder */
  dropTarget: boolean
  onRowClick: (node: FileTreeNode) => void
}) {
  const isFolder = node.type === "folder"
  const Icon = isFolder ? (expanded ? FolderOpen : Folder) : KIND_ICONS[fileKind(node.name)]
  return (
    <div
      role="treeitem"
      aria-level={depth + 1}
      aria-expanded={isFolder ? expanded : undefined}
      aria-selected={active}
      data-path={node.path}
      data-kind={node.type}
      data-cursor={focused ? "" : undefined}
      data-drop={dropTarget ? "" : undefined}
      // The tree keeps the DOM focus (its keys work), a row never takes it
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => onRowClick(node)}
      className={cn(ROW_BASE, touch ? "h-11 text-body" : "h-[26px] text-caption", rowTone(focused, active, node.muted), dropTarget && "bg-accent/15 ring-1 ring-inset ring-accent")}
      style={{ paddingLeft: ROW_PAD_PX + depth * INDENT_PX }}
    >
      {/* Indent guides: one hairline per level above this row, under the parent's chevron */}
      {Array.from({ length: depth }, (_, level) => (
        <span key={level} aria-hidden className="pointer-events-none absolute inset-y-0 w-px bg-hairline" style={{ left: ROW_PAD_PX + level * INDENT_PX + 7 }} />
      ))}
      <span className="flex size-4 flex-shrink-0 items-center justify-center">
        {isFolder && <ChevronRight className={cn("size-3 text-muted-foreground transition-transform duration-150", expanded && "rotate-90")} />}
      </span>
      <Icon className="size-4 flex-shrink-0 text-muted-foreground" />
      <span className="min-w-0 truncate">{node.name}</span>
      <RowMenuButton label={menuLabel} touch={touch} />
    </div>
  )
})

/** A match of the filter: the name (the matched part stands out) and, dimmed, the folder it lies in. */
const MatchRow = memo(function MatchRow({
  node,
  query,
  focused,
  active,
  touch,
  menuLabel,
  onRowClick,
}: {
  node: FileTreeNode
  query: string
  focused: boolean
  active: boolean
  touch: boolean
  menuLabel: string
  onRowClick: (node: FileTreeNode) => void
}) {
  const isFolder = node.type === "folder"
  const Icon = isFolder ? Folder : KIND_ICONS[fileKind(node.name)]
  const range = matchRange(node.name, query)
  const slash = node.path.lastIndexOf("/")
  const where = slash > 0 ? node.path.slice(0, slash) : ""
  return (
    <div
      role="option"
      aria-selected={focused}
      data-path={node.path}
      data-kind={node.type}
      data-cursor={focused ? "" : undefined}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => onRowClick(node)}
      className={cn(ROW_BASE, "pl-2", touch ? "h-11 text-body" : "h-[26px] text-caption", rowTone(focused, active, false))}
    >
      <Icon className="size-4 flex-shrink-0 text-muted-foreground" />
      <span className="max-w-[62%] flex-shrink-0 truncate">
        {range ? (
          <>
            {node.name.slice(0, range[0])}
            <span className="font-semibold">{node.name.slice(range[0], range[1])}</span>
            {node.name.slice(range[1])}
          </>
        ) : (
          node.name
        )}
      </span>
      {where && <span className="min-w-0 flex-1 truncate text-meta text-muted-foreground">{where}</span>}
      <RowMenuButton label={menuLabel} touch={touch} />
    </div>
  )
})

/** What the area says when there are no rows: an icon, one line, a hint and at most one action. */
function TreeNotice({ icon, title, body, action, kind }: { icon: ReactNode; title: string; body?: string; action?: ReactNode; kind: string }) {
  return (
    <div data-files-empty={kind} className="flex flex-col items-center gap-1.5 px-6 py-10 text-center">
      <span className="mb-1 text-muted-foreground [&_svg]:size-6">{icon}</span>
      <p className="text-caption font-medium text-foreground">{title}</p>
      {body && <p className="max-w-[280px] text-meta text-muted-foreground">{body}</p>}
      {action && <div className="mt-2">{action}</div>}
    </div>
  )
}

function useDebounced<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value)
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), ms)
    return () => clearTimeout(timer)
  }, [value, ms])
  return debounced
}

// ============================================================================
// FilesTab
// ============================================================================

export const FilesTab = memo(forwardRef<FilesTabHandle, FilesTabProps>(function FilesTab({
  worktreePath,
  onSelectFile,
  onExpandedStateChange,
  currentViewerFilePath,
  className,
  view = DEFAULT_FILES_VIEW,
  filter = "",
  touch = false,
  onCursorChange,
  onLeaveFilter,
  onPathRemoved,
}, ref) {
  const t = useT()
  // activePath = file currently open in viewer (secondary highlight), derived from prop
  const activePath = useMemo(() => {
    if (!currentViewerFilePath || !worktreePath) return null
    const prefix = worktreePath + "/"
    return currentViewerFilePath.startsWith(prefix)
      ? currentViewerFilePath.slice(prefix.length)
      : null
  }, [currentViewerFilePath, worktreePath])

  // focusedPath = keyboard/click cursor (primary highlight)
  const [focusedPath, setFocusedPath] = useState<string | null>(null)
  const treeRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const setFileSearchOpen = useSetAtom(fileSearchDialogOpenAtom)

  // Persisted expanded paths (per worktree, survives reloads)
  // Use a static noop atom when worktreePath is null to avoid polluting storage
  const expandedAtom = useMemo(
    () => worktreePath ? fileTreeExpandedAtomFamily(worktreePath) : noopExpandedAtom,
    [worktreePath],
  )
  const [storedExpanded, setStoredExpanded] = useAtom(expandedAtom)

  // Stable expanded paths Set — only recreate when storedExpanded array changes
  const expandedPaths = useMemo(() => new Set(storedExpanded ?? []), [storedExpanded])

  // Ref for reading current value in setExpandedPaths (Jotai doesn't support functional updaters)
  const expandedPathsRef = useRef(expandedPaths)
  expandedPathsRef.current = expandedPaths

  const setExpandedPaths = useCallback((update: Set<string> | ((prev: Set<string>) => Set<string>)) => {
    const prev = expandedPathsRef.current
    const next = typeof update === "function" ? update(prev) : update
    setStoredExpanded([...next])
  }, [setStoredExpanded])

  // Stable callback for TreeNode to check if a path is expanded (avoids passing Set)
  const isPathExpanded = useCallback((path: string): boolean => {
    return expandedPathsRef.current.has(path)
  }, [])

  // Preferred editor for "Open in Editor" action
  const preferredEditor = useAtomValue(preferredEditorAtom)
  const editorLabel = useMemo(() => {
    const opt = getAppOption(preferredEditor)
    return opt.displayLabel ?? opt.label
  }, [preferredEditor])

  // Rename dialog state
  const [renameTarget, setRenameTarget] = useState<FileTreeNode | null>(null)
  const [renameLoading, setRenameLoading] = useState(false)

  // tRPC mutations
  const openInAppMutation = trpc.external.openInApp.useMutation()
  const openInFinderMutation = trpc.external.openInFinder.useMutation()
  const renameMutation = trpc.files.renameFile.useMutation()
  const createFileMutation = trpc.files.createFile.useMutation()
  const createFolderMutation = trpc.files.createFolder.useMutation()
  /** «Новый файл» / «Новая папка»: the folder (relative to the project, "" = its root) the name is asked for */
  const [createTarget, setCreateTarget] = useState<{ dir: string; kind: "file" | "folder" } | null>(null)
  const deleteMutation = trpc.files.deleteFile.useMutation()
  const trpcUtils = trpc.useUtils()
  const [dropDir, setDropDir] = useState<string | null>(null)

  // ---- Data ----
  // A light listing per opened folder (files.listDir): no scan of the whole project, no polling. The lists refresh
  // when the window is shown again, when an agent writes a file in this project and after rename / delete here.
  const queryClient = useQueryClient()
  const [listed, setListed] = useState<ReadonlyMap<string, readonly DirEntry[]>>(() => new Map())
  const projectPath = worktreePath || ""
  const wanted = useMemo(() => dirsToList(listed, expandedPaths), [listed, expandedPaths])
  const dirResults = useQueries({
    queries: wanted.map((dir) => ({
      queryKey: getQueryKey(trpc.files.listDir, { projectPath, dir }, "query"),
      queryFn: () => trpcClient.files.listDir.query({ projectPath, dir }),
      enabled: !!worktreePath,
      staleTime: 30_000,
      refetchOnWindowFocus: true,
    })),
    combine: (results) => ({
      entries: results.map((result) => result.data?.entries),
      // The project root could not be listed at all (not an empty folder).
      rootFailed: !!results[0]?.isError && !results[0]?.data,
    }),
  })
  const { entries: dirEntries, rootFailed } = dirResults
  useEffect(() => {
    setListed((prev) => {
      const next = new Map<string, readonly DirEntry[]>()
      wanted.forEach((dir, index) => {
        const entries = dirEntries[index]
        if (entries) next.set(dir, entries)
        else if (prev.has(dir)) next.set(dir, prev.get(dir)!)
      })
      if (next.size === prev.size && [...next].every(([dir, entries]) => prev.get(dir) === entries)) return prev
      return next
    })
  }, [wanted, dirEntries])
  // A project switch starts from nothing (the paths belong to the old one).
  useEffect(() => setListed(new Map()), [projectPath])

  const refreshListing = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: getQueryKey(trpc.files.listDir, undefined, "query") })
  }, [queryClient])

  // An agent's Write/Edit inside this project refreshes the listing (one refresh per burst).
  useEffect(() => {
    if (!worktreePath) return
    let timer: ReturnType<typeof setTimeout> | null = null
    const off = window.desktopApi?.onFileChanged?.((data: { filePath: string }) => {
      if (!data.filePath.startsWith(worktreePath + "/")) return
      if (timer) clearTimeout(timer)
      timer = setTimeout(refreshListing, 800)
    })
    return () => {
      if (timer) clearTimeout(timer)
      off?.()
    }
  }, [worktreePath, refreshListing])

  const tree = useMemo(() => buildLazyTree(listed, "", view), [listed, view])
  const listingState = treeListingState(listed, rootFailed)

  // Auto-expand root folders on first visit (storedExpanded === null means never set)
  useEffect(() => {
    if (tree.length > 0 && worktreePath && storedExpanded === null) {
      setStoredExpanded([...collectRootFolderPaths(tree)])
    }
  }, [tree, worktreePath, storedExpanded, setStoredExpanded])

  const allFolderPaths = useMemo(() => collectAllFolderPaths(tree), [tree])

  const visibleNodes = useMemo(
    () => flattenVisible(tree, expandedPaths),
    [tree, expandedPaths],
  )

  // ---- Actions ----

  const toggleExpandOpen = useCallback((path: string) => {
    setExpandedPaths((prev) => (prev.has(path) ? prev : new Set(prev).add(path)))
  }, [setExpandedPaths])

  const toggleExpand = useCallback((path: string) => {
    setExpandedPaths((prev) => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }, [setExpandedPaths])

  /** Open a file — calls parent callback (activePath syncs via prop) */
  const activateFile = useCallback(
    (relativePath: string) => {
      if (!worktreePath) return
      onSelectFile(worktreePath + "/" + relativePath)
    },
    [worktreePath, onSelectFile],
  )

  const openSearch = useCallback(() => {
    setFileSearchOpen(true)
  }, [setFileSearchOpen])

  // ---- Filter: matches by name over the whole project (files.search), in place of the tree ----
  const query = useDebounced(filter.trim(), 140)
  const filtering = filter.trim().length > 0
  const matchesQuery = trpc.files.search.useQuery(
    { projectPath, query, limit: MAX_MATCHES },
    { enabled: !!worktreePath && query.length > 0, placeholderData: (prev) => prev, staleTime: 10_000 },
  )
  const matches = useMemo<FileTreeNode[]>(
    () =>
      filtering && query
        ? (matchesQuery.data ?? []).map((m) => ({ id: m.id, name: m.label, type: m.type, path: m.path }))
        : [],
    [filtering, query, matchesQuery.data],
  )
  const matchesPending = filtering && (query !== filter.trim() || (matchesQuery.isFetching && !matchesQuery.data))
  // The cursor among the matches is their own: the tree keeps its place for when the filter goes
  const [matchCursor, setMatchCursor] = useState(0)
  useEffect(() => setMatchCursor(0), [query])

  /** Open the folders above an entry, put the cursor on it; the row scrolls into view once it is listed. */
  const reveal = useCallback((path: string) => {
    if (!path) {
      setFocusedPath(null)
      scrollRef.current?.scrollTo({ top: 0 })
      return
    }
    setExpandedPaths((prev) => {
      const next = new Set(prev)
      for (const dir of ancestorsOf(path)) next.add(dir)
      return next
    })
    setFocusedPath(path)
  }, [setExpandedPaths])

  // Proper subset check: all folder paths must be in expanded set
  const isAllExpanded = useMemo(() => {
    if (allFolderPaths.size === 0) return false
    for (const p of allFolderPaths) {
      if (!expandedPaths.has(p)) return false
    }
    return true
  }, [allFolderPaths, expandedPaths])

  const toggleExpandCollapse = useCallback(() => {
    setExpandedPaths((prev) => {
      // Check if anything is expanded — if so, collapse all
      if (prev.size > 0) {
        setFocusedPath(null)
        return new Set()
      }
      return new Set(allFolderPaths)
    })
  }, [allFolderPaths, setExpandedPaths])

  // Notify parent of expanded state changes
  useEffect(() => {
    onExpandedStateChange?.(isAllExpanded)
  }, [isAllExpanded, onExpandedStateChange])

  const collapseAll = useCallback(() => {
    setFocusedPath(null)
    setExpandedPaths(new Set())
  }, [setExpandedPaths])

  const pickMatch = useCallback((node: FileTreeNode) => {
    if (node.type === "file") {
      activateFile(node.path)
      return
    }
    // A folder: the tree is where it is looked at
    reveal(node.path)
    toggleExpandOpen(node.path)
    onLeaveFilter?.()
  }, [activateFile, reveal, toggleExpandOpen, onLeaveFilter])

  const filterKey = useCallback((key: string): boolean => {
    if (!filtering || matches.length === 0) return false
    if (key === "ArrowDown") setMatchCursor((i) => Math.min(i + 1, matches.length - 1))
    else if (key === "ArrowUp") setMatchCursor((i) => Math.max(i - 1, 0))
    else if (key === "Enter") pickMatch(matches[Math.min(matchCursor, matches.length - 1)]!)
    else return false
    return true
  }, [filtering, matches, matchCursor, pickMatch])

  // ── Upload from this device: a drop of Finder files on the tree, or the picker ──
  const projectName = useMemo(() => (worktreePath ? worktreePath.split("/").filter(Boolean).pop() ?? worktreePath : ""), [worktreePath])
  const upload = useProjectUpload(worktreePath, refreshListing)
  /** The folder under the pointer (a file's folder), else the one the cursor is in, else the root. */
  const uploadTarget = useCallback((from: Element | null) => {
    const row = from?.closest<HTMLElement>("[data-path]") ?? scrollRef.current?.querySelector<HTMLElement>("[data-cursor]") ?? null
    const dir = row ? uploadTargetDir({ path: row.dataset.path!, type: row.dataset.kind === "folder" ? "folder" : "file" }) : ""
    return { dir, name: dir ? dir.split("/").pop()! : projectName }
  }, [projectName])
  const pickUpload = useCallback(() => {
    const target = uploadTarget(null)
    upload.pick(target.dir, target.name)
  }, [upload, uploadTarget])
  const onDragOver = useCallback((e: React.DragEvent) => {
    if (!upload.enabled || !dragHasFiles(e.dataTransfer.types)) return
    e.preventDefault()
    e.dataTransfer.dropEffect = "copy"
    setDropDir(uploadTarget(e.target as Element).dir)
  }, [upload.enabled, uploadTarget])
  const onDragLeave = useCallback((e: React.DragEvent) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropDir(null)
  }, [])
  const onDrop = useCallback((e: React.DragEvent) => {
    if (!upload.enabled || !dragHasFiles(e.dataTransfer.types)) return
    e.preventDefault()
    e.stopPropagation()
    setDropDir(null)
    const target = uploadTarget(e.target as Element)
    // The entries are read first, while the event still holds them.
    void collectDropped(e.dataTransfer).then((items) => upload.run(items, target.dir, target.name))
  }, [upload, uploadTarget])

  // Expose actions to parent
  useImperativeHandle(ref, () => ({
    toggleExpandCollapse,
    openSearch,
    isAllExpanded,
    reveal,
    collapseAll,
    refresh: refreshListing,
    upload: pickUpload,
    filterKey,
  }), [toggleExpandCollapse, openSearch, isAllExpanded, reveal, collapseAll, refreshListing, pickUpload, filterKey])

  // The breadcrumbs follow the cursor
  useEffect(() => {
    onCursorChange?.(focusedPath)
  }, [focusedPath, onCursorChange])

  // The row under the cursor stays on screen (also once a revealed entry's folder has been listed)
  const cursorPath = filtering ? (matches[matchCursor]?.path ?? null) : focusedPath
  const rowCount = filtering ? matches.length : visibleNodes.length
  useEffect(() => {
    if (!cursorPath) return
    const row = scrollRef.current?.querySelector<HTMLElement>("[data-cursor]")
    row?.scrollIntoView?.({ block: "nearest" })
  }, [cursorPath, rowCount])

  // ---- Context Menu Actions ----

  const toAbsolute = useCallback((relativePath: string) => {
    return worktreePath ? worktreePath + "/" + relativePath : relativePath
  }, [worktreePath])

  const invalidateFiles = useCallback(() => {
    refreshListing()
    trpcUtils.files.search.invalidate()
  }, [refreshListing, trpcUtils])

  const handleContextAction = useCallback((action: string, node: FileTreeNode) => {
    const absolutePath = toAbsolute(node.path)

    switch (action) {
      case "open-preview":
        activateFile(node.path)
        break

      case "reveal-tree":
        reveal(node.path)
        onLeaveFilter?.()
        break

      case "mention": {
        const mentionType = node.type === "folder" ? "folder" : "file"
        window.dispatchEvent(new CustomEvent("file-tree-mention", {
          detail: {
            id: `${mentionType}:local:${absolutePath}`,
            label: node.name,
            path: absolutePath,
            repository: "local",
            type: mentionType,
          },
        }))
        break
      }

      case "open-editor":
        openInAppMutation.mutate({ path: absolutePath, app: preferredEditor })
        break

      case "reveal-finder":
        openInFinderMutation.mutate(absolutePath)
        break

      case "copy-path":
        navigator.clipboard.writeText(absolutePath)
        toast.success(t("common.copied"), { description: absolutePath })
        break

      case "copy-relative":
        navigator.clipboard.writeText(node.path)
        toast.success(t("common.copied"), { description: node.path })
        break

      case "rename":
        setRenameTarget(node)
        break

      case "new-file":
      case "new-folder":
        setCreateTarget({ dir: uploadTargetDir(node), kind: action === "new-file" ? "file" : "folder" })
        break

      case "upload-here": {
        const dir = uploadTargetDir(node)
        upload.pick(dir, dir ? dir.split("/").pop()! : projectName)
        break
      }

      case "delete": {
        void confirmDialog({
          title: t("shell.filesTab.trash.title", { name: node.name }),
          description: node.type === "folder" ? t("shell.filesTab.trash.folderDescription") : undefined,
          confirmText: t("shell.filesTab.trash.confirm"),
          destructive: true,
        }).then((ok) => {
          if (!ok) return
          deleteMutation.mutate(
            { absolutePath },
            {
              onSuccess: () => {
                toast.success(t("shell.filesTab.trash.done", { name: node.name }))
                onPathRemoved?.(absolutePath)
                invalidateFiles()
              },
              onError: (err) => {
                toast.error(t(node.type === "folder" ? "shell.filesTab.trash.failedFolder" : "shell.filesTab.trash.failedFile"), { description: err.message })
              },
            },
          )
        })
        break
      }
    }
  }, [toAbsolute, activateFile, reveal, onLeaveFilter, onPathRemoved, openInAppMutation, openInFinderMutation, preferredEditor, deleteMutation, invalidateFiles, t])

  const handleRenameSave = useCallback(async (newName: string) => {
    if (!renameTarget || !worktreePath) return
    const absolutePath = toAbsolute(renameTarget.path)
    setRenameLoading(true)
    try {
      await renameMutation.mutateAsync({ absolutePath, newName })
      toast.success(t("shell.filesTab.renamedTo", { name: newName }))
      onPathRemoved?.(absolutePath)

      // Update expanded paths: replace old path prefix with new
      const oldPath = renameTarget.path
      const parentDir = parentPath(oldPath)
      const newRelativePath = parentDir ? parentDir + "/" + newName : newName

      setExpandedPaths((prev) => {
        const next = new Set<string>()
        for (const p of prev) {
          if (p === oldPath) {
            next.add(newRelativePath)
          } else if (p.startsWith(oldPath + "/")) {
            next.add(newRelativePath + p.slice(oldPath.length))
          } else {
            next.add(p)
          }
        }
        return next
      })

      // Update focused path if it was on the renamed item
      setFocusedPath((prev) => {
        if (!prev) return prev
        if (prev === oldPath) return newRelativePath
        if (prev.startsWith(oldPath + "/")) return newRelativePath + prev.slice(oldPath.length)
        return prev
      })

      invalidateFiles()
      setRenameTarget(null)
    } catch (err: any) {
      toast.error(t("shell.filesTab.renameFailed"), { description: err.message })
      throw err // Keep dialog open
    } finally {
      setRenameLoading(false)
    }
  }, [renameTarget, worktreePath, toAbsolute, renameMutation, onPathRemoved, invalidateFiles, setExpandedPaths, t])

  const handleCreateSave = useCallback(async (name: string) => {
    if (!createTarget || !worktreePath) return
    const parentDir = createTarget.dir ? toAbsolute(createTarget.dir) : worktreePath
    try {
      const mutation = createTarget.kind === "file" ? createFileMutation : createFolderMutation
      await mutation.mutateAsync({ parentDir, name })
    } catch (err: any) {
      toast.error(err?.data?.code === "CONFLICT" ? t("shell.filesTab.nameTaken") : t("shell.filesTab.createFailed"), { description: err?.data?.code === "CONFLICT" ? undefined : err?.message })
      throw err // Keep the dialog open
    }
    const rel = createTarget.dir ? createTarget.dir + "/" + name : name
    toast.success(t(createTarget.kind === "file" ? "shell.filesTab.createdFile" : "shell.filesTab.createdFolder", { name }))
    invalidateFiles()
    setCreateTarget(null)
    reveal(rel)
    // A new file opens like a click on it
    if (createTarget.kind === "file") activateFile(rel)
  }, [createTarget, worktreePath, toAbsolute, createFileMutation, createFolderMutation, invalidateFiles, reveal, activateFile, t])

  // ---- Keyboard (VS Code behaviour) ----

  const refocusTree = useCallback(() => {
    requestAnimationFrame(() => treeRef.current?.focus())
  }, [])

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (visibleNodes.length === 0) return

      const idx = focusedPath
        ? visibleNodes.findIndex((row) => row.node.path === focusedPath)
        : -1

      const focusIndex = (i: number) => {
        const clamped = Math.max(0, Math.min(i, visibleNodes.length - 1))
        setFocusedPath(visibleNodes[clamped]!.node.path)
      }

      switch (e.key) {
        case "ArrowDown":
          e.preventDefault()
          focusIndex(idx < 0 ? 0 : idx + 1)
          break

        case "ArrowUp":
          e.preventDefault()
          focusIndex(idx <= 0 ? 0 : idx - 1)
          break

        case "ArrowRight":
          e.preventDefault()
          if (idx < 0) break
          {
            const node = visibleNodes[idx]!.node
            if (node.type === "folder" && node.children) {
              if (!expandedPaths.has(node.path)) {
                toggleExpand(node.path)
                refocusTree()
              } else if (node.children.length > 0) {
                setFocusedPath(node.children[0]!.path)
              }
            }
          }
          break

        case "ArrowLeft":
          e.preventDefault()
          if (idx < 0) break
          {
            const node = visibleNodes[idx]!.node
            if (
              node.type === "folder" &&
              node.children &&
              expandedPaths.has(node.path)
            ) {
              toggleExpand(node.path)
              refocusTree()
            } else {
              const pp = parentPath(node.path)
              if (pp) setFocusedPath(pp)
            }
          }
          break

        case "Enter":
          e.preventDefault()
          if (idx < 0) break
          {
            const node = visibleNodes[idx]!.node
            if (node.type === "folder") {
              toggleExpand(node.path)
              refocusTree()
            } else {
              activateFile(node.path)
              refocusTree()
            }
          }
          break

        case " ":
          e.preventDefault()
          if (idx < 0) break
          {
            const node = visibleNodes[idx]!.node
            if (node.type === "file") {
              activateFile(node.path)
              refocusTree()
            } else {
              toggleExpand(node.path)
              refocusTree()
            }
          }
          break

        case "F2":
          if (idx < 0) break
          e.preventDefault()
          setRenameTarget(visibleNodes[idx]!.node)
          break

        case "Delete":
          if (idx < 0) break
          e.preventDefault()
          handleContextAction("delete", visibleNodes[idx]!.node)
          break

        case "Home":
          e.preventDefault()
          focusIndex(0)
          break

        case "End":
          e.preventDefault()
          focusIndex(visibleNodes.length - 1)
          break

        case "*":
          e.preventDefault()
          if (idx >= 0) {
            const node = visibleNodes[idx]!.node
            if (node.type === "folder" && node.children) {
              setExpandedPaths((prev) => {
                const next = new Set(prev)
                ;(function addAll(n: FileTreeNode) {
                  if (n.type === "folder" && n.children) {
                    next.add(n.path)
                    n.children.forEach(addAll)
                  }
                })(node)
                return next
              })
              refocusTree()
            }
          }
          break

        default:
          break
      }
    },
    [visibleNodes, focusedPath, expandedPaths, toggleExpand, activateFile, refocusTree, setExpandedPaths, handleContextAction],
  )

  // Stable close callback for RenameDialog
  const handleRenameClose = useCallback(() => setRenameTarget(null), [])

  // ---- Rows and the one menu they share ----

  const handleRowClick = useCallback((node: FileTreeNode) => {
    setFocusedPath(node.path)
    if (node.type === "folder") toggleExpand(node.path)
    else activateFile(node.path)
    // Ensure the tree container has DOM focus so keyboard navigation works
    treeRef.current?.focus()
  }, [toggleExpand, activateFile])

  /** The entry the menu is about: the row under the pointer when it opened (one menu for every row) */
  const [menuNode, setMenuNode] = useState<FileTreeNode | null>(null)
  const nodeByPath = useMemo(() => {
    const map = new Map<string, FileTreeNode>()
    for (const row of visibleNodes) map.set(row.node.path, row.node)
    for (const node of matches) map.set(node.path, node)
    return map
  }, [visibleNodes, matches])
  const handleContextMenu = useCallback((e: React.MouseEvent) => {
    const row = (e.target as Element).closest<HTMLElement>("[data-path]")
    const node = row ? nodeByPath.get(row.dataset.path!) : undefined
    if (!node) {
      // Empty space: the menu of the project's root (new file, new folder, upload)
      setMenuNode(null)
      return
    }
    setMenuNode(node)
    if (!filtering) setFocusedPath(node.path)
  }, [nodeByPath, filtering])
  const menuAction = (action: string) => () => {
    if (menuNode) handleContextAction(action, menuNode)
  }
  /** The root of the project stands in for the row when the menu was opened on empty space */
  const ROOT_NODE: FileTreeNode = { id: "", name: projectName, path: "", type: "folder" } as FileTreeNode
  const createAction = (action: string) => () => handleContextAction(action, menuNode ?? ROOT_NODE)

  // ---- Render ----

  if (!worktreePath) {
    return (
      <div className={cn("flex-1 flex items-center justify-center p-4", className)}>
        <p className="text-meta text-muted-foreground">{t("shell.filesTab.noProject")}</p>
      </div>
    )
  }

  const refreshButton = (
    <button type="button" onClick={refreshListing} className="rounded-md border border-hairline px-2.5 py-1 text-meta text-foreground transition-colors hover:bg-foreground/[0.06]">
      {t("shell.filesTab.refresh")}
    </button>
  )
  const menuLabel = t("shell.filesTab.rowActions")

  let body: ReactNode
  if (filtering) {
    body =
      matches.length > 0 ? (
        <div role="listbox" aria-label={t("shell.filesTab.matches")} data-files-matches="" className={cn("flex flex-col gap-px pt-1", matchesPending && "opacity-60")}>
          {matches.map((node, index) => (
            <MatchRow
              key={node.id}
              node={node}
              query={query}
              focused={index === matchCursor}
              active={activePath === node.path}
              touch={touch}
              menuLabel={menuLabel}
              onRowClick={pickMatch}
            />
          ))}
          {matches.length >= MAX_MATCHES && <p className="px-3.5 py-2 text-meta text-muted-foreground">{t("shell.filesTab.matchesCapped", { count: MAX_MATCHES })}</p>}
        </div>
      ) : matchesPending ? (
        <SkeletonRows rows={6} variant="line" label={t("shell.filesTab.searching")} className="p-1" />
      ) : (
        <TreeNotice kind="no-matches" icon={<FolderSearch />} title={t("shell.filesTab.noMatchesTitle", { query: filter.trim() })} body={t("shell.filesTab.noMatchesBody")} />
      )
  } else if (tree.length === 0) {
    // Loading only until the root is listed: an empty (or non-git) folder is a finished listing, not a pending one.
    body =
      listingState === "loading" ? (
        <SkeletonRows rows={8} variant="line" label={t("shell.filesTab.loadingFiles")} className="p-1" />
      ) : listingState === "failed" ? (
        <TreeNotice kind="failed" icon={<FileWarning />} title={t("shell.filesTab.loadFailed")} body={t("shell.filesTab.loadFailedBody")} action={refreshButton} />
      ) : (
        <TreeNotice kind="empty" icon={<FolderOpen />} title={t("shell.filesTab.emptyTitle")} body={t("shell.filesTab.emptyBody")} action={refreshButton} />
      )
  } else {
    body = (
      <div
        ref={treeRef}
        role="tree"
        tabIndex={0}
        onKeyDown={handleKeyDown}
        className="flex flex-col gap-px pt-1 outline-none"
      >
        {visibleNodes.map(({ node, depth }) => (
          <TreeRow
            key={node.id}
            node={node}
            depth={depth}
            focused={focusedPath === node.path}
            active={activePath === node.path}
            expanded={node.type === "folder" && expandedPaths.has(node.path)}
            touch={touch}
            menuLabel={menuLabel}
            dropTarget={dropDir !== null && node.type === "folder" && node.path === dropDir}
            onRowClick={handleRowClick}
          />
        ))}
      </div>
    )
  }

  return (
    <div className={cn("flex flex-col h-full min-w-0 overflow-hidden", className)}>
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div
            ref={scrollRef}
            onContextMenu={handleContextMenu}
            onDragOver={onDragOver}
            onDragLeave={onDragLeave}
            onDrop={onDrop}
            data-files-drop={dropDir !== null ? "" : undefined}
            className={cn("relative flex-1 overflow-y-auto overflow-x-hidden pb-2", dropDir === "" && "bg-accent/10 ring-1 ring-inset ring-accent")}
          >
            {body}
            {/* Empty space under the rows: a right click here is the menu of the project's root */}
            {!filtering && tree.length > 0 && <div aria-hidden className="h-12" data-files-empty-space="" />}
            {dropDir !== null && (
              <div className="pointer-events-none sticky bottom-2 mx-2 mt-2 flex justify-center">
                <span className="rounded-md border border-accent bg-background px-2.5 py-1 text-meta text-foreground shadow-sm" data-files-drop-hint="">
                  {t("shell.filesTab.upload.dropHere", { name: dropDir ? dropDir.split("/").pop()! : projectName })}
                </span>
              </div>
            )}
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent className="w-56">
          <ContextMenuItem onClick={createAction("new-file")}>{t("shell.filesTab.newFile")}</ContextMenuItem>
          <ContextMenuItem onClick={createAction("new-folder")}>{t("shell.filesTab.newFolder")}</ContextMenuItem>
          {upload.enabled && <ContextMenuItem onClick={createAction("upload-here")}>{t("shell.filesTab.uploadHere")}</ContextMenuItem>}
          {menuNode && <ContextMenuSeparator />}
          {menuNode && (<>
            {menuNode.type === "file" && (
              <ContextMenuItem onClick={menuAction("open-preview")}>{t("shell.filesTab.openInPreview")}</ContextMenuItem>
            )}
            {filtering && <ContextMenuItem onClick={menuAction("reveal-tree")}>{t("shell.filesTab.revealInTree")}</ContextMenuItem>}
            <ContextMenuItem onClick={menuAction("mention")}>{t("shell.filesTab.addToChat")}</ContextMenuItem>
            {!isWebBuild() && <>
              <ContextMenuSeparator />
              <ContextMenuItem onClick={menuAction("open-editor")}>{t("shell.filesTab.openIn", { editor: editorLabel })}</ContextMenuItem>
              <ContextMenuItem onClick={menuAction("reveal-finder")}>{t("shell.filesTab.reveal")}</ContextMenuItem>
            </>}
            <ContextMenuSeparator />
            <ContextMenuItem onClick={menuAction("copy-path")}>{t("shell.filesTab.copyPath")}</ContextMenuItem>
            <ContextMenuItem onClick={menuAction("copy-relative")}>{t("shell.filesTab.copyRelativePath")}</ContextMenuItem>
            <ContextMenuSeparator />
            <ContextMenuItem onClick={menuAction("rename")}>{t("shell.filesTab.renameEllipsis")}</ContextMenuItem>
            <ContextMenuItem onClick={menuAction("delete")} className="data-[highlighted]:bg-negative/10 data-[highlighted]:text-negative">
              {t("shell.filesTab.deleteEllipsis")}
            </ContextMenuItem>
          </>)}
        </ContextMenuContent>
      </ContextMenu>

      {/* New file / new folder */}
      <RenameDialog
        isOpen={!!createTarget}
        onClose={() => setCreateTarget(null)}
        onSave={handleCreateSave}
        currentName=""
        title={createTarget?.kind === "folder" ? t("shell.filesTab.newFolder") : t("shell.filesTab.newFile")}
        placeholder={createTarget?.kind === "folder" ? t("shell.filesTab.newFolderHint") : t("shell.filesTab.newFileHint")}
      />

      {/* Rename Dialog */}
      <RenameDialog
        isOpen={!!renameTarget}
        onClose={handleRenameClose}
        onSave={handleRenameSave}
        currentName={renameTarget?.name ?? ""}
        isLoading={renameLoading}
        title={t("common.rename")}
        placeholder={t("shell.filesTab.newName")}
      />
    </div>
  )
}))
