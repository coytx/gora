import { memo } from "react"
import { cn } from "../../lib/utils"
import { useT } from "../../lib/i18n"
import { trpc } from "../../lib/trpc"
import { useOpenLocalChat } from "./hooks"
import { useTaskForChat } from "./task-for-chat"
import {
  TaskStatusDot,
  taskEngineLabel,
  taskReasonText,
  taskStatusLabel,
} from "./task-status"
import { TaskAttentionActions } from "./task-actions"
import { MainChatButton } from "./main-chat-button"

/**
 * Shown above the messages: a task chat's status strip. A main chat and a plain project chat show nothing here (the
 * plain chat's link back to the main chat is in the chat header); the main chat's tasks are in the header's pill.
 */
export const ProjectTasksPanel = memo(function ProjectTasksPanel({ chatId }: { chatId: string }) {
  const role = trpc.projectOrchestrator.chatRole.useQuery({ chatId }, { staleTime: 60_000 })
  if (role.data === "orchestrator") return null
  if (role.data === "task") return <TaskStrip chatId={chatId} />
  return null
})

/** «В очереди, №2 · в проекте занято 8 из 8» / «Ждёт задачи: A, B» for a queued task; null for any other. */
function useQueueText(taskId: string | undefined, status: string | undefined): string | null {
  const t = useT()
  const info = trpc.projectOrchestrator.queueInfo.useQuery(
    { taskId: taskId ?? "" },
    { enabled: Boolean(taskId) && status === "queued", refetchInterval: 15_000 },
  )
  const queue = info.data
  if (status !== "queued" || !queue) return null
  if (queue.blockedBy.length > 0) {
    return t("macDock.tasksPanel.queueWaitingFor", { names: queue.blockedBy.map((item) => item.title).join(", ") })
  }
  const parts: string[] = []
  if (queue.position !== null) parts.push(t("macDock.tasksPanel.queuePosition", { position: queue.position }))
  if (queue.projectRunning >= queue.projectLimit) {
    parts.push(t("macDock.tasksPanel.queueProjectFull", { running: queue.projectRunning, limit: queue.projectLimit }))
  }
  const engine = queue.engine
  if (engine && engine.running >= engine.cap) {
    const name = engine.provider.replace(/^acp:/, "")
    parts.push(engine.cap === 0
      ? t("macDock.tasksPanel.queueEngineOff", { engine: name })
      : t("macDock.tasksPanel.queueEngineFull", { engine: name, running: engine.running, cap: engine.cap }))
  }
  return parts.join(" · ") || null
}

function TaskStrip({ chatId }: { chatId: string }) {
  const t = useT()
  const task = useTaskForChat(chatId, { staleTime: 30_000 })
  const openChat = useOpenLocalChat()
  const data = task.data
  const queueText = useQueueText(data?.id, data?.status)
  if (!data) return null
  const holderText = data.status === "needs_input" && data.waitingFor ? t(data.waitingFor === "main" ? "macDock.tasksPanel.questionAtMain" : "macDock.tasksPanel.questionAtOwner") : null
  const reason = queueText ?? holderText ?? taskReasonText(data)
  return (
    <div className="flex-shrink-0 max-w-2xl w-full mx-auto px-2 pt-3">
      <div className="flex items-center gap-2 px-1 min-h-8 text-meta text-muted-foreground"
        title={data.attention?.error ?? reason ?? undefined}>
        <TaskStatusDot snake status={data.status} waitingFor={data.waitingFor} waiting={(data as { waiting?: { durable?: boolean; reason?: string; until?: number } | null }).waiting} />
        <span className="min-w-0 truncate" title={taskEngineLabel(data)}>
          {taskStatusLabel(data)} · {taskEngineLabel(data)}
        </span>
        {reason && (
          <span className={cn("min-w-0 truncate", data.status === "failed" && "text-negative")}>{reason}</span>
        )}
        <span className="flex-1" />
        <TaskAttentionActions task={data} />
        <MainChatButton onClick={() => openChat(data.orchestratorChatId)} />
      </div>
    </div>
  )
}
