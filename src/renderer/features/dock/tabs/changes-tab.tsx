"use client"

import { useAtom, useAtomValue, useSetAtom } from "jotai"
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { toast } from "sonner"
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../../../components/ui/alert-dialog"
import { Button } from "../../../components/ui/button"
import { cn } from "../../../lib/utils"
import { preferredEditorAtom } from "../../../lib/atoms"
import { trpc } from "../../../lib/trpc"
import { APP_META } from "../../../../shared/external-apps"
import { X } from "../../../icons/gora"
import {
  filteredDiffFilesAtom,
  filteredSubChatIdAtom,
  selectedCommitAtom,
  viewedFilesAtomFamily,
  type SelectedCommit,
} from "../../agents/atoms"
import { CommitDetails, DiffBody } from "../../agents/main/diff-sidebar-body"
import type { AgentDiffViewRef } from "../../agents/ui/agent-diff-view"
import type { ParsedDiffFile } from "../../agents/ui/agent-diff-view-shared"
import { FileListItem } from "../../changes/components/file-list-item"
import { HistoryView } from "../../changes/components/history-view"
import { useCommitActions } from "../../changes/components/commit-input/use-commit-actions"
import { usePushAction } from "../../changes/hooks/use-push-action"
import { openProjectPublish } from "../../project-publish/publish-state"
import { useIsOwner } from "../../structure/design/build/use-owner"
import { getSyncActionKind } from "../../changes/utils"
import {
  EMPTY_SELECTION,
  discardDialogText,
  discardTargets,
  getDisplayPath,
  getFileStatus,
  highlightRange,
  pickSelectedFile,
  reconcileHighlight,
  reconcileSelection,
  selectedPathsOf,
  selectionLabel,
  splitDiscard,
  steppedPath,
  toggleAll,
  toggleSelected,
  toggleViewed,
  type CommitSelection,
  type DiscardTarget,
} from "./changes-model"
import { ChangesCommitBar } from "./changes-commit-bar"
import { ChangesGitBar, type GitBarActions } from "./changes-git-bar"
import { patchChanges, type ChangesSegment } from "./chat-tab-store"
import { useChatContent } from "./tab-state"
import { useFocusOnRequest } from "./use-focus-on-request"
import { isSideBySide, useElementWidth } from "./use-element-width"
import { useEverTrue } from "./use-lazy-mount"
import { useDock } from "../use-dock"
import { useT } from "../../../lib/i18n"
import { isWebBuild } from "../../../lib/utils/platform"

export interface ChangesDiffStats {
  isLoading: boolean
  hasChanges: boolean
  fileCount: number
  additions: number
  deletions: number
}

export interface ChangesTabProps {
  chatId: string
  /** Null when the chat has no working copy: the tab is not applicable then */
  worktreePath: string | null
  /** True while this tab is the visible one of its half and the dock is open */
  visible: boolean
  currentBranch?: string
  repository?: unknown
  /** The chat's project: «Опубликовать» opens its GitHub window */
  projectId?: string | null
  // The diff data lives in active-chat (it survives chat switches and feeds the «+120 −34» chip)
  diffStats: ChangesDiffStats
  setDiffStats: (stats: ChangesDiffStats) => void
  diffContent: string | null
  setDiffContent: (content: string | null) => void
  parsedFileDiffs: ParsedDiffFile[] | null
  setParsedFileDiffs: (files: ParsedDiffFile[] | null) => void
  prefetchedFileContents: Record<string, string>
  setPrefetchedFileContents: (contents: Record<string, string>) => void
  /** Refetch the diff stats (called two seconds after a commit) */
  fetchDiffStats: () => void
  gitStatus?: {
    pushCount?: number
    pullCount?: number
    hasUpstream?: boolean
    /** The git service the project sends to; null: not published anywhere yet */
    remoteHost?: string | null
    ahead?: number
    behind?: number
    /** The folder is not a git repository: the tab says so instead of showing an empty diff. */
    notARepo?: boolean
  } | null
  isGitStatusLoading?: boolean
  /** Refetch git status and the diff after a git action or a commit */
  onRefresh?: () => void
  /** Review, pull request and merge: what the git menu asks of the chat */
  actions?: GitBarActions
  /** Sub-chats with the files each changed, for the «only this chat's changes» filter */
  subChats?: Array<{ id: string; name: string; filePaths: string[]; fileCount: number }>
}

/**
 * «Изменения»: the git line, «Изменения | История», the file list and the diff (side by side from 640 px, stacked
 * below) and at the foot the commit message with «Коммит» and «Коммит и пуш». Review and commit are one task, so
 * they share one tab. The diff stays mounted once shown: re-initialising it is slow.
 */
export const ChangesTab = memo(function ChangesTab(props: ChangesTabProps) {
  const t = useT()
  const {
    chatId,
    worktreePath,
    visible,
    currentBranch = "",
    repository,
    projectId = null,
    diffStats,
    setDiffStats,
    diffContent,
    setDiffContent,
    parsedFileDiffs,
    setParsedFileDiffs,
    prefetchedFileContents,
    setPrefetchedFileContents,
    fetchDiffStats,
    gitStatus,
    isGitStatusLoading = false,
    onRefresh,
    actions,
    subChats = [],
  } = props

  const rootRef = useRef<HTMLDivElement>(null)
  const diffViewRef = useRef<AgentDiffViewRef>(null)
  const sideBySide = isSideBySide(useElementWidth(rootRef))
  const mountedOnce = useEverTrue(visible)
  const [viewedCount, setViewedCount] = useState(0)

  // What the chat remembers (selected file, segment, commit draft) is in the dock's per-chat record; «Открыть X»
  // with a reveal writes the same record (a git badge selects a file, «← Изменения» comes back to it).
  const [content, updateContent] = useChatContent(chatId)
  const remembered = content.changes ?? {}
  const { openPanel } = useDock({ chatId })
  useFocusOnRequest("changes", rootRef, { chatId })

  const segment: ChangesSegment = remembered.segment ?? "changes"
  const setSegment = useCallback(
    (next: ChangesSegment) => updateContent((prev) => patchChanges(prev, { segment: next })),
    [updateContent],
  )

  // ---- files ------------------------------------------------------------------------------------------------
  const filteredSubChatId = useAtomValue(filteredSubChatIdAtom)
  const setFilteredSubChatId = useSetAtom(filteredSubChatIdAtom)
  const subChatFilter = useMemo(
    () => (filteredSubChatId ? subChats.find((sc) => sc.id === filteredSubChatId) ?? null : null),
    [filteredSubChatId, subChats],
  )
  const allFiles = parsedFileDiffs ?? []
  const files = useMemo(() => {
    if (!subChatFilter) return allFiles
    const allowed = new Set(subChatFilter.filePaths)
    return allFiles.filter((file) => allowed.has(getDisplayPath(file)))
    // eslint-disable-next-line react-hooks/exhaustive-deps -- allFiles is parsedFileDiffs ?? []
  }, [parsedFileDiffs, subChatFilter])
  const paths = useMemo(() => files.map(getDisplayPath), [files])
  const pathsKey = paths.join("\0")
  const hasChanges = diffStats.fileCount > 0 || allFiles.length > 0

  // ---- the file shown in the diff ---------------------------------------------------------------------------
  // The remembered file when the list still has it, else the first one. The fallback is not written back: a reveal
  // for a file that arrives with the next refresh must still find its place.
  const activeFile = pickSelectedFile(paths, remembered.selectedFile ?? null)
  const setDiffFilter = useSetAtom(filteredDiffFilesAtom)
  const selectFile = useCallback(
    (path: string) => {
      setDiffFilter([path])
      updateContent((prev) => patchChanges(prev, { selectedFile: path }))
    },
    [setDiffFilter, updateContent],
  )
  // AgentDiffView shows only the files of this atom
  useLayoutEffect(() => {
    if (visible) setDiffFilter(activeFile ? [activeFile] : null)
  }, [visible, activeFile, setDiffFilter])

  // ---- selection for commit ---------------------------------------------------------------------------------
  const [selection, setSelection] = useState<CommitSelection>(EMPTY_SELECTION)
  useEffect(() => {
    setSelection((prev) => reconcileSelection(prev, paths))
    // eslint-disable-next-line react-hooks/exhaustive-deps -- paths are keyed by pathsKey
  }, [pathsKey])
  const selectedPaths = useMemo(() => selectedPathsOf(selection, paths), [selection, paths])
  const allSelected = paths.length > 0 && selectedPaths.length === paths.length
  const selectionText = selectionLabel(selectedPaths.length, paths.length)

  const [viewedFiles, setViewedFiles] = useAtom(useMemo(() => viewedFilesAtomFamily(chatId), [chatId]))
  const preferredEditor = useAtomValue(preferredEditorAtom)
  const editorMeta = APP_META[preferredEditor]
  const openInFinder = trpc.external.openInFinder.useMutation()
  const openInApp = trpc.external.openInApp.useMutation()

  // ---- commit -----------------------------------------------------------------------------------------------
  const [draft, setDraft] = useState(remembered.commitDraft ?? "")
  const draftChat = useRef(chatId)
  useEffect(() => {
    // Another chat: its own draft
    if (draftChat.current === chatId) return
    draftChat.current = chatId
    setDraft(remembered.commitDraft ?? "")
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reads the new chat's draft once
  }, [chatId])
  useEffect(() => {
    if (draft === (remembered.commitDraft ?? "")) return
    const timer = setTimeout(() => updateContent((prev) => patchChanges(prev, { commitDraft: draft })), 400)
    return () => clearTimeout(timer)
  }, [draft, remembered.commitDraft, updateContent])

  const resetAfterCommit = useCallback(() => {
    setDraft("")
    updateContent((prev) => patchChanges(prev, { commitDraft: "", selectedFile: null }))
    setDiffFilter(null)
    setParsedFileDiffs(null)
    setDiffContent(null)
    setPrefetchedFileContents({})
    setDiffStats({ fileCount: 0, additions: 0, deletions: 0, isLoading: true, hasChanges: false })
    setSelection(EMPTY_SELECTION)
    setTimeout(fetchDiffStats, 2000)
  }, [
    updateContent,
    setDiffFilter,
    setParsedFileDiffs,
    setDiffContent,
    setPrefetchedFileContents,
    setDiffStats,
    fetchDiffStats,
  ])

  const hasUpstream = gitStatus?.hasUpstream ?? true
  const pushCount = gitStatus?.pushCount ?? 0
  const pullCount = gitStatus?.pullCount ?? 0
  const syncKind = getSyncActionKind({ hasUpstream, pullCount, pushCount, isSyncStatusLoading: isGitStatusLoading })

  const {
    commit,
    isPending: isCommitting,
    isGenerating,
  } = useCommitActions({
    worktreePath,
    chatId,
    onRefresh,
    onCommitSuccess: resetAfterCommit,
    onMessageGenerated: setDraft,
  })
  // The repository leaves under the owner's GitHub login: nobody else is offered that
  const isOwner = useIsOwner()
  const publishProjectId = isOwner ? projectId : null
  const remoteHost = gitStatus?.remoteHost
  const { push, isPending: isPushing } = usePushAction({ worktreePath, hasUpstream, projectId: publishProjectId, remoteHost, onSuccess: onRefresh })

  const handleCommit = useCallback(() => {
    void commit({ message: draft, filePaths: selectedPaths })
  }, [commit, draft, selectedPaths])
  const handleCommitAndPush = useCallback(async () => {
    const ok = await commit({ message: draft, filePaths: selectedPaths })
    if (!ok) return
    // Nowhere to send yet: the version is saved, and the window takes it from there
    if (remoteHost === null && publishProjectId) openProjectPublish(publishProjectId)
    else void push()
  }, [commit, draft, selectedPaths, push, remoteHost, publishProjectId])

  // ---- ⇧-click highlight, ↑ ↓, discard and «просмотрен» from the list ----------------------------------------
  const listRef = useRef<HTMLDivElement>(null)
  const [highlight, setHighlight] = useState<ReadonlySet<string>>(() => new Set())
  useEffect(() => {
    setHighlight((prev) => reconcileHighlight(prev, paths))
    // eslint-disable-next-line react-hooks/exhaustive-deps -- paths are keyed by pathsKey
  }, [pathsKey])
  const selectFromList = useCallback(
    (path: string) => {
      setHighlight((prev) => (prev.size === 0 ? prev : new Set()))
      selectFile(path)
      listRef.current?.focus({ preventScroll: true })
    },
    [selectFile],
  )
  // ⇧-click highlights the range from the shown file; the row's own click (select) does not run then
  const onListClickCapture = useCallback(
    (event: React.MouseEvent) => {
      if (!event.shiftKey) return
      const item = (event.target as Element).closest?.("[data-file-item]")
      const path = item?.getAttribute("title")
      if (!path || (event.target as Element).closest('[role="checkbox"]')) return
      event.preventDefault()
      event.stopPropagation()
      setHighlight(highlightRange(paths, activeFile, path))
    },
    [paths, activeFile],
  )
  const onListKeyDown = useCallback(
    (event: React.KeyboardEvent) => {
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return
      event.preventDefault()
      const next = steppedPath(paths, activeFile, event.key === "ArrowDown" ? 1 : -1)
      if (!next) return
      selectFromList(next)
      const items = listRef.current?.querySelectorAll<HTMLElement>("[data-file-item]")
      items?.[paths.indexOf(next)]?.scrollIntoView?.({ block: "nearest" })
    },
    [paths, activeFile, selectFromList],
  )

  const [discarding, setDiscarding] = useState<DiscardTarget[] | null>(null)
  const afterDiscard = useCallback(
    (message: string, discarded: readonly string[]) => {
      toast.success(message)
      setHighlight(new Set())
      setSelection((prev) => {
        const selected = new Set(prev.selected)
        for (const path of discarded) selected.delete(path)
        return { ...prev, selected }
      })
      onRefresh?.()
    },
    [onRefresh],
  )
  const failDiscard = useCallback((error: { message: string }) => {
    toast.error(t("macDock.changes.discard.failed", { message: error.message }))
  }, [t])
  const discardOne = trpc.changes.discardChanges.useMutation({ onError: failDiscard })
  const deleteOne = trpc.changes.deleteUntracked.useMutation({ onError: failDiscard })
  const discardMany = trpc.changes.discardMultipleChanges.useMutation({ onError: failDiscard })
  const deleteMany = trpc.changes.deleteMultipleUntracked.useMutation({ onError: failDiscard })
  const confirmDiscard = useCallback(async () => {
    const targets = discarding
    setDiscarding(null)
    if (!targets || targets.length === 0 || !worktreePath) return
    const { tracked, untracked } = splitDiscard(targets)
    try {
      if (targets.length === 1) {
        if (untracked.length === 1) await deleteOne.mutateAsync({ worktreePath, filePath: untracked[0] })
        else await discardOne.mutateAsync({ worktreePath, filePath: tracked[0] })
      } else {
        if (tracked.length > 0) await discardMany.mutateAsync({ worktreePath, filePaths: tracked })
        if (untracked.length > 0) await deleteMany.mutateAsync({ worktreePath, filePaths: untracked })
      }
    } catch {
      // onError already told the owner; whatever did go through is picked up by the refresh
      onRefresh?.()
      return
    }
    afterDiscard(
      targets.length === 1 && untracked.length === 1 ? t("macDock.changes.discard.fileDeleted") : t("macDock.changes.discard.done"),
      targets.map((t) => t.path),
    )
  }, [discarding, worktreePath, deleteOne, discardOne, discardMany, deleteMany, afterDiscard, onRefresh, t])
  const dialog = discarding && discarding.length > 0 ? discardDialogText(discarding) : null

  // ---- history ----------------------------------------------------------------------------------------------
  const [selectedCommit, setSelectedCommit] = useAtom(selectedCommitAtom)
  const handleCommitSelect = useCallback((commit: SelectedCommit) => setSelectedCommit(commit), [setSelectedCommit])

  // ---- callbacks for the diff -------------------------------------------------------------------------------
  const handleSelectNextFile = useCallback((path: string) => selectFile(path), [selectFile])

  if (!worktreePath) {
    return <div className="px-3 py-4 text-meta text-muted-foreground">{t("macDock.changes.noWorktree")}</div>
  }

  if (gitStatus?.notARepo) {
    return (
      <div data-changes-not-repo="" className="flex flex-col items-start gap-3 px-3 py-4 text-meta text-muted-foreground">
        <p>{t("macDock.changes.notRepo")}</p>
        {publishProjectId && <Button size="sm" onClick={() => openProjectPublish(publishProjectId)}>{t("publish.entry.menuPublish")}</Button>}
      </div>
    )
  }

  const showHistory = segment === "history"
  
  const list = (
    <div
      className={cn(
        "flex min-h-0 flex-col",
        sideBySide ? "h-full w-[280px] flex-shrink-0 border-r border-hairline" : "max-h-[40%] min-h-[96px] flex-none border-b border-hairline",
      )}
    >
      <div className="flex h-6 flex-shrink-0 items-center gap-2 px-3 pt-1">
        {selectionText && (
        <button
          type="button"
          onClick={() => setSelection((prev) => toggleAll(prev, paths))}
          aria-label={allSelected ? t("macDock.changes.deselectAll") : t("macDock.changes.selectAll")}
          className="min-w-0 truncate rounded-sm text-meta tabular-nums text-muted-foreground transition-colors hover:text-foreground"
        >
          {selectionText}
        </button>
        )}
        <span className="flex-1" />
        {subChatFilter && (
          <button
            type="button"
            onClick={() => setFilteredSubChatId(null)}
            title={t("macDock.changes.showAll")}
            className="inline-flex h-5 min-w-0 max-w-[140px] items-center gap-1 rounded-sm px-1 text-meta text-ink-secondary transition-colors hover:bg-foreground/[0.06]"
          >
            <span className="truncate">{subChatFilter.name}</span>
            <X className="size-3 shrink-0" />
          </button>
        )}
      </div>
      <div
        ref={listRef}
        data-dock-focus
        tabIndex={-1}
        aria-label={t("macDock.changes.changedFiles")}
        onClickCapture={onListClickCapture}
        onKeyDown={onListKeyDown}
        className="group/list min-h-0 flex-1 overflow-y-auto pb-1 outline-none"
      >
        {files.map((file) => {
          const path = getDisplayPath(file)
          const absolutePath = `${worktreePath}/${path}`
          const slash = path.lastIndexOf("/")
          return (
            <FileListItem
              key={file.key}
              filePath={path}
              fileName={slash >= 0 ? path.slice(slash + 1) : path}
              dirPath={slash >= 0 ? path.slice(0, slash) : ""}
              status={getFileStatus(file)}
              isSelected={path === activeFile || highlight.has(path)}
              isChecked={selection.selected.has(path)}
              isViewed={!!viewedFiles[file.key]?.viewed}
              isUntracked={file.isNewFile ?? false}
              quietCheckbox={allSelected}
              onSelect={() => selectFromList(path)}
              onToggleViewed={() => setViewedFiles(toggleViewed(viewedFiles, file.key))}
              onDiscard={() => setDiscarding(discardTargets(files, path, highlight))}
              onCheckboxChange={() => setSelection((prev) => toggleSelected(prev, path))}
              onCopyPath={async () => void (await navigator.clipboard.writeText(absolutePath))}
              onCopyRelativePath={async () => void (await navigator.clipboard.writeText(path))}
              onRevealInFinder={isWebBuild() ? undefined : () => openInFinder.mutate(absolutePath)}
              onOpenInFilePreview={() => {
                // «← Изменения» in «Файлы» leads back to the selection, so the selection is this file
                selectFile(path)
                openPanel("files", { reveal: { kind: "file", path: absolutePath, fromChanges: true } })
              }}
              onOpenInEditor={isWebBuild() ? undefined : () => openInApp.mutate({ path: absolutePath, app: preferredEditor })}
              editorLabel={editorMeta.label}
            />
          )
        })}
      </div>
    </div>
  )

  return (
    <div ref={rootRef} tabIndex={-1} className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-tl-background outline-none">
      <ChangesGitBar
        worktreePath={worktreePath}
        currentBranch={currentBranch}
        pushCount={pushCount}
        pullCount={pullCount}
        hasUpstream={hasUpstream}
        remoteHost={remoteHost}
        publishProjectId={publishProjectId}
        aheadOfDefault={gitStatus?.ahead ?? 0}
        behindDefault={gitStatus?.behind ?? 0}
        hasChanges={hasChanges}
        onRefresh={onRefresh}
        actions={actions}
        diffViewRef={diffViewRef}
        viewedCount={viewedCount}
      />

      {/* Изменения | История */}
      <div role="tablist" className="flex h-8 flex-shrink-0 items-center gap-4 border-b border-hairline px-3">
        {(
          [
            ["changes", t("macDock.changes.segmentChanges")],
            ["history", t("macDock.changes.segmentHistory")],
          ] as [ChangesSegment, string][]
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={segment === id}
            onClick={() => setSegment(id)}
            className={cn(
              "h-full border-b-2 text-caption transition-colors",
              segment === id ? "border-foreground text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            {label}
          </button>
        ))}
        <span className="flex-1" />
      </div>

      {/* Both segments stay mounted: the diff is slow to start, the history keeps its place */}
      <div className="relative min-h-0 flex-1">
        <div
          className={cn(
            "absolute inset-0 flex min-h-0 min-w-0",
            sideBySide ? "flex-row" : "flex-col",
            showHistory && "pointer-events-none invisible",
          )}
        >
          {files.length === 0 ? (
            <div className="px-3 py-4 text-meta text-muted-foreground">
              {diffStats.isLoading ? t("macDock.changes.checking") : subChatFilter ? t("macDock.changes.noneInChat") : t("macDock.changes.none")}
            </div>
          ) : (
            <>
              {list}
              <div className="relative min-h-0 min-w-0 flex-1 overflow-hidden">
                {mountedOnce && (
                  <DiffBody
                    key={chatId}
                    chatId={chatId}
                    worktreePath={worktreePath}
                    repository={repository}
                    diffContent={diffContent}
                    parsedFileDiffs={parsedFileDiffs}
                    prefetchedFileContents={prefetchedFileContents}
                    diffViewRef={diffViewRef}
                    onStatsChange={setDiffStats}
                    onSelectNextFile={handleSelectNextFile}
                    onViewedCountChange={setViewedCount}
                    initialSelectedFile={activeFile}
                  />
                )}
              </div>
            </>
          )}
        </div>

        <div
          className={cn(
            "absolute inset-0 flex min-h-0 min-w-0",
            sideBySide ? "flex-row" : "flex-col",
            !showHistory && "pointer-events-none invisible",
          )}
        >
          <div
            className={cn(
              "flex min-h-0 flex-col",
              sideBySide ? "h-full w-[280px] flex-shrink-0 border-r border-hairline" : "h-[45%] min-h-[96px] flex-none border-b border-hairline",
            )}
          >
            {(mountedOnce || showHistory) && (
              <HistoryView
                worktreePath={worktreePath}
                selectedCommitHash={selectedCommit?.hash}
                onCommitSelect={handleCommitSelect}
                pushCount={pushCount}
              />
            )}
          </div>
          <div className="min-h-0 min-w-0 flex-1 overflow-hidden">
            {selectedCommit ? (
              <CommitDetails worktreePath={worktreePath} commit={selectedCommit} />
            ) : (
              <div className="px-3 py-4 text-meta text-muted-foreground">{t("macDock.changes.pickCommit")}</div>
            )}
          </div>
        </div>
      </div>

      {!showHistory && files.length > 0 && (
        <ChangesCommitBar
          message={draft}
          onMessageChange={setDraft}
          selectedCount={selectedPaths.length}
          syncKind={syncKind}
          isBusy={isCommitting || isPushing}
          isGenerating={isGenerating}
          onCommit={handleCommit}
          onCommitAndPush={handleCommitAndPush}
        />
      )}

      {/* Confirmations are the one thing allowed over the dock (rule 7) */}
      <AlertDialog open={!!dialog} onOpenChange={(open) => !open && setDiscarding(null)}>
        <AlertDialogContent className="w-[400px]">
          <AlertDialogHeader>
            <AlertDialogTitle>{dialog?.title}</AlertDialogTitle>
          </AlertDialogHeader>
          <AlertDialogDescription asChild>
            <div className="px-5 pb-5">
              <p>{dialog?.body}</p>
              {discarding && discarding.length > 1 && (
                <ul className="mt-2 max-h-40 space-y-1 overflow-y-auto rounded-md bg-foreground/[0.04] p-2 font-mono text-meta">
                  {discarding.map((target) => (
                    <li key={target.path} className="truncate text-muted-foreground">
                      {target.path}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </AlertDialogDescription>
          <AlertDialogFooter>
            <Button variant="outline" size="sm" onClick={() => setDiscarding(null)}>
              {t("common.cancel")}
            </Button>
            <Button variant="destructive" size="sm" onClick={() => void confirmDiscard()}>
              {dialog?.action}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
})
