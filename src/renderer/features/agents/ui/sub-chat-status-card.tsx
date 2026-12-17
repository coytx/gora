"use client"

import { useT } from "../../../lib/i18n"
import { useSetAtom } from "jotai"
import { ChevronDown } from "../../../icons/gora"
import { AnimatePresence, motion } from "motion/react"
import { memo, useEffect, useMemo, useState } from "react"
import { Button } from "../../../components/ui/button"
import { useFileChangeListener } from "../../../lib/hooks/use-file-change-listener"
import { trpc } from "../../../lib/trpc"
import { cn } from "../../../lib/utils"
import {
  agentsFocusedDiffFileAtom,
  filteredDiffFilesAtom,
  filteredSubChatIdAtom,
  type SubChatFileChange,
} from "../atoms"
import { useDock } from "../../dock/use-dock"
import { getFileIconByExtension } from "../mentions/agents-file-mention"

// Animated dots component that cycles through ., .., ...
function AnimatedDots() {
  const [dotCount, setDotCount] = useState(1)

  useEffect(() => {
    const interval = setInterval(() => {
      setDotCount((prev) => (prev % 3) + 1)
    }, 400)
    return () => clearInterval(interval)
  }, [])

  return <span className="inline-block w-[1em] text-left">{".".repeat(dotCount)}</span>
}

interface SubChatStatusCardProps {
  chatId: string // Parent chat ID for per-chat diff sidebar state
  subChatId: string // Sub-chat ID for filtering (used when Review is clicked)
  isStreaming: boolean
  isCompacting?: boolean
  changedFiles: SubChatFileChange[]
  worktreePath?: string | null // For git status check to hide committed files
  /** Whether there's a queue card above this one - affects border radius */
  hasQueueCardAbove?: boolean
}

export const SubChatStatusCard = memo(function SubChatStatusCard({
  chatId,
  subChatId,
  isStreaming,
  isCompacting,
  changedFiles,
  worktreePath,
  hasQueueCardAbove = false,
}: SubChatStatusCardProps) {
  const t = useT()
  const isBusy = isStreaming || isCompacting
  const [isExpanded, setIsExpanded] = useState(false)
  // Rule 10: «Проверить» and a file row open «Изменения» (with that file)
  const { openPanel } = useDock({ chatId })
  const setFilteredDiffFiles = useSetAtom(filteredDiffFilesAtom)
  const setFilteredSubChatId = useSetAtom(filteredSubChatIdAtom)
  const setFocusedDiffFile = useSetAtom(agentsFocusedDiffFileAtom)

  // Listen for file changes from Claude Write/Edit tools
  useFileChangeListener(worktreePath)

  // Fetch git status to filter out committed files
  const { data: gitStatus } = trpc.changes.getStatus.useQuery(
    { worktreePath: worktreePath || "", defaultBranch: "main" },
    {
      enabled: !!worktreePath && changedFiles.length > 0 && !isBusy,
      // No polling - updates triggered by file-changed events from Claude tools
      staleTime: 30000,
      placeholderData: (prev) => prev,
    },
  )

  // Filter changedFiles to only include files that are still uncommitted
  const uncommittedFiles = useMemo(() => {
    // If no git status yet, no worktreePath, or still busy - show all files
    if (!gitStatus || !worktreePath || isBusy) {
      return changedFiles
    }

    // Build set of all uncommitted file paths from git status
    const uncommittedPaths = new Set<string>()
    // Safely iterate - arrays might be undefined in edge cases
    if (gitStatus.staged) {
      for (const file of gitStatus.staged) {
        uncommittedPaths.add(file.path)
      }
    }
    if (gitStatus.unstaged) {
      for (const file of gitStatus.unstaged) {
        uncommittedPaths.add(file.path)
      }
    }
    if (gitStatus.untracked) {
      for (const file of gitStatus.untracked) {
        uncommittedPaths.add(file.path)
      }
    }

    // Filter changedFiles to only include files that are still uncommitted
    return changedFiles.filter((file) => uncommittedPaths.has(file.displayPath))
  }, [changedFiles, gitStatus, worktreePath, isBusy])

  // Calculate totals from uncommitted files only
  const totals = useMemo(() => {
    let additions = 0
    let deletions = 0
    for (const file of uncommittedFiles) {
      additions += file.additions
      deletions += file.deletions
    }
    return { additions, deletions, fileCount: uncommittedFiles.length }
  }, [uncommittedFiles])

  // Check if there's expandable content (only files now)
  const hasExpandableContent = uncommittedFiles.length > 0

  // Only show when there are files to review; the composer already shows run state and Stop.
  if (uncommittedFiles.length === 0) {
    return null
  }

  const handleReview = () => {
    // Set filter to only show files from this sub-chat
    // Use displayPath (relative path) to match git diff paths
    const filePaths = uncommittedFiles.map((f) => f.displayPath)
    setFilteredDiffFiles(filePaths.length > 0 ? filePaths : null)
    // Also set subchat ID filter for ChangesPanel - use the prop, not activeSubChatId from store
    setFilteredSubChatId(subChatId)
    openPanel("changes")
  }

  return (
    <div
      className={cn(
        // The frame (border, radius, background) belongs to the stack wrapper in chat-view-inner
        "overflow-hidden flex flex-col",
      )}
    >
      {/* Header - at top */}
      <div
        role="button"
        tabIndex={0}
        onClick={() => hasExpandableContent && setIsExpanded(!isExpanded)}
        onKeyDown={(e) => {
          if (hasExpandableContent && (e.key === "Enter" || e.key === " ")) {
            e.preventDefault()
            setIsExpanded(!isExpanded)
          }
        }}
        aria-expanded={hasExpandableContent ? isExpanded : undefined}
        aria-label={isExpanded ? t("chat.statusCard.collapseDetails") : t("chat.statusCard.expandDetails")}
        className={cn(
          "flex items-center justify-between pr-1 pl-3 h-8 transition-colors rounded-sm",
          hasExpandableContent ? "cursor-pointer hover:bg-muted/50" : "cursor-default"
        )}
      >
        <div className="flex items-center gap-2 text-meta flex-1 min-w-0">
          {/* Expand/Collapse chevron - only show when there are files to expand */}
          {hasExpandableContent && (
            <ChevronDown
              className={cn(
                "w-4 h-4 text-muted-foreground transition-transform duration-200",
                !isExpanded && "-rotate-90",
              )}
            />
          )}

          {/* Streaming indicator */}
          {isBusy && (
            <span className="text-meta text-muted-foreground">
              {isCompacting ? t("chat.statusCard.compacting") : t("chat.statusCard.generating")}<AnimatedDots />
            </span>
          )}

          {/* File count and stats - only show when not streaming */}
          {!isBusy && (
            <span className="text-meta text-muted-foreground">
              {totals.fileCount} {totals.fileCount === 1 ? "file" : "files"}
              {(totals.additions > 0 || totals.deletions > 0) && (
                <>
                  {" "}
                  <span className="text-positive">
                    +{totals.additions}
                  </span>{" "}
                  <span className="text-negative">
                    -{totals.deletions}
                  </span>
                </>
              )}
            </span>
          )}
        </div>

        {/* Right side: buttons */}
        <div className="flex items-center gap-2 flex-shrink-0">
          {/* Review button */}
          {uncommittedFiles.length > 0 && (
            <Button
              variant="secondary"
              size="sm"
              onClick={(e) => {
                e.stopPropagation()
                handleReview()
              }}
              className="h-6 px-3 text-meta font-medium rounded-md"
            >
              {t("chat.statusCard.review")}
            </Button>
          )}
        </div>
      </div>

      {/* Expanded content - files */}
      <AnimatePresence initial={false}>
        {isExpanded && hasExpandableContent && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.15, ease: [0.2, 0, 0, 1] }}
            className="overflow-hidden"
          >
            <div className="border-t border-border max-h-[200px] overflow-y-auto">
              {uncommittedFiles.map((file) => {
                const FileIcon = getFileIconByExtension(file.displayPath)

                const handleFileClick = () => {
                  // Set focus on this specific file (for scroll-to), then «Изменения» with it selected
                  setFocusedDiffFile(file.displayPath)
                  openPanel("changes", { reveal: { kind: "change", path: file.displayPath } })
                }

                const handleKeyDown = (e: React.KeyboardEvent) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault()
                    handleFileClick()
                  }
                }

                return (
                  <div
                    key={file.filePath}
                    role="button"
                    tabIndex={0}
                    onClick={handleFileClick}
                    onKeyDown={handleKeyDown}
                    aria-label={t("chat.statusCard.showChangesIn", { file: file.displayPath })}
                    className="flex items-center gap-2 px-3 py-1 text-meta hover:bg-muted/50 transition-colors cursor-pointer rounded-sm"
                  >
                    {FileIcon && (
                      <FileIcon className="w-4 h-4 flex-shrink-0 text-muted-foreground" />
                    )}
                    <span className="truncate flex-1 text-foreground">
                      {file.displayPath}
                    </span>
                    <span className="flex-shrink-0 text-positive">
                      +{file.additions}
                    </span>
                    <span className="flex-shrink-0 text-negative">
                      -{file.deletions}
                    </span>
                  </div>
                )
              })}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
})
