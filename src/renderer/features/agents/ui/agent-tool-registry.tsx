"use client"

import {
  BackgroundTasks,
  Boxes,
  CalendarDays,
  CircleStop,
  Clock,
  Eye,
  FileCode2,
  FolderSearch,
  GitBranch,
  List,
  ListTodo,
  LogOut,
  Minimize2,
  Plus,
  RefreshCw,
  SkillsIcon,
  Terminal,
  XCircle,
} from "../../../icons/gora"
import {
  CustomTerminalIcon,
  EyeIcon,
  GlobeIcon,
  IconEditFile,
  PlanningIcon,
  SearchIcon,
  SparklesIcon,
  WriteFileIcon,
} from "../../../components/ui/icons"
import { summarizeCommand } from "./agent-bash-summary"
import { getBashResult, lineDiff, oneLine, toolOutputText, unwrapShellCommand } from "./agent-tool-utils"
import { translate } from "../../../lib/i18n"

export type ToolVariant = "simple" | "collapsible"

export interface ToolMeta {
  icon: React.ComponentType<{ className?: string }>
  title: (part: any) => string
  /** The target of the call on one line: a file, a pattern, a command (never the whole multi-line text). */
  subtitle?: (part: any) => string
  tooltipContent?: (part: any, projectPath?: string) => string
  /** Lines added / removed by an edit, shown as «+3 −1» next to the target. */
  stat?: (part: any) => { added: number; removed: number } | null
  /** The tool only looks (read, search, fetch): runs of them fold under one «Изучено» row. */
  readOnly?: boolean
  variant: ToolVariant
}

/** The tool has no outcome yet. (A saved part says "result", a live one "output-available".) */
function isOpenPart(part: any): boolean {
  return !SETTLED_STATES.has(part.state)
}

const SETTLED_STATES = new Set(["output-available", "output-error", "result", "output-denied"])

export function getToolStatus(part: any, chatStatus?: string) {
  const basePending = !SETTLED_STATES.has(part.state)
  const settledError =
    part.state === "output-error" ||
    part.state === "output-denied" ||
    part.isError === true ||
    (typeof part.errorText === "string" && part.errorText.length > 0) ||
    ((part.state === "output-available" || part.state === "result") && part.output?.success === false)
  // A command that ended with a non-zero status failed even when the engine reported it as a result.
  const isError =
    settledError ||
    (!basePending && part.type === "tool-Bash" && (getBashResult(part).exitCode ?? 0) !== 0)
  const isSuccess = !basePending && !isError
  // Critical: if chat stopped streaming, pending tools should show as complete
  // Include "submitted" status - this is when request was sent but streaming hasn't started yet
  const isActivelyStreaming = chatStatus === "streaming" || chatStatus === "submitted"
  const isPending = basePending && isActivelyStreaming
  // Tool was in progress but the run ended without its result (user interrupted, crash)
  const isInterrupted = basePending && !isActivelyStreaming && chatStatus !== undefined

  return { isPending, isError, isSuccess, isInterrupted }
}

// Utility to get clean display path (remove sandbox/worktree/absolute prefixes)
// projectPath: optional absolute path to the project root, used to compute relative paths
export function getDisplayPath(filePath: string, projectPath?: string): string {
  if (!filePath) return ""

  // If projectPath is provided, strip it to get a project-relative path
  if (projectPath && filePath.startsWith(projectPath)) {
    const relative = filePath.slice(projectPath.length).replace(/^\//, "")
    return relative || filePath.split("/").pop() || filePath
  }

  const prefixes = [
    "/project/sandbox/repo/",
    "/project/sandbox/",
    "/project/",
    "/workspace/",
  ]
  for (const prefix of prefixes) {
    if (filePath.startsWith(prefix)) {
      return filePath.slice(prefix.length)
    }
  }
  // Handle worktree paths: /.gora/worktrees/{chatId}/{subChatId}/relativePath
  const worktreeMatch = filePath.match(/\.gora\/worktrees\/[^/]+\/[^/]+\/(.+)$/)
  if (worktreeMatch) {
    return worktreeMatch[1]
  }
  // Handle claude-sessions paths: .../claude-sessions/{sessionId}/{folder}/{file}
  const sessionMatch = filePath.match(/claude-sessions\/[^/]+\/(.+)$/)
  if (sessionMatch) {
    return sessionMatch[1]
  }
  if (filePath.startsWith("/")) {
    const parts = filePath.split("/")
    const rootIndicators = ["apps", "packages", "src", "lib", "components"]
    const rootIndex = parts.findIndex((p: string) =>
      rootIndicators.includes(p),
    )
    if (rootIndex > 0) {
      return parts.slice(rootIndex).join("/")
    }
    // For other absolute paths, show last 3 segments to keep it short
    if (parts.length > 3) {
      return parts.slice(-3).join("/")
    }
  }
  return filePath
}

type SearchCount = { kind: "none" } | { kind: "unknown" } | { kind: "files" | "matches"; count: number }

const NO_RESULTS_TEXT = /^(?:no (?:non-sensitive )?(?:matches|files|results)(?: found)?|nothing found)\.?$/i

/**
 * How many results a Grep / Glob found, from whichever output the engine sent: Claude Code's counted object, a
 * plain list of lines (Kimi, Claude Grep with a string output), or only an exit status (Codex), which names no
 * count at all: then the row does not claim «no matches».
 */
export function countSearchResults(part: any, tool: "grep" | "glob"): SearchCount {
  const output = part.output ?? part.result
  if (output && typeof output === "object" && !Array.isArray(output)) {
    const files = output.numFiles ?? output.totalFiles
    const lines = output.numLines ?? output.totalMatches
    if (files === undefined && lines === undefined) {
      const text = toolOutputText(output)
      if (!text) return { kind: "unknown" }
      return countLines(text, part, tool)
    }
    if (tool === "grep" && (output.mode === "content" || part.input?.output_mode === "content")) {
      return lines > 0 ? { kind: "matches", count: lines } : { kind: "none" }
    }
    const count = files || 0
    return count > 0 ? { kind: "files", count } : lines > 0 ? { kind: "matches", count: lines } : { kind: "none" }
  }
  if (output === undefined || output === null) return { kind: "unknown" }
  return countLines(toolOutputText(output), part, tool)
}

function countLines(text: string, part: any, tool: "grep" | "glob"): SearchCount {
  const trimmed = text.trim()
  if (!trimmed || NO_RESULTS_TEXT.test(trimmed)) return { kind: "none" }
  const count = trimmed.split("\n").filter((line) => line.trim()).length
  if (tool === "grep" && part.input?.output_mode === "content") return { kind: "matches", count }
  return { kind: "files", count }
}

function searchTitle(part: any, tool: "grep" | "glob"): string {
  const result = countSearchResults(part, tool)
  if (result.kind === "unknown") return translate(tool === "grep" ? "chatTools.registry.searched" : "chatTools.registry.lookedAtFiles")
  if (result.kind === "none") return translate(tool === "grep" ? "chatTools.registry.noMatches" : "chatTools.registry.noFiles")
  if (result.kind === "matches") return translate("chatTools.registry.foundMatches", { count: result.count })
  return translate(tool === "grep" ? "chatTools.registry.foundInFiles" : "chatTools.registry.foundFiles", { count: result.count })
}

/** The lines an Edit changes: from the structured patch when the engine sent one, else old vs new text. */
export function editDiffStat(part: any): { added: number; removed: number } | null {
  const patches = part.output?.structuredPatch
  if (Array.isArray(patches) && patches.length > 0) {
    let added = 0
    let removed = 0
    for (const patch of patches) {
      for (const line of patch?.lines ?? []) {
        if (typeof line !== "string") continue
        if (line.startsWith("+")) added++
        else if (line.startsWith("-")) removed++
      }
    }
    return { added, removed }
  }
  const edits: Array<{ old_string?: string; new_string?: string }> = Array.isArray(part.input?.edits)
    ? part.input.edits
    : [{ old_string: part.input?.old_string, new_string: part.input?.new_string }]
  let any = false
  const total = { added: 0, removed: 0 }
  for (const edit of edits) {
    const oldString = typeof edit?.old_string === "string" ? edit.old_string : ""
    const newString = typeof edit?.new_string === "string" ? edit.new_string : ""
    if (!oldString && !newString) continue
    any = true
    if (oldString !== newString) {
      for (const line of lineDiff(oldString, newString)) {
        if (line.type === "added") total.added++
        else if (line.type === "removed") total.removed++
      }
    }
  }
  return any ? total : null
}

/** A tool target on one line, with the absolute paths the user does not need cut short. */
function shortTarget(text: string, max: number): string {
  const line = oneLine(text, max + 1)
  return line.length > max ? line.slice(0, max - 1) + "…" : line
}

export const AgentToolRegistry: Record<string, ToolMeta> = {
  "tool-Task": {
    icon: SparklesIcon,
    title: (part) => {
      const isPending = isOpenPart(part)
      const isInputStreaming = part.state === "input-streaming"
      if (isInputStreaming) return translate("chatTools.registry.prepareAgent")
      const subagentType = part.input?.subagent_type || translate("chatTools.registry.agent")
      return translate(isPending ? "chatTools.registry.agentRunning" : "chatTools.registry.agentDone", { name: subagentType })
    },
    subtitle: (part) => {
      // Don't show subtitle while input is still streaming
      if (part.state === "input-streaming") return ""
      const description = part.input?.description || ""
      return description.length > 50
        ? description.slice(0, 47) + "..."
        : description
    },
    variant: "simple",
  },

  "tool-Grep": {
    icon: SearchIcon,
    title: (part) => {
      const isPending = isOpenPart(part)
      const isInputStreaming = part.state === "input-streaming"
      if (isInputStreaming) return translate("chatTools.registry.prepareSearch")
      if (isPending) return translate("chatTools.registry.searching")
      return searchTitle(part, "grep")
    },
    subtitle: (part) => {
      // Don't show subtitle while input is still streaming
      if (part.state === "input-streaming") return ""
      const pattern = oneLine(part.input?.pattern || "")
      const path = part.input?.path || ""

      if (path) {
        const displayPath = getDisplayPath(path)
        return shortTarget(translate("chatTools.registry.patternInPath", { pattern, path: displayPath }), 90)
      }

      return shortTarget(pattern, 90)
    },
    readOnly: true,
    variant: "simple",
  },

  "tool-Glob": {
    icon: FolderSearch,
    title: (part) => {
      const isPending = isOpenPart(part)
      const isInputStreaming = part.state === "input-streaming"
      if (isInputStreaming) return translate("chatTools.registry.prepareSearch")
      if (isPending) return translate("chatTools.registry.lookingAtFiles")
      return searchTitle(part, "glob")
    },
    subtitle: (part) => {
      // Don't show subtitle while input is still streaming
      if (part.state === "input-streaming") return ""
      const pattern = oneLine(part.input?.pattern || "")
      const targetDir = part.input?.target_directory || part.input?.path || ""

      if (targetDir) {
        const displayTargetDir = getDisplayPath(targetDir)
        return shortTarget(translate("chatTools.registry.patternInPath", { pattern, path: displayTargetDir }), 90)
      }

      return shortTarget(pattern, 90)
    },
    readOnly: true,
    variant: "simple",
  },

  "tool-Read": {
    icon: EyeIcon,
    title: (part) => {
      const isPending = isOpenPart(part)
      const isInputStreaming = part.state === "input-streaming"
      if (isInputStreaming) return translate("chatTools.registry.prepareRead")
      if (part.input?._media) return isPending ? translate("chatTools.registry.viewingImage") : translate("chatTools.registry.viewedImage")
      return isPending ? translate("chatTools.registry.reading") : translate("chatTools.registry.read")
    },
    subtitle: (part) => {
      // Don't show subtitle while input is still streaming
      if (part.state === "input-streaming") return ""
      const filePath = part.input?.file_path || ""
      if (!filePath) return "" // Don't show "file" placeholder during streaming
      return filePath.split("/").pop() || ""
    },
    tooltipContent: (part, projectPath) => {
      if (part.state === "input-streaming") return ""
      const filePath = part.input?.file_path || ""
      return getDisplayPath(filePath, projectPath)
    },
    readOnly: true,
    variant: "simple",
  },

  "tool-Edit": {
    icon: IconEditFile,
    title: (part) => {
      const isInputStreaming = part.state === "input-streaming"
      if (isInputStreaming) return translate("chatTools.registry.prepareEdit")
      const isPending = isOpenPart(part)
      return isPending ? translate("chatTools.editTool.editing") : translate("chatTools.editTool.edited")
    },
    subtitle: (part) => {
      if (part.state === "input-streaming") return ""
      const filePath = part.input?.file_path || ""
      return filePath ? filePath.split("/").pop() || "" : ""
    },
    tooltipContent: (part, projectPath) => getDisplayPath(part.input?.file_path || "", projectPath),
    stat: editDiffStat,
    variant: "simple",
  },

  "tool-MultiEdit": {
    icon: IconEditFile,
    title: (part) => {
      if (part.state === "input-streaming") return translate("chatTools.registry.prepareEdit")
      const isPending = isOpenPart(part)
      return isPending ? translate("chatTools.editTool.editing") : translate("chatTools.editTool.edited")
    },
    subtitle: (part) => {
      if (part.state === "input-streaming") return ""
      const filePath = part.input?.file_path || ""
      return filePath ? filePath.split("/").pop() || "" : ""
    },
    tooltipContent: (part, projectPath) => getDisplayPath(part.input?.file_path || "", projectPath),
    stat: editDiffStat,
    variant: "simple",
  },

  // Planning indicator - shown when streaming starts but no content yet
  "tool-planning": {
    icon: PlanningIcon,
    title: () => {
      return translate("chatTools.registry.thinkingPlanning")
    },
    variant: "simple",
  },

  "tool-Write": {
    icon: WriteFileIcon,
    title: (part) => {
      const isInputStreaming = part.state === "input-streaming"
      if (isInputStreaming) return translate("chatTools.registry.prepareFile")
      const isPending = isOpenPart(part)
      return isPending ? translate("chatTools.editTool.creating") : translate("chatTools.registry.created")
    },
    subtitle: (part) => {
      // Don't show subtitle while input is still streaming
      if (part.state === "input-streaming") return ""
      const filePath = part.input?.file_path || ""
      if (!filePath) return "" // Don't show "file" placeholder during streaming
      return filePath.split("/").pop() || ""
    },
    tooltipContent: (part, projectPath) => getDisplayPath(part.input?.file_path || "", projectPath),
    stat: (part) => {
      const content = typeof part.input?.content === "string" ? part.input.content : typeof part.output?.content === "string" ? part.output.content : ""
      return content ? { added: content.split("\n").length, removed: 0 } : null
    },
    variant: "simple",
  },

  "tool-Bash": {
    icon: CustomTerminalIcon,
    title: (part) => {
      const isPending = isOpenPart(part)
      const isInputStreaming = part.state === "input-streaming"
      if (isInputStreaming) return translate("chatTools.registry.prepareCommand")
      return isPending ? translate("chatTools.registry.runningCommand") : translate("chatTools.registry.ranCommand")
    },
    subtitle: (part) => {
      // Don't show subtitle while input is still streaming
      if (part.state === "input-streaming") return ""
      const rawCommand = part.input?.command
      const command = typeof rawCommand === "string" ? unwrapShellCommand(rawCommand) : ""
      if (!command) return ""
      // Drop leading `cd <dir> &&` hops, shorten absolute paths, and truncate
      let normalized = summarizeCommand(command)
      // Replace absolute paths that look like project paths with relative versions
      normalized = normalized.replace(/\/(?:Users|home|root)\/[^\s"']+/g, (match) => {
        return getDisplayPath(match)
      })
      return shortTarget(normalized, 120)
    },
    variant: "simple",
  },

  "tool-WebFetch": {
    icon: GlobeIcon,
    title: (part) => {
      const isPending = isOpenPart(part)
      const isInputStreaming = part.state === "input-streaming"
      if (isInputStreaming) return translate("chatTools.registry.prepareRequest")
      return isPending ? translate("chatTools.registry.openingPage") : translate("chatTools.registry.openedPage")
    },
    subtitle: (part) => {
      // Don't show subtitle while input is still streaming
      if (part.state === "input-streaming") return ""
      const url = part.input?.url || ""
      try {
        return new URL(url).hostname.replace("www.", "")
      } catch {
        return url.slice(0, 30)
      }
    },
    variant: "simple",
  },

  "tool-WebSearch": {
    icon: SearchIcon,
    title: (part) => {
      const isPending = isOpenPart(part)
      const isInputStreaming = part.state === "input-streaming"
      if (isInputStreaming) return translate("chatTools.registry.prepareSearch")
      return isPending ? translate("chatTools.registry.searchingWeb") : translate("chatTools.registry.searchedWeb")
    },
    subtitle: (part) => {
      // Don't show subtitle while input is still streaming
      if (part.state === "input-streaming") return ""
      const query = part.input?.query || ""
      return query.length > 40 ? query.slice(0, 37) + "..." : query
    },
    variant: "collapsible",
  },

  // Planning tools
  "tool-TodoWrite": {
    icon: ListTodo,
    title: (part) => {
      const isPending = isOpenPart(part)
      const action = part.input?.action || "update"
      if (isPending) {
        return action === "add" ? translate("chatTools.registry.addingItem") : translate("chatTools.registry.updatingList")
      }
      return action === "add" ? translate("chatTools.registry.addedItem") : translate("chatTools.registry.updatedList")
    },
    subtitle: (part) => {
      const todos = part.input?.todos || []
      if (todos.length === 0) return ""
      return translate("chatTools.registry.items", { count: todos.length })
    },
    variant: "simple",
  },

  // Task management tools
  "tool-TaskCreate": {
    icon: Plus,
    title: (part) => {
      const isPending = isOpenPart(part)
      return isPending ? translate("chatTools.registry.creatingTask") : translate("chatTools.registry.createdTask")
    },
    subtitle: (part) => {
      const subject = part.input?.subject || ""
      return subject.length > 40 ? subject.slice(0, 37) + "..." : subject
    },
    variant: "simple",
  },

  "tool-TaskUpdate": {
    icon: RefreshCw,
    title: (part) => {
      // Status comes from INPUT (output is just confirmation string)
      const status = part.input?.status
      const isPending = isOpenPart(part)
      if (isPending) {
        if (status === "in_progress") return translate("chatTools.registry.startingTask")
        if (status === "completed") return translate("chatTools.registry.completingTask")
        if (status === "deleted") return translate("chatTools.registry.deletingTask")
        return translate("chatTools.registry.updatingTask")
      }
      if (status === "in_progress") return translate("chatTools.registry.startedTask")
      if (status === "completed") return translate("chatTools.registry.completedTask")
      if (status === "deleted") return translate("chatTools.registry.deletedTask")
      return translate("chatTools.registry.updatedTask")
    },
    subtitle: (part) => {
      const subject = part.input?.subject
      const taskId = part.input?.taskId
      if (subject) {
        return subject.length > 40 ? subject.slice(0, 37) + "..." : subject
      }
      return taskId ? `#${taskId}` : ""
    },
    variant: "simple",
  },

  "tool-TaskGet": {
    icon: Eye,
    title: (part) => {
      const isPending = isOpenPart(part)
      return isPending ? translate("chatTools.registry.openingTask") : translate("chatTools.registry.openedTask")
    },
    subtitle: (part) => {
      const subject = part.output?.task?.subject
      const taskId = part.input?.taskId
      if (subject) {
        return subject.length > 40 ? subject.slice(0, 37) + "..." : subject
      }
      return taskId ? `#${taskId}` : ""
    },
    variant: "simple",
  },

  "tool-TaskList": {
    icon: List,
    title: (part) => {
      const isPending = isOpenPart(part)
      const count = part.output?.tasks?.length
      if (isPending) return translate("chatTools.registry.viewingTasks")
      return count !== undefined ? translate("chatTools.registry.tasksCount", { count }) : translate("chatTools.registry.viewedTasks")
    },
    subtitle: () => "",
    variant: "simple",
  },

  "tool-PlanWrite": {
    icon: PlanningIcon,
    title: (part) => {
      const isPending = isOpenPart(part)
      const action = part.input?.action || "create"
      const status = part.input?.plan?.status
      if (isPending) {
        if (action === "create") return translate("chatTools.registry.creatingPlan")
        if (action === "approve") return translate("chatTools.registry.approvingPlan")
        if (action === "complete") return translate("chatTools.registry.completingPlan")
        return translate("chatTools.registry.updatingPlan")
      }
      if (status === "awaiting_approval") return translate("chatTools.registry.planAwaiting")
      if (status === "approved") return translate("chatTools.registry.planApproved")
      if (status === "completed") return translate("chatTools.registry.planCompleted")
      return action === "create" ? translate("chatTools.registry.createdPlan") : translate("chatTools.registry.updatedPlan")
    },
    subtitle: (part) => {
      const plan = part.input?.plan
      if (!plan) return ""
      const steps = plan.steps || []
      const completed = steps.filter((s: any) => s.status === "completed").length
      if (plan.title) {
        return steps.length > 0 
          ? `${plan.title} (${completed}/${steps.length})`
          : plan.title
      }
      return steps.length > 0 
        ? translate("chatTools.registry.stepsProgress", { completed, count: steps.length })
        : ""
    },
    variant: "simple",
  },

  "tool-ExitPlanMode": {
    icon: LogOut,
    title: (part) => {
      const {isPending} = getToolStatus(part)
      return isPending ? translate("chatTools.registry.completingPlan") : translate("chatTools.registry.planReady")
    },
    subtitle: () => "",
    variant: "simple",
  },

  // Notebook tools
  "tool-NotebookEdit": {
    icon: FileCode2,
    title: (part) => {
      const isPending = isOpenPart(part)
      return isPending ? translate("chatTools.registry.editingNotebook") : translate("chatTools.registry.editedNotebook")
    },
    subtitle: (part) => {
      const filePath = part.input?.file_path || ""
      if (!filePath) return ""
      return filePath.split("/").pop() || ""
    },
    variant: "simple",
  },

  // Shell management tools
  "tool-BashOutput": {
    icon: Terminal,
    title: (part) => {
      const isPending = isOpenPart(part)
      return isPending ? translate("chatTools.registry.readingOutput") : translate("chatTools.registry.readOutput")
    },
    subtitle: (part) => {
      const pid = part.input?.pid
      const shell = part.input?.bash_id
      return pid ? `PID: ${pid}` : typeof shell === "string" ? shell : ""
    },
    variant: "simple",
  },

  "tool-KillShell": {
    icon: XCircle,
    title: (part) => {
      const isPending = isOpenPart(part)
      return isPending ? translate("chatTools.registry.stoppingShell") : translate("chatTools.registry.stoppedShell")
    },
    subtitle: (part) => {
      const pid = part.input?.pid
      const shell = part.input?.shell_id
      return pid ? `PID: ${pid}` : typeof shell === "string" ? shell : ""
    },
    variant: "simple",
  },

  // Background tasks: listed in «Фоновые задачи»; the chat shows the call
  "tool-Monitor": {
    icon: BackgroundTasks,
    title: (part) => {
      const isPending = isOpenPart(part)
      if (part.state === "input-streaming") return translate("chatTools.registry.prepareMonitor")
      return isPending ? translate("chatTools.registry.startingMonitor") : translate("chatTools.registry.startedMonitor")
    },
    subtitle: (part) => {
      if (part.state === "input-streaming") return ""
      const description = part.input?.description || ""
      return description.length > 50 ? description.slice(0, 47) + "..." : description
    },
    variant: "simple",
  },

  "tool-TaskStop": {
    icon: CircleStop,
    title: (part) => {
      const isPending = isOpenPart(part)
      return isPending ? translate("chatTools.registry.stoppingTask") : translate("chatTools.registry.stoppedTask")
    },
    subtitle: (part) => part.input?.task_id || part.input?.shell_id || "",
    variant: "simple",
  },

  // Synthetic part of an SDK background task (task_started / task_notification); hidden in the chat body
  "tool-BackgroundTask": {
    icon: Boxes,
    title: (part) => {
      const status = part.output?.status
      if (status === "completed") return translate("chatTools.registry.bgDone")
      if (status === "failed") return translate("chatTools.registry.bgFailed")
      if (status === "stopped") return translate("chatTools.registry.bgStopped")
      return translate("chatTools.registry.bgRunning")
    },
    subtitle: (part) => {
      const description = part.input?.description || ""
      return description.length > 50 ? description.slice(0, 47) + "..." : description
    },
    variant: "simple",
  },

  // Scheduling tools
  "tool-ScheduleWakeup": {
    icon: Clock,
    title: (part) => {
      const isPending = isOpenPart(part)
      if (part.input?.stop) return isPending ? translate("chatTools.registry.endingLoop") : translate("chatTools.registry.endedLoop")
      return isPending ? translate("chatTools.registry.schedulingWakeup") : translate("chatTools.registry.scheduledWakeup")
    },
    subtitle: (part) => {
      const reason = part.input?.reason || ""
      return reason.length > 50 ? reason.slice(0, 47) + "..." : reason
    },
    variant: "simple",
  },

  "tool-CronCreate": {
    icon: CalendarDays,
    title: (part) => {
      const isPending = isOpenPart(part)
      return isPending ? translate("chatTools.registry.schedulingCron") : translate("chatTools.registry.scheduledCron")
    },
    subtitle: (part) => part.input?.cron || "",
    variant: "simple",
  },

  "tool-CronDelete": {
    icon: CalendarDays,
    title: (part) => {
      const isPending = isOpenPart(part)
      return isPending ? translate("chatTools.registry.cancellingCron") : translate("chatTools.registry.cancelledCron")
    },
    subtitle: (part) => part.input?.id || "",
    variant: "simple",
  },

  "tool-CronList": {
    icon: CalendarDays,
    title: (part) => {
      const isPending = isOpenPart(part)
      return isPending ? translate("chatTools.registry.viewingCron") : translate("chatTools.registry.viewedCron")
    },
    subtitle: () => "",
    variant: "simple",
  },

  // Session tools
  "tool-Skill": {
    icon: SkillsIcon,
    title: (part) => {
      const isPending = isOpenPart(part)
      return isPending ? translate("chatTools.registry.loadingSkill") : translate("chatTools.registry.loadedSkill")
    },
    subtitle: (part) => part.input?.skill || part.input?.command || "",
    variant: "simple",
  },

  "tool-ToolSearch": {
    icon: SearchIcon,
    title: (part) => {
      const isPending = isOpenPart(part)
      return isPending ? translate("chatTools.registry.searchingTools") : translate("chatTools.registry.foundTools")
    },
    subtitle: (part) => {
      const query = part.input?.query || ""
      return query.length > 40 ? query.slice(0, 37) + "..." : query
    },
    variant: "simple",
  },

  "tool-EnterWorktree": {
    icon: GitBranch,
    title: (part) => {
      const isPending = isOpenPart(part)
      return isPending ? translate("chatTools.registry.enteringWorktree") : translate("chatTools.registry.enteredWorktree")
    },
    subtitle: (part) => part.input?.name || part.output?.worktreeBranch || getDisplayPath(part.input?.path || ""),
    variant: "simple",
  },

  "tool-ExitWorktree": {
    icon: GitBranch,
    title: (part) => {
      const isPending = isOpenPart(part)
      return isPending ? translate("chatTools.registry.exitingWorktree") : translate("chatTools.registry.exitedWorktree")
    },
    subtitle: () => "",
    variant: "simple",
  },

  // Note: ListMcpResources, ReadMcpResource and their "Tool"-suffixed variants
  // are handled by AgentMcpToolCall via parseMcpToolType() for richer output display

  // System tools
  "tool-Compact": {
    icon: Minimize2,
    title: (part) => {
      const isPending = isOpenPart(part)
      return isPending ? translate("chatTools.registry.compacting") : translate("chatTools.registry.compacted")
    },
    variant: "simple",
  },

  // Extended Thinking
  "tool-Thinking": {
    icon: SparklesIcon,
    title: (part) => {
      const isPending = isOpenPart(part)
      return isPending ? translate("chatTools.registry.thinking") : translate("chatTools.registry.thought")
    },
    subtitle: (part) => {
      const text = part.input?.text || ""
      // Show first 50 chars as preview
      return text.length > 50 ? text.slice(0, 47) + "..." : text
    },
    variant: "collapsible",
  },
}

// ============================================================================
// MCP TOOL PARSING
// ============================================================================

const MCP_TOOL_PREFIX = "tool-mcp__"

export type McpToolCategory =
  | "search"
  | "list"
  | "get"
  | "create"
  | "update"
  | "delete"
  | "send"
  | "generate"
  | "other"

export interface McpToolInfo {
  serverName: string
  toolName: string
  displayName: string
  category: McpToolCategory
}

/** Label of a Gora tool call whose name is opaque (the Life MCP server). */
export const GORA_TOOL_LABEL = "gora:tool"

/** Display text of a tool name: the opaque Gora marker becomes a translated label. */
export function toolDisplayName(name: string): string {
  return name === GORA_TOOL_LABEL ? translate("chatTools.registry.goraTool") : name
}

// Built-in MCP tools (not prefixed with mcp__<server>__)
const BUILTIN_MCP_TOOLS: Record<string, McpToolInfo> = {
  "tool-ListMcpResources": { serverName: "mcp", toolName: "list_resources", displayName: "List Resources", category: "list" },
  "tool-ListMcpResourcesTool": { serverName: "mcp", toolName: "list_resources", displayName: "List Resources", category: "list" },
  "tool-ReadMcpResource": { serverName: "mcp", toolName: "read_resource", displayName: "Read Resource", category: "get" },
  "tool-ReadMcpResourceTool": { serverName: "mcp", toolName: "read_resource", displayName: "Read Resource", category: "get" },
}

function buildMcpToolInfo(serverName: string, toolName: string): McpToolInfo {
  const isLife =
    serverName === "gora-life" ||
    serverName === "acp-ai-sdk-tools" ||
    serverName === "Life"
  const normalizedServer = isLife ? "gora-life" : serverName
  const normalizedTool = toolName || "life_tool"
  const lifeLabel =
    normalizedTool === "life_tool"
      ? GORA_TOOL_LABEL
      : `Gora · ${normalizedTool.replaceAll("__", "/")}`

  return {
    serverName: normalizedServer,
    toolName: normalizedTool,
    // Getter: the marker is translated when read, so it follows a language change
    get displayName() {
      return toolDisplayName(isLife ? lifeLabel : formatMcpToolName(normalizedTool))
    },
    category: categorizeMcpTool(normalizedTool),
  }
}

export function parseMcpToolType(partType: string): McpToolInfo | null {
  // Check built-in MCP tools first
  const builtin = BUILTIN_MCP_TOOLS[partType]
  if (builtin) return builtin

  // Canonical: tool-mcp__server__tool
  if (partType.startsWith(MCP_TOOL_PREFIX)) {
    const withoutPrefix = partType.slice(MCP_TOOL_PREFIX.length)
    const separatorIndex = withoutPrefix.indexOf("__")
    if (separatorIndex === -1) return null

    const serverName = withoutPrefix.slice(0, separatorIndex)
    const toolName = withoutPrefix.slice(separatorIndex + 2)
    return buildMcpToolInfo(serverName, toolName)
  }

  // Opaque / title-based Cursor ACP: "tool-MCP: tool", "tool-MCP: gora-life/notes"
  if (partType.startsWith("tool-MCP:") || partType.startsWith("tool-MCP ")) {
    const title = partType.slice("tool-".length) // "MCP: …"
    const payload = title.startsWith("MCP:")
      ? title.slice("MCP:".length).trim()
      : title.trim()

    if (!payload || payload.toLowerCase() === "tool") {
      return buildMcpToolInfo("gora-life", "life_tool")
    }

    const slashIdx = payload.indexOf("/")
    if (slashIdx === -1) {
      return buildMcpToolInfo("gora-life", payload)
    }

    return buildMcpToolInfo(
      payload.slice(0, slashIdx).trim() || "gora-life",
      payload.slice(slashIdx + 1).trim() || "life_tool",
    )
  }

  // Bare Hub tools from in-process AI SDK: "tool-notes", "tool-memory_graph"
  if (partType.startsWith("tool-")) {
    const bare = partType.slice("tool-".length)
    const HUB_TOOLS = new Set([
      "notes",
      "diary",
      "habits",
      "memory_graph",
      "evo_memory",
      "agents",
      "people",
      "goals",
      "life_tool",
    ])
    if (HUB_TOOLS.has(bare)) {
      return buildMcpToolInfo("gora-life", bare)
    }
  }

  return null
}

export function formatMcpToolName(toolName: string): string {
  return toolName
    .replace(/_/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .replace(/\s+/g, " ")
    .trim()
}

function categorizeMcpTool(toolName: string): McpToolCategory {
  const lower = toolName.toLowerCase()
  if (lower.startsWith("search_") || lower.startsWith("query_")) return "search"
  if (lower.startsWith("list_")) return "list"
  if (lower.startsWith("get_") || lower.startsWith("fetch_") || lower.startsWith("retrieve_")) return "get"
  if (lower.startsWith("create_") || lower.startsWith("add_") || lower.startsWith("draft_")) return "create"
  if (lower.startsWith("update_") || lower.startsWith("modify_") || lower.startsWith("manage_")) return "update"
  if (lower.startsWith("delete_") || lower.startsWith("remove_")) return "delete"
  if (lower.startsWith("send_")) return "send"
  if (lower.startsWith("generate_")) return "generate"
  return "other"
}
