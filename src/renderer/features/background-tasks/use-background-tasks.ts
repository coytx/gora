import { atom, useAtomValue } from "jotai"
import { atomFamily } from "jotai/utils"
import { useEffect, useMemo, useState } from "react"
import { trpc } from "../../lib/trpc"
import { agentChatStore } from "../agents/stores/agent-chat-store"
import { createChatViewSnapshot } from "../agents/stores/chat-view-snapshot"
import {
  assistantIdsPerChatAtomFamily,
  getPerChatMessageKey,
  messageAtomFamily,
  userMessageIdsPerChatAtom,
} from "../agents/stores/message-store"
import { loadingSubChatsAtom, subChatStreamingAtomFamily } from "../agents/stores/sub-chat-status"
import { useAgentSubChatStore } from "../agents/stores/sub-chat-store"
import { backgroundTasksHiddenBeforeAtomFamily } from "./atoms"
import { eventDrivenInterval, useOrchestratorEventsLive } from "../project-orchestrator/events-link"
import { useTaskForChat } from "../project-orchestrator/task-for-chat"
import { buildBackgroundTasks, isShellPart, type BackgroundTasks, type ShellSource } from "./model"

/** How often the Workflow agents are re-read while something runs. */
const WORKFLOW_POLL_MS = 4_000

const noShellsAtom = atom<ShellSource[]>([])

/**
 * A sub-chat's background shell / Monitor parts from the message store, oldest
 * first; those in the message a streaming turn is writing are live. Streaming
 * rewrites the last message on every chunk, so the same array comes back while
 * no shell part changed.
 */
const shellSourcesAtomFamily = atomFamily((subChatId: string) => {
  let cached: { key: string; sources: ShellSource[] } = { key: "[]", sources: [] }
  return atom((get) => {
    const streaming = get(subChatStreamingAtomFamily(subChatId))
    const userIds = get(userMessageIdsPerChatAtom(subChatId))
    const sources: ShellSource[] = []
    userIds.forEach((userId, group) => {
      const assistantIds = get(assistantIdsPerChatAtomFamily(`${subChatId}:${userId}`))
      assistantIds.forEach((id, index) => {
        const live = streaming && group === userIds.length - 1 && index === assistantIds.length - 1
        for (const part of get(messageAtomFamily(getPerChatMessageKey(subChatId, id)))?.parts ?? []) {
          if (isShellPart(part)) sources.push({ part, live })
        }
      })
    })
    const key = JSON.stringify(sources)
    if (key !== cached.key) cached = { key, sources }
    return cached.sources
  })
})

/**
 * The open chat's background work, shared by the panel and the header / Hub
 * badges (one set of cached queries). The visible chat view's instance
 * (`primary`, mounted whether or not «Фоновые» was ever shown) never opens the
 * panel: a new running item is shown by the badges, not by popping a panel.
 * Nothing polls: task and run changes arrive through useProjectOrchestratorEvents
 * and invalidate these queries. Only while that subscription is down does the
 * primary instance poll, every 10 s and not while the window is hidden. The
 * task list is the light `tasksSummary` (running ones and the last finished,
 * no report bodies). Shells come from the active sub-chat's messages, not from
 * a query.
 */
export function useBackgroundTasks(
  chatId: string,
  { enabled = true, primary = false }: { enabled?: boolean; primary?: boolean } = {},
): BackgroundTasks {
  const loadingSubChats = useAtomValue(loadingSubChatsAtom)
  const streaming = useMemo(() => [...loadingSubChats.values()].includes(chatId), [loadingSubChats, chatId])
  const [progressing, setProgressing] = useState(false)
  const eventsLive = useOrchestratorEventsLive()
  const refetchInterval = eventDrivenInterval(eventsLive, primary && enabled && (streaming || progressing))

  const role = trpc.projectOrchestrator.chatRole.useQuery({ chatId }, { enabled, staleTime: 60_000 })
  const isOrchestrator = role.data === "orchestrator"
  const isTask = role.data === "task"
  const tasks = trpc.projectOrchestrator.tasksSummary.useQuery(
    { chatId },
    { enabled: enabled && isOrchestrator, staleTime: 5_000, refetchInterval },
  )
  const ownTask = useTaskForChat(chatId, { enabled: enabled && isTask, staleTime: 5_000, refetchInterval })
  const taskRows = isOrchestrator ? tasks.data : undefined
  const chatIds = useMemo(() => [chatId, ...(taskRows ?? []).map((task) => task.taskChatId)], [chatId, taskRows])
  const hiddenBeforeAt = useAtomValue(useMemo(() => backgroundTasksHiddenBeforeAtomFamily(chatId), [chatId]))
  const runs = trpc.subagents.backgroundRuns.useQuery(
    // Runs «Очистить» hid are not sent again; the newest 100 are enough for the panel.
    { chatIds, limit: 100, since: hiddenBeforeAt },
    {
      enabled: enabled && role.isSuccess && (!isOrchestrator || tasks.isSuccess),
      refetchInterval,
      placeholderData: (previous) => previous,
    },
  )
  // A Claude Workflow's inner agents have no run row: the server reads them from the CLI's session files. Project
  // chats do not run Workflows (they are project tasks), so only the others ask.
  const workflow = trpc.subagents.workflowAgents.useQuery(
    { chatId },
    {
      enabled: enabled && role.isSuccess && !isOrchestrator && !isTask,
      // The CLI's session files raise no event: poll while a turn streams or a process of the chat lives on in the background.
      refetchInterval: (query) => (streaming || query.state.data?.processAlive ? WORKFLOW_POLL_MS : false),
      placeholderData: (previous) => previous,
    },
  )
  const subChatId = useAgentSubChatStore(useMemo(() => createChatViewSnapshot(chatId), [chatId])).activeSubChatId
  const shells = useAtomValue(
    useMemo(() => (enabled && subChatId ? shellSourcesAtomFamily(subChatId) : noShellsAtom), [enabled, subChatId]),
  )

  const ownTaskRow = isTask ? ownTask.data ?? null : null
  const model = useMemo(
    () => buildBackgroundTasks({
      chatId,
      tasks: taskRows ?? [],
      ownTask: ownTaskRow,
      runs: runs.data ?? [],
      hiddenBeforeAt,
      shells,
      // The run this window views for the sub-chat; its cursor is set before a live shell part arrives.
      liveRunId: subChatId ? agentChatStore.getRunCursor(subChatId)?.runId ?? null : null,
      workflowAgents: workflow.data?.agents,
      processAlive: workflow.data?.processAlive ?? false,
    }),
    [chatId, taskRows, ownTaskRow, runs.data, hiddenBeforeAt, shells, subChatId, workflow.data],
  )

  // A task waiting for the owner's answer does not move by itself: it keeps no poll alive.
  const anyProgressing = model.running.some((item) => item.status !== "needs_input")
  useEffect(() => setProgressing(anyProgressing), [anyProgressing])

  return model
}
