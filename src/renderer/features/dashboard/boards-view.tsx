"use client"

import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from "react"
import { useAtom, useSetAtom } from "jotai"
import {
  Archive,
  ArrowLeft,
  ArrowRight,
  CalendarDays,
  CheckCircle2,
  ChevronRight,
  Circle,
  Cloud,
  Copy,
  ExternalLink,
  FolderInput,
  KanbanSquare,
  ListChecks,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
  Unplug,
  X,
  AlertTriangle,
} from "../../icons/gora"
import { toast } from "sonner"
import { trpc } from "../../lib/trpc"
import { cn } from "../../lib/utils"
import type { BoardChangedPayload } from "../../../shared/board-sync-events"
import { Button } from "../../components/ui/button"
import { Checkbox } from "../../components/ui/checkbox"
import { IconAction } from "../../components/ui/icon-action"
import { Input } from "../../components/ui/input"
import { Textarea } from "../../components/ui/textarea"
import { ACCENT_COLORS } from "../../components/ui/color-picker"
import { confirmDialog, usePrompt } from "../../components/ui/confirm-dialog"
import { deleteWithUndo } from "../../components/ui/undo-toast"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../components/ui/dialog"
import {
  DashboardHeader,
  DashHeaderNewButton,
} from "./dashboard-header"
import {
  dateTimeLocalToTimestamp,
  formatDateTimeLocal,
  parseParticipantIds,
} from "./boards-view-helpers"
import {
  boardRefreshDisposition,
  isBoardInteractionActive,
} from "./boards-sync-refresh"
import { DateTimeField } from "./time-field"
import { SubtaskChecklist } from "./subtask-checklist"
import { subtaskProgress, type SubtaskItem } from "./subtask-helpers"
import { EntityActionsButton, EntityContextMenu, type EntityAction } from "./entity-actions"
import { DatePicker } from "../../components/ui/date-picker"
import { useGuardedSetSection, useSectionOn } from "../modules/modules-state"
import { boardFocusAtom, calendarFocusAtom } from "./calendar-board-link"
import { dueLabel, dueTone, hasTimeOfDay, shiftDays, startOfLocalDay, toDueDate, type DueTone } from "./board-due"
import { useT, useIntlLocale } from "../../lib/i18n"
import type { Translate } from "../../../shared/i18n"

const DRAG_TYPE = "application/x-gora-board-task"

/** Move a task to `columnId` at `position`, renumbering affected columns. */
function reorderTasksOptimistic<
  T extends { id: string; columnId: string; position: number },
>(old: T[], vars: { id: string; columnId: string; position: number }): T[] {
  const moving = old.find((t) => t.id === vars.id)
  if (!moving) return old
  const sourceColumnId = moving.columnId
  const others = old.filter((t) => t.id !== vars.id)
  const target = others
    .filter((t) => t.columnId === vars.columnId)
    .sort((a, b) => a.position - b.position)
  const insertAt = Math.max(0, Math.min(vars.position, target.length))
  target.splice(insertAt, 0, { ...moving, columnId: vars.columnId })
  const nextPositions = new Map<string, number>()
  target.forEach((t, index) => nextPositions.set(t.id, index))
  if (sourceColumnId !== vars.columnId) {
    others
      .filter((t) => t.columnId === sourceColumnId)
      .sort((a, b) => a.position - b.position)
      .forEach((t, index) => nextPositions.set(t.id, index))
  }
  const rest = others.filter((t) => t.columnId !== vars.columnId)
  return [...rest, ...target].map((t) => {
    const position = nextPositions.get(t.id)
    return position === undefined || position === t.position
      ? t
      : { ...t, position }
  })
}

/** Swap `id` with its neighbour in `ids` (direction -1 = left/up, 1 = right/down). */
function moveId(ids: string[], id: string, direction: -1 | 1): string[] | null {
  const index = ids.indexOf(id)
  const target = index + direction
  if (index < 0 || target < 0 || target >= ids.length) return null
  const next = [...ids]
  next[index] = ids[target]!
  next[target] = id
  return next
}

type TaskRow = {
  id: string
  boardId: string
  columnId: string
  title: string
  description: string | null
  position: number
  dueDate: Date | string | number | null
  completed: number
  assigneeId: string | null
  participantIds: string
}

type BoardMemberRow = {
  id: string
  memberKey: string
  displayName: string
  isMe: number
}

type BoardRow = {
  id: string
  title: string
  description: string | null
  kind: string
  syncStatus: string
  color?: string | null
  archivedAt?: Date | string | number | null
  updatedAt?: Date | string | number | null
}

type ColumnRow = { id: string; title: string }

type TaskEditorForm = {
  title: string
  description: string
  dueDate: string
  /** Due that day without a time (stored as 00:00). */
  dueAllDay: boolean
  assigneeId: string
  participantIds: string[]
  completed: boolean
}

const SYNC_STATUS_KEY: Record<string, string> = {
  synced: "calendarBoards.boards.syncStatus.synced",
  offline: "calendarBoards.boards.syncStatus.offline",
  retrying: "calendarBoards.boards.syncStatus.retrying",
  conflict: "calendarBoards.boards.syncStatus.conflict",
  syncing: "calendarBoards.boards.syncStatus.syncing",
  blocked: "calendarBoards.boards.syncStatus.blocked",
}

const ENTITY_KEY: Record<string, string> = {
  board: "calendarBoards.boards.entity.board",
  column: "calendarBoards.boards.entity.column",
  task: "calendarBoards.boards.entity.task",
}

function formatDueDate(value: Date | string | number | null | undefined, locale: string): string | null {
  if (value == null) return null
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return null
  return date.toLocaleDateString(locale, {
    month: "short",
    day: "numeric",
  })
}

/** The dark theme's destructive and brand blue are too deep for small text, so chips lighten them. */
const OVERDUE_TEXT = "text-destructive dark:text-red-300"
const TODAY_TEXT = "text-primary dark:text-[hsl(228_100%_80%)]"

const DUE_TONE_CLASS: Record<DueTone, string> = {
  overdue: `bg-destructive/10 dark:bg-red-500/15 ${OVERDUE_TEXT}`,
  today: `bg-primary/10 dark:bg-primary/25 ${TODAY_TEXT}`,
  soon: "bg-foreground/[0.06] text-foreground",
  later: "bg-foreground/[0.04] text-muted-foreground",
  done: "bg-foreground/[0.04] text-muted-foreground",
}

/** Where a dragged card would land: before the card at `index` of `columnId`. */
type DropTarget = { columnId: string; index: number }

function ColorSwatch({ color }: { color: string | null | undefined }) {
  return <span aria-hidden="true" className={cn("inline-block size-3 shrink-0 rounded-full border border-border", !color && "bg-transparent")}
    style={color ? { backgroundColor: color, borderColor: color } : undefined} />
}

type BoardCountsValue = { open: number; done: number; overdue: number; dueToday: number }

function BoardCounts({ counts }: { counts: BoardCountsValue | undefined }) {
  const t = useT()
  if (!counts || counts.open + counts.done === 0) {
    return <p className="mt-2 text-meta text-muted-foreground">{t("calendarBoards.boards.counts.noTasks")}</p>
  }
  if (counts.open === 0) {
    return <p className="mt-2 text-meta text-muted-foreground">{t("calendarBoards.boards.counts.allDone", { count: counts.done })}</p>
  }
  return (
    <p className="mt-2 flex flex-wrap items-center gap-x-2 text-meta tabular-nums text-muted-foreground">
      <span>{t("calendarBoards.boards.counts.open", { count: counts.open })}</span>
      {counts.overdue > 0 && <span className={OVERDUE_TEXT}>{t("calendarBoards.boards.counts.overdue", { count: counts.overdue })}</span>}
      {counts.dueToday > 0 && <span className={TODAY_TEXT}>{t("calendarBoards.boards.counts.dueToday", { count: counts.dueToday })}</span>}
    </p>
  )
}

export function BoardsView() {
  const t = useT()
  const locale = useIntlLocale()
  const utils = trpc.useUtils()
  const prompt = usePrompt()
  const { data: allBoards = [], isLoading } = trpc.boards.list.useQuery()

  const [selectedBoardId, setSelectedBoardId] = useState<string | null>(null)
  const [showNewBoard, setShowNewBoard] = useState(false)
  const [newBoardTitle, setNewBoardTitle] = useState("")
  const [newColumnTitle, setNewColumnTitle] = useState("")
  const [showNewColumn, setShowNewColumn] = useState(false)
  const [newTaskTitles, setNewTaskTitles] = useState<Record<string, string>>({})
  const [addingTaskFor, setAddingTaskFor] = useState<string | null>(null)
  const [draggingTaskId, setDraggingTaskId] = useState<string | null>(null)
  const [editingBoardTitle, setEditingBoardTitle] = useState(false)
  const [boardTitleDraft, setBoardTitleDraft] = useState("")
  const [editingColumnId, setEditingColumnId] = useState<string | null>(null)
  const [columnTitleDraft, setColumnTitleDraft] = useState("")
  const [editingTask, setEditingTask] = useState<TaskRow | null>(null)
  const [taskForm, setTaskForm] = useState<TaskEditorForm | null>(null)
  const [newMemberName, setNewMemberName] = useState("")
  const [showRemoteConnect, setShowRemoteConnect] = useState(false)
  const [remoteShareUrl, setRemoteShareUrl] = useState("")
  const [remoteBearer, setRemoteBearer] = useState("")
  const [deferredBoardRefreshId, setDeferredBoardRefreshId] = useState<string | null>(null)
  const [showArchived, setShowArchived] = useState(false)
  // Remote entities are deleted only when their undo toast expires; hide them meanwhile.
  const [pendingDeletion, setPendingDeletion] = useState<Set<string>>(() => new Set())
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null)
  const [newTaskDue, setNewTaskDue] = useState<Record<string, Date | null>>({})
  /** Task whose editor opens once its board has loaded (a hand-off from the calendar). */
  const [pendingTaskFocus, setPendingTaskFocus] = useState<string | null>(null)
  const [boardFocus, setBoardFocus] = useAtom(boardFocusAtom)
  const setCalendarFocus = useSetAtom(calendarFocusAtom)
  const setDashboardSection = useGuardedSetSection()
  const calendarOn = useSectionOn("calendar")
  const todayRange = useMemo(() => {
    const start = startOfLocalDay(new Date())
    return { todayStart: start.getTime(), todayEnd: shiftDays(start, 1).getTime() - 1 }
  }, [])
  const { data: boardSummary = {} } = trpc.boards.summary.useQuery(todayRange)

  const hide = useCallback((id: string, hidden: boolean) => {
    setPendingDeletion((previous) => {
      const next = new Set(previous)
      if (hidden) next.add(id)
      else next.delete(id)
      return next
    })
  }, [])

  const boards = useMemo(
    () => (allBoards as BoardRow[]).filter((board) => !pendingDeletion.has(board.id)),
    [allBoards, pendingDeletion],
  )
  const activeBoards = useMemo(() => boards.filter((board) => !board.archivedAt), [boards])
  const archivedBoards = useMemo(() => boards.filter((board) => board.archivedAt), [boards])
  const selectedBoard = boards.find((b) => b.id === selectedBoardId) ?? null
  const boardInteractionActive = isBoardInteractionActive({
    addingTaskFor,
    editingTaskId: editingTask?.id ?? null,
    taskFormOpen: taskForm !== null,
    draggingTaskId,
    editingBoardTitle,
    editingColumnId,
    columnFormOpen: showNewColumn,
  })
  const boardQueryOptions = {
    enabled: !!selectedBoardId,
    refetchInterval: false,
    refetchOnWindowFocus: !boardInteractionActive,
  } as const

  const { data: allColumns = [], isLoading: columnsLoading } = trpc.boards.columnsList.useQuery(
    { boardId: selectedBoardId! },
    boardQueryOptions,
  )
  const columns = useMemo(
    () => (allColumns as ColumnRow[]).filter((column) => !pendingDeletion.has(column.id)),
    [allColumns, pendingDeletion],
  )

  const { data: allTasks = [], isLoading: tasksLoading } = trpc.boards.tasksList.useQuery(
    { boardId: selectedBoardId! },
    boardQueryOptions,
  )
  const tasks = useMemo(
    () => (allTasks as TaskRow[]).filter((task) => !pendingDeletion.has(task.id)),
    [allTasks, pendingDeletion],
  )

  const { data: allSubtasks = [] } = trpc.boards.subtasksList.useQuery(
    { boardId: selectedBoardId! },
    boardQueryOptions,
  )
  const subtasksByTask = useMemo(() => {
    const map = new Map<string, SubtaskItem[]>()
    for (const item of allSubtasks as SubtaskItem[]) {
      const list = map.get(item.taskId)
      if (list) list.push(item)
      else map.set(item.taskId, [item])
    }
    return map
  }, [allSubtasks])

  const { data: members = [] } = trpc.boards.membersList.useQuery(
    { boardId: selectedBoardId! },
    boardQueryOptions,
  )
  const { data: remoteConflicts = [] } = trpc.boards.remoteConflictsList.useQuery(
    { boardId: selectedBoardId! },
    { enabled: Boolean(selectedBoard?.kind === "remote") },
  )
  const { data: remoteSyncStatus } = trpc.boards.remoteSyncStatus.useQuery(
    { boardId: selectedBoardId! },
    { enabled: Boolean(selectedBoard?.kind === "remote") },
  )

  const tasksByColumn = useMemo(() => {
    const map = new Map<string, TaskRow[]>()
    for (const col of columns) map.set(col.id, [])
    for (const task of tasks) {
      const list = map.get(task.columnId)
      if (list) list.push(task)
      else map.set(task.columnId, [task])
    }
    for (const list of map.values()) {
      list.sort((a, b) => a.position - b.position)
    }
    return map
  }, [columns, tasks])

  const invalidateBoardLists = useCallback((boardId?: string) => {
    void utils.boards.list.invalidate()
    void utils.boards.summary.invalidate()
    // Tasks with a due date are calendar entries too.
    void utils.calendar.entriesList.invalidate()
    const id = boardId ?? selectedBoardId
    if (id) {
      void utils.boards.columnsList.invalidate({ boardId: id })
      void utils.boards.tasksList.invalidate({ boardId: id })
      void utils.boards.subtasksList.invalidate()
      void utils.boards.membersList.invalidate({ boardId: id })
      void utils.boards.remoteConflictsList.invalidate({ boardId: id })
      void utils.boards.remoteSyncStatus.invalidate({ boardId: id })
    }
  }, [selectedBoardId, utils])

  const onError = (fallback: string) => (err: { message?: string }) => toast.error(err.message || fallback)

  const createBoard = trpc.boards.create.useMutation({
    onSuccess: (board) => {
      invalidateBoardLists()
      setShowNewBoard(false)
      setNewBoardTitle("")
      setSelectedBoardId(board.id)
      toast.success(t("calendarBoards.boards.boardCreated"))
    },
    onError: onError(t("calendarBoards.boards.createFailed")),
  })

  // Errors of delete/restore are reported by the undo toast (deleteWithUndo).
  const deleteBoard = trpc.boards.delete.useMutation()
  const restoreBoard = trpc.boards.restore.useMutation()
  const archiveBoard = trpc.boards.archive.useMutation({
    onSuccess: () => invalidateBoardLists(),
    onError: onError(t("calendarBoards.boards.archiveFailed")),
  })
  const reorderBoards = trpc.boards.reorder.useMutation({
    onSuccess: () => invalidateBoardLists(),
    onError: onError(t("calendarBoards.boards.reorderBoardsFailed")),
  })

  const updateBoard = trpc.boards.update.useMutation({
    onSuccess: () => {
      invalidateBoardLists()
      setEditingBoardTitle(false)
    },
    onError: onError(t("calendarBoards.boards.updateBoardFailed")),
  })

  const createColumn = trpc.boards.columnsCreate.useMutation({
    onSuccess: () => {
      invalidateBoardLists()
      setShowNewColumn(false)
      setNewColumnTitle("")
    },
    onError: onError(t("calendarBoards.boards.addColumnFailed")),
  })

  const deleteColumn = trpc.boards.columnsDelete.useMutation()
  const restoreColumn = trpc.boards.columnsRestore.useMutation()
  const reorderColumns = trpc.boards.columnsReorder.useMutation({
    onSuccess: () => invalidateBoardLists(),
    onError: onError(t("calendarBoards.boards.reorderColumnsFailed")),
  })

  const updateColumn = trpc.boards.columnsUpdate.useMutation({
    onSuccess: () => {
      invalidateBoardLists()
      setEditingColumnId(null)
    },
    onError: onError(t("calendarBoards.boards.renameColumnFailed")),
  })

  const createTask = trpc.boards.tasksCreate.useMutation({
    onSuccess: (_data, vars) => {
      invalidateBoardLists()
      setNewTaskTitles((prev) => ({ ...prev, [vars.columnId]: "" }))
      setNewTaskDue((prev) => ({ ...prev, [vars.columnId]: null }))
      setAddingTaskFor(null)
    },
    onError: onError(t("calendarBoards.boards.addTaskFailed")),
  })

  const updateTask = trpc.boards.tasksUpdate.useMutation({
    onSuccess: () => {
      invalidateBoardLists()
    },
    onError: onError(t("calendarBoards.boards.updateTaskFailed")),
  })

  const deleteTask = trpc.boards.tasksDelete.useMutation()
  const restoreTask = trpc.boards.tasksRestore.useMutation()
  const duplicateTask = trpc.boards.tasksDuplicate.useMutation({
    onSuccess: () => {
      invalidateBoardLists()
      toast.success(t("calendarBoards.boards.taskDuplicated"))
    },
    onError: onError(t("calendarBoards.boards.duplicateTaskFailed")),
  })

  const moveTask = trpc.boards.tasksMove.useMutation({
    // Optimistic reorder so the card lands immediately; rolled back on error.
    onMutate: async (vars) => {
      const boardId = selectedBoardId
      if (!boardId) return undefined
      await utils.boards.tasksList.cancel({ boardId })
      const previous = utils.boards.tasksList.getData({ boardId })
      if (previous) {
        utils.boards.tasksList.setData(
          { boardId },
          reorderTasksOptimistic(previous, vars),
        )
      }
      return { boardId, previous }
    },
    onSuccess: () => {
      invalidateBoardLists()
    },
    onError: (err, _vars, context) => {
      if (context?.boardId) {
        utils.boards.tasksList.setData({ boardId: context.boardId }, context.previous)
      }
      toast.error(err.message || t("calendarBoards.boards.moveTaskFailed"))
    },
  })

  const createMember = trpc.boards.membersCreate.useMutation({
    onSuccess: () => {
      invalidateBoardLists()
      setNewMemberName("")
      toast.success(t("calendarBoards.boards.memberAdded"))
    },
    onError: onError(t("calendarBoards.boards.addMemberFailed")),
  })
  const remoteSync = trpc.boards.remoteSyncNow.useMutation({
    onSuccess: (result) => {
      invalidateBoardLists()
      if (result.status === "conflict") toast.error(t("calendarBoards.boards.remoteChangesNeedDecision"))
      else if (result.status === "blocked") toast.error(result.error ?? t("calendarBoards.boards.crmRejected"))
      else if (result.status !== "synced") toast.error(result.error ?? t("calendarBoards.boards.syncFailed"))
      else toast.success(result.push.delivered ? t("calendarBoards.boards.changesSynced") : t("calendarBoards.boards.boardUpToDate"))
    },
    onError: onError(t("calendarBoards.boards.syncFailed")),
  })
  const remoteConnect = trpc.boards.remoteConnect.useMutation({
    onSuccess: (result) => {
      setRemoteBearer("")
      setRemoteShareUrl("")
      setShowRemoteConnect(false)
      setSelectedBoardId(result.board.id)
      invalidateBoardLists(result.board.id)
      for (const warning of result.warnings) toast.warning(warning)
    },
    onError: onError(t("calendarBoards.boards.connectRemoteFailed")),
  })
  const remoteDisconnect = trpc.boards.remoteDisconnect.useMutation({
    onSuccess: () => {
      invalidateBoardLists()
      toast.success(t("calendarBoards.boards.remoteDisconnected"))
    },
    onError: (err, variables) => {
      if (err.data?.code === "PRECONDITION_FAILED" && !variables.force) {
        void confirmDialog({
          title: t("calendarBoards.boards.disconnectConfirm.title"),
          description: t("calendarBoards.boards.disconnectConfirm.description", { message: err.message }),
          confirmText: t("calendarBoards.boards.disconnectConfirm.confirm"),
          destructive: true,
        }).then((ok) => {
          if (ok) remoteDisconnect.mutate({ ...variables, force: true })
        })
        return
      }
      toast.error(err.message || t("calendarBoards.boards.disconnectRemoteFailed"))
    },
  })
  const resolveRemoteConflict = trpc.boards.remoteResolveConflict.useMutation({
    onSuccess: () => {
      invalidateBoardLists()
      void utils.calendar.entriesList.invalidate()
      void utils.calendar.eventsList.invalidate()
      toast.success(t("calendarBoards.boards.conflictResolved"))
    },
    onError: onError(t("calendarBoards.boards.resolveConflictFailed")),
  })

  // Read interaction state via ref so starting a drag doesn't resubscribe.
  const boardInteractionActiveRef = useRef(boardInteractionActive)
  boardInteractionActiveRef.current = boardInteractionActive

  useEffect(() => {
    return window.desktopApi.onBoardsChanged((payload: BoardChangedPayload) => {
      void utils.boards.list.invalidate()
      void utils.boards.remoteConflictsList.invalidate({ boardId: payload.boardId })
      void utils.boards.remoteSyncStatus.invalidate({ boardId: payload.boardId })
      const disposition = boardRefreshDisposition({
        eventBoardId: payload.boardId,
        selectedBoardId,
        interactionActive: boardInteractionActiveRef.current,
      })
      if (disposition === "defer") {
        setDeferredBoardRefreshId(payload.boardId)
      } else if (disposition === "refresh") {
        invalidateBoardLists(payload.boardId)
      }
    })
  }, [invalidateBoardLists, selectedBoardId, utils])

  useEffect(() => {
    if (boardInteractionActive || !deferredBoardRefreshId) return
    const boardId = deferredBoardRefreshId
    setDeferredBoardRefreshId(null)
    if (selectedBoardId === boardId) invalidateBoardLists(boardId)
  }, [
    deferredBoardRefreshId,
    invalidateBoardLists,
    selectedBoardId,
    boardInteractionActive,
  ])

  // «Открыть на доске» in the calendar: open the board, then the task.
  useEffect(() => {
    if (!boardFocus) return
    setSelectedBoardId(boardFocus.boardId)
    setPendingTaskFocus(boardFocus.taskId ?? null)
    setBoardFocus(null)
  }, [boardFocus, setBoardFocus])

  useEffect(() => {
    if (!pendingTaskFocus || tasksLoading || !selectedBoardId) return
    const task = tasks.find((item) => item.id === pendingTaskFocus)
    setPendingTaskFocus(null)
    if (task) openTaskEditor(task)
    else toast(t("calendarBoards.boards.taskNotFound"))
    // openTaskEditor only sets state; it is stable enough for a one-shot hand-off.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingTaskFocus, tasks, tasksLoading, selectedBoardId])

  function showInCalendar(task: TaskRow) {
    const due = toDueDate(task.dueDate)
    if (!due) return
    setCalendarFocus({ day: due.getTime() })
    setDashboardSection("calendar")
  }

  function setTaskDue(task: TaskRow, due: Date | null) {
    updateTask.mutate({ id: task.id, dueDate: due ? due.getTime() : null })
  }

  function handleCreateBoard() {
    const title = newBoardTitle.trim()
    if (!title || createBoard.isPending) return
    createBoard.mutate({ title })
  }

  function handleRemoteConnect() {
    const shareUrl = remoteShareUrl.trim()
    if (!shareUrl || remoteConnect.isPending) return
    remoteConnect.mutate({
      shareUrl,
      ...(remoteBearer.trim() ? { bearerToken: remoteBearer.trim() } : {}),
    })
  }

  function handleCreateColumn() {
    if (!selectedBoardId) return
    const title = newColumnTitle.trim()
    if (!title || createColumn.isPending) return
    createColumn.mutate({
      boardId: selectedBoardId,
      title,
      position: columns.length,
    })
  }

  function handleCreateTask(columnId: string) {
    if (!selectedBoardId) return
    const title = (newTaskTitles[columnId] ?? "").trim()
    if (!title || createTask.isPending) return
    const columnTasks = tasksByColumn.get(columnId) ?? []
    const due = newTaskDue[columnId]
    createTask.mutate({
      boardId: selectedBoardId,
      columnId,
      title,
      position: columnTasks.length,
      ...(due ? { dueDate: startOfLocalDay(due).getTime() } : {}),
    })
  }

  function saveBoardTitle() {
    const title = boardTitleDraft.trim()
    if (!selectedBoard || !title || updateBoard.isPending) return
    if (title === selectedBoard.title) {
      setEditingBoardTitle(false)
      return
    }
    updateBoard.mutate({ id: selectedBoard.id, title })
  }

  function saveColumnTitle(columnId: string, currentTitle: string) {
    const title = columnTitleDraft.trim()
    if (!title || updateColumn.isPending) return
    if (title === currentTitle) {
      setEditingColumnId(null)
      return
    }
    updateColumn.mutate({ id: columnId, title })
  }

  function openTaskEditor(task: TaskRow) {
    setEditingTask(task)
    const due = toDueDate(task.dueDate)
    setTaskForm({
      title: task.title,
      description: task.description ?? "",
      // A date without a time keeps 09:00 in the hidden time field, for when the owner adds one.
      dueDate: due && !hasTimeOfDay(due)
        ? formatDateTimeLocal(new Date(due.getFullYear(), due.getMonth(), due.getDate(), 9, 0))
        : formatDateTimeLocal(task.dueDate),
      dueAllDay: Boolean(due && !hasTimeOfDay(due)),
      assigneeId: task.assigneeId ?? "",
      participantIds: parseParticipantIds(task.participantIds),
      completed: Boolean(task.completed),
    })
  }

  function closeTaskEditor() {
    if (updateTask.isPending) return
    setEditingTask(null)
    setTaskForm(null)
    setNewMemberName("")
  }

  function saveTaskEditor() {
    if (!editingTask || !taskForm || updateTask.isPending) return
    const title = taskForm.title.trim()
    if (!title) return
    updateTask.mutate(
      {
        id: editingTask.id,
        title,
        description: taskForm.description.trim() || null,
        dueDate: (() => {
          const due = dateTimeLocalToTimestamp(taskForm.dueDate)
          return due !== null && taskForm.dueAllDay ? startOfLocalDay(new Date(due)).getTime() : due
        })(),
        assigneeId: taskForm.assigneeId || null,
        participantIds: [...new Set(taskForm.participantIds)],
        completed: taskForm.completed ? 1 : 0,
      },
      {
        onSuccess: () => {
          setEditingTask(null)
          setTaskForm(null)
          setNewMemberName("")
        },
      },
    )
  }

  function addMember() {
    const displayName = newMemberName.trim()
    if (!selectedBoardId || !displayName || createMember.isPending) return
    createMember.mutate({
      boardId: selectedBoardId,
      displayName,
      memberKey: `local-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    })
  }

  // ── Management actions ─────────────────────────────────────────────

  async function renameBoard(board: BoardRow) {
    const title = await prompt({
      title: t("calendarBoards.boards.renameBoard"),
      defaultValue: board.title,
      placeholder: t("calendarBoards.boards.boardName"),
      confirmText: t("common.save"),
    })
    const trimmed = title?.trim()
    if (!trimmed || trimmed === board.title) return
    updateBoard.mutate({ id: board.id, title: trimmed })
  }

  function removeBoard(board: BoardRow) {
    if (selectedBoardId === board.id) setSelectedBoardId(null)
    const label = t("calendarBoards.boards.boardLabel", { title: board.title })
    if (board.kind === "remote") {
      // Remote boards drop their local mirror + credentials: only delete once the undo window passes.
      hide(board.id, true)
      void deleteWithUndo({
        label,
        description: t("calendarBoards.boards.remoteDeleteDescription"),
        deferred: true,
        run: async () => {
          try {
            await deleteBoard.mutateAsync({ id: board.id })
          } finally {
            hide(board.id, false)
            invalidateBoardLists()
          }
        },
        onUndone: () => hide(board.id, false),
      })
      return
    }
    void deleteWithUndo({
      label,
      run: async () => {
        await deleteBoard.mutateAsync({ id: board.id })
        invalidateBoardLists()
      },
      undo: async () => {
        await restoreBoard.mutateAsync({ id: board.id })
      },
      onUndone: () => invalidateBoardLists(),
    })
  }

  function moveBoard(board: BoardRow, direction: -1 | 1) {
    const ids = moveId(activeBoards.map((item) => item.id), board.id, direction)
    if (!ids) return
    reorderBoards.mutate({ ids: [...ids, ...archivedBoards.map((item) => item.id)] })
  }

  function boardActions(board: BoardRow, options: { inList: boolean }): EntityAction[] {
    const remote = board.kind === "remote"
    const archived = Boolean(board.archivedAt)
    const index = activeBoards.findIndex((item) => item.id === board.id)
    return [
      { id: "open", label: t("common.open"), icon: <ExternalLink className="size-4" />, hidden: !options.inList, onSelect: () => setSelectedBoardId(board.id) },
      {
        id: "rename", label: t("calendarBoards.boards.renameEllipsis"), icon: <Pencil className="size-4" />, disabled: remote,
        hint: remote ? t("calendarBoards.boards.remoteNameInCrm") : undefined,
        onSelect: () => void renameBoard(board),
      },
      {
        id: "color", label: t("calendarBoards.boards.color"), icon: <ColorSwatch color={board.color} />,
        children: [
          { id: "none", label: t("calendarBoards.boards.noColor"), icon: <ColorSwatch color={null} />, disabled: !board.color, onSelect: () => updateBoard.mutate({ id: board.id, color: null }) },
          ...ACCENT_COLORS.map((color) => ({
            id: color.value,
            label: color.name,
            icon: <ColorSwatch color={color.value} />,
            disabled: board.color === color.value,
            onSelect: () => updateBoard.mutate({ id: board.id, color: color.value }),
          })),
        ],
      },
      { id: "left", label: t("calendarBoards.boards.moveLeft"), icon: <ArrowLeft className="size-4" />, separatorBefore: true, hidden: archived || !options.inList, disabled: index <= 0, onSelect: () => moveBoard(board, -1) },
      { id: "right", label: t("calendarBoards.boards.moveRight"), icon: <ArrowRight className="size-4" />, hidden: archived || !options.inList, disabled: index < 0 || index >= activeBoards.length - 1, onSelect: () => moveBoard(board, 1) },
      {
        id: "archive", label: archived ? t("calendarBoards.boards.unarchive") : t("calendarBoards.boards.archive"), separatorBefore: true,
        icon: archived ? <RotateCcw className="size-4" /> : <Archive className="size-4" />,
        onSelect: () => {
          archiveBoard.mutate({ id: board.id, archived: !archived }, {
            onSuccess: () => {
              if (archived) {
                toast.success(t("calendarBoards.boards.boardUnarchived"))
                return
              }
              if (selectedBoardId === board.id) setSelectedBoardId(null)
              toast(t("calendarBoards.boards.boardArchived"), {
                action: { label: t("common.cancel"), onClick: () => archiveBoard.mutate({ id: board.id, archived: false }) },
              })
            },
          })
        },
      },
      { id: "delete", label: t("common.delete"), icon: <Trash2 className="size-4" />, destructive: true, onSelect: () => removeBoard(board) },
    ]
  }

  function moveColumn(columnId: string, direction: -1 | 1) {
    if (!selectedBoardId) return
    const ids = moveId(columns.map((column) => column.id), columnId, direction)
    if (ids) reorderColumns.mutate({ boardId: selectedBoardId, ids })
  }

  function removeColumn(column: ColumnRow) {
    const label = t("calendarBoards.boards.columnLabel", { title: column.title })
    if (selectedBoard?.kind === "remote") {
      hide(column.id, true)
      void deleteWithUndo({
        label,
        deferred: true,
        run: async () => {
          try {
            await deleteColumn.mutateAsync({ id: column.id })
          } finally {
            hide(column.id, false)
            invalidateBoardLists()
          }
        },
        onUndone: () => hide(column.id, false),
      })
      return
    }
    void deleteWithUndo({
      label,
      run: async () => {
        await deleteColumn.mutateAsync({ id: column.id })
        invalidateBoardLists()
      },
      undo: async () => {
        await restoreColumn.mutateAsync({ id: column.id })
      },
      onUndone: () => invalidateBoardLists(),
    })
  }

  function columnActions(column: ColumnRow, index: number, taskCount: number): EntityAction[] {
    return [
      {
        id: "rename", label: t("common.rename"), icon: <Pencil className="size-4" />,
        onSelect: () => { setColumnTitleDraft(column.title); setEditingColumnId(column.id) },
      },
      { id: "add", label: t("calendarBoards.boards.addTask"), icon: <Plus className="size-4" />, onSelect: () => setAddingTaskFor(column.id) },
      { id: "left", label: t("calendarBoards.boards.shiftLeft"), icon: <ArrowLeft className="size-4" />, separatorBefore: true, disabled: index === 0, onSelect: () => moveColumn(column.id, -1) },
      { id: "right", label: t("calendarBoards.boards.shiftRight"), icon: <ArrowRight className="size-4" />, disabled: index === columns.length - 1, onSelect: () => moveColumn(column.id, 1) },
      {
        id: "delete", label: t("calendarBoards.boards.deleteColumn"), icon: <Trash2 className="size-4" />, destructive: true, separatorBefore: true,
        disabled: taskCount > 0, hint: taskCount > 0 ? t("calendarBoards.boards.deleteColumnHint") : undefined,
        onSelect: () => removeColumn(column),
      },
    ]
  }

  function removeTask(task: TaskRow) {
    const label = t("calendarBoards.boards.taskLabel", { title: task.title })
    if (selectedBoard?.kind === "remote") {
      hide(task.id, true)
      void deleteWithUndo({
        label,
        deferred: true,
        run: async () => {
          try {
            await deleteTask.mutateAsync({ id: task.id })
          } finally {
            hide(task.id, false)
            invalidateBoardLists()
          }
        },
        onUndone: () => hide(task.id, false),
      })
      return
    }
    void deleteWithUndo({
      label,
      run: async () => {
        await deleteTask.mutateAsync({ id: task.id })
        invalidateBoardLists()
      },
      undo: async () => {
        await restoreTask.mutateAsync({ id: task.id })
      },
      onUndone: () => invalidateBoardLists(),
    })
  }

  function taskActions(task: TaskRow, columnTasks: TaskRow[]): EntityAction[] {
    const done = Boolean(task.completed)
    const index = columnTasks.findIndex((item) => item.id === task.id)
    const others = columnTasks.filter((item) => item.id !== task.id)
    return [
      { id: "edit", label: t("calendarBoards.boards.editEllipsis"), icon: <Pencil className="size-4" />, onSelect: () => openTaskEditor(task) },
      {
        id: "complete", label: done ? t("calendarBoards.boards.reopen") : t("calendarBoards.boards.markDone"),
        icon: done ? <Circle className="size-4" /> : <CheckCircle2 className="size-4" />,
        onSelect: () => updateTask.mutate({ id: task.id, completed: done ? 0 : 1 }),
      },
      {
        id: "move", label: t("calendarBoards.boards.moveToColumn"), icon: <FolderInput className="size-4" />, separatorBefore: true,
        children: columns.filter((column) => column.id !== task.columnId).map((column) => ({
          id: column.id,
          label: column.title,
          onSelect: () => moveTask.mutate({
            id: task.id,
            columnId: column.id,
            position: (tasksByColumn.get(column.id) ?? []).length,
          }),
        })),
      },
      {
        id: "due", label: t("calendarBoards.boards.due"), icon: <CalendarDays className="size-4" />, separatorBefore: true,
        children: [
          { id: "today", label: t("common.today"), onSelect: () => setTaskDue(task, startOfLocalDay(new Date())) },
          { id: "tomorrow", label: t("common.tomorrow"), onSelect: () => setTaskDue(task, shiftDays(startOfLocalDay(new Date()), 1)) },
          { id: "week", label: t("calendarBoards.boards.inWeek"), onSelect: () => setTaskDue(task, shiftDays(startOfLocalDay(new Date()), 7)) },
          { id: "none", label: t("calendarBoards.boards.noDue"), disabled: task.dueDate == null, separatorBefore: true, onSelect: () => setTaskDue(task, null) },
        ],
      },
      { id: "calendar", label: t("calendarBoards.boards.showInCalendar"), icon: <ExternalLink className="size-4" />, hidden: task.dueDate == null || !calendarOn, onSelect: () => showInCalendar(task) },
      { id: "up", label: t("calendarBoards.boards.up"), icon: <ChevronRight className="size-4 -rotate-90" />, disabled: index <= 0, onSelect: () => moveTask.mutate({ id: task.id, columnId: task.columnId, position: index - 1 }) },
      { id: "down", label: t("calendarBoards.boards.down"), icon: <ChevronRight className="size-4 rotate-90" />, disabled: index < 0 || index >= others.length, onSelect: () => moveTask.mutate({ id: task.id, columnId: task.columnId, position: index + 1 }) },
      { id: "duplicate", label: t("calendarBoards.boards.duplicate"), icon: <Copy className="size-4" />, separatorBefore: true, disabled: duplicateTask.isPending, onSelect: () => duplicateTask.mutate({ id: task.id }) },
      { id: "delete", label: t("common.delete"), icon: <Trash2 className="size-4" />, destructive: true, separatorBefore: true, onSelect: () => removeTask(task) },
    ]
  }

  function handleDragStart(e: DragEvent, taskId: string) {
    e.dataTransfer.setData(DRAG_TYPE, taskId)
    e.dataTransfer.setData("text/plain", taskId)
    e.dataTransfer.effectAllowed = "move"
    setDraggingTaskId(taskId)
  }

  function handleDragEnd() {
    setDraggingTaskId(null)
    setDropTarget(null)
  }

  function isTaskDrag(e: DragEvent): boolean {
    return e.dataTransfer.types.includes(DRAG_TYPE)
  }

  function updateDropTarget(next: DropTarget) {
    setDropTarget((current) =>
      current && current.columnId === next.columnId && current.index === next.index ? current : next)
  }

  /** Over a card: land before it in its upper half, after it in the lower half. */
  function handleDragOverTask(e: DragEvent<HTMLDivElement>, columnId: string, index: number) {
    if (!isTaskDrag(e)) return
    e.preventDefault()
    e.stopPropagation()
    e.dataTransfer.dropEffect = "move"
    const rect = e.currentTarget.getBoundingClientRect()
    updateDropTarget({ columnId, index: e.clientY < rect.top + rect.height / 2 ? index : index + 1 })
  }

  /** Over the column but not a card: land at the end. */
  function handleDragOverColumn(e: DragEvent, columnId: string) {
    if (!isTaskDrag(e)) return
    e.preventDefault()
    e.dataTransfer.dropEffect = "move"
    if (dropTarget?.columnId !== columnId) {
      updateDropTarget({ columnId, index: (tasksByColumn.get(columnId) ?? []).length })
    }
  }

  function handleDrop(e: DragEvent, columnId: string) {
    e.preventDefault()
    e.stopPropagation()
    const taskId =
      e.dataTransfer.getData(DRAG_TYPE) || e.dataTransfer.getData("text/plain")
    const target = dropTarget?.columnId === columnId
      ? dropTarget
      : { columnId, index: (tasksByColumn.get(columnId) ?? []).length }
    setDraggingTaskId(null)
    setDropTarget(null)
    if (!taskId) return
    const columnTasks = tasksByColumn.get(columnId) ?? []
    // The index counts the dragged card itself when it sits above the target; the server wants it without.
    const position = columnTasks.slice(0, target.index).filter((t) => t.id !== taskId).length
    const current = columnTasks.findIndex((t) => t.id === taskId)
    if (current >= 0 && current === position) return
    moveTask.mutate({ id: taskId, columnId, position })
  }

  // ── Board detail (kanban) ──────────────────────────────────────────
  if (selectedBoardId && selectedBoard) {
    const headerActions = boardActions(selectedBoard, { inList: false })
    return (
      <div className="flex h-full flex-col overflow-hidden">
        <DashboardHeader
          leading={
            <>
              <button type="button" className="text-body text-muted-foreground hover:text-foreground" onClick={() => setSelectedBoardId(null)}>
                {t("calendarBoards.boards.boards")}
              </button>
              <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
              <ColorSwatch color={selectedBoard.color} />
              {editingBoardTitle ? (
                <Input
                  value={boardTitleDraft}
                  onChange={(event) => setBoardTitleDraft(event.target.value)}
                  onBlur={saveBoardTitle}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") saveBoardTitle()
                    if (event.key === "Escape") {
                      setEditingBoardTitle(false)
                      setBoardTitleDraft(selectedBoard.title)
                    }
                  }}
                  aria-label={t("calendarBoards.boards.boardName")}
                  autoFocus
                  className="h-7 w-48"
                />
              ) : (
                <EntityContextMenu actions={headerActions}>
                  <button
                    type="button"
                    disabled={selectedBoard.kind === "remote"}
                    onClick={() => {
                      setBoardTitleDraft(selectedBoard.title)
                      setEditingBoardTitle(true)
                    }}
                    className="max-w-60 truncate text-body font-medium hover:text-foreground disabled:cursor-default"
                    aria-label={t("calendarBoards.boards.renameBoard")}
                    title={selectedBoard.kind === "remote" ? t("calendarBoards.boards.remoteNameInCrm") : t("common.rename")}
                  >
                    {selectedBoard.title}
                  </button>
                </EntityContextMenu>
              )}
              {selectedBoard.archivedAt ? (
                <span className="inline-flex h-5 items-center rounded-sm bg-foreground/5 px-2 text-meta text-muted-foreground">{t("calendarBoards.boards.inArchive")}</span>
              ) : null}
            </>
          }
          actions={
            <>
              <EntityActionsButton actions={headerActions} label={t("calendarBoards.boards.boardActions", { title: selectedBoard.title })} className="size-7" />
            </>
          }
        />
        {selectedBoard.kind === "remote" && (
          <div className="flex flex-wrap items-center gap-2 border-b border-hairline-strong px-5 py-2 text-meta">
            <span className={`inline-flex items-center gap-1 rounded-sm px-2 py-1 ${
              selectedBoard.syncStatus === "conflict" ? "bg-destructive/10 text-destructive"
                : ["offline", "retrying"].includes(selectedBoard.syncStatus) ? "bg-warning/10 text-warning"
                  : "bg-foreground/5 text-muted-foreground"
            }`}>
              <Cloud className="size-3" />
              {SYNC_STATUS_KEY[selectedBoard.syncStatus] ? t(SYNC_STATUS_KEY[selectedBoard.syncStatus]!) : selectedBoard.syncStatus}
            </span>
            <IconAction label={t("calendarBoards.boards.sync")}
              disabled={remoteSync.isPending}
              onClick={() => remoteSync.mutate({ boardId: selectedBoard.id })}>
              <RefreshCw />
            </IconAction>
            <IconAction label={t("calendarBoards.boards.disconnectRemote")}
              disabled={remoteDisconnect.isPending}
              onClick={() => remoteDisconnect.mutate({ boardId: selectedBoard.id })}>
              <Unplug />
            </IconAction>
            {remoteSyncStatus?.pending ? (
              <span className="text-muted-foreground">{t("calendarBoards.boards.queued", { count: remoteSyncStatus.pending })}</span>
            ) : null}
            {remoteSyncStatus?.lastError ? (
              <span className="max-w-80 truncate text-destructive" title={remoteSyncStatus.lastError}>
                {remoteSyncStatus.lastError}
              </span>
            ) : null}
          </div>
        )}
        {remoteConflicts.length > 0 && (
          <div className="mx-5 mt-3 space-y-2 rounded-lg border border-destructive/30 bg-destructive/5 p-3">
            <div className="flex items-center gap-2 text-body font-medium text-destructive">
              <AlertTriangle className="size-4" /> {t("calendarBoards.boards.remoteChangesNeedDecision")}
            </div>
            {remoteConflicts.map((conflict: { id: string; entityType: string; entityId: string }) => (
              <div key={conflict.id} className="flex flex-wrap items-center justify-between gap-2 text-meta text-muted-foreground">
                <span>{ENTITY_KEY[conflict.entityType] ? t(ENTITY_KEY[conflict.entityType]!) : conflict.entityType} {conflict.entityId}</span>
                <span className="flex gap-1">
                  <Button type="button" size="sm" variant="outline" className="h-7"
                    disabled={resolveRemoteConflict.isPending}
                    onClick={() => resolveRemoteConflict.mutate({ conflictId: conflict.id, choice: "keep-local" })}>
                    {t("calendarBoards.boards.keepLocal")}
                  </Button>
                  <Button type="button" size="sm" variant="outline" className="h-7"
                    disabled={resolveRemoteConflict.isPending}
                    onClick={() => resolveRemoteConflict.mutate({ conflictId: conflict.id, choice: "accept-remote" })}>
                    {t("calendarBoards.boards.takeRemote")}
                  </Button>
                </span>
              </div>
            ))}
          </div>
        )}

        <div className="flex flex-1 gap-3 overflow-x-auto p-5">
          {columnsLoading || tasksLoading ? (
            <div className="flex flex-1 items-center justify-center text-body text-muted-foreground">
              {t("calendarBoards.boards.loadingBoard")}
            </div>
          ) : (
            <>
              {columns.map((column, columnIndex) => {
                const columnTasks = tasksByColumn.get(column.id) ?? []
                const actions = columnActions(column, columnIndex, columnTasks.length)
                const openCount = columnTasks.filter((task) => !task.completed).length
                const isDropColumn = draggingTaskId !== null && dropTarget?.columnId === column.id
                const dropIndex = isDropColumn ? dropTarget!.index : -1
                const dropLine = <div aria-hidden="true" className="-my-[3px] h-0.5 shrink-0 rounded-full bg-primary" />
                return (
                  <div
                    key={column.id}
                    className={cn(
                      "flex w-72 flex-shrink-0 flex-col rounded-lg border bg-foreground/[0.025] transition-colors",
                      isDropColumn ? "border-primary/40 bg-primary/[0.04]" : "border-hairline",
                    )}
                    onDragOver={(e) => handleDragOverColumn(e, column.id)}
                    onDragLeave={(e) => {
                      if (!e.currentTarget.contains(e.relatedTarget as Node | null) && dropTarget?.columnId === column.id) {
                        setDropTarget(null)
                      }
                    }}
                    onDrop={(e) => handleDrop(e, column.id)}
                  >
                    <EntityContextMenu actions={actions} disabled={editingColumnId === column.id}>
                      <div className="flex h-11 items-center gap-1 px-3">
                        {editingColumnId === column.id ? (
                          <Input
                            value={columnTitleDraft}
                            onChange={(event) => setColumnTitleDraft(event.target.value)}
                            onBlur={() => saveColumnTitle(column.id, column.title)}
                            onKeyDown={(event) => {
                              if (event.key === "Enter") {
                                saveColumnTitle(column.id, column.title)
                              }
                              if (event.key === "Escape") {
                                setEditingColumnId(null)
                                setColumnTitleDraft(column.title)
                              }
                            }}
                            aria-label={t("calendarBoards.boards.columnName")}
                            autoFocus
                            className="h-7 min-w-0 flex-1 text-body"
                          />
                        ) : (
                          <button
                            type="button"
                            onClick={() => {
                              setColumnTitleDraft(column.title)
                              setEditingColumnId(column.id)
                            }}
                            className="flex min-w-0 flex-1 items-baseline gap-2 text-left"
                            aria-label={t("calendarBoards.boards.renameColumnTitle", { title: column.title })}
                          >
                            <span className="truncate text-body font-medium">{column.title}</span>
                            <span
                              className="shrink-0 text-meta tabular-nums text-muted-foreground"
                              title={t("calendarBoards.boards.openOfTotal", { count: openCount, total: columnTasks.length })}
                            >
                              {columnTasks.length}
                            </span>
                          </button>
                        )}
                        <EntityActionsButton actions={actions} label={t("calendarBoards.boards.columnActions", { title: column.title })} />
                      </div>
                    </EntityContextMenu>

                    <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-2 pb-2">
                      {columnTasks.length === 0 && addingTaskFor !== column.id && draggingTaskId && (
                        <div
                          className={cn(
                            "rounded-md border border-dashed px-3 py-6 text-center text-meta transition-colors",
                            isDropColumn ? "border-primary/50 text-foreground" : "border-hairline-strong text-muted-foreground",
                          )}
                        >
                          {t("calendarBoards.boards.dropHere")}
                        </div>
                      )}

                      {columnTasks.map((task, taskIndex) => {
                        const label = dueLabel(task.dueDate)
                        const tone = dueTone(task.dueDate, task.completed)
                        const done = Boolean(task.completed)
                        const actionsForTask = taskActions(task, columnTasks)
                        const participants = parseParticipantIds(task.participantIds)
                          .filter((id) => id !== task.assigneeId)
                          .map((id) => (members as BoardMemberRow[]).find((member) => member.id === id)?.displayName)
                          .filter((name): name is string => Boolean(name))
                        const assignee = task.assigneeId
                          ? (members as BoardMemberRow[]).find((member) => member.id === task.assigneeId)?.displayName ?? t("calendarBoards.boards.unknown")
                          : null
                        const checklist = subtaskProgress(subtasksByTask.get(task.id))
                        return (
                          <div key={task.id} className="contents">
                          {dropIndex === taskIndex && dropLine}
                          <EntityContextMenu actions={actionsForTask}>
                          <div
                            draggable
                            onDragStart={(e) => handleDragStart(e, task.id)}
                            onDragEnd={handleDragEnd}
                            onDragOver={(e) => handleDragOverTask(e, column.id, taskIndex)}
                            onDrop={(e) => handleDrop(e, column.id)}
                            className={cn(
                              "group cursor-grab rounded-md border border-hairline-strong bg-background px-3 py-2.5 shadow-[0_1px_0_hsl(var(--foreground)/0.04)] transition-[border-color,opacity] hover:border-foreground/20 active:cursor-grabbing",
                              draggingTaskId === task.id && "opacity-40",
                              done && draggingTaskId !== task.id && "bg-transparent",
                            )}
                          >
                            <div className="flex items-start gap-2.5">
                              <Checkbox
                                checked={done}
                                onClick={(event) => event.stopPropagation()}
                                onCheckedChange={(checked) => updateTask.mutate({ id: task.id, completed: checked === true ? 1 : 0 })}
                                className="mt-0.5"
                                aria-label={done ? t("calendarBoards.boards.reopen") : t("calendarBoards.boards.markDone")}
                              />
                              <button
                                type="button"
                                onClick={() => openTaskEditor(task)}
                                className="min-w-0 flex-1 cursor-pointer text-left"
                                aria-label={t("calendarBoards.boards.editTaskTitle", { title: task.title })}
                              >
                                <span
                                  className={cn(
                                    "block break-words text-body leading-5",
                                    done ? "text-muted-foreground line-through" : "text-foreground",
                                  )}
                                >
                                  {task.title}
                                </span>
                                {task.description && !done && (
                                  <span className="mt-1 block line-clamp-2 text-meta text-muted-foreground">
                                    {task.description}
                                  </span>
                                )}
                                {(label || assignee || participants.length > 0 || checklist) && (
                                  <span className="mt-2 flex flex-wrap items-center gap-1 text-meta">
                                    {label && tone && (
                                      <span
                                        className={cn("inline-flex h-5 items-center gap-1 rounded-sm px-1.5 tabular-nums", DUE_TONE_CLASS[tone])}
                                        title={tone === "overdue" ? t("calendarBoards.boards.overdue") : t("calendarBoards.boards.due")}
                                      >
                                        <CalendarDays className="size-3" />
                                        {label}
                                      </span>
                                    )}
                                    {checklist && (
                                      <span
                                        className={cn(
                                          "inline-flex h-5 items-center gap-1 rounded-sm bg-foreground/5 px-1.5 tabular-nums",
                                          checklist.done === checklist.total ? "text-foreground" : "text-muted-foreground",
                                        )}
                                        title={t("calendarBoards.boards.subtaskProgress", { done: checklist.done, total: checklist.total })}
                                      >
                                        <ListChecks className="size-3" />
                                        {checklist.done}/{checklist.total}
                                      </span>
                                    )}
                                    {assignee && (
                                      <span className="inline-flex h-5 items-center rounded-sm bg-foreground/5 px-1.5 text-ink-secondary">
                                        {assignee}
                                      </span>
                                    )}
                                    {participants.map((name) => (
                                      <span key={name} className="inline-flex h-5 items-center rounded-sm bg-foreground/5 px-1.5 text-muted-foreground">
                                        {name}
                                      </span>
                                    ))}
                                  </span>
                                )}
                              </button>
                              <EntityActionsButton
                                actions={actionsForTask}
                                label={t("calendarBoards.boards.taskActions", { title: task.title })}
                                className="-mr-1 opacity-0 transition-opacity focus-visible:opacity-100 group-hover:opacity-100 data-[state=open]:opacity-100"
                              />
                            </div>
                          </div>
                          </EntityContextMenu>
                          </div>
                        )
                      })}
                      {dropIndex === columnTasks.length && columnTasks.length > 0 && dropLine}

                      {addingTaskFor === column.id ? (
                        <div className="space-y-2 rounded-md border border-hairline-strong bg-background p-2">
                          <Input
                            value={newTaskTitles[column.id] ?? ""}
                            onChange={(e) =>
                              setNewTaskTitles((prev) => ({
                                ...prev,
                                [column.id]: e.target.value,
                              }))
                            }
                            placeholder={t("calendarBoards.boards.whatToDo")}
                            aria-label={t("calendarBoards.boards.newTaskName")}
                            autoFocus
                            className="h-8 text-body"
                            onKeyDown={(e) => {
                              if (e.key === "Enter") handleCreateTask(column.id)
                              if (e.key === "Escape") {
                                setAddingTaskFor(null)
                                setNewTaskTitles((prev) => ({
                                  ...prev,
                                  [column.id]: "",
                                }))
                                setNewTaskDue((prev) => ({ ...prev, [column.id]: null }))
                              }
                            }}
                          />
                          <div className="flex items-center gap-1">
                            <DatePicker
                              value={newTaskDue[column.id] ?? null}
                              onChange={(date) => setNewTaskDue((prev) => ({ ...prev, [column.id]: date }))}
                              placeholder={t("calendarBoards.boards.due")}
                              size="sm"
                              className="min-w-0 flex-1"
                            />
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="h-7 w-7 shrink-0 p-0"
                              aria-label={t("common.cancel")}
                              onClick={() => {
                                setAddingTaskFor(null)
                                setNewTaskTitles((prev) => ({
                                  ...prev,
                                  [column.id]: "",
                                }))
                                setNewTaskDue((prev) => ({ ...prev, [column.id]: null }))
                              }}
                            >
                              <X className="size-4" />
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              className="h-7 shrink-0"
                              disabled={
                                !(newTaskTitles[column.id] ?? "").trim() ||
                                createTask.isPending
                              }
                              onClick={() => handleCreateTask(column.id)}
                            >
                              {t("common.add")}
                            </Button>
                          </div>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setAddingTaskFor(column.id)}
                          className="flex items-center gap-2 rounded-md px-2 py-1.5 text-meta text-muted-foreground transition-colors hover:bg-foreground/5 hover:text-foreground"
                        >
                          <Plus className="size-4" />
                          {t("calendarBoards.boards.addTask")}
                        </button>
                      )}
                    </div>
                  </div>
                )
              })}

              {showNewColumn ? (
                <div className="flex w-72 flex-shrink-0 flex-col gap-2 rounded-lg border border-hairline-strong bg-muted/30 p-3">
                  <Input
                    value={newColumnTitle}
                    onChange={(e) => setNewColumnTitle(e.target.value)}
                    placeholder={t("calendarBoards.boards.columnName")}
                    aria-label={t("calendarBoards.boards.newColumnName")}
                    autoFocus
                    className="h-8 text-body"
                    onKeyDown={(e) => {
                      if (e.key === "Enter") handleCreateColumn()
                      if (e.key === "Escape") {
                        setShowNewColumn(false)
                        setNewColumnTitle("")
                      }
                    }}
                  />
                  <div className="flex items-center justify-end gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-7"
                      onClick={() => {
                        setShowNewColumn(false)
                        setNewColumnTitle("")
                      }}
                    >
                      {t("common.cancel")}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      className="h-7"
                      disabled={!newColumnTitle.trim() || createColumn.isPending}
                      onClick={handleCreateColumn}
                    >
                      {t("calendarBoards.boards.addColumn")}
                    </Button>
                  </div>
                </div>
              ) : columns.length === 0 ? (
                <div className="flex flex-1 flex-col items-center justify-center gap-2 py-16 text-center">
                  <KanbanSquare className="size-5 text-muted-foreground" />
                  <div className="text-body font-medium">{t("calendarBoards.boards.noColumns")}</div>
                  <p className="max-w-xs text-caption text-ink-secondary">
                    {t("calendarBoards.boards.noColumnsHint")}
                  </p>
                  <Button
                    type="button"
                    size="sm"
                    className="mt-2 gap-1"
                    onClick={() => setShowNewColumn(true)}
                  >
                    <Plus className="size-4" />
                    {t("calendarBoards.boards.newColumn")}
                  </Button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setShowNewColumn(true)}
                  className="flex h-min w-72 flex-shrink-0 items-center gap-2 rounded-lg border border-dashed border-hairline-strong px-4 py-3 text-body text-muted-foreground transition-colors hover:border-border hover:bg-foreground/[0.02] hover:text-foreground"
                >
                  <Plus className="size-4" />
                  {t("calendarBoards.boards.addColumn")}
                </button>
              )}
            </>
          )}
        </div>
        <Dialog
          open={Boolean(editingTask && taskForm)}
          onOpenChange={(open) => {
            if (!open) closeTaskEditor()
          }}
        >
          <DialogContent className="max-h-[calc(100%-2rem)] overflow-y-auto sm:max-w-lg">
            <DialogHeader>
              <DialogTitle>{t("calendarBoards.boards.task")}</DialogTitle>
              <DialogDescription>
                {t("calendarBoards.boards.taskDialogHint")}
              </DialogDescription>
            </DialogHeader>
            {taskForm && editingTask && (
              <div className="space-y-4">
                <label className="block space-y-2">
                  <span className="text-body font-medium">{t("calendarBoards.boards.title")}</span>
                  <Input
                    value={taskForm.title}
                    onChange={(event) =>
                      setTaskForm((current) =>
                        current ? { ...current, title: event.target.value } : current,
                      )
                    }
                    aria-label={t("calendarBoards.boards.taskName")}
                    autoFocus
                  />
                </label>
                <label className="block space-y-2">
                  <span className="text-body font-medium">{t("calendarBoards.boards.description")}</span>
                  <Textarea
                    value={taskForm.description}
                    onChange={(event) =>
                      setTaskForm((current) =>
                        current ? { ...current, description: event.target.value } : current,
                      )
                    }
                    aria-label={t("calendarBoards.boards.taskDescription")}
                    rows={4}
                  />
                </label>
                <SubtaskChecklist taskId={editingTask.id} />
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-body font-medium">{t("calendarBoards.boards.due")}</span>
                    {editingTask.dueDate != null && calendarOn && (
                      <button
                        type="button"
                        onClick={() => {
                          const task = editingTask
                          closeTaskEditor()
                          showInCalendar(task)
                        }}
                        className="inline-flex items-center gap-1 text-meta text-muted-foreground hover:text-foreground"
                      >
                        <CalendarDays className="size-3" />
                        {t("calendarBoards.boards.inCalendar")}
                      </button>
                    )}
                  </div>
                  <DateTimeField
                    value={taskForm.dueDate}
                    onChange={(dueDate) =>
                      setTaskForm((current) =>
                        current ? { ...current, dueDate } : current,
                      )
                    }
                    dateOnly={taskForm.dueAllDay}
                    size="md"
                    aria-label={t("calendarBoards.boards.taskDue")}
                  />
                  {taskForm.dueDate && (
                    <label className="flex w-fit cursor-pointer items-center gap-2 text-caption text-ink-secondary">
                      <Checkbox
                        checked={taskForm.dueAllDay}
                        onCheckedChange={(checked) =>
                          setTaskForm((current) =>
                            current ? { ...current, dueAllDay: checked === true } : current,
                          )
                        }
                      />
                      {t("calendarBoards.boards.noTime")}
                    </label>
                  )}
                </div>
                <div className="grid gap-4 sm:grid-cols-2">
                  <div className="min-w-0 space-y-2">
                    <span className="text-body font-medium">{t("calendarBoards.boards.column")}</span>
                    <Select
                      value={editingTask.columnId}
                      onValueChange={(columnId) => {
                        if (columnId === editingTask.columnId) return
                        moveTask.mutate(
                          { id: editingTask.id, columnId, position: (tasksByColumn.get(columnId) ?? []).length },
                          { onSuccess: () => setEditingTask((current) => current ? { ...current, columnId } : current) },
                        )
                      }}
                    >
                      <SelectTrigger aria-label={t("calendarBoards.boards.taskColumn")}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {columns.map((column) => (
                          <SelectItem key={column.id} value={column.id}>{column.title}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="min-w-0 space-y-2">
                    <span className="text-body font-medium">{t("calendarBoards.boards.assignee")}</span>
                    <Select
                      value={taskForm.assigneeId || "__none__"}
                      onValueChange={(value) =>
                        setTaskForm((current) =>
                          current
                            ? { ...current, assigneeId: value === "__none__" ? "" : value }
                            : current,
                        )
                      }
                    >
                      <SelectTrigger aria-label={t("calendarBoards.boards.taskAssignee")}>
                        <SelectValue placeholder={t("calendarBoards.boards.noAssignee")} />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="__none__">{t("calendarBoards.boards.noAssignee")}</SelectItem>
                        {(members as BoardMemberRow[]).map((member) => (
                          <SelectItem key={member.id} value={member.id}>
                            {member.displayName}{member.isMe ? t("calendarBoards.boards.me") : ""}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>
                <fieldset className="space-y-2">
                  <legend className="text-body font-medium">{t("calendarBoards.boards.participants")}</legend>
                  {(members as BoardMemberRow[]).length === 0 ? (
                    <p className="text-meta text-muted-foreground">{t("calendarBoards.boards.noActiveMembers")}</p>
                  ) : (
                    <div className="grid gap-2 sm:grid-cols-2">
                      {(members as BoardMemberRow[]).map((member) => (
                        <label
                          key={member.id}
                          className="flex cursor-pointer items-center gap-3 rounded-md border border-hairline-strong bg-foreground/[0.02] px-3 py-2 text-body transition-colors hover:bg-foreground/[0.05]"
                        >
                          <Checkbox
                            checked={taskForm.participantIds.includes(member.id)}
                            onCheckedChange={(checked) =>
                              setTaskForm((current) => {
                                if (!current) return current
                                const participantIds = checked === true
                                  ? [...new Set([...current.participantIds, member.id])]
                                  : current.participantIds.filter((id) => id !== member.id)
                                return { ...current, participantIds }
                              })
                            }
                          />
                          {member.displayName}{member.isMe ? t("calendarBoards.boards.me") : ""}
                        </label>
                      ))}
                    </div>
                  )}
                </fieldset>
                {selectedBoard.kind !== "remote" && (
                  <div className="space-y-2 border-t border-border pt-3">
                    <div className="text-body font-medium">{t("calendarBoards.boards.localTeam")}</div>
                    <div className="flex gap-2">
                      <Input
                        value={newMemberName}
                        onChange={(event) => setNewMemberName(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") {
                            event.preventDefault()
                            addMember()
                          }
                        }}
                        placeholder={t("calendarBoards.boards.memberName")}
                        aria-label={t("calendarBoards.boards.newMemberName")}
                      />
                      <Button
                        type="button"
                        variant="outline"
                        onClick={addMember}
                        disabled={!newMemberName.trim() || createMember.isPending}
                      >
                        {t("common.add")}
                      </Button>
                    </div>
                  </div>
                )}
                <label className="flex cursor-pointer items-center gap-3 rounded-md border border-hairline-strong bg-foreground/[0.02] px-3 py-2 text-body font-medium transition-colors hover:bg-foreground/[0.05]">
                  <Checkbox
                    checked={taskForm.completed}
                    onCheckedChange={(checked) =>
                      setTaskForm((current) =>
                        current ? { ...current, completed: checked === true } : current,
                      )
                    }
                  />
                  {t("calendarBoards.boards.completed")}
                </label>
              </div>
            )}
            <DialogFooter className="sm:justify-between">
              {editingTask ? (
                <div className="flex gap-1">
                  <Button type="button" variant="ghost" size="sm" className="gap-2"
                    disabled={duplicateTask.isPending}
                    onClick={() => duplicateTask.mutate({ id: editingTask.id })}>
                    <Copy className="size-4" /> {t("calendarBoards.boards.duplicate")}
                  </Button>
                  <Button type="button" variant="ghost" size="sm" className="gap-2 text-destructive hover:text-destructive"
                    onClick={() => {
                      const task = editingTask
                      setEditingTask(null)
                      setTaskForm(null)
                      removeTask(task)
                    }}>
                    <Trash2 className="size-4" /> {t("common.delete")}
                  </Button>
                </div>
              ) : <span />}
              <div className="flex gap-2">
                <Button type="button" variant="ghost" onClick={closeTaskEditor}>
                  {t("common.cancel")}
                </Button>
                <Button
                  type="button"
                  onClick={saveTaskEditor}
                  disabled={!taskForm?.title.trim() || updateTask.isPending}
                >
                  {updateTask.isPending ? t("calendarBoards.boards.saving") : t("common.save")}
                </Button>
              </div>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>
    )
  }

  const renderBoardCard = (board: BoardRow) => {
    const actions = boardActions(board, { inList: true })
    return (
      <EntityContextMenu key={board.id} actions={actions}>
        <div
          role="button"
          tabIndex={0}
          onClick={() => setSelectedBoardId(board.id)}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault()
              setSelectedBoardId(board.id)
            }
          }}
          className={cn(
            "group flex cursor-pointer flex-col items-start gap-2 rounded-lg border border-hairline-strong bg-background p-4 text-left transition-colors hover:border-foreground/20 hover:bg-foreground/[0.02] focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring/70",
            board.archivedAt && "opacity-70",
          )}
        >
          <div className="flex w-full items-start gap-3">
            {/* The icon keeps the text colour; a board colour is only a small dot next to the title */}
            <div className="flex size-9 shrink-0 items-center justify-center rounded-md bg-foreground/5 text-muted-foreground transition-colors group-hover:bg-foreground/10 group-hover:text-foreground">
              {board.kind === "remote" ? <Cloud className="size-4" /> : <KanbanSquare className="size-4" />}
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 items-center gap-2">
                {board.color ? <span aria-hidden="true" className="size-2 shrink-0 rounded-full" style={{ backgroundColor: board.color }} /> : null}
                <span className="truncate text-body font-medium">{board.title}</span>
              </div>
              {board.description ? (
                <p className="mt-1 line-clamp-2 text-meta text-muted-foreground">
                  {board.description}
                </p>
              ) : board.kind === "remote" ? (
                <p className="mt-1 text-meta text-muted-foreground">{t("calendarBoards.boards.remoteBoard")}</p>
              ) : formatDueDate(board.updatedAt, locale) ? (
                <p className="mt-1 text-meta text-muted-foreground">{t("calendarBoards.boards.modifiedOn", { date: formatDueDate(board.updatedAt, locale) })}</p>
              ) : null}
              <BoardCounts counts={(boardSummary as Record<string, BoardCountsValue>)[board.id]} />
            </div>
            <EntityActionsButton
              actions={actions}
              label={t("calendarBoards.boards.boardActions", { title: board.title })}
              className="opacity-0 transition-opacity focus-visible:opacity-100 group-hover:opacity-100 data-[state=open]:opacity-100"
            />
          </div>
        </div>
      </EntityContextMenu>
    )
  }

  // ── Board list ─────────────────────────────────────────────────────
  return (
    <div className="flex h-full flex-col overflow-hidden">
      <DashboardHeader
        title={t("calendarBoards.boards.boards")}
        actions={
          <DashHeaderNewButton onClick={() => setShowNewBoard(true)}>{t("common.create")}</DashHeaderNewButton>
        }
      />

      <div className="flex-1 space-y-4 overflow-y-auto p-5">
        {showNewBoard && (
          <div className="space-y-3 rounded-lg border border-hairline-strong bg-background p-4">
            <div className="text-body font-medium">{t("calendarBoards.boards.newBoard")}</div>
            <Input
              value={newBoardTitle}
              onChange={(e) => setNewBoardTitle(e.target.value)}
              placeholder={t("calendarBoards.boards.boardName")}
              aria-label={t("calendarBoards.boards.newBoardName")}
              autoFocus
              onKeyDown={(e) => {
                if (e.key === "Enter") handleCreateBoard()
                if (e.key === "Escape") {
                  setShowNewBoard(false)
                  setNewBoardTitle("")
                }
              }}
            />
            <div className="flex items-center justify-end gap-2">
              <button type="button" className="mr-auto text-meta text-muted-foreground underline-offset-2 hover:text-foreground hover:underline" onClick={() => { setShowNewBoard(false); setNewBoardTitle(""); setShowRemoteConnect(true) }}>
                {t("calendarBoards.boards.connectRemote")}
              </button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  setShowNewBoard(false)
                  setNewBoardTitle("")
                }}
                disabled={createBoard.isPending}
              >
                {t("common.cancel")}
              </Button>
              <Button
                type="button"
                size="sm"
                onClick={handleCreateBoard}
                disabled={!newBoardTitle.trim() || createBoard.isPending}
              >
                {createBoard.isPending ? t("calendarBoards.boards.creating") : t("common.create")}
              </Button>
            </div>
          </div>
        )}
        {showRemoteConnect && (
          <div className="space-y-3 rounded-lg border border-hairline-strong bg-background p-4">
            <div>
              <div className="text-body font-medium">{t("calendarBoards.boards.connectRemote")}</div>
              <p className="mt-1 text-meta text-muted-foreground">{t("calendarBoards.boards.connectRemoteHint")}</p>
            </div>
            <Input value={remoteShareUrl} onChange={(event) => setRemoteShareUrl(event.target.value)}
              placeholder="https://crm.example/boards/v1/boards/…" aria-label={t("calendarBoards.boards.remoteUrl")} />
            <Input value={remoteBearer} onChange={(event) => setRemoteBearer(event.target.value)}
              type="password" placeholder={t("calendarBoards.boards.bearerOptional")} aria-label={t("calendarBoards.boards.bearer")} />
            <div className="flex justify-end gap-2">
              <Button type="button" size="sm" variant="ghost" onClick={() => {
                setShowRemoteConnect(false); setRemoteBearer(""); setRemoteShareUrl("")
              }}>{t("common.cancel")}</Button>
              <Button type="button" size="sm" disabled={!remoteShareUrl.trim() || remoteConnect.isPending}
                onClick={handleRemoteConnect}>{remoteConnect.isPending ? t("calendarBoards.boards.connecting") : t("calendarBoards.boards.connect")}</Button>
            </div>
          </div>
        )}

        {isLoading ? (
          <div className="py-12 text-center text-body text-muted-foreground">
            {t("calendarBoards.boards.loadingBoards")}
          </div>
        ) : activeBoards.length === 0 && archivedBoards.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 py-16 text-center">
            <KanbanSquare className="size-5 text-muted-foreground" />
            <div className="text-body font-medium">{t("calendarBoards.boards.noBoards")}</div>
            <p className="max-w-xs text-caption text-ink-secondary">
              {t("calendarBoards.boards.noBoardsHint")}
            </p>
            <Button
              type="button"
              size="sm"
              className="mt-2 gap-1"
              onClick={() => setShowNewBoard(true)}
            >
              <Plus className="size-4" />
              {t("calendarBoards.boards.newBoard")}
            </Button>
          </div>
        ) : (
          <>
            {activeBoards.length > 0 ? (
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {activeBoards.map(renderBoardCard)}
              </div>
            ) : (
              <p className="py-6 text-center text-body text-muted-foreground">{t("calendarBoards.boards.allArchived")}</p>
            )}
            {archivedBoards.length > 0 && (
              <section className="space-y-3">
                <button
                  type="button"
                  aria-expanded={showArchived}
                  onClick={() => setShowArchived((value) => !value)}
                  className="flex items-center gap-2 text-meta font-medium text-muted-foreground hover:text-foreground"
                >
                  <ChevronRight className={cn("size-4 transition-transform", showArchived && "rotate-90")} />
                  {t("calendarBoards.boards.archiveSection")}
                  <span className="tabular-nums">{archivedBoards.length}</span>
                </button>
                {showArchived && (
                  <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                    {archivedBoards.map(renderBoardCard)}
                  </div>
                )}
              </section>
            )}
          </>
        )}
      </div>
    </div>
  )
}
