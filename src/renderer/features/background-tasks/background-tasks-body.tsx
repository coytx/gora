"use client"

import { useSetAtom } from "jotai"
import { useEffect, useMemo, useRef, useState } from "react"
import { toast } from "sonner"
import { Check, ChevronRight, CircleStop } from "../../icons/gora"
import { IconAction } from "../../components/ui/icon-action"
import { SnakeAnim } from "../../components/ui/snake"
import { trpc } from "../../lib/trpc"
import { useT } from "../../lib/i18n"
import { cn } from "../../lib/utils"
import { useChatViewVisible } from "../agents/context/chat-view-visibility"
import { AgentToolRegistry, parseMcpToolType } from "../agents/ui/agent-tool-registry"
import { TaskAttentionActions, useRefreshTasks } from "../project-orchestrator/task-actions"
import { backgroundTasksHiddenBeforeAtomFamily } from "./atoms"
import {
  backgroundStatusLabel,
  childCountLabel,
  elapsedMs,
  elapsedLabel,
  formatElapsed,
  isRunningStatus,
  engineLabel,
  shellStopUnavailable,
  type BackgroundItem,
  type BackgroundStatus,
  type BackgroundStop,
  type BackgroundTasks,
} from "./model"
import { AgentMark } from "../gora-agents/agent-mark"
import { HelperDetail } from "./helper-detail"
import { activityVerb } from "./live-activity"
import { TaskLiveBlock } from "./task-live"
import { AgentProcessesSection } from "./agent-processes"
import { useBackgroundTasks } from "./use-background-tasks"

/**
 * The body of «Фоновые задачи», taken out of background-tasks-sidebar.tsx. The section header owns the title, the
 * count, «Остановить все» (BackgroundTasksActions) and the collapse; what is left here is the list, with «Очистить»
 * beside «Завершено». It never opens anything on its own.
 */
export function BackgroundTasksTab({
  chatId,
  selectedTaskId,
  onSelect,
}: {
  chatId: string
  selectedTaskId?: string | null
  /** A row was opened (id of the row), or the detail was closed (null). Without it rows only expand. */
  onSelect?: (id: string | null) => void
}) {
  const visible = useChatViewVisible()
  // Not the polling instance: the chat view keeps that one mounted (the header chip, the strip count and the dot
  // must update while this body was never shown), here the cached queries are only read
  const tasks = useBackgroundTasks(chatId, { enabled: visible })
  const detail = onSelect ? findSelectedItem(tasks, selectedTaskId) : null
  const now = useNow(!!detail && isRunningStatus(detail.status))
  // The list stays mounted under the detail, so going back finds it where it was (scroll, expanded rows)
  return (
    <div className="relative h-full min-h-0">
      <div className={cn("h-full", detail && "hidden")} aria-hidden={detail ? true : undefined}>
        <BackgroundTasksBody chatId={chatId} tasks={tasks} selectedTaskId={selectedTaskId} onOpen={onSelect ? (item) => onSelect(item.id) : undefined} />
        <AgentProcessesSection chatId={chatId} />
      </div>
      {detail && <HelperDetail item={detail} now={now} onBack={() => onSelect?.(null)} />}
    </div>
  )
}

/** The row (or a subagent run under it) the selection names, in either list. */
export function findSelectedItem(tasks: BackgroundTasks, selectedTaskId: string | null | undefined): BackgroundItem | null {
  if (!selectedTaskId) return null
  const walk = (items: BackgroundItem[]): BackgroundItem | null => {
    for (const item of items) {
      if (isSelectedItem(item, selectedTaskId)) return item
      const inner = walk(item.children)
      if (inner) return inner
    }
    return null
  }
  return walk(tasks.running) ?? walk(tasks.finished)
}

/** Is this row (or one of its subagent runs) the task a card in the chat pointed at? */
export function isSelectedItem(item: Pick<BackgroundItem, "id" | "task">, selectedTaskId: string | null | undefined): boolean {
  if (!selectedTaskId) return false
  return item.id === `task:${selectedTaskId}` || item.id === selectedTaskId || item.task?.id === selectedTaskId
}

/** A 1 s clock while something runs (elapsed time ticks); frozen otherwise. */
function useNow(ticking: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    setNow(Date.now())
    if (!ticking) return
    const timer = setInterval(() => setNow(Date.now()), 1_000)
    return () => clearInterval(timer)
  }, [ticking])
  return now
}

/**
 * Stop a task (its runs too) or a subagent run; a run without a live activity record stops through runs.cancel.
 * A shell stops through its turn, which then streams the "stopped" notification that moves the row.
 */
function useStopBackgroundItem() {
  const t = useT()
  const utils = trpc.useUtils()
  const refreshTasks = useRefreshTasks()
  const cancelTask = trpc.projectOrchestrator.cancelTask.useMutation()
  const cancelSubagent = trpc.subagents.cancel.useMutation()
  const cancelRun = trpc.runs.cancel.useMutation()
  const stopShell = trpc.runs.stopBackgroundTask.useMutation()
  return async (stop: BackgroundStop) => {
    if (stop.kind === "shell") {
      try {
        const { stopped } = await stopShell.mutateAsync({ runId: stop.runId, taskId: stop.taskId })
        if (!stopped) toast.info(shellStopUnavailable())
      } catch (error) {
        toast.error(t("shell.background.stopFailed"), { description: error instanceof Error ? error.message : String(error) })
      }
      return
    }
    try {
      if (stop.kind === "task") await cancelTask.mutateAsync({ taskId: stop.taskId })
      else if (!(await cancelSubagent.mutateAsync({ runId: stop.runId })).cancelled) {
        await cancelRun.mutateAsync({ runId: stop.runId })
      }
    } catch (error) {
      toast.error(t("shell.background.stopFailed"), { description: error instanceof Error ? error.message : String(error) })
    } finally {
      refreshTasks()
      void utils.subagents.backgroundRuns.invalidate()
    }
  }
}

/**
 * «Остановить все» cancels the tasks an orchestrator chat started. A task chat lists only its own task (cancelProject
 * finds none for it), so there the row's own stop button is the way.
 */
function useStopAllTasks(chatId: string, tasks: BackgroundTasks) {
  const t = useT()
  const cancelAll = trpc.projectOrchestrator.cancelAll.useMutation()
  const refreshTasks = useRefreshTasks()
  const role = trpc.projectOrchestrator.chatRole.useQuery({ chatId }, { staleTime: 60_000 })
  const canStopAll = role.data === "orchestrator" && tasks.running.some((item) => item.kind === "task")
  const stopAll = async () => {
    try {
      const result = await cancelAll.mutateAsync({ chatId })
      toast.success(t("shell.background.stoppedTasks", { count: result.cancelled }))
    } catch (error) {
      toast.error(t("shell.background.stopFailed"), { description: error instanceof Error ? error.message : String(error) })
    } finally {
      refreshTasks()
    }
  }
  return { canStopAll, stopAll }
}

/** The controls in the header of «Фоновые задачи»: «Остановить все», only while a task of this chat runs. */
export function BackgroundTasksActions({ chatId }: { chatId: string }) {
  const t = useT()
  const visible = useChatViewVisible()
  const tasks = useBackgroundTasks(chatId, { enabled: visible })
  const { canStopAll, stopAll } = useStopAllTasks(chatId, tasks)
  if (!canStopAll) return null
  return (
    <IconAction label={t("shell.background.stopAll")} size="sm" side="top" onClick={() => void stopAll()}>
      <CircleStop />
    </IconAction>
  )
}

export function BackgroundTasksBody({
  chatId,
  tasks,
  selectedTaskId,
  onOpen,
}: {
  chatId: string
  tasks: BackgroundTasks
  /** The task a card in the chat opened this tab for: highlighted and expanded */
  selectedTaskId?: string | null
  /** A click on a row's title: its conversation opens in the panel (the helper view) */
  onOpen?: (item: BackgroundItem) => void
}) {
  const t = useT()
  const setHiddenBeforeAt = useSetAtom(useMemo(() => backgroundTasksHiddenBeforeAtomFamily(chatId), [chatId]))
  const now = useNow(tasks.running.length > 0)
  const stop = useStopBackgroundItem()
  // The server's clock may run ahead of this one: hide at least everything listed now.
  const clearFinished = () =>
    setHiddenBeforeAt(Math.max(Date.now(), ...tasks.finished.map((item) => item.finishedAt ?? 0)))
  // The provider name only tells rows apart when the list mixes providers.
  // A row without a model is not another engine: models are compared only among rows that name one.
  const allItems = [...tasks.running, ...tasks.finished]
  const showProvider =
    new Set(allItems.map((item) => item.provider)).size > 1 ||
    new Set(allItems.filter((item) => item.model).map(engineLabel)).size > 1

  return (
    <div className="flex h-full min-w-0 flex-col overflow-hidden">
      <div className="flex-1 overflow-y-auto px-2 py-2">
        {tasks.running.length === 0 && tasks.finished.length === 0 ? (
          <div className="px-2 py-6 text-meta text-muted-foreground">{t("shell.background.empty")}</div>
        ) : (
          <>
            <Section title={t("shell.background.running")} items={tasks.running} now={now} onStop={stop} showProvider={showProvider} selectedTaskId={selectedTaskId} onOpen={onOpen} />
            <Section
              title={t("shell.background.finished")}
              items={tasks.finished}
              now={now}
              onStop={stop}
              showProvider={showProvider}
              selectedTaskId={selectedTaskId}
              onOpen={onOpen}
              action={
                <button
                  type="button"
                  onClick={clearFinished}
                  aria-label={t("shell.background.clearFinished")}
                  title={t("shell.background.clearFinished")}
                  className="rounded-sm px-1 text-meta text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {t("shell.background.clear")}
                </button>
              }
            />
          </>
        )}
      </div>
    </div>
  )
}

function Section({ title, items, now, onStop, showProvider, selectedTaskId, onOpen, action }: {
  title: string
  items: BackgroundItem[]
  now: number
  onStop: (stop: BackgroundStop) => void
  showProvider: boolean
  selectedTaskId?: string | null
  onOpen?: (item: BackgroundItem) => void
  /** A quiet control at the end of the title row («Очистить») */
  action?: React.ReactNode
}) {
  if (items.length === 0) return null
  return (
    <section className="mb-3">
      <div className="flex items-center justify-between gap-2 pb-1 pl-2 pr-1">
        <h3 className="text-meta font-medium text-muted-foreground">
          {title} <span className="font-normal tabular-nums">{items.length}</span>
        </h3>
        {action}
      </div>
      <div className="space-y-1">
        {items.map((item) => <ItemRow key={item.id} item={item} now={now} onStop={onStop} showProvider={showProvider} selectedTaskId={selectedTaskId} onOpen={onOpen} />)}
      </div>
    </section>
  )
}

/** Colour only for exceptions: accent while running, warning when it waits, negative on failure; finished rows stay neutral. */
const STATUS_DOT: Record<BackgroundStatus, string> = {
  queued: "bg-muted-foreground/40",
  running: "bg-primary",
  needs_input: "bg-warning",
  stalled: "bg-warning",
  done: "bg-muted-foreground",
  failed: "bg-negative",
  stopped: "border border-muted-foreground/60",
  interrupted: "bg-negative",
  uncertain: "bg-warning",
}

function ItemRow({ item, now, onStop, showProvider, selectedTaskId, onOpen }: {
  item: BackgroundItem
  now: number
  onStop: (stop: BackgroundStop) => void
  showProvider: boolean
  selectedTaskId?: string | null
  onOpen?: (item: BackgroundItem) => void
}) {
  const t = useT()
  const selected = isSelectedItem(item, selectedTaskId)
  const [expanded, setExpanded] = useState(selected)
  const rowRef = useRef<HTMLDivElement>(null)
  // A card in the chat points at this task: open it and bring it into view
  useEffect(() => {
    if (!selected) return
    setExpanded(true)
    rowRef.current?.scrollIntoView?.({ block: "nearest" })
  }, [selected])
  const elapsed = elapsedMs(item, now)
  const toggle = () => setExpanded((value) => !value)
  const failure = item.status === "failed" || item.status === "interrupted"
  const liveLine = item.kind === "task" && item.status === "running"
    ? item.waiting && item.waiting.durable && item.waiting.wake?.backgroundJob
      ? t("shell.background.helper.waitingOwnJob")
      : item.waiting && item.waiting.until > now
      ? t("shell.background.helper.waiting", { reason: item.waiting.reason })
      : item.liveStep
        ? t("shell.background.helper.now", { what: activityVerb(item.liveStep.tool, item.liveStep.label), elapsed: formatElapsed(Math.max(0, now - item.liveStep.at)) })
        : null
    : null
  return (
    <div>
      <div
        ref={rowRef}
        data-selected={selected || undefined}
        className={cn("flex min-h-8 items-center gap-2 rounded-md pr-1 hover:bg-foreground/5", selected && "bg-foreground/[0.06]")}
        title={item.title}
      >
        <button
          type="button"
          aria-label={expanded ? t("shell.background.hideDetails") : t("shell.background.showDetails")}
          aria-expanded={expanded}
          className="flex h-6 w-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:text-foreground"
          onClick={toggle}
        >
          <ChevronRight className={cn("h-4 w-4 transition-transform", expanded && "rotate-90")} />
        </button>
        {item.status === "done" ? (
          <Check role="img" aria-label={backgroundStatusLabel(item.status)} className="-mx-0.5 size-3 shrink-0 text-muted-foreground" />
        ) : item.status === "running" ? (
          // The working snake in the slot of the 8 px dot: a 16 px sprite whose negative margin keeps the layout of the row
          <span role="img" aria-label={backgroundStatusLabel(item.status)} className="-mx-1 inline-flex size-4 shrink-0 items-center justify-center">
            <SnakeAnim kind="working" size={16} />
          </span>
        ) : (
          <span
            role="img"
            aria-label={backgroundStatusLabel(item.status)}
            className={cn("inline-block h-2 w-2 shrink-0 rounded-full", STATUS_DOT[item.status])}
          />
        )}
        <button
          type="button"
          className="min-w-0 flex-1 py-1 text-left"
          onClick={() => (onOpen && item.kind !== "shell" ? onOpen(item) : toggle())}
        >
          <span className="flex min-w-0 items-center gap-1.5 text-caption">
            {item.task?.agentId && <AgentMark agentId={item.task.agentId} />}
            <span className="truncate">{item.title}</span>
          </span>
          {item.reason ? (
            <span className={cn("block truncate text-meta", failure ? "text-negative" : "text-muted-foreground")}>
              {item.reason}
            </span>
          ) : liveLine ? (
            <span className="block truncate text-meta text-muted-foreground">{liveLine}</span>
          ) : null}
        </button>
        {/* A row that knows its model always names it; the bare provider only when the list mixes providers */}
        {(showProvider || item.model) && (
          <span className="max-w-[12rem] shrink-0 truncate text-meta text-muted-foreground" title={[engineLabel(item), item.moved, item.askedModel ? t("settings.routing.askedModel", { model: item.askedModel }) : null].filter(Boolean).join(". ")}>{engineLabel(item)}{item.moved ? ` · ${t("settings.routing.moved")}` : ""}</span>
        )}
        {elapsed !== null && (
          <span className="shrink-0 text-right text-meta tabular-nums text-muted-foreground">{elapsedLabel(item.status, elapsed)}</span>
        )}
        {item.task && <TaskAttentionActions task={item.task} />}
        {item.stop && (
          <IconAction label={t("shell.background.stopAction")} size="sm" aria-label={t("shell.background.stopItem", { title: item.title })} onClick={() => onStop(item.stop!)}>
            <CircleStop />
          </IconAction>
        )}
      </div>
      {expanded && (
        <div className="mb-1 ml-4 space-y-1 border-l border-hairline pl-2 pt-0.5">
          {item.children.length > 0 && (
            <div>
              <div className="py-1 text-meta text-muted-foreground">{childCountLabel(item.children.length)}</div>
              {item.children.map((child) => <ItemRow key={child.id} item={child} now={now} onStop={onStop} showProvider={showProvider} selectedTaskId={selectedTaskId} onOpen={onOpen} />)}
            </div>
          )}
          {item.currentTool && (
            <div className="text-meta text-muted-foreground">
              {t("shell.background.currentTool")} <span className="text-foreground">{toolLabel(item.currentTool)}</span>
            </div>
          )}
          {item.command && (
            <div className="max-h-24 overflow-y-auto whitespace-pre-wrap break-all rounded bg-muted/40 px-2 py-1 font-mono text-meta text-foreground">
              {item.command}
            </div>
          )}
          {item.kind === "task" && (item.status === "running" || item.status === "stalled") && <TaskLiveBlock item={item} now={now} />}
          {(item.output || !(item.kind === "task" && (item.status === "running" || item.status === "stalled"))) && (
            <div className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded bg-muted/40 px-2 py-1 text-meta text-muted-foreground">
              {item.output ?? t((item.status === "running" || item.status === "stalled") ? "shell.background.thinkingNoSteps" : "shell.background.noOutput")}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

/** «Читаю», «Выполняю команду», «Life · notes»: the titles the chat shows for the same tools. */
function toolLabel(toolName: string): string {
  const type = `tool-${toolName}`
  const meta = AgentToolRegistry[type]
  if (meta) return meta.title({ type, state: "input-available", input: {} })
  return parseMcpToolType(type)?.displayName ?? toolName
}
