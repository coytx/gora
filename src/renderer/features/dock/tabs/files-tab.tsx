"use client"

import { Fragment, memo, useCallback, useMemo, useRef, useState } from "react"
import { useAtom } from "jotai"
import { ChevronLeft, ChevronRight, FileDiff, ListFilter, Search, Upload, X } from "../../../icons/gora"
import { Button } from "../../../components/ui/button"
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../../../components/ui/dropdown-menu"
import { IconAction } from "../../../components/ui/icon-action"
import { Tooltip, TooltipContent, TooltipTrigger } from "../../../components/ui/tooltip"
import { atomWithProfileStorage } from "../../../lib/profile-storage"
import { cn } from "../../../lib/utils"
import { useT } from "../../../lib/i18n"
import { usePhoneShell } from "../../mobile-shell/viewport"
import { FileViewerBody } from "../../file-viewer/components/file-viewer-body"
import { AssetViewerBody } from "./asset-viewer-body"
import { FilesTab, type FilesTabHandle } from "../../details-sidebar/sections/files-tab"
import { FilesDockDesktop, filesViewAtom } from "./files-dock-desktop"
import { DEFAULT_FILES_VIEW, crumbsOf, sanitizeFilesView, type FilesView } from "../../details-sidebar/sections/files-tree-lazy"
import { getFileName } from "../../file-viewer/utils/file-utils"
import { applyReveal, stepFilesHistory } from "../dock-model"
import { useDock } from "../use-dock"
import { canStepBack, canStepForward, stepTarget } from "./chat-tab-store"
import { absoluteInWorktree, relativeToWorktree } from "./files-model"
import { useChatContent } from "./tab-state"
import { useFocusOnRequest } from "./use-focus-on-request"
import { isSideBySide, useElementWidth } from "./use-element-width"

export interface FilesDockTabProps {
  chatId: string
  /** Null when the chat has no working copy: the tab is not applicable then */
  worktreePath: string | null
}

/** How the owner looks at the tree (order, folders first, service entries): one choice for every project of the profile. */
export { filesViewAtom }

const SMALL_BUTTON =
  "size-6 flex-shrink-0 rounded-sm p-0 text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground disabled:opacity-30"

/**
 * «Файлы»: the tree and the open file in one tab, side by side from 640 px, stacked below. Above the tree: one row
 * with the filter by name and the view menu (order, folders first, service entries), then the breadcrumbs of the entry
 * the cursor is on. The dock's own strip is the only header: this tab adds no title of its own. What is open, the ‹ ›
 * history and the «← Изменения» link are the chat's record in the dock (`files` of `gora:dock:chat:v1`), so
 * anything that opens a file (the tree, a chat link, ⌘P, a row of «Изменения») goes through «Открыть X» with a
 * `file` reveal and this tab only shows what the record says.
 */
const FilesDockPhone = memo(function FilesDockPhone({ chatId, worktreePath }: FilesDockTabProps) {
  const t = useT()
  const rootRef = useRef<HTMLDivElement>(null)
  const treeRef = useRef<FilesTabHandle>(null)
  const sideBySide = isSideBySide(useElementWidth(rootRef))
  const phone = usePhoneShell()
  const [filter, setFilter] = useState("")
  const [cursor, setCursor] = useState<string | null>(null)
  const [storedView, setStoredView] = useAtom(filesViewAtom)
  const view = useMemo(() => sanitizeFilesView(storedView), [storedView])
  const setView = useCallback((patch: Partial<FilesView>) => setStoredView({ ...view, ...patch }), [view, setStoredView])
  const filterRef = useRef<HTMLInputElement>(null)
  const leaveFilter = useCallback(() => setFilter(""), [])
  useFocusOnRequest("files", rootRef, { chatId })

  const [content, updateContent] = useChatContent(chatId)
  const { openPanel } = useDock({ chatId })
  const files = content.files
  const openPath = files?.openFile && worktreePath ? absoluteInWorktree(files.openFile, worktreePath) : (files?.openFile ?? null)

  const openFromTree = useCallback(
    (path: string) => updateContent((prev) => applyReveal(prev, { kind: "file", path })),
    [updateContent],
  )
  const step = useCallback((delta: -1 | 1) => updateContent((prev) => stepFilesHistory(prev, delta)), [updateContent])

  // «← Изменения» is there when the file was opened from a diff: it returns to the same selection
  const backTo = files?.backToChanges ?? null
  const backToChanges = useCallback(() => {
    if (backTo) openPanel("changes", { reveal: { kind: "change", path: backTo } })
  }, [backTo, openPanel])

  const canBack = canStepBack(content)
  const canForward = canStepForward(content)
  const backName = canBack ? getFileName(stepTarget(content, -1) ?? "") : ""
  const forwardName = canForward ? getFileName(stepTarget(content, 1) ?? "") : ""

  // On a phone an open file takes the whole screen (the tree is one tap away), instead of a stack of tree over viewer
  const closeFile = useCallback(
    () => updateContent((prev) => ({ ...prev, files: { ...prev.files, openFile: null, openAsset: null, backToChanges: null } })),
    [updateContent],
  )
  const headerStart = phone ? (
    <Button variant="ghost" size="icon" className="size-11 flex-shrink-0 rounded-md p-0 text-muted-foreground" onClick={closeFile} aria-label={t("phoneProject.sub.files")} data-phone-file-close="">
      <ChevronLeft className="size-5" />
    </Button>
  ) : (
    <>
      {backTo && (
        <IconAction label={t("macDock.files.backToChanges")} size="sm" onClick={backToChanges}>
          <FileDiff />
        </IconAction>
      )}
      <div className="flex flex-shrink-0 items-center">
        <Tooltip>
          <TooltipTrigger asChild>
            <Button variant="ghost" size="icon" className={SMALL_BUTTON} disabled={!canBack} onClick={() => step(-1)} aria-label={t("macDock.files.stepBack")}>
              <ChevronLeft className="size-4" />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="bottom">{canBack ? t("macDock.files.backTo", { name: backName }) : t("macDock.files.back")}</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button variant="ghost" size="icon" className={SMALL_BUTTON} disabled={!canForward} onClick={() => step(1)} aria-label={t("macDock.files.stepForward")}>
              <ChevronRight className="size-4" />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="bottom">{canForward ? t("macDock.files.forwardTo", { name: forwardName }) : t("macDock.files.forward")}</TooltipContent>
        </Tooltip>
      </div>
    </>
  )

  if (!worktreePath) {
    return <div className="px-3 py-4 text-meta text-muted-foreground">{t("macDock.files.noWorktree")}</div>
  }

  const openAsset = files?.openAsset ?? null
  const closeAsset = useCallback(
    () => updateContent((prev) => ({ ...prev, files: { ...prev.files, openAsset: null } })),
    [updateContent],
  )
  const hasFile = !!openPath || !!openAsset
  // The breadcrumbs: the entry under the cursor, else the open file
  const rootName = getFileName(worktreePath) || worktreePath
  const crumbs = crumbsOf(rootName, cursor ?? (openPath ? relativeToWorktree(openPath, worktreePath) : null), sideBySide || phone ? 2 : 3)
  // ✕ in the viewer's header: the tree gets the whole tab back (on a phone the «‹» on the left does that)
  const headerEnd = phone ? null : (
    <IconAction label={t("macDock.files.assetClose")} size="sm" onClick={closeFile} data-files-close="">
      <X />
    </IconAction>
  )
  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      className={cn("flex h-full min-h-0 min-w-0 overflow-hidden outline-none", sideBySide ? "flex-row" : "flex-col")}
    >
      {/* Tree */}
      <div
        className={cn(
          "flex min-h-0 min-w-0 flex-col",
          sideBySide
            ? "w-[280px] flex-shrink-0 border-r border-hairline"
            : hasFile
              ? phone
                ? "hidden"
                : "h-[40%] min-h-[120px] flex-shrink-0 border-b border-hairline"
              : "flex-1",
        )}
      >
        <div className={cn("flex flex-shrink-0 items-center gap-1 px-2", phone ? "h-12" : "h-9")} data-files-toolbar="">
          <label
            className={cn(
              "flex min-w-0 flex-1 items-center gap-1.5 rounded-md bg-foreground/[0.05] pl-2 pr-1 text-muted-foreground transition-colors focus-within:bg-foreground/[0.08]",
              phone ? "h-9" : "h-7",
            )}
          >
            <Search className="size-3.5 flex-shrink-0" />
            <input
              ref={filterRef}
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape" && filter) {
                  e.stopPropagation()
                  setFilter("")
                } else if (treeRef.current?.filterKey(e.key)) e.preventDefault()
              }}
              placeholder={t("macDock.files.filterPlaceholder")}
              aria-label={t("macDock.files.filterPlaceholder")}
              spellCheck={false}
              autoComplete="off"
              data-files-filter=""
              className={cn("min-w-0 flex-1 bg-transparent text-foreground outline-none placeholder:text-muted-foreground", phone ? "text-body" : "text-caption")}
            />
            {filter && (
              <button
                type="button"
                aria-label={t("macDock.files.filterClear")}
                onClick={() => {
                  setFilter("")
                  filterRef.current?.focus()
                }}
                className={cn("flex flex-shrink-0 items-center justify-center rounded-sm hover:bg-foreground/[0.08] hover:text-foreground", phone ? "size-7" : "size-5")}
              >
                <X className="size-3.5" />
              </button>
            )}
          </label>
          <IconAction label={t("shell.filesTab.upload.button")} size="sm" onClick={() => treeRef.current?.upload()} data-files-upload="">
            <Upload />
          </IconAction>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label={t("macDock.files.view.menu")}
                data-files-view=""
                className={cn(
                  "flex flex-shrink-0 items-center gap-1.5 rounded-md px-2 text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground data-[state=open]:bg-foreground/[0.06] data-[state=open]:text-foreground",
                  phone ? "h-9 text-body" : "h-7 text-caption",
                )}
              >
                <ListFilter className="size-4" />
                {t(view.by === "type" ? "macDock.files.view.byTypeShort" : "macDock.files.view.byNameShort")}
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-60">
              <DropdownMenuLabel className="text-meta font-normal text-muted-foreground">{t("macDock.files.view.order")}</DropdownMenuLabel>
              <DropdownMenuRadioGroup value={view.by} onValueChange={(by) => setView({ by: by === "type" ? "type" : "name" })}>
                <DropdownMenuRadioItem value="name">{t("macDock.files.view.byName")}</DropdownMenuRadioItem>
                <DropdownMenuRadioItem value="type">{t("macDock.files.view.byType")}</DropdownMenuRadioItem>
              </DropdownMenuRadioGroup>
              <DropdownMenuSeparator />
              <DropdownMenuCheckboxItem checked={view.desc} onCheckedChange={(desc) => setView({ desc: !!desc })}>
                {t("macDock.files.view.reverse")}
              </DropdownMenuCheckboxItem>
              <DropdownMenuCheckboxItem checked={view.foldersFirst} onCheckedChange={(foldersFirst) => setView({ foldersFirst: !!foldersFirst })}>
                {t("macDock.files.view.foldersFirst")}
              </DropdownMenuCheckboxItem>
              <DropdownMenuCheckboxItem checked={view.showMuted} onCheckedChange={(showMuted) => setView({ showMuted: !!showMuted })}>
                {t("macDock.files.view.showService")}
              </DropdownMenuCheckboxItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => treeRef.current?.collapseAll()}>{t("macDock.files.view.collapseAll")}</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => treeRef.current?.refresh()}>{t("macDock.files.view.refresh")}</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        {/* Where the cursor is: the project folder, then the folders down to the entry. A crumb shows its folder in the tree */}
        <nav
          aria-label={t("macDock.files.crumbs")}
          data-files-crumbs=""
          className={cn("flex flex-shrink-0 items-center gap-1.5 overflow-hidden border-b border-hairline px-3 text-muted-foreground", phone ? "h-9 text-caption" : "h-6 pb-1 text-meta")}
        >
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
                    <button
                      type="button"
                      onClick={() => treeRef.current?.reveal(crumb.path!)}
                      aria-current={last ? "location" : undefined}
                      className={cn("min-w-0 truncate rounded-sm transition-colors hover:text-foreground", last ? "flex-shrink text-foreground" : "flex-shrink-[2]")}
                    >
                      {crumb.name}
                    </button>
                  )}
                </Fragment>
              )
            })
          )}
        </nav>
        <div data-dock-focus tabIndex={-1} className="flex min-h-0 flex-1 flex-col outline-none">
          <FilesTab
            ref={treeRef}
            worktreePath={worktreePath}
            onSelectFile={openFromTree}
            currentViewerFilePath={openPath}
            view={view}
            filter={filter}
            touch={phone}
            onCursorChange={setCursor}
            onLeaveFilter={leaveFilter}
            className="min-h-0 flex-1"
          />
        </div>
      </div>

      {/* File */}
      {hasFile ? (
        <div className="min-h-0 min-w-0 flex-1 overflow-hidden">
          {openAsset ? (
            <AssetViewerBody asset={openAsset} headerStart={headerStart} onClose={closeAsset} />
          ) : (
            <FileViewerBody filePath={openPath!} projectPath={worktreePath} headerStart={headerStart} headerEnd={headerEnd} />
          )}
        </div>
      ) : (
        sideBySide && (
          <div className="flex min-w-0 flex-1 flex-col items-center justify-center gap-1 px-6 text-center">
            <p className="text-caption text-foreground">{t("macDock.files.pickFile")}</p>
            <p className="text-meta text-muted-foreground">{t("macDock.files.pickFileHint")}</p>
          </div>
        )
      )}
    </div>
  )
})

/** A desktop or tablet dock gets the editor-and-tree panel (files-dock-desktop.tsx); a phone keeps the one-column list. */
export const FilesDockTab = memo(function FilesDockTab(props: FilesDockTabProps) {
  const phone = usePhoneShell()
  return phone ? <FilesDockPhone {...props} /> : <FilesDockDesktop {...props} />
})
