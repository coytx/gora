"use client"

import { useAtom, useAtomValue } from "jotai"
import { memo, useCallback, useEffect, useRef, useState, type RefObject } from "react"
import { toast } from "sonner"
import {
  Check,
  ChevronsDownUp,
  ChevronsUpDown,
  Columns2,
  ExternalLink,
  FolderOpen,
  GitBranch,
  GitMerge,
  GitPullRequest,
  MoreHorizontal,
  RefreshCw,
  Rows2,
  Square,
  Upload,
} from "../../../icons/gora"
import { Button } from "../../../components/ui/button"
import { confirmDialog } from "../../../components/ui/confirm-dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../../../components/ui/dropdown-menu"
import { Kbd } from "../../../components/ui/kbd"
import { Tooltip, TooltipContent, TooltipTrigger } from "../../../components/ui/tooltip"
import { usePRStatus } from "../../../hooks/usePRStatus"
import { preferredEditorAtom } from "../../../lib/atoms"
import { useResolvedHotkeyDisplay } from "../../../lib/hotkeys"
import { trpc } from "../../../lib/trpc"
import { cn } from "../../../lib/utils"
import { APP_META } from "../../../../shared/external-apps"
import { translate, useT } from "../../../lib/i18n"
import { isWebBuild } from "../../../lib/utils/platform"
import { diffViewModeAtom } from "../../agents/ui/agent-diff-view-shared"
import type { AgentDiffViewRef } from "../../agents/ui/agent-diff-view"
import { usePushAction } from "../../changes/hooks/use-push-action"
import { openProjectPublish } from "../../project-publish/publish-state"
import { showGitError } from "../../project-publish/show-git-error"
import { PRIcon } from "../../changes/components/pr-icon"
import { branchLine } from "./changes-model"

/** What the git menu can ask the chat to do (active-chat owns these). */
export interface GitBarActions {
  onReview?: () => void
  isReviewing?: boolean
  /** «Создать PR» straight through GitHub */
  onCreatePr?: () => void
  /** «Создать PR с помощью агента» */
  onCreatePrWithAI?: () => void
  isCreatingPr?: boolean
  onMergePr?: () => void
  isMergingPr?: boolean
  hasPrNumber?: boolean
  isPrOpen?: boolean
  hasMergeConflicts?: boolean
  onFixConflicts?: () => void
}

export interface ChangesGitBarProps {
  worktreePath: string
  currentBranch: string
  pushCount?: number
  pullCount?: number
  hasUpstream?: boolean
  /** The git service the project sends to; null: it is not published anywhere yet */
  remoteHost?: string | null
  /** Set for the owner only: «Опубликовать» and the errors open the project's GitHub window */
  publishProjectId?: string | null
  aheadOfDefault?: number
  behindDefault?: number
  hasChanges: boolean
  /** Refetch git status and the diff after a git action */
  onRefresh?: () => void
  actions?: GitBarActions
  diffViewRef: RefObject<AgentDiffViewRef | null>
  viewedCount: number
}

const commitCount = (n: number) => translate("macDock.git.commits", { count: n })

const ICON_BUTTON =
  "size-6 flex-shrink-0 rounded-sm p-0 text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground"

/**
 * The git line of «Изменения»: «main ↑2 ↓1 · wt-12», the PR, and «⋯» with everything the old diff header kept:
 * fetch, pull, push, merge from the default branch, PR, review, diff view options, folder and editor.
 */
export const ChangesGitBar = memo(function ChangesGitBar({
  worktreePath,
  currentBranch,
  pushCount = 0,
  pullCount = 0,
  hasUpstream = true,
  remoteHost,
  publishProjectId = null,
  aheadOfDefault = 0,
  behindDefault = 0,
  hasChanges,
  onRefresh,
  actions = {},
  diffViewRef,
  viewedCount,
}: ChangesGitBarProps) {
  const t = useT()
  const line = branchLine({ branch: currentBranch, pushCount, pullCount, hasUpstream, worktreePath })
  const [copied, setCopied] = useState(false)
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => void (copiedTimer.current && clearTimeout(copiedTimer.current)), [])

  const [viewMode, setViewMode] = useAtom(diffViewModeAtom)
  const preferredEditor = useAtomValue(preferredEditorAtom)
  const editorMeta = APP_META[preferredEditor]
  const openInEditorHotkey = useResolvedHotkeyDisplay("open-in-editor")
  const { pr } = usePRStatus({ worktreePath, refetchInterval: 30000 })

  const { data: branchData, refetch: refetchBranches } = trpc.changes.getBranches.useQuery(
    { worktreePath },
    { enabled: !!worktreePath },
  )
  const isDefaultBranch = !!currentBranch && currentBranch === branchData?.defaultBranch
  const defaultBranch = branchData?.defaultBranch || "main"

  const openInFinder = trpc.external.openInFinder.useMutation()
  const openInApp = trpc.external.openInApp.useMutation()
  const fail = (error: { message: string }) => showGitError(error.message, { projectId: publishProjectId, remoteHost })
  const fetchMutation = trpc.changes.fetch.useMutation({
    onSuccess: () => {
      refetchBranches()
      onRefresh?.()
      toast.success(t("macDock.git.fetched"))
    },
    onError: fail,
  })
  const pullMutation = trpc.changes.pull.useMutation({
    onSuccess: () => onRefresh?.(),
    onError: fail,
  })
  const forcePushMutation = trpc.changes.forcePush.useMutation({
    onSuccess: () => onRefresh?.(),
    onError: fail,
  })
  const mergeFromDefault = trpc.changes.mergeFromDefault.useMutation({
    onSuccess: () => onRefresh?.(),
    onError: fail,
  })
  const { push, isPending: isPushing } = usePushAction({ worktreePath, hasUpstream, projectId: publishProjectId, remoteHost, onSuccess: onRefresh })

  const copyBranch = useCallback(() => {
    if (!currentBranch) return
    void navigator.clipboard.writeText(currentBranch)
    setCopied(true)
    if (copiedTimer.current) clearTimeout(copiedTimer.current)
    copiedTimer.current = setTimeout(() => setCopied(false), 1500)
  }, [currentBranch])

  const forcePush = useCallback(async () => {
    const ok = await confirmDialog({
      title: t("macDock.git.forcePushTitle"),
      description: t("macDock.git.forcePushDescription"),
      confirmText: t("macDock.git.forcePushConfirm"),
      destructive: true,
    })
    if (ok) forcePushMutation.mutate({ worktreePath })
  }, [forcePushMutation, worktreePath, t])

  // `undefined` is an older server that does not say: treated as linked, as before
  const unlinked = remoteHost === null
  const canPush = !unlinked && (!hasUpstream || (pushCount > 0 && pullCount === 0))
  // A pull request opens on GitHub only
  const showPrCreate = hasUpstream && !pr && !isDefaultBranch && (remoteHost === undefined || remoteHost === "github.com")
  const prBlock =
    showPrCreate ||
    !!pr ||
    (actions.hasPrNumber && actions.isPrOpen && (actions.onMergePr || actions.onFixConflicts))

  return (
    <div
      className="flex h-8 flex-shrink-0 items-center gap-2 border-b border-hairline px-3"
      title={line.folder ? t("macDock.git.folder", { folder: line.folder }) : undefined}
    >
      <GitBranch className="size-4 shrink-0 text-muted-foreground" />
      <Tooltip open={copied ? true : undefined}>
        <TooltipTrigger asChild>
          <button
            type="button"
            onClick={copyBranch}
            className="min-w-0 truncate rounded-sm text-left font-mono text-meta text-foreground transition-colors hover:text-ink-secondary"
          >
            {line.branch}
          </button>
        </TooltipTrigger>
        <TooltipContent side="bottom">{copied ? t("macDock.git.copied") : t("macDock.git.copyBranch")}</TooltipContent>
      </Tooltip>
      {line.up && (
        <span className="shrink-0 font-mono text-meta tabular-nums text-muted-foreground" title={t("macDock.git.notPushed", { commits: commitCount(pushCount) })}>
          {line.up}
        </span>
      )}
      {line.down && (
        <span className="shrink-0 font-mono text-meta tabular-nums text-muted-foreground" title={t("macDock.git.needsPull", { commits: commitCount(pullCount) })}>
          {line.down}
        </span>
      )}
      {line.unpublished && !unlinked && <span className="shrink-0 text-meta text-muted-foreground">· {t("macDock.git.unpublished")}</span>}
      <span className="flex-1" />

      {unlinked && publishProjectId && (
        <button
          type="button"
          onClick={() => openProjectPublish(publishProjectId)}
          title={t("publish.entry.menuPublish")}
          data-changes-publish
          className="inline-flex h-6 shrink-0 items-center gap-1 rounded-full bg-foreground/[0.06] px-2.5 text-meta text-foreground transition-colors hover:bg-foreground/[0.1]"
        >
          <Upload className="size-3.5" />
          {t("publish.entry.publish")}
        </button>
      )}
      {pr && (
        <a
          href={pr.url}
          target="_blank"
          rel="noopener noreferrer"
          title={pr.title}
          className="inline-flex h-6 shrink-0 items-center gap-1 rounded-sm px-1 transition-colors hover:bg-foreground/[0.06]"
        >
          <PRIcon state={pr.state} className="size-4" />
          <span className="font-mono text-meta text-muted-foreground">#{pr.number}</span>
        </a>
      )}

      <DropdownMenu>
        <Tooltip>
          <TooltipTrigger asChild>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon" className={ICON_BUTTON} aria-label={t("macDock.git.menu")}>
                <MoreHorizontal className="size-4" />
              </Button>
            </DropdownMenuTrigger>
          </TooltipTrigger>
          <TooltipContent side="bottom">{t("macDock.git.more")}</TooltipContent>
        </Tooltip>
        <DropdownMenuContent align="end" className="w-64">
          {/* Sync */}
          {!unlinked && (
            <DropdownMenuItem onClick={() => fetchMutation.mutate({ worktreePath })} disabled={fetchMutation.isPending}>
              <RefreshCw className={cn("mr-2 size-4", fetchMutation.isPending && "animate-spin")} />
              {t("macDock.git.fetch")}
            </DropdownMenuItem>
          )}
          {publishProjectId && (
            <DropdownMenuItem onClick={() => openProjectPublish(publishProjectId)}>
              <Upload className="mr-2 size-4" />
              {t(unlinked ? "publish.entry.menuPublish" : "publish.entry.menuLinked")}
            </DropdownMenuItem>
          )}
          {hasUpstream && pullCount > 0 && (
            <DropdownMenuItem
              onClick={() => pullMutation.mutate({ worktreePath, autoStash: true })}
              disabled={pullMutation.isPending}
              className="justify-between"
            >
              <span>{t("macDock.git.pull")}</span>
              <span className="font-mono text-meta tabular-nums text-muted-foreground">↓{pullCount}</span>
            </DropdownMenuItem>
          )}
          {(canPush || isPushing) && (
            <DropdownMenuItem onClick={() => void push()} disabled={isPushing} className="justify-between">
              <span className="flex items-center">
                <Upload className="mr-2 size-4" />
                {hasUpstream ? t("macDock.git.push") : t("macDock.git.publish")}
              </span>
              {hasUpstream && <span className="font-mono text-meta tabular-nums text-muted-foreground">↑{pushCount}</span>}
            </DropdownMenuItem>
          )}
          {hasUpstream && pullCount > 0 && (
            <DropdownMenuItem
              onClick={forcePush}
              disabled={forcePushMutation.isPending}
              className="data-[highlighted]:bg-negative/10 data-[highlighted]:text-negative"
            >
              {t("macDock.git.forcePush")}
            </DropdownMenuItem>
          )}
          {!isDefaultBranch && hasUpstream && (
            <>
              <DropdownMenuItem
                onClick={() => mergeFromDefault.mutate({ worktreePath, useRebase: false })}
                disabled={mergeFromDefault.isPending || behindDefault === 0}
                className="justify-between"
              >
                <span className="flex items-center">
                  <GitMerge className="mr-2 size-4" />
                  {t("macDock.git.mergeFrom", { branch: defaultBranch })}
                </span>
                {behindDefault > 0 && <span className="font-mono text-meta tabular-nums text-muted-foreground">↓{behindDefault}</span>}
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={() => mergeFromDefault.mutate({ worktreePath, useRebase: true })}
                disabled={mergeFromDefault.isPending || behindDefault === 0}
              >
                <GitMerge className="mr-2 size-4" />
                {t("macDock.git.rebaseOnto", { branch: defaultBranch })}
              </DropdownMenuItem>
            </>
          )}

          {/* Pull request */}
          {prBlock && <DropdownMenuSeparator />}
          {showPrCreate && actions.onCreatePr && (
            <DropdownMenuItem onClick={actions.onCreatePr} disabled={actions.isCreatingPr || aheadOfDefault === 0} className="justify-between">
              <span className="flex items-center">
                <GitPullRequest className="mr-2 size-4" />
                {actions.isCreatingPr ? t("macDock.git.creating") : t("macDock.git.createPr")}
              </span>
              {aheadOfDefault > 0 && <span className="font-mono text-meta tabular-nums text-muted-foreground">↑{aheadOfDefault}</span>}
            </DropdownMenuItem>
          )}
          {showPrCreate && actions.onCreatePrWithAI && (
            <DropdownMenuItem onClick={actions.onCreatePrWithAI} disabled={actions.isCreatingPr}>
              <GitPullRequest className="mr-2 size-4" />
              {t("macDock.git.createPrWithAgent")}
            </DropdownMenuItem>
          )}
          {pr && (
            <DropdownMenuItem onClick={() => window.open(pr.url, "_blank")}>
              <ExternalLink className="mr-2 size-4" />
              {t("macDock.git.openPr", { number: pr.number })}
            </DropdownMenuItem>
          )}
          {actions.hasPrNumber && actions.isPrOpen && actions.onMergePr && !actions.hasMergeConflicts && (
            <DropdownMenuItem onClick={actions.onMergePr} disabled={actions.isMergingPr}>
              <GitMerge className="mr-2 size-4" />
              {actions.isMergingPr ? t("macDock.git.merging") : t("macDock.git.mergePr")}
            </DropdownMenuItem>
          )}
          {actions.hasPrNumber && actions.isPrOpen && actions.hasMergeConflicts && actions.onFixConflicts && (
            <DropdownMenuItem onClick={actions.onFixConflicts} className="text-warning">
              <GitMerge className="mr-2 size-4" />
              {t("macDock.git.fixConflicts")}
            </DropdownMenuItem>
          )}

          {/* Diff */}
          <DropdownMenuSeparator />
          {hasChanges && actions.onReview && (
            <DropdownMenuItem onClick={actions.onReview} disabled={actions.isReviewing}>
              {actions.isReviewing ? t("macDock.git.reviewing") : t("macDock.git.review")}
            </DropdownMenuItem>
          )}
          <DropdownMenuItem onClick={() => setViewMode("split")} className={cn(viewMode === "split" && "bg-muted")}>
            <Columns2 className="mr-2 size-4" />
            {t("macDock.git.split")}
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => setViewMode("unified")} className={cn(viewMode === "unified" && "bg-muted")}>
            <Rows2 className="mr-2 size-4" />
            {t("macDock.git.unified")}
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => diffViewRef.current?.expandAll()}>
            <ChevronsUpDown className="mr-2 size-4" />
            {t("macDock.git.expandFiles")}
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => diffViewRef.current?.collapseAll()}>
            <ChevronsDownUp className="mr-2 size-4" />
            {t("macDock.git.collapseFiles")}
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => diffViewRef.current?.markAllViewed()}>
            <Check className="mr-2 size-4" />
            {t("macDock.git.markAllViewed")}
          </DropdownMenuItem>
          {viewedCount > 0 && (
            <DropdownMenuItem onClick={() => diffViewRef.current?.markAllUnviewed()}>
              <Square className="mr-2 size-4" />
              {t("macDock.git.clearViewed")}
            </DropdownMenuItem>
          )}

          {/* Working copy: Finder and editors are this computer's, so a browser has neither */}
          {!isWebBuild() && <>
          <DropdownMenuSeparator />
          <DropdownMenuLabel className="truncate" title={worktreePath}>
            {t("macDock.git.folder", { folder: line.folder })}
          </DropdownMenuLabel>
          <DropdownMenuItem onClick={() => openInFinder.mutate(worktreePath)}>
            <FolderOpen className="mr-2 size-4" />
            {t("macDock.git.openInFinder")}
          </DropdownMenuItem>
          {worktreePath.includes(".gora/worktrees") && (
            <DropdownMenuItem
              onClick={() => openInApp.mutate({ path: worktreePath, app: preferredEditor })}
              className="justify-between"
            >
              {t("macDock.git.openInEditor", { editor: editorMeta.label })}
              {openInEditorHotkey && <Kbd className="normal-case font-sans">{openInEditorHotkey}</Kbd>}
            </DropdownMenuItem>
          )}
          </>}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
})
