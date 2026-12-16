import { useAtomValue, useSetAtom } from "jotai"
import { useCallback, useEffect, useMemo, useRef } from "react"
import {
  desktopViewAtom,
  selectedAgentChatIdAtom,
  showNewChatFormAtom,
} from "../agents/atoms"
import {
  defaultWorkspaceCodexModelIdAtom,
  defaultWorkspaceCodexThinkingAtom,
  defaultWorkspaceCursorModelIdAtom,
  defaultWorkspaceModelIdAtom,
  defaultWorkspaceProviderAtom,
} from "../../lib/atoms"
import { trpc, trpcClient } from "../../lib/trpc"
import { noteFullTranscript } from "../agents/lib/transcript-store"
import { createTranscriptMirror } from "./headless-mirror"
import { setOrchestratorEventsLive } from "./events-link"
import { focusManager } from "@tanstack/react-query"

/** Provider + model the orchestrator uses: Settings → default model. */
export function useDefaultOrchestratorEngine(): {
  provider: "claude-code" | "codex" | "cursor" | "opencode" | "qwen" | "kimi"
  model: string | null
} {
  const provider = useAtomValue(defaultWorkspaceProviderAtom)
  const claudeModel = useAtomValue(defaultWorkspaceModelIdAtom)
  const codexModel = useAtomValue(defaultWorkspaceCodexModelIdAtom)
  const codexThinking = useAtomValue(defaultWorkspaceCodexThinkingAtom)
  const cursorModel = useAtomValue(defaultWorkspaceCursorModelIdAtom)
  switch (provider) {
    case "claude-code":
      return { provider, model: claudeModel || null }
    case "codex":
      return { provider, model: codexModel ? `${codexModel}/${codexThinking}` : null }
    case "cursor":
      return { provider, model: cursorModel || null }
    default:
      return { provider, model: null }
  }
}

/** Select a local chat the same way the sidebar does. */
export function useOpenLocalChat() {
  const setSelectedChatId = useSetAtom(selectedAgentChatIdAtom)
  const setShowNewChatForm = useSetAtom(showNewChatFormAtom)
  const setDesktopView = useSetAtom(desktopViewAtom)
  return useCallback(
    (chatId: string) => {
      setSelectedChatId(chatId)
      setShowNewChatForm(false)
      setDesktopView(null)
    },
    [setSelectedChatId, setShowNewChatForm, setDesktopView],
  )
}

/** Events arriving within this window refresh the lists once (a task finishing emits several). */
export const EVENT_INVALIDATE_DEBOUNCE_MS = 250

/** One app-wide subscription that keeps orchestrator queries fresh. */
export function useProjectOrchestratorEvents() {
  const utils = trpc.useUtils()
  const utilsRef = useRef(utils)
  utilsRef.current = utils
  // What the burst of events touched; flushed once when it calms down.
  const pending = useRef<{ overview: boolean; tasks: Set<string>; taskForChat: boolean; runs: Set<string> }>({
    overview: false, tasks: new Set(), taskForChat: false, runs: new Set(),
  })
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const flush = useCallback(() => {
    timer.current = null
    const batch = pending.current
    pending.current = { overview: false, tasks: new Set(), taskForChat: false, runs: new Set() }
    const u = utilsRef.current
    // The task board's «В работе» / «Нужен ответ» follow the same run and task events
    void u.kanban.activity.invalidate()
    void u.projectOrchestrator.ownerQuestions.invalidate()
    if (batch.overview) {
      void u.projectOrchestrator.overview.invalidate()
      void u.projectOrchestrator.headlessRuns.invalidate()
      void u.chats.list.invalidate()
    }
    for (const chatId of batch.tasks) {
      void u.projectOrchestrator.tasks.invalidate({ chatId })
      void u.projectOrchestrator.tasksSummary.invalidate({ chatId })
    }
    if (batch.taskForChat) void u.projectOrchestrator.taskForChat.invalidate()
    if (batch.tasks.size > 0 || batch.runs.size > 0) {
      void u.subagents.backgroundRuns.invalidate()
      void u.subagents.workflowAgents.invalidate()
      // A turn that ended may have written files (engines that report no file-changed event too): the open Files tab re-lists.
      void u.files.listDir.invalidate()
    }
  }, [])

  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current)
    setOrchestratorEventsLive(false)
  }, [])

  const subscription = trpc.projectOrchestrator.onEvent.useSubscription(undefined, {
    onData: (event) => {
      const batch = pending.current
      if (event.type === "runs-changed") {
        batch.runs.add(event.chatId)
      } else {
        batch.overview = true
        if (event.type === "tasks-changed") {
          batch.tasks.add(event.orchestratorChatId)
          batch.taskForChat = true
        }
      }
      if (!timer.current) timer.current = setTimeout(flush, EVENT_INVALIDATE_DEBOUNCE_MS)
    },
  })
  // A reconnected subscription missed events: refresh once, then it is live again.
  const live = subscription.status === "pending"
  useEffect(() => {
    setOrchestratorEventsLive(live)
    if (!live) return
    const u = utilsRef.current
    void u.projectOrchestrator.overview.invalidate()
    void u.projectOrchestrator.tasksSummary.invalidate()
    void u.projectOrchestrator.taskForChat.invalidate()
    void u.subagents.backgroundRuns.invalidate()
  }, [live])
}

/**
 * While the main process runs a turn for this sub-chat (background task or
 * orchestrator auto-react), mirror its persisted messages into the open chat.
 */
export function useHeadlessRunSync(params: {
  subChatId: string
  status: string
  setMessages: (messages: any[]) => void
}) {
  const { subChatId, status, setMessages } = params
  const runs = trpc.projectOrchestrator.headlessRuns.useQuery(undefined, {
    staleTime: 2_000,
    // `run-changed` / `tasks-changed` events invalidate it; the poll is the net for a missed one.
    refetchInterval: (query) =>
      (query.state.data ?? []).some((r) => r.subChatId === subChatId) ? 5_000 : false,
  })
  const active = (runs.data ?? []).some((run) => run.subChatId === subChatId)
  const wasActive = useRef(false)
  const setMessagesRef = useRef(setMessages)
  setMessagesRef.current = setMessages
  // One pull at a time, and the transcript only when its revision moved (headless-mirror.ts).
  const mirror = useMemo(
    () =>
      createTranscriptMirror({
        subChatId,
        // The head is a row without its transcript; the transcript itself comes from the one call that reads
        // only that column (getSubChat would also read the chat and project rows around it).
        getSubChat: async (input) => {
          if (input.includeMessages === false) return trpcClient.chats.getSubChat.query(input)
          const page = await trpcClient.chats.getSubChatMessages.query({ subChatId: input.id })
          return page ? { messages: page.messages, messageRevision: page.revision } : null
        },
        apply: (messages, revision) => {
          setMessagesRef.current(messages)
          // The Chat now holds the whole transcript: a paged entry must not offer earlier pages any more.
          noteFullTranscript({ subChatId, messages, revision })
        },
      }),
    [subChatId],
  )

  useEffect(() => {
    if (!active && !wasActive.current) return
    // Never overwrite a turn the user is streaming in this window.
    if (status === "streaming" || status === "submitted") return
    let cancelled = false
    // A hidden window or a downed link pulls nothing (React Query's focus is both); the first pull stays.
    const pull = () => { if (focusManager.isFocused()) void mirror.pull(() => !cancelled) }
    void mirror.pull(() => !cancelled)
    if (!active) {
      wasActive.current = false
      return () => {
        cancelled = true
      }
    }
    wasActive.current = true
    const timer = setInterval(pull, 1_500)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [active, status, mirror])

  return { headlessActive: active }
}
