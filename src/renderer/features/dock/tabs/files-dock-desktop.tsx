"use client"

import { Fragment, memo, useCallback, useMemo, useRef, useState } from "react"
import { useAtom, useSetAtom } from "jotai"
import { ChevronLeft, ChevronRight, ChevronsDownUp, FileDiff, FolderOpen, ListTree, MoreHorizontal, Search, X } from "../../../icons/gora"
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "../../../components/ui/dropdown-menu"
import { Tooltip, TooltipContent, TooltipTrigger } from "../../../components/ui/tooltip"
import { atomWithProfileStorage } from "../../../lib/profile-storage"
import { cn } from "../../../lib/utils"
import { useT } from "../../../lib/i18n"
import { fileSearchDialogOpenAtom } from "../../agents/atoms"
import { FileViewerBody } from "../../file-viewer/components/file-viewer-body"
import { AssetViewerBody } from "./asset-viewer-body"
import { FilesTab, type FilesTabHandle } from "../../details-sidebar/sections/files-tab"
import { DEFAULT_FILES_VIEW, crumbsOf, sanitizeFilesView, type FilesView } from "../../details-sidebar/sections/files-tree-lazy"
import { FilesCodeEditor } from "../../files/files-code-editor"
import { isEditable } from "../../files/files-format"
import type { SaverStatus } from "../../files/note-saver"
import "../../files/files.css"
import { getFileName } from "../../file-viewer/utils/file-utils"
import { applyReveal, stepFilesHistory } from "../dock-model"
import { useDock } from "../use-dock"
import { canStepBack, canStepForward, stepTarget } from "./chat-tab-store"
import { absoluteInWorktree, relativeToWorktree } from "./files-model"
import { useChatContent } from "./tab-state"
import { useFocusOnRequest } from "./use-focus-on-request"
import { isSideBySide, useElementWidth } from "./use-element-width"
import { driveFileOf, useProjectDrive } from "./use-project-drive"

/** How the owner looks at the tree (order, folders first, service entries): one choice for every project of the profile. */
export const filesViewAtom = atomWithProfileStorage<FilesView>("gora:files:view:v1", DEFAULT_FILES_VIEW, { getOnInit: true })
/** The panel's own toggles, one choice for every project of the profile. */
export type FilesTreeSide = "auto" | "left" | "right"
export const filesTreeVisibleAtom = atomWithProfileStorage<boolean>("gora:files:tree-visible:v1", true, { getOnInit: true })
export const filesTreeSideAtom = atomWithProfileStorage<FilesTreeSide>("gora:files:tree-side:v1", "auto", { getOnInit: true })
export const filesWordWrapAtom = atomWithProfileStorage<boolean>("gora:files:word-wrap:v1", true, { getOnInit: true })
export const filesAutosaveAtom = atomWithProfileStorage<boolean>("gora:files:autosave:v1", true, { getOnInit: true })
export const filesTabSizeAtom = atomWithProfileStorage<number>("gora:files:tab-size:v1", 4, { getOnInit: true })

const TAB_SIZES = [2, 4, 8]
const sanitizeSide = (side: unknown): FilesTreeSide => (side === "left" || side === "right" ? side : "auto")
const sanitizeTab = (size: unknown): number => (typeof size === "number" && TAB_SIZES.includes(size) ? size : 4)

const BAR_BUTTON =
  "flex size-6 flex-shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground disabled:opacity-30 data-[state=open]:bg-foreground/[0.08] data-[state=open]:text-foreground"

function BarButton({ label, tip, active, onClick, children, ...rest }: { label: string; tip?: string; active?: boolean; onClick?: () => void; children: React.ReactNode } & Record<string, unknown>) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button type="button" aria-label={label} aria-pressed={active} onClick={onClick} className={cn(BAR_BUTTON, active && "bg-foreground/[0.08] text-foreground")} {...rest}>
          {children}
        </button>
      </TooltipTrigger>
      <TooltipContent side="bottom">{tip ?? label}</TooltipContent>
    </Tooltip>
  )
}

export interface FilesDockDesktopProps {
  chatId: string
  worktreePath: string | null
}

/**
 * «Файлы» on a desktop or tablet dock: one bar (the path of the open file on the left; collapse all, the tree toggle and the
 * «…» menu on the right), the open file in an editor on one side and the tree with its filter on the other (the right one
 * unless the owner moved it). Narrower than 640 px the tree stacks above the file. What is open, the ‹ › history and
 * «← Изменения» are the chat's record in the dock (`files` of `gora:dock:chat:v1`), exactly as before.
 */
export const FilesDockDesktop = memo(function FilesDockDesktop({ chatId, worktreePath }: FilesDockDesktopProps) {
  const t = useT()
  const rootRef = useRef<HTMLDivElement>(null)
  const treeRef = useRef<FilesTabHandle>(null)
  const filterRef = useRef<HTMLInputElement>(null)
  const sideBySide = isSideBySide(useElementWidth(rootRef))
  const [filter, setFilter] = useState("")
  const [cursor, setCursor] = useState<string | null>(null)
  const [saveStatus, setSaveStatus] = useState<SaverStatus>("saved")
  const [storedView, setStoredView] = useAtom(filesViewAtom)
  const view = useMemo(() => sanitizeFilesView(storedView), [storedView])
  const setView = useCallback((patch: Partial<FilesView>) => setStoredView({ ...view, ...patch }), [view, setStoredView])
  const [treeVisible, setTreeVisible] = useAtom(filesTreeVisibleAtom)
  const [storedSide, setSide] = useAtom(filesTreeSideAtom)
  const side = sanitizeSide(storedSide)
  const [wordWrap, setWordWrap] = useAtom(filesWordWrapAtom)
  const [autosave, setAutosave] = useAtom(filesAutosaveAtom)
  const [storedTab, setTabSize] = useAtom(filesTabSizeAtom)
  const tabSize = sanitizeTab(storedTab)
  const openSearch = useSetAtom(fileSearchDialogOpenAtom)
  const leaveFilter = useCallback(() => setFilter(""), [])
  useFocusOnRequest("files", rootRef, { chatId })

  const [content, updateContent] = useChatContent(chatId)
  const { openPanel } = useDock({ chatId })
  const files = content.files
  const openPath = files?.openFile && worktreePath ? absoluteInWorktree(files.openFile, worktreePath) : (files?.openFile ?? null)
  const openAsset = files?.openAsset ?? null
  const drive = useProjectDrive(worktreePath)
  const editorPath = openPath && isEditable({ name: getFileName(openPath), mime: null, kind: "file", size: 0 }) ? driveFileOf(drive, worktreePath, openPath) : null

  const openFromTree = useCallback((path: string) => updateContent((prev) => applyReveal(prev, { kind: "file", path })), [updateContent])
  const step = useCallback((delta: -1 | 1) => updateContent((prev) => stepFilesHistory(prev, delta)), [updateContent])
  const closeFile = useCallback(
    () => updateContent((prev) => ({ ...prev, files: { ...prev.files, openFile: null, openAsset: null, backToChanges: null } })),
    [updateContent],
  )
  const closeAsset = useCallback(() => updateContent((prev) => ({ ...prev, files: { ...prev.files, openAsset: null } })), [updateContent])
  // The open file was deleted or renamed in the tree (or lies in a deleted folder): nothing to show any more
  const onPathRemoved = useCallback((gone: string) => {
    if (openPath && (openPath === gone || openPath.startsWith(`${gone}/`))) closeFile()
  }, [openPath, closeFile])
  const backTo = files?.backToChanges ?? null
  const backToChanges = useCallback(() => { if (backTo) openPanel("changes", { reveal: { kind: "change", path: backTo } }) }, [backTo, openPanel])
  const canBack = canStepBack(content)
  const canForward = canStepForward(content)
  const backName = canBack ? getFileName(stepTarget(content, -1) ?? "") : ""
  const forwardName = canForward ? getFileName(stepTarget(content, 1) ?? "") : ""

  if (!worktreePath) {
    return <div className="px-3 py-4 text-meta text-muted-foreground">{t("macDock.files.noWorktree")}</div>
  }

  const hasFile = !!openPath || !!openAsset
  const rootName = getFileName(worktreePath) || worktreePath
  const crumbs = crumbsOf(rootName, cursor ?? (openPath ? relativeToWorktree(openPath, worktreePath) : null), sideBySide ? 3 : 2)
  // Wide: left or right of the file (right unless moved). Narrow: above it.
  const treeFirst = sideBySide ? side === "left" : true
  // Wide: the tree sits beside the file (right unless moved). Narrow: it stacks above the file, a part of the height when a file is open.
  const showTree = treeVisible
  const showFilePane = sideBySide || hasFile || !treeVisible

  const toggleTree = () => setTreeVisible(!treeVisible)

  const tree = (
    <div
      data-files-tree-pane=""
      className={cn(
        "flex min-h-0 min-w-0 flex-col",
        sideBySide
          ? cn("w-[clamp(220px,34%,320px)] flex-shrink-0", treeFirst ? "border-r border-hairline" : "border-l border-hairline")
          : hasFile ? "h-[40%] min-h-[120px] flex-shrink-0 border-b border-hairline" : "flex-1",
      )}
    >
      <div className="flex h-10 flex-shrink-0 items-center px-2 pt-1" data-files-toolbar="">
        <label className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg bg-foreground/[0.05] pl-2.5 pr-1.5 text-muted-foreground transition-colors focus-within:bg-foreground/[0.08]">
          <Search className="size-3.5 flex-shrink-0" />
          <input
            ref={filterRef}
            value={filter}
            onChange={(e) => {
              // «?» alone is the way to the whole-project search
              if (e.target.value === "?") { setFilter(""); openSearch(true); return }
              setFilter(e.target.value)
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape" && filter) { e.stopPropagation(); setFilter("") }
              else if (treeRef.current?.filterKey(e.key)) e.preventDefault()
            }}
            placeholder={t("macDock.files.filterPlaceholder")}
            aria-label={t("macDock.files.filterPlaceholder")}
            spellCheck={false}
            autoComplete="off"
            data-files-filter=""
            className="min-w-0 flex-1 bg-transparent text-caption text-foreground outline-none placeholder:text-muted-foreground"
          />
          {filter && (
            <button type="button" aria-label={t("macDock.files.filterClear")} onClick={() => { setFilter(""); filterRef.current?.focus() }} className="flex size-5 flex-shrink-0 items-center justify-center rounded-sm hover:bg-foreground/[0.08] hover:text-foreground">
              <X className="size-3.5" />
            </button>
          )}
        </label>
      </div>
      <div data-dock-focus tabIndex={-1} className="flex min-h-0 flex-1 flex-col outline-none">
        <FilesTab
          ref={treeRef}
          worktreePath={worktreePath}
          onSelectFile={openFromTree}
          currentViewerFilePath={openPath}
          view={view}
          filter={filter}
          onCursorChange={setCursor}
          onLeaveFilter={leaveFilter}
          onPathRemoved={onPathRemoved}
          className="min-h-0 flex-1"
        />
      </div>
    </div>
  )

  const filePane = (
    <div className="min-h-0 min-w-0 flex-1 overflow-hidden" data-files-file-pane="">
      {openAsset ? (
        <AssetViewerBody asset={openAsset} headerStart={null} onClose={closeAsset} />
      ) : openPath ? (
        editorPath ? (
          <FilesCodeEditor key={editorPath} path={editorPath} onClose={closeFile} embedded={{ wrap: wordWrap, autosave, tabSize, onStatus: setSaveStatus }} />
        ) : (
          <FileViewerBody filePath={openPath} projectPath={worktreePath} headerStart={null} headerEnd={null} />
        )
      ) : (
        <div className="flex h-full min-w-0 flex-col items-center justify-center gap-1 px-6 text-center" data-files-empty="">
          <FolderOpen className="mb-3 size-6 text-muted-foreground" />
          <p className="text-body text-foreground">{t("macDock.files.emptyTitle")}</p>
          <p className="max-w-[18rem] text-caption text-muted-foreground">{t("macDock.files.emptyBody")}</p>
        </div>
      )}
    </div>
  )

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.shiftKey && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "y") { e.preventDefault(); toggleTree() }
      }}
      className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden outline-none"
    >
      {/* The bar: where the open file is, and the panel's controls */}
      <div className="flex h-9 flex-shrink-0 items-center gap-1 border-b border-hairline px-2" data-files-bar="">
        {backTo && (
          <BarButton label={t("macDock.files.backToChanges")} onClick={backToChanges}><FileDiff className="size-4" /></BarButton>
        )}
        <div className="flex flex-shrink-0 items-center">
          <BarButton label={t("macDock.files.stepBack")} tip={canBack ? t("macDock.files.backTo", { name: backName }) : t("macDock.files.back")} onClick={() => step(-1)} disabled={!canBack} data-files-step="back"><ChevronLeft className="size-4" /></BarButton>
          <BarButton label={t("macDock.files.stepForward")} tip={canForward ? t("macDock.files.forwardTo", { name: forwardName }) : t("macDock.files.forward")} onClick={() => step(1)} disabled={!canForward} data-files-step="forward"><ChevronRight className="size-4" /></BarButton>
        </div>
        <nav aria-label={t("macDock.files.crumbs")} data-files-crumbs="" className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden px-1 text-caption text-muted-foreground">
          {filter.trim() ? (
            <span className="truncate">{t("macDock.files.matchesIn", { name: rootName })}</span>
          ) : (
            crumbs.map((crumb, index) => {
              const last = index === crumbs.length - 1
              return (
                <Fragment key={`${index}:${crumb.path ?? "…"}`}>
                  {index > 0 && <span aria-hidden className="flex-shrink-0 opacity-60">/</span>}
                  {crumb.path === null ? (
                    <span className="flex-shrink-0">{crumb.name}</span>
                  ) : (
                    <button type="button" onClick={() => treeRef.current?.reveal(crumb.path!)} aria-current={last ? "location" : undefined} className={cn("min-w-0 truncate rounded-sm transition-colors hover:text-foreground", last ? "flex-shrink text-foreground" : "flex-shrink-[2]")}>
                      {crumb.name}
                    </button>
                  )}
                </Fragment>
              )
            })
          )}
        </nav>
        {saveStatus !== "saved" && editorPath && (
          <span className={cn("flex-shrink-0 text-meta", saveStatus === "error" || saveStatus === "conflict" ? "text-negative" : "text-muted-foreground")} aria-live="polite" data-files-status="">
            {t(`files.editor.status.${saveStatus}`)}
          </span>
        )}
        {hasFile && (
          <BarButton label={t("macDock.files.assetClose")} onClick={closeFile} data-files-close=""><X className="size-4" /></BarButton>
        )}
        <span aria-hidden className="mx-0.5 h-4 w-px flex-shrink-0 bg-hairline" />
        <BarButton label={t("macDock.files.view.collapseAll")} onClick={() => treeRef.current?.collapseAll()} data-files-collapse=""><ChevronsDownUp className="size-4" /></BarButton>
        <BarButton label={t("macDock.files.tree")} active={treeVisible} onClick={toggleTree} data-files-tree-toggle=""><ListTree className="size-4" /></BarButton>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" aria-label={t("macDock.files.more")} data-files-view="" className={BAR_BUTTON}>
              <MoreHorizontal className="size-4" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-80">
            <DropdownMenuItem onSelect={() => openSearch(true)}>{t("macDock.files.goToFile")}<DropdownMenuShortcut>⌘P</DropdownMenuShortcut></DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuCheckboxItem checked={treeVisible} onCheckedChange={() => toggleTree()}>{t("macDock.files.tree")}<DropdownMenuShortcut>⇧⌘Y</DropdownMenuShortcut></DropdownMenuCheckboxItem>
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                {t("macDock.files.treeSide")}
                <span className="ml-auto pl-3 text-muted-foreground">{t(side === "left" ? "macDock.files.sideLeft" : side === "right" ? "macDock.files.sideRight" : "macDock.files.sideAuto")}</span>
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                <DropdownMenuRadioGroup value={side} onValueChange={(next) => setSide(sanitizeSide(next))}>
                  <DropdownMenuRadioItem value="auto">{t("macDock.files.sideAuto")}</DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="left">{t("macDock.files.sideLeft")}</DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="right">{t("macDock.files.sideRight")}</DropdownMenuRadioItem>
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => treeRef.current?.collapseAll()}>{t("macDock.files.view.collapseAll")}</DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuCheckboxItem checked={wordWrap} onCheckedChange={(v) => setWordWrap(!!v)}>{t("macDock.files.wordWrap")}</DropdownMenuCheckboxItem>
            <DropdownMenuCheckboxItem checked={autosave} onCheckedChange={(v) => setAutosave(!!v)}>{t("macDock.files.autosave")}</DropdownMenuCheckboxItem>
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                {t("macDock.files.tabSize")}
                <span className="ml-auto pl-3 text-muted-foreground">{tabSize}</span>
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                <DropdownMenuRadioGroup value={String(tabSize)} onValueChange={(next) => setTabSize(sanitizeTab(Number(next)))}>
                  {TAB_SIZES.map((size) => <DropdownMenuRadioItem key={size} value={String(size)}>{size}</DropdownMenuRadioItem>)}
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
            <DropdownMenuSeparator />
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>{t("macDock.files.viewMenu")}</DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="w-56">
                <DropdownMenuLabel className="text-meta font-normal text-muted-foreground">{t("macDock.files.view.order")}</DropdownMenuLabel>
                <DropdownMenuRadioGroup value={view.by} onValueChange={(by) => setView({ by: by === "type" ? "type" : "name" })}>
                  <DropdownMenuRadioItem value="name">{t("macDock.files.view.byName")}</DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="type">{t("macDock.files.view.byType")}</DropdownMenuRadioItem>
                </DropdownMenuRadioGroup>
                <DropdownMenuSeparator />
                <DropdownMenuCheckboxItem checked={view.desc} onCheckedChange={(desc) => setView({ desc: !!desc })}>{t("macDock.files.view.reverse")}</DropdownMenuCheckboxItem>
                <DropdownMenuCheckboxItem checked={view.foldersFirst} onCheckedChange={(foldersFirst) => setView({ foldersFirst: !!foldersFirst })}>{t("macDock.files.view.foldersFirst")}</DropdownMenuCheckboxItem>
                <DropdownMenuCheckboxItem checked={view.showMuted} onCheckedChange={(showMuted) => setView({ showMuted: !!showMuted })}>{t("macDock.files.view.showService")}</DropdownMenuCheckboxItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={() => treeRef.current?.refresh()}>{t("macDock.files.view.refresh")}</DropdownMenuItem>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <div className={cn("flex min-h-0 min-w-0 flex-1", sideBySide ? "flex-row" : "flex-col")}>
        {showTree && treeFirst && tree}
        {showFilePane && filePane}
        {showTree && !treeFirst && tree}
      </div>
    </div>
  )
})
