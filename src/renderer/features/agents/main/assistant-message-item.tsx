"use client"

import { useT, translate } from "../../../lib/i18n"
import { useAtomValue } from "jotai"
import { ListTree, MoreHorizontal } from "../../../icons/gora"
import { Fragment, memo, useCallback, useContext, useMemo, useState } from "react"
import { extractGoraMcpMeta } from "../../../../shared/acp-mcp-tool-normalizer"

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../../../components/ui/dropdown-menu"
import { CollapseIcon, ExpandIcon, PlanIcon } from "../../../components/ui/icons"
import { TextShimmer } from "../../../components/ui/text-shimmer"
import { cn } from "../../../lib/utils"
import { showMessageJsonAtom } from "../atoms"
import { MessageJsonDisplay } from "../ui/message-json-display"
import { AgentAskUserQuestionTool } from "../ui/agent-ask-user-question-tool"
import { AgentExploringGroup } from "../ui/agent-exploring-group"
import { AgentTaskToolsGroup } from "../ui/agent-task-tools"
import { AgentPlanFileTool } from "../ui/agent-plan-file-tool"
import { isHiddenToolPart, isPlanFile } from "../ui/agent-tool-utils"
import { normalizeToolPartCached } from "./normalize-tool-part"
import { groupExploringTools, groupTaskTools } from "./group-tool-parts"
import { ToolRow } from "../ui/agent-tool-row"
import { findAnswerStartIndex, findStreamingFoldIndex } from "./message-collapse"
import {
  AgentMessageUsage,
  CONTINUE_TURN_EVENT,
  type AgentMessageMetadata,
} from "../ui/agent-message-usage"
import { AgentPlanTool } from "../ui/agent-plan-tool"
import { AgentTaskTool } from "../ui/agent-task-tool"
import { AgentThinkingTool } from "../ui/agent-thinking-tool"
import { AgentTodoTool } from "../ui/agent-todo-tool"
import { AgentGenericToolCall, AgentMcpToolCall, studioRequestIdOfPart, type StudioCardMode } from "../ui/agent-mcp-tool-call"
import { StudioAgentRequestCard } from "../../studio/studio-agent-request-card"
import {
  AgentToolRegistry,
  getToolStatus,
  parseMcpToolType,
  GORA_TOOL_LABEL,
} from "../ui/agent-tool-registry"
import {
  CopyButton,
  PlayButton,
  getMessageTextContent,
} from "../ui/message-action-buttons"
import { shouldGroupOrphan } from "../lib/task-parts"
import { GitActivityBadges } from "../ui/git-activity-badges"
import { ForkContext } from "./fork-context"
import { usePhoneShell } from "../../mobile-shell/viewport"
import { deleteMessage, setMessageInContext } from "../lib/chat-history-client"
import { MessageHistoryButtons, NotInContextRow } from "../ui/message-history-buttons"
import { isContextExcluded } from "../../../../shared/chat-context"
import { AgentWaitingRow } from "../ui/agent-waiting-row"
import { readServiceJobNote } from "../../../../shared/service-jobs"
import { ServiceJobRow } from "../../service-jobs/service-job-row"
import { readStudioAgentNote } from "../../../../shared/studio-agent-note"
import { StudioAgentNoteRow } from "../../studio/studio-agent-note"
import { MemoizedTextPart } from "./memoized-text-part"
import { supersededToolInputIds } from "./live-tool-input"

// Stable mcpInfo for opaque "MCP: tool" parts (keeps AgentMcpToolCall memo hits).
const OPAQUE_LIFE_TOOL_MCP_INFO = {
  serverName: "gora-life",
  toolName: "life_tool",
  displayName: GORA_TOOL_LABEL,
  category: "other",
} as const

// Embedded __goraMcp meta lives in the tool result — only parse once the
// output is available, and cache per part/output.
const goraMcpMetaCache = new WeakMap<
  object,
  { output: unknown; result: unknown; meta: ReturnType<typeof extractGoraMcpMeta> }
>()

function extractGoraMcpMetaCached(part: any): ReturnType<typeof extractGoraMcpMeta> {
  if (!part || typeof part !== "object") return null
  if (part.state !== "output-available") return null
  const cached = goraMcpMetaCache.get(part)
  if (cached && cached.output === part.output && cached.result === part.result) {
    return cached.meta
  }
  const meta = extractGoraMcpMeta(part)
  goraMcpMetaCache.set(part, { output: part.output, result: part.result, meta })
  return meta
}

// An ACP agent's AskUserQuestion part wraps the arguments ({ toolName, args: { questions } })
// and reports the answers as JSON text ('{"answers":{…}}'): the shapes the question card reads.
function acpQuestionInput(input: any): any {
  return !input?.questions && input?.args?.questions ? input.args : input
}

function acpQuestionResult(output: unknown): unknown {
  if (typeof output !== "string") return output
  try {
    const parsed = JSON.parse(output)
    return parsed && typeof parsed === "object" && "answers" in parsed ? parsed : output
  } catch {
    return output
  }
}

const STREAMING_REASONING_STATES = new Set(["streaming", "in_progress", "input-streaming"])
const DONE_REASONING_STATES = new Set(["done", "completed", "result", "output-available"])
const ERROR_REASONING_STATES = new Set(["error", "output-error"])

function mapReasoningStateToThinkingState(state: unknown): string {
  if (typeof state !== "string") {
    return "output-available"
  }

  const normalized = state.trim().toLowerCase()
  if (STREAMING_REASONING_STATES.has(normalized)) return "input-streaming"
  if (DONE_REASONING_STATES.has(normalized)) return "output-available"
  if (ERROR_REASONING_STATES.has(normalized)) return "output-error"
  return "output-available"
}

function getThinkingText(part: any): string {
  if (typeof part?.input?.text === "string") return part.input.text
  if (typeof part?.text === "string") return part.text
  return ""
}

function toThinkingToolPart(part: any, messageId: string | undefined, index: number, textOverride?: string): any {
  const normalizedState = mapReasoningStateToThinkingState(part.state)
  const text = textOverride ?? getThinkingText(part)
  const normalizedPart = {
    ...part,
    type: "tool-Thinking",
    toolCallId:
      typeof part.toolCallId === "string" && part.toolCallId.length > 0
        ? part.toolCallId
        : typeof part.id === "string" && part.id.length > 0
          ? part.id
          : `reasoning-${messageId || "message"}-${index}`,
    toolName: typeof part.toolName === "string" ? part.toolName : "Thinking",
    input: {
      ...(part.input && typeof part.input === "object" ? part.input : {}),
      text,
    },
    state: normalizedState,
  }

  if (normalizedState !== "output-available") {
    return normalizedPart
  }

  const completedResult = { completed: true }
  return {
    ...normalizedPart,
    result: normalizedPart.result ?? completedResult,
    output: normalizedPart.output ?? completedResult,
  }
}


const isThinkingPart = (part: any) => part?.type === "reasoning" || part?.type === "tool-Thinking"

/**
 * The finished «Размышление» blocks of one message read as one: the first of them carries the text of all, the
 * others are not drawn. A block that still streams stays on its own (it is the live status line).
 * Null when there is nothing to merge.
 */
export function mergeFinishedThinking(parts: ReadonlyArray<any>): { first: any; text: string; count: number } | null {
  const finished = parts.filter(
    (part) => isThinkingPart(part) && getThinkingText(part).trim() && mapReasoningStateToThinkingState(part.state) === "output-available",
  )
  if (finished.length < 2) return null
  return { first: finished[0], text: finished.map((part) => getThinkingText(part).trim()).join("\n\n"), count: finished.length }
}

/** Tools whose card must stay on screen: a question waits for an answer, a plan is a card of its own. */
function keepsOutOfFold(part: any): boolean {
  if (part?.type === "tool-AskUserQuestion" || part?.type === "tool-PlanWrite") return true
  return (part?.type === "tool-Write" || part?.type === "tool-Edit") && isPlanFile(part?.input?.file_path || "")
}

export type MessageSegment = { kind: "text" | "steps"; parts: any[]; start: number; fold: boolean }

/**
 * A finished turn that ends without an answer text (it was stopped, or only worked): every run of steps between
 * its texts folds into one quiet «N шагов» line. A run with a question or a plan card is left open, and so is a
 * run of a single step (it already is one line).
 */
export function segmentFinishedTurn(parts: ReadonlyArray<any>, countVisible: (part: any) => boolean): MessageSegment[] {
  const segments: MessageSegment[] = []
  parts.forEach((part, index) => {
    if (part?.type === "step-start") return
    const isText = part?.type === "text"
    if (isText && !part.text?.trim()) return
    const kind = isText ? "text" : "steps"
    const last = segments[segments.length - 1]
    if (last && last.kind === kind && kind === "steps") last.parts.push(part)
    else segments.push({ kind, parts: [part], start: index, fold: false })
  })
  for (const segment of segments) {
    if (segment.kind !== "steps") continue
    segment.fold = !segment.parts.some(keepsOutOfFold) && segment.parts.filter(countVisible).length >= 2
  }
  return segments
}

// Collapsible steps component
interface CollapsibleStepsProps {
  stepsCount: number
  children: React.ReactNode
  defaultExpanded?: boolean
}

function CollapsibleSteps({
  stepsCount,
  children,
  defaultExpanded = false,
}: CollapsibleStepsProps) {
  const t = useT()
  const [isExpanded, setIsExpanded] = useState(defaultExpanded)

  if (stepsCount === 0) return null

  return (
    <div className="mb-2" data-collapsible-steps="true">
      <div
        className="flex items-center justify-between rounded-md py-1 px-2 cursor-pointer hover:bg-muted/50 transition-colors"
        onClick={() => setIsExpanded(!isExpanded)}
      >
        <div className="flex items-center gap-2 text-meta text-muted-foreground">
          <ListTree className="w-4 h-4 flex-shrink-0" />
          <span className="font-medium whitespace-nowrap">
            {t("chat.view.steps", { count: stepsCount })}
          </span>
        </div>
        <button
          className="p-1 rounded-md hover:bg-accent transition-colors duration-150 ease-out"
          onClick={(e) => {
            e.stopPropagation()
            setIsExpanded(!isExpanded)
          }}
        >
          <div className="relative w-4 h-4">
            <ExpandIcon
              className={cn(
                "absolute inset-0 w-4 h-4 text-muted-foreground transition-opacity duration-200 ease-out",
                isExpanded ? "opacity-0" : "opacity-100",
              )}
            />
            <CollapseIcon
              className={cn(
                "absolute inset-0 w-4 h-4 text-muted-foreground transition-opacity duration-200 ease-out",
                isExpanded ? "opacity-100" : "opacity-0",
              )}
            />
          </div>
        </button>
      </div>
      {isExpanded && <div className="mt-1 space-y-2">{children}</div>}
    </div>
  )
}

// ============================================================================
// ASSISTANT MESSAGE ITEM - MEMOIZED BY MESSAGE ID + PARTS LENGTH
// ============================================================================

export interface AssistantMessageItemProps {
  message: any
  isLastMessage: boolean
  isStreaming: boolean
  status: string
  subChatId: string
  chatId: string
}

// Cache for tracking previous message state per sub-chat/message
// (to detect AI SDK in-place mutations without cross-chat collisions)
// Stores both text lengths and tool states for complete change detection
interface MessageStateSnapshot {
  textLengths: number[]
  partStates: (string | undefined)[]
  lastPartInputJson: string | undefined
  // Engine phase while nothing is visible yet; it lives in message.metadata, which the in-place mutation also hides
  phase: string | undefined
  // The owner took the message out of the agent's context (chat-history): it is drawn dimmed
  excluded: boolean
}
const messageStateCache = new Map<string, MessageStateSnapshot>()

export function clearMessageStateCacheByMessageIds(subChatId: string, messageIds: string[]) {
  for (const id of messageIds) {
    messageStateCache.delete(`${subChatId}:${id}`)
  }
}

function getTrackedPartTextLength(part: any): number {
  if (part?.type === "text") {
    return typeof part.text === "string" ? part.text.length : 0
  }

  if (part?.type === "reasoning") {
    return typeof part.text === "string" ? part.text.length : 0
  }

  if (part?.type === "tool-Thinking") {
    if (typeof part?.input?.text === "string") return part.input.text.length
    if (typeof part?.text === "string") return part.text.length
    return 0
  }

  return -1
}

// Custom comparison - check if message content actually changed
// CRITICAL: AI SDK mutates objects in-place! So prev.message.parts[i].text === next.message.parts[i].text
// even when text HAS changed (they're the same mutated object).
// Solution: Cache state externally and compare those.
export function areMessagePropsEqual(
  prev: AssistantMessageItemProps,
  next: AssistantMessageItemProps
): boolean {
  const msgId = next.message?.id
  const cacheKey = msgId ? `${next.subChatId}:${msgId}` : null

  // Different message ID = different message
  if (prev.message?.id !== next.message?.id) {
    return false
  }

  // Check other props first (cheap comparisons)
  if (prev.status !== next.status) return false
  if (prev.isStreaming !== next.isStreaming) return false
  if (prev.isLastMessage !== next.isLastMessage) return false
  if (prev.subChatId !== next.subChatId) return false
  if (prev.chatId !== next.chatId) return false

  // Get current message state from parts
  const nextParts = next.message?.parts || []
  const lastPart = nextParts[nextParts.length - 1]

  const currentState: MessageStateSnapshot = {
    textLengths: nextParts.map((p: any) => getTrackedPartTextLength(p)),
    // Track ALL part states - critical for detecting Edit plan file streaming!
    partStates: nextParts.map((p: any) => p.state),
    // Track tool input changes - this is critical for tool streaming! Only while the input
    // streams: once it is complete the state changes, and a megabyte Write is not serialised per tick.
    lastPartInputJson:
      lastPart?.input && lastPart.state === "input-streaming" ? JSON.stringify(lastPart.input) : undefined,
    phase: (next.message?.metadata as { phase?: string } | undefined)?.phase,
    excluded: isContextExcluded(next.message),
  }

  // Get cached state from previous render
  const cachedState = cacheKey ? messageStateCache.get(cacheKey) : undefined

  // If no cache, this is first comparison - cache and allow render
  if (!cachedState) {
    if (cacheKey) messageStateCache.set(cacheKey, currentState)
    return false  // First render - must render
  }

  // Compare parts count
  if (cachedState.textLengths.length !== currentState.textLengths.length) {
    messageStateCache.set(cacheKey!, currentState)
    return false  // Parts count changed
  }

  // Compare text lengths (detects streaming text changes!)
  for (let i = 0; i < currentState.textLengths.length; i++) {
    if (cachedState.textLengths[i] !== currentState.textLengths[i]) {
      messageStateCache.set(cacheKey!, currentState)
      return false  // Text length changed = content changed
    }
  }

  // The waiting row names the phase from metadata; it changes at most three times per turn
  if (cachedState.phase !== currentState.phase) {
    messageStateCache.set(cacheKey!, currentState)
    return false
  }

  if (cachedState.excluded !== currentState.excluded) {
    messageStateCache.set(cacheKey!, currentState)
    return false
  }

  // Compare last part's input (detects tool input streaming!)
  if (cachedState.lastPartInputJson !== currentState.lastPartInputJson) {
    messageStateCache.set(cacheKey!, currentState)
    return false  // Tool input changed
  }

  // Compare ALL part states (detects Edit plan file streaming!)
  for (let i = 0; i < currentState.partStates.length; i++) {
    if (cachedState.partStates[i] !== currentState.partStates[i]) {
      messageStateCache.set(cacheKey!, currentState)
      return false  // Part state changed
    }
  }

  // Nothing changed - skip re-render
  return true
}

/**
 * The message body: the ordinary assistant turn. A service-job note (Gora's own line) is drawn by `AssistantMessageItem` below.
 * NOT memoised on purpose: `areMessagePropsEqual` keeps the previous state in a cache and updates it on every call, so it
 * must run exactly once per update. The wrapper below is the one memo; a second memo here made the second call see "no
 * change" and froze every streaming answer on its first frame («Думаю»).
 */
function AssistantTurnItem({
  message,
  isLastMessage,
  isStreaming,
  status,
  subChatId,
  chatId,
}: AssistantMessageItemProps) {
  const t = useT()
  const showMessageJson = useAtomValue(showMessageJsonAtom)
  const onFork = useContext(ForkContext)
  const phone = usePhoneShell()
  const isDev = import.meta.env.DEV
  // Normalize ACP/codex tool parts into canonical types (e.g. "tool-Read README.md" → "tool-Read").
  // Also rewrite opaque Cursor Hub titles ("tool-MCP: tool") → tool-mcp__gora-life__…,
  // recovering the real name from embedded __goraMcp meta when the side-channel is gone.
  // Note: no useMemo — AI SDK mutates parts in-place, so the array reference
  // doesn't change and useMemo would return stale results. The work is cached per part instead:
  // a part object the store kept (a finished tool) is normalized once, not on every tick.
  const messageParts = (message?.parts || []).map(normalizeToolPartCached)

  const contentParts = useMemo(() =>
    messageParts.filter((p: any) => p.type !== "step-start"),
    [messageParts]
  )

  const { nestedToolsMap, nestedToolIds, orphanTaskGroups, orphanToolCallIds, orphanFirstToolCallIds } = useMemo(() => {
    const nestedToolsMap = new Map<string, any[]>()
    const nestedToolIds = new Set<string>()
    const taskPartIds = new Set<string>(
      messageParts
        .filter((p: any) => p.type === "tool-Task" && p.toolCallId)
        .map((p: any) => p.toolCallId)
    )
    const orphanTaskGroups = new Map<string, { parts: any[]; firstToolCallId: string }>()
    const orphanToolCallIds = new Set<string>()
    const orphanFirstToolCallIds = new Set<string>()

    for (const part of messageParts) {
      if (part.toolCallId?.includes(":")) {
        const parentId = part.toolCallId.split(":")[0]
        // An id with a colon that is no Task's child (Codex `guardian_assessment:…`) stays an ordinary part.
        if (!shouldGroupOrphan(parentId, taskPartIds)) continue
        if (taskPartIds.has(parentId)) {
          if (!nestedToolsMap.has(parentId)) {
            nestedToolsMap.set(parentId, [])
          }
          nestedToolsMap.get(parentId)!.push(part)
          nestedToolIds.add(part.toolCallId)
        } else {
          let group = orphanTaskGroups.get(parentId)
          if (!group) {
            group = { parts: [], firstToolCallId: part.toolCallId }
            orphanTaskGroups.set(parentId, group)
            orphanFirstToolCallIds.add(part.toolCallId)
          }
          group.parts.push(part)
          orphanToolCallIds.add(part.toolCallId)
        }
      }
    }

    return { nestedToolsMap, nestedToolIds, orphanTaskGroups, orphanToolCallIds, orphanFirstToolCallIds }
  }, [messageParts])

  // Collect all plan operations (Write/Edit) for unified handling
  const planOpsSummary = useMemo(() => {
    const operations: Array<{ type: "write" | "edit"; part: any; index: number }> = []

    for (let i = 0; i < messageParts.length; i++) {
      const part = messageParts[i]
      const filePath = part.input?.file_path || ""

      if ((part.type === "tool-Write" || part.type === "tool-Edit") && isPlanFile(filePath)) {
        operations.push({
          type: part.type === "tool-Write" ? "write" : "edit",
          part,
          index: i,
        })
      }
    }

    if (operations.length === 0) {
      return { operations: [], hasAnyPlanOperation: false, isStreaming: false, lastOperationType: null as "write" | "edit" | null }
    }

    const isStreaming = operations.some(op =>
      op.part.state === "input-streaming" || op.part.state === "pending"
    )

    const lastOp = operations[operations.length - 1]

    return {
      operations,
      hasAnyPlanOperation: true,
      isStreaming,
      lastOperationType: lastOp.type,
    }
  }, [messageParts])

  // Only the newest tool of the streaming message can still be receiving its input.
  const supersededInputIds = useMemo(
    () => supersededToolInputIds(messageParts, isStreaming && isLastMessage),
    [messageParts, isStreaming, isLastMessage],
  )

  // A part that counts as one visible step of the «N шагов» line
  const isVisibleStep = useCallback((p: any): boolean => {
    if (p.type === "step-start") return false
    if (p.type === "tool-TaskOutput" || p.type === "tool-BackgroundTask") return false
    if (p.type === "tool-ExitPlanMode") return false
    if (isHiddenToolPart(p)) return false
    if (p.toolCallId && nestedToolIds.has(p.toolCallId)) return false
    if (p.toolCallId && orphanToolCallIds.has(p.toolCallId) && !orphanFirstToolCallIds.has(p.toolCallId)) return false
    if (p.type === "text" && !p.text?.trim()) return false
    return true
  }, [nestedToolIds, orphanToolCallIds, orphanFirstToolCallIds])

  // The waiting row stays until something the owner can SEE exists. A turn often opens with a bookkeeping part
  // (BackgroundTask, a hidden tool) and then thinks for tens of seconds: with only that part the screen was blank.
  const shouldShowPlanning = isStreaming && isLastMessage && !messageParts.some(isVisibleStep)

  // Collapsing logic: collapse if final text exists after tools, or while a long turn streams
  const { shouldCollapse, hasFinalText, visibleStepsCount, collapseBeforeIndex } = useMemo(() => {
    const isStreamingHere = isStreaming && isLastMessage
    // The answer is every part from the first text after the last real tool (ExitPlanMode and
    // BackgroundTask are not steps); a summary written before ExitPlanMode stays visible
    const finalTextIndex = findAnswerStartIndex(messageParts)
    const hasFinalText = finalTextIndex !== -1 && !isStreamingHere

    // While the turn streams only its newest parts stay mounted; the older ones wait in the steps
    // group. The newest plan card stays where it is.
    const streamingFoldIndex = isStreamingHere
      ? findStreamingFoldIndex(messageParts, {
          ignoreRunning: supersededInputIds,
          keepFrom: planOpsSummary.operations[planOpsSummary.operations.length - 1]?.index,
        })
      : -1

    const collapseBeforeIndex = hasFinalText ? finalTextIndex : streamingFoldIndex
    const shouldCollapse = collapseBeforeIndex !== -1

    // Calculate visible steps count for collapsible header
    const stepParts = shouldCollapse && collapseBeforeIndex !== -1 ? messageParts.slice(0, collapseBeforeIndex) : []
    const visibleStepsCount = stepParts.filter(isVisibleStep).length

    return { shouldCollapse, hasFinalText, visibleStepsCount, collapseBeforeIndex }
  }, [messageParts, isStreaming, isLastMessage, isVisibleStep, supersededInputIds, planOpsSummary])

  // Check if any plan operation is in collapsed steps (before collapseBeforeIndex)
  // (Only under a finished answer: a streaming fold never takes the newest plan card.)
  const hasPlanInCollapsedSteps = useMemo(() => {
    if (!hasFinalText || collapseBeforeIndex === -1) return false
    return planOpsSummary.operations.some(op => op.index < collapseBeforeIndex)
  }, [hasFinalText, collapseBeforeIndex, planOpsSummary.operations])

  // Get the last plan operation from collapsed steps for showing card
  const lastCollapsedPlanOp = useMemo(() => {
    if (!hasPlanInCollapsedSteps) return null
    const collapsedOps = planOpsSummary.operations.filter(op => op.index < collapseBeforeIndex)
    return collapsedOps[collapsedOps.length - 1] || null
  }, [hasPlanInCollapsedSteps, planOpsSummary.operations, collapseBeforeIndex])

  const stepParts = useMemo(() => {
    if (!shouldCollapse || collapseBeforeIndex === -1) return []
    return messageParts.slice(0, collapseBeforeIndex)
  }, [messageParts, shouldCollapse, collapseBeforeIndex])

  const finalParts = useMemo(() => {
    if (!shouldCollapse || collapseBeforeIndex === -1) return messageParts
    return messageParts.slice(collapseBeforeIndex)
  }, [messageParts, shouldCollapse, collapseBeforeIndex])

  // A finished turn with no answer text: its runs of steps fold into «N шагов» too (not only under an answer)
  const foldSegments = useMemo(() => {
    if (shouldCollapse || (isStreaming && isLastMessage)) return null
    const segments = segmentFinishedTurn(messageParts, isVisibleStep)
    return segments.some((segment) => segment.fold) ? segments : null
  }, [messageParts, shouldCollapse, isStreaming, isLastMessage, isVisibleStep])

  // Paid generations that wait for the owner («Разрешить / Отклонить»), one card per request: the first call that
  // carries the request id owns it. A call that draws its own row outside «N шагов» keeps the card under that row;
  // a call folded into the steps, or one inside a helper's task, has its card pinned in the message flow instead, so
  // the owner never has to open the steps to answer. (No useMemo: parts mutate in place; the lookup is cached per part.)
  const studioCards = (() => {
    const owners = new Map<string, any>()
    for (const part of messageParts) {
      const requestId = isHiddenToolPart(part) ? null : studioRequestIdOfPart(part)
      if (requestId && !owners.has(requestId)) owners.set(requestId, part)
    }
    const modes = new Map<any, StudioCardMode>()
    if (owners.size === 0) return { modes, pinnedIn: (_parts: ReadonlyArray<any>) => [] as string[] }
    const folded = new Set<any>(shouldCollapse && visibleStepsCount > 0 ? stepParts : [])
    for (const segment of foldSegments ?? []) if (segment.fold) for (const part of segment.parts) folded.add(part)
    const pinned = new Map<any, string>()
    for (const [requestId, part] of owners) {
      const drawnByTask = Boolean(part.toolCallId) && (nestedToolIds.has(part.toolCallId) || orphanToolCallIds.has(part.toolCallId))
      if (drawnByTask || folded.has(part)) pinned.set(part, requestId)
      modes.set(part, drawnByTask ? "none" : folded.has(part) ? "steps" : "inline")
    }
    return { modes, pinnedIn: (parts: ReadonlyArray<any>) => parts.flatMap((part) => pinned.get(part) ?? []) }
  })()
  /** How a call draws the card under its own row: a repeat of a request another call owns draws none. */
  const studioCardMode = (part: any): StudioCardMode => studioCards.modes.get(part) ?? "none"
  const renderPinnedStudioCards = (parts: ReadonlyArray<any>) =>
    studioCards.pinnedIn(parts).map((requestId) => <StudioAgentRequestCard key={`studio-request-${requestId}`} requestId={requestId} placement="pinned" />)

  // Finished «Размышление» blocks of the message read as one
  const thinkingMerge = mergeFinishedThinking(messageParts)

  const hasTextContent = useMemo(() =>
    messageParts.some((p: any) => p.type === "text" && p.text?.trim()),
    [messageParts]
  )

  const msgMetadata = message?.metadata as AgentMessageMetadata

  // A step still waiting for its result when its turn is over (an older message, a stopped run) is interrupted,
  // not running: only the live turn sees the chat as streaming.
  const toolChatStatus = isStreaming && isLastMessage ? status : status === "streaming" || status === "submitted" ? "ready" : status

  const renderPart = useCallback((part: any, idx: number, isFinal = false) => {
    // A tool whose input stopped streaming renders as the chat would once it stops: no «Готовлю…».
    const partStatus = part.toolCallId && supersededInputIds.has(part.toolCallId) ? "ready" : toolChatStatus
    if (part.type === "step-start") return null
    // Approval reviews, MCP startup and nameless MCP calls say nothing to the reader.
    if (isHiddenToolPart(part)) return null
    // A background shell / Monitor task lives in «Фоновые задачи»; its Bash or Monitor call stays in the chat.
    if (part.type === "tool-TaskOutput" || part.type === "tool-BackgroundTask") return null

    if (part.toolCallId && orphanToolCallIds.has(part.toolCallId)) {
      if (!orphanFirstToolCallIds.has(part.toolCallId)) return null
      const parentId = part.toolCallId.split(":")[0]
      const group = orphanTaskGroups.get(parentId)
      if (group) {
        return (
          <AgentTaskTool
            key={idx}
            part={{
              type: "tool-Task",
              toolCallId: parentId,
              input: { subagent_type: "unknown-agent", description: t("chat.messageItem.unfinishedTask") },
            }}
            nestedTools={group.parts}
            chatStatus={partStatus}
          />
        )
      }
    }

    if (part.toolCallId && nestedToolIds.has(part.toolCallId)) return null
    if (part.type === "exploring-group") return null

    if (part.type === "text") {
      if (!part.text?.trim()) return null
      const isFinalText = isFinal && idx === collapseBeforeIndex
      const isTextStreaming = isLastMessage && isStreaming
      return (
        <MemoizedTextPart
          key={idx}
          text={part.text}
          messageId={message.id}
          partIndex={idx}
          isFinalText={isFinalText}
          visibleStepsCount={visibleStepsCount}
          isStreaming={isTextStreaming}
        />
      )
    }

    if (part.type === "tool-Task") {
      const nestedTools = nestedToolsMap.get(part.toolCallId) || []
      return <AgentTaskTool key={idx} part={part} nestedTools={nestedTools} chatStatus={partStatus} />
    }

    if (part.type === "reasoning" || part.type === "tool-Thinking") {
      // A finished block with no text (a model that sends an empty think tag) says nothing: no bare «Размышление» heading
      if (!getThinkingText(part).trim() && mapReasoningStateToThinkingState(part.state) === "output-available") return null
      if (thinkingMerge && isThinkingPart(part) && getThinkingText(part).trim() && mapReasoningStateToThinkingState(part.state) === "output-available") {
        // The other finished blocks are drawn by the first one
        if (part !== thinkingMerge.first) return null
        return (
          <AgentThinkingTool
            key={`${idx}-${thinkingMerge.count}`}
            part={toThinkingToolPart(part, message?.id, idx, thinkingMerge.text)}
            chatStatus={partStatus}
          />
        )
      }
      return (
        <AgentThinkingTool
          key={idx}
          part={toThinkingToolPart(part, message?.id, idx)}
          chatStatus={partStatus}
        />
      )
    }

    // Plan files: unified handling
    // - In collapsed steps: all show mini indicator, last collapsed op's card shown separately after finalParts
    // - In final parts: all but last show mini indicator, last shows full card
    if (part.type === "tool-Write" || part.type === "tool-Edit") {
      const filePath = part.input?.file_path || ""
      if (isPlanFile(filePath)) {
        // Use part.toolCallId to find operation since idx may be adjusted for collapsed parts
        const opIndex = planOpsSummary.operations.findIndex(op => op.part.toolCallId === part.toolCallId)
        if (opIndex === -1) return null

        const originalIndex = planOpsSummary.operations[opIndex]?.index ?? -1
        const isInCollapsedSteps = shouldCollapse && collapseBeforeIndex !== -1 && originalIndex < collapseBeforeIndex
        const isLastCollapsedOp = lastCollapsedPlanOp?.part.toolCallId === part.toolCallId
        const isLastOperation = opIndex === planOpsSummary.operations.length - 1

        // If this is the last collapsed plan op, hide it here (card shown after CollapsibleSteps)
        if (isInCollapsedSteps && isLastCollapsedOp) {
          return null
        }

        // Show mini indicator for:
        // - All operations in collapsed steps (except last collapsed, handled above)
        // - All operations except last in final parts
        const showMiniIndicator = isInCollapsedSteps || !isLastOperation

        if (showMiniIndicator) {
          const isWrite = part.type === "tool-Write"
          const { isPending } = getToolStatus(part, partStatus)
          const isOpStreaming = isPending || (part.state === "input-streaming" && !supersededInputIds.has(part.toolCallId) && isStreaming && isLastMessage)

          return (
            <div key={idx} className="flex items-center gap-2 px-2 py-1">
              <span className="text-meta text-muted-foreground">
                {isOpStreaming ? (
                  <TextShimmer as="span" duration={1.2}>
                    {isWrite ? t("chat.messageItem.planWriting") : t("chat.messageItem.planUpdating")}
                  </TextShimmer>
                ) : (
                  isWrite ? t("chat.messageItem.planWritten") : t("chat.messageItem.planUpdated")
                )}
              </span>
            </div>
          )
        }

        // Last operation in final parts: show full card
        return (
          <AgentPlanFileTool
            key={idx}
            part={part}
            chatStatus={partStatus}
            subChatId={subChatId}
            isEdit={part.type === "tool-Edit"}
          />
        )
      }
    }

    if (part.type === "tool-PlanWrite") return <AgentPlanTool key={idx} part={part} chatStatus={partStatus} />

    // ExitPlanMode tool is hidden - plan is shown in sidebar instead
    if (part.type === "tool-ExitPlanMode") {
      return null
    }

    if (part.type === "tool-TodoWrite") {
      return <AgentTodoTool key={idx} part={part} chatStatus={partStatus} subChatId={subChatId} />
    }

    if (part.type === "tool-AskUserQuestion") {
      const { isPending, isError } = getToolStatus(part, partStatus)
      return (
        <AgentAskUserQuestionTool
          key={idx}
          input={acpQuestionInput(part.input)}
          result={part.result ?? acpQuestionResult(part.output)}
          errorText={(part as any).errorText || (part as any).error}
          state={isPending ? "call" : "result"}
          isError={isError}
          isStreaming={isStreaming && isLastMessage}
          toolCallId={part.toolCallId}
          chatId={chatId}
        />
      )
    }

    // Every known tool is one row that opens to its details.
    if (part.type in AgentToolRegistry) {
      return <ToolRow key={idx} part={part} chatStatus={partStatus} />
    }

    // MCP tool calls (pattern: tool-mcp__<server>__<tool>, or opaque "tool-MCP: tool")
    let mcpInfo = parseMcpToolType(part.type)
    if (!mcpInfo) {
      // Last-resort: recover from embedded __goraMcp meta even if type stayed opaque
      const meta = extractGoraMcpMetaCached(part)
      if (meta) {
        mcpInfo = parseMcpToolType(`tool-mcp__${meta.server}__${meta.tool}`)
      }
    }
    if (mcpInfo) {
      return (
        <AgentMcpToolCall
          key={idx}
          part={part}
          mcpInfo={mcpInfo}
          chatStatus={partStatus}
          studioCard={studioCardMode(part)}
        />
      )
    }

    if (part.type?.startsWith("tool-")) {
      const rawLabel = part.type.replace("tool-", "")
      // Never show bare "MCP: tool" — map to a Life tool row
      if (rawLabel === "MCP: tool" || rawLabel.startsWith("MCP:")) {
        return (
          <AgentMcpToolCall
            key={idx}
            part={part}
            mcpInfo={OPAQUE_LIFE_TOOL_MCP_INFO}
            chatStatus={partStatus}
            studioCard={studioCardMode(part)}
          />
        )
      }
      // A tool the chat does not know: the generic row, with its input and output in the details.
      return <AgentGenericToolCall key={idx} part={part} chatStatus={partStatus} studioCard={studioCardMode(part)} />
    }

    return null
  }, [toolChatStatus, supersededInputIds, nestedToolsMap, nestedToolIds, orphanToolCallIds, orphanFirstToolCallIds, orphanTaskGroups, collapseBeforeIndex, visibleStepsCount, status, isLastMessage, isStreaming, subChatId, message.id, planOpsSummary, shouldCollapse, lastCollapsedPlanOp, thinkingMerge, studioCards])

  if (!message) return null
  const excluded = isContextExcluded(message)

  return (
    <div
      data-assistant-message-id={message.id}
      data-context-excluded={excluded ? "" : undefined}
      className="group/message w-full min-w-0 max-w-full mb-4"
    >
      <div className={cn("flex min-w-0 max-w-full flex-col gap-3", excluded && "opacity-50")}>
        {shouldCollapse && visibleStepsCount > 0 && (
          <CollapsibleSteps stepsCount={visibleStepsCount}>
            {(() => {
              // Apply both grouping functions: first task tools, then exploring tools
              const taskGrouped = groupTaskTools(stepParts, nestedToolIds)
              const grouped = groupExploringTools(taskGrouped, nestedToolIds)
              // Steps are behind the turn (a finished answer, or the fold of a streaming one): no group here is live.
              return grouped.map((part: any, idx: number) => {
                if (part.type === "exploring-group") {
                  return (
                    <AgentExploringGroup
                      key={idx}
                      parts={part.parts}
                      chatStatus={toolChatStatus}
                      isStreaming={false}
                    />
                  )
                }
                if (part.type === "task-group") {
                  return (
                    <AgentTaskToolsGroup
                      key={idx}
                      parts={part.parts}
                      chatStatus={toolChatStatus}
                      isStreaming={false}
                      subChatId={subChatId}
                    />
                  )
                }
                return renderPart(part, idx, false)
              })
            })()}
          </CollapsibleSteps>
        )}
        {shouldCollapse && renderPinnedStudioCards(stepParts)}

        {foldSegments && foldSegments.map((segment) => {
          if (segment.kind === "text") return renderPart(segment.parts[0], segment.start, false)
          const rows = (() => {
            const grouped = groupExploringTools(groupTaskTools(segment.parts, nestedToolIds), nestedToolIds)
            return grouped.map((part: any, idx: number) => {
              const key = segment.start + idx
              if (part.type === "exploring-group") {
                return <AgentExploringGroup key={key} parts={part.parts} chatStatus={toolChatStatus} isStreaming={false} />
              }
              if (part.type === "task-group") {
                return <AgentTaskToolsGroup key={key} parts={part.parts} chatStatus={toolChatStatus} isStreaming={false} subChatId={subChatId} />
              }
              return renderPart(part, key, false)
            })
          })()
          const pinnedCards = renderPinnedStudioCards(segment.parts)
          if (!segment.fold) return <Fragment key={segment.start}>{rows}{pinnedCards}</Fragment>
          return (
            <Fragment key={segment.start}>
              <CollapsibleSteps stepsCount={segment.parts.filter(isVisibleStep).length}>
                {rows}
              </CollapsibleSteps>
              {pinnedCards}
            </Fragment>
          )
        })}

        {!foldSegments && (() => {
          // Apply both grouping functions: first task tools, then exploring tools
          const taskGrouped = groupTaskTools(finalParts, nestedToolIds)
          const grouped = groupExploringTools(taskGrouped, nestedToolIds)
          return grouped.map((part: any, idx: number) => {
            // One key space for groups and parts (a folded streaming turn has both in this list).
            const key = shouldCollapse ? collapseBeforeIndex + idx : idx
            if (part.type === "exploring-group") {
              const isLast = idx === grouped.length - 1
              const isGroupStreaming = isStreaming && isLastMessage && isLast
              return (
                <AgentExploringGroup
                  key={key}
                  parts={part.parts}
                  chatStatus={toolChatStatus}
                  isStreaming={isGroupStreaming}
                />
              )
            }
            if (part.type === "task-group") {
              const isLast = idx === grouped.length - 1
              const isGroupStreaming = isStreaming && isLastMessage && isLast
              return (
                <AgentTaskToolsGroup
                  key={key}
                  parts={part.parts}
                  chatStatus={toolChatStatus}
                  isStreaming={isGroupStreaming}
                  subChatId={subChatId}
                />
              )
            }
            return renderPart(part, key, hasFinalText)
          })
        })()}

        {/* Cards of calls a helper's task made in the open part of the turn: the task row does not draw them */}
        {!foldSegments && renderPinnedStudioCards(finalParts)}

        {/* Show plan card after finalParts if any plan operation was in collapsed steps */}
        {shouldCollapse && lastCollapsedPlanOp && (
          <AgentPlanFileTool
            part={lastCollapsedPlanOp.part}
            chatStatus={toolChatStatus}
            subChatId={subChatId}
            isEdit={lastCollapsedPlanOp.type === "edit"}
          />
        )}

        {shouldShowPlanning && (
          <AgentWaitingRow
            icon={AgentToolRegistry["tool-planning"].icon}
            title={AgentToolRegistry["tool-planning"].title({})}
            waitKey={subChatId}
            phase={msgMetadata?.phase}
            queuedAhead={msgMetadata?.queuedAhead}
          />
        )}
        {/* A later step of the turn waits for the local model's only slot: the answer so far stays, the line says why it pauses. */}
        {!shouldShowPlanning && isStreaming && isLastMessage && msgMetadata?.phase === "queued" && (
          <div data-queued="" className="px-2 mt-1 text-meta text-muted-foreground">
            {msgMetadata.queuedAhead && msgMetadata.queuedAhead > 1 ? t("chat.group.phase.queuedAhead", { count: msgMetadata.queuedAhead }) : t("chat.group.phase.queued")}
          </div>
        )}

      </div>

      {excluded && <NotInContextRow subChatId={subChatId} messageId={message.id} />}

      {/* A turn stopped before its answer was complete (Stop, or a newer message): what it had is kept. */}
      {msgMetadata?.interrupted && (!isStreaming || !isLastMessage) && (
        <div className="px-2 mt-1 text-meta text-muted-foreground">{t("chatTools.usage.interrupted")}</div>
      )}

      {/* The agent ran out of steps with work left: say so, and let the owner send it on. */}
      {msgMetadata?.stepLimit && !isStreaming && (
        <div data-step-limit="" className="px-2 mt-1 flex items-center gap-2 text-meta text-muted-foreground">
          <span>{t("chatTools.usage.stepLimit", { count: msgMetadata.stepLimit.steps })}</span>
          {isLastMessage && (
            <button
              type="button"
              className="rounded-md border border-border px-2 py-0.5 text-foreground transition-colors duration-150 ease-out hover:bg-accent"
              onClick={() => window.dispatchEvent(new CustomEvent(CONTINUE_TURN_EVENT, { detail: { subChatId } }))}
            >
              {t("chatTools.usage.stepLimitContinue")}
            </button>
          )}
        </div>
      )}

      {/* The server restarted in the middle of the turn: what it did is kept, the owner sends it on. */}
      {msgMetadata?.resumable && !isStreaming && (
        <div data-resumable="" className="px-2 mt-1 flex items-center gap-2 text-meta text-muted-foreground">
          <span>{t("chatTools.usage.resumable")}</span>
          {isLastMessage && (
            <button
              type="button"
              className="rounded-md border border-border px-2 py-0.5 text-foreground transition-colors duration-150 ease-out hover:bg-accent"
              onClick={() => window.dispatchEvent(new CustomEvent(CONTINUE_TURN_EVENT, { detail: { subChatId, resume: true } }))}
            >
              {t("chatTools.usage.stepLimitContinue")}
            </button>
          )}
        </div>
      )}
      {msgMetadata?.compactions && !isStreaming ? (
        <div data-compacted="" className="px-2 mt-1 text-meta text-muted-foreground">{t("chatTools.usage.compacted", { count: msgMetadata.compactions })}</div>
      ) : null}

      {hasTextContent && (!isStreaming || !isLastMessage) && (
        <div data-message-actions="" className="flex items-center gap-1 h-7 mt-1 pl-0.5 pr-2 opacity-0 transition-opacity duration-150 group-hover/message:opacity-100 focus-within:opacity-100 has-[[data-state=open]]:opacity-100">
          {/* 28px muted action buttons; the copy/play buttons are sized from here */}
          <div className="flex items-center gap-1 [&_button]:flex [&_button]:size-7 [&_button]:items-center [&_button]:justify-center">
            <CopyButton text={getMessageTextContent(message)} />
            <PlayButton text={getMessageTextContent(message)} />
          </div>
          {(onFork || phone) && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  aria-label={t("chat.messageItem.more")}
                  className="flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors duration-150 ease-out hover:bg-accent hover:text-foreground"
                >
                  <MoreHorizontal className="w-4 h-4" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-[160px]">
                {onFork && (
                  <DropdownMenuItem onClick={() => onFork(message.id)}>
                    {t("chat.messageItem.forkFromHere")}
                  </DropdownMenuItem>
                )}
                {phone && (
                  <>
                    <DropdownMenuItem onClick={() => void setMessageInContext(subChatId, message.id, excluded)}>
                      {excluded ? t("chat.history.backToContext") : t("chat.history.hideFromContext")}
                    </DropdownMenuItem>
                    <DropdownMenuItem className="text-negative" onClick={() => void deleteMessage(subChatId, message.id, "message")}>
                      {t("chat.history.deleteOnly")}
                    </DropdownMenuItem>
                    <DropdownMenuItem className="text-negative" onClick={() => void deleteMessage(subChatId, message.id, "pair")}>
                      {t("chat.history.deleteWithQuestion")}
                    </DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          {!isStreaming && !phone && <MessageHistoryButtons subChatId={subChatId} messageId={message.id} role="assistant" excluded={excluded} />}
          <AgentMessageUsage metadata={msgMetadata} isStreaming={isStreaming} />
        </div>
      )}

      {/* Git activity badges - commit/PR pills */}
      {(!isStreaming || !isLastMessage) && <GitActivityBadges parts={messageParts} chatId={chatId} subChatId={subChatId} />}

      {isDev && showMessageJson && (
        <div className="px-2 mt-2">
          <MessageJsonDisplay message={message} label={t("chat.messageItem.assistant")} />
        </div>
      )}
    </div>
  )
}

/**
 * One assistant-side message of the transcript. A note about a background job (`metadata.gora === "service-job"`, written
 * by Gora, never by the owner or the main agent) is one compact row, except the result of an agent's Студия job
 * (`metadata.studio`), which shows its media in the flow; everything else is the assistant's turn.
 */
const noteKeyOf = (message: any): string | null => {
  const note = readServiceJobNote(message?.metadata)
  return note ? JSON.stringify([note, readStudioAgentNote(message?.metadata)]) : null
}

export const AssistantMessageItem = memo(function AssistantMessageItem(props: AssistantMessageItemProps) {
  const note = readServiceJobNote(props.message?.metadata)
  if (note) {
    const studio = readStudioAgentNote(props.message?.metadata)
    if (studio) return <StudioAgentNoteRow note={studio} chatId={props.chatId} />
    return <ServiceJobRow note={note} chatId={props.chatId} />
  }
  return <AssistantTurnItem {...props} />
}, (prev, next) => {
  const prevNote = noteKeyOf(prev.message)
  const nextNote = noteKeyOf(next.message)
  if (prevNote || nextNote) return prev.chatId === next.chatId && prevNote === nextNote
  return areMessagePropsEqual(prev, next)
})
