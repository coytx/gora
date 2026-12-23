"use client"

import { memo, useEffect, useMemo, useRef } from "react"
import { ArrowLeft, ArrowUpRight } from "../../icons/gora"
import { ChatMarkdownRenderer } from "../../components/chat-markdown-renderer"
import { IconAction } from "../../components/ui/icon-action"
import { trpc } from "../../lib/trpc"
import { useT } from "../../lib/i18n"
import { cn } from "../../lib/utils"
import { AgentThinkingTool } from "../agents/ui/agent-thinking-tool"
import { ToolRow } from "../agents/ui/agent-tool-row"
import { useOpenLocalChat } from "../project-orchestrator/hooks"
import { AgentGlyph } from "../gora-agents/agent-glyph"
import { timelineFromEvents, timelineFromMessages, toolStepCount, type TimelinePart } from "./helper-timeline"
import { liveActivity, timelineFromLiveSteps, type LiveActivity } from "./live-activity"
import { elapsedMs, formatElapsed, isRunningStatus, engineLabel, type BackgroundItem } from "./model"

/** The raw run id of a `run:<id>` row; null for any other row. */
export function runIdOf(item: Pick<BackgroundItem, "id" | "kind">): string | null {
  return item.kind === "run" && item.id.startsWith("run:") ? item.id.slice(4) : null
}

/**
 * The timeline of one helper: a subagent run (live activity events) or a project task (the messages of its task
 * chat). `null` for `loading` / `missing` is told apart so the panel can say why it is empty.
 */
function useHelperTimeline(item: BackgroundItem, running: boolean, now: number): { parts: TimelinePart[]; loading: boolean; missing: boolean; agentName: string | null; model: string | null; effort: string | null; activity: LiveActivity | null } {
  const runId = runIdOf(item)
  const taskChatId = item.kind === "task" ? item.openChatId : null
  const activity = trpc.subagents.runActivity.useQuery(
    { runId: runId ?? "" },
    { enabled: !!runId, refetchInterval: running ? 1_500 : false, placeholderData: (previous) => previous },
  )
  const meta = trpc.chats.getMeta.useQuery({ chatId: taskChatId ?? "" }, { enabled: !!taskChatId, staleTime: 30_000 })
  const subChatId = (meta.data?.subChats as Array<{ id: string }> | undefined)?.[0]?.id ?? null
  const page = trpc.chats.getSubChatMessagesPage.useQuery(
    { id: subChatId ?? "", limit: 80, compact: true },
    { enabled: !!subChatId, refetchInterval: running ? 5_000 : false, placeholderData: (previous) => previous },
  )
  // A running task's saved messages hold only its finished turns: the current run's steps come from its events.
  const liveSteps = trpc.projectOrchestrator.taskLiveSteps.useQuery(
    { taskId: item.task?.id ?? "" },
    { enabled: !!taskChatId && !!item.task && running, refetchInterval: 1_500, placeholderData: (previous) => previous },
  )
  const live = taskChatId && running ? liveSteps.data ?? null : null
  const events = activity.data?.events
  const messages = page.data?.messages as Array<{ role?: string; parts?: unknown[] }> | undefined
  const parts = useMemo(() => {
    if (events) return timelineFromEvents(events, running)
    const saved = messages ? timelineFromMessages(messages, running) : []
    return live ? [...saved, ...timelineFromLiveSteps(live.steps)] : saved
  }, [events, messages, running, live])
  const activityLine = live ? liveActivity(live, item.waiting ?? item.task?.waiting, now, formatElapsed) : null
  if (runId) return { parts, loading: activity.isLoading, missing: activity.isSuccess && !activity.data, agentName: activity.data?.agentName ?? null, model: activity.data?.model ?? null, effort: activity.data?.effort ?? null, activity: null }
  return { parts, loading: !!taskChatId && (meta.isLoading || page.isLoading), missing: !taskChatId, agentName: null, model: null, effort: null, activity: activityLine }
}

function TimelineRow({ part, running }: { part: TimelinePart; running: boolean }) {
  const chatStatus = running ? "streaming" : "ready"
  if (part.kind === "text") {
    return (
      <div className="px-2 py-1 text-caption">
        <ChatMarkdownRenderer content={part.text} size="sm" isStreaming={running} />
      </div>
    )
  }
  if (part.kind === "thinking") {
    return (
      <AgentThinkingTool
        part={{ type: "tool-Thinking", state: part.done ? "output-available" : "input-streaming", input: { text: part.text } }}
        chatStatus={chatStatus}
      />
    )
  }
  return <ToolRow part={part.part} chatStatus={chatStatus} />
}

/**
 * One helper opened inside «Фоновые задачи» (the Kimi way): a back arrow to the list, its name and a live dot,
 * «Задача: …» with progress, then the step-by-step timeline drawn by the chat's own rows. The main chat stays on
 * screen. «Открыть отдельно» is the old way (a task's own chat).
 */
export const HelperDetail = memo(function HelperDetail({ item, now, onBack }: { item: BackgroundItem; now: number; onBack: () => void }) {
  const t = useT()
  const openChat = useOpenLocalChat()
  const running = isRunningStatus(item.status)
  const timeline = useHelperTimeline(item, running, now)
  const { loading, missing } = timeline
  // A run or task given to one of the owner's system agents: its name and icon (a run carries the agent's handle as its name).
  const systemAgents = trpc.goraAgents.list.useQuery({ includeArchived: true }, { staleTime: 60_000, retry: false })
  const systemAgent = systemAgents.data?.find((agent) => (item.task?.agentId ? agent.id === item.task.agentId : item.kind === "run" && agent.slug === timeline.agentName))
  const agentName = systemAgent?.name ?? timeline.agentName
  // The live record knows the engine of a run; a run that ended before a restart has it on its row
  const engine = engineLabel({ provider: item.provider, model: timeline.model ?? item.model, effort: timeline.effort ?? item.effort })
  // A run without a live record still has the tail of its output on its row
  const parts = useMemo<TimelinePart[]>(
    () => (timeline.parts.length === 0 && !loading && item.output ? [{ kind: "text", key: "output", text: item.output }] : timeline.parts),
    [timeline.parts, loading, item.output],
  )
  const steps = toolStepCount(parts)
  const elapsed = elapsedMs(item, now)
  const scrollRef = useRef<HTMLDivElement>(null)
  const stuckToEnd = useRef(true)

  // Follow the end while it runs, unless the owner scrolled up to read
  useEffect(() => {
    const el = scrollRef.current
    if (running && el && stuckToEnd.current) el.scrollTop = el.scrollHeight
  }, [parts, running])

  return (
    <div data-helper-detail className="flex h-full min-w-0 flex-col overflow-hidden">
      <div className="flex shrink-0 items-center gap-2 border-b border-hairline px-2 py-1.5">
        <IconAction label={t("shell.background.helper.back")} size="sm" onClick={onBack}>
          <ArrowLeft />
        </IconAction>
        {systemAgent && <AgentGlyph icon={systemAgent.icon} color={systemAgent.color} size={12} className="rounded-[6px]" />}
        <span className="min-w-0 flex-1 truncate text-caption font-medium" title={[agentName, engine].filter(Boolean).join(" · ") || item.title}>
          {agentName}
          {agentName ? <span className="font-normal text-muted-foreground"> · {engine}</span> : engine}
        </span>
        {running && (
          <span className="flex shrink-0 items-center gap-1.5 text-meta text-muted-foreground" data-helper-live>
            <span aria-hidden className="inline-block size-2 rounded-full bg-primary" />
            {t("shell.background.helper.live")}
          </span>
        )}
        {item.openChatId && (
          <button
            type="button"
            onClick={() => openChat(item.openChatId!)}
            className="flex shrink-0 items-center gap-1 rounded-sm px-1 text-meta text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {t("shell.background.helper.openSeparately")}
            <ArrowUpRight className="size-3.5" />
          </button>
        )}
      </div>
      <div className="shrink-0 px-3 py-2">
        <div className="text-caption font-medium">{t("shell.background.helper.task", { title: item.title })}</div>
        <div className="mt-0.5 flex items-center gap-2 text-meta text-muted-foreground">
          {item.reason && <span className={cn("truncate", (item.status === "failed" || item.status === "interrupted") && "text-negative")}>{item.reason}</span>}
          <span className="tabular-nums">{t("shell.background.helper.steps", { count: steps })}</span>
          {elapsed !== null && <span className="tabular-nums">{formatElapsed(elapsed)}</span>}
        </div>
        {timeline.activity && (
          <div className={cn("mt-0.5 truncate text-meta", timeline.activity.kind === "hung" ? "text-negative" : "text-muted-foreground")} data-helper-activity={timeline.activity.kind}>
            {timeline.activity.text}
          </div>
        )}
      </div>
      <div
        ref={scrollRef}
        onScroll={(event) => {
          const el = event.currentTarget
          stuckToEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48
        }}
        className="min-h-0 flex-1 space-y-0.5 overflow-y-auto px-1 pb-3"
      >
        {parts.map((part) => <TimelineRow key={part.key} part={part} running={running} />)}
        {parts.length === 0 && (
          <div className="px-2 py-4 text-meta text-muted-foreground">
            {loading ? t("shell.background.helper.loading") : missing ? t("shell.background.helper.noRecord") : t("shell.background.helper.empty")}
          </div>
        )}
      </div>
    </div>
  )
})
