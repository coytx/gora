/**
 * What a running task is doing right now, as one short line, from the live steps of its current run. Pure.
 * «Сейчас: Запускает тесты · 3 мин», «Ждёт: …», and «Возможно завис» only after real silence: no event from the
 * run or its helpers for a while, with no tool call in flight that could explain it.
 */
import type { TaskLiveStep, TaskLiveSteps } from "../../../main/lib/project-orchestrator/live-steps"
import { translate } from "../../lib/i18n"
import type { TimelinePart } from "./helper-timeline"

/** No event for this long, and nothing running that explains it: the task may be hung. */
export const HUNG_AFTER_MS = 5 * 60_000
/** A tool call (a build, a test run) that is still running is a reason to wait, up to this long. */
export const OPEN_CALL_GRACE_MS = 45 * 60_000

const TEST_COMMAND = /\b(?:test|tests|vitest|jest|pytest|mocha|rspec|phpunit)\b|go test|cargo test/i

/** «Запускает тесты», «Читает файлы», …: what a tool call means to the owner. */
export function activityVerb(tool: string, label: string | null): string {
  const name = tool.replace(/^mcp__[^_]+(?:_[^_]+)*__/, "")
  if (/^(?:bash|shell|exec|execute|run_command|command)$/i.test(name)) {
    return translate(label && TEST_COMMAND.test(label) ? "shell.background.activity.tests" : "shell.background.activity.command")
  }
  if (/^(?:read|notebookread|view|cat)$/i.test(name)) return translate("shell.background.activity.read")
  if (/^(?:edit|write|multiedit|notebookedit|apply_patch|patch|create)$/i.test(name)) return translate("shell.background.activity.edit")
  if (/^(?:grep|glob|ls|search|find|list)$/i.test(name)) return translate("shell.background.activity.search")
  if (/^(?:webfetch|websearch|fetch|browse)$/i.test(name)) return translate("shell.background.activity.web")
  if (/^(?:task|agent|subagent)/i.test(name)) return translate("shell.background.activity.helper")
  return translate("shell.background.activity.generic", { tool: name })
}

const TITLE_MAX = 80

/** A step title on one line: long absolute paths cut to their last folder («/srv/…/lib/gora-messages» → «…/gora-messages»). */
export function shortTitle(title: string): string {
  const line = (title.trim().split("\n")[0] ?? "").replace(/(?:^|(?<=[\s"'=(]))\/(?:[^\s/"')]+\/){2,}([^\s/"')]+)/g, "…/$1")
  return line.length > TITLE_MAX ? `${line.slice(0, TITLE_MAX - 1)}…` : line
}

export interface LiveActivity {
  kind: "waiting" | "working" | "quiet" | "hung"
  text: string
}

/**
 * The line for a running task: its own declaration when it said it waits; the call in flight with how long it has
 * run; «possibly hung» only when the whole run (helpers included) has been silent for `HUNG_AFTER_MS` with no call
 * in flight; otherwise when something last happened.
 */
export function liveActivity(
  live: Pick<TaskLiveSteps, "current" | "lastEventAt"> | null,
  waiting: { reason: string; until: number; durable?: boolean; wake?: { backgroundJob?: boolean } | null } | null | undefined,
  now: number,
  formatSpan: (ms: number) => string,
): LiveActivity | null {
  if (waiting?.durable && waiting.wake?.backgroundJob) return { kind: "waiting", text: translate("shell.background.helper.waitingOwnJob") }
  if (waiting && waiting.until > now) return { kind: "waiting", text: translate("shell.background.helper.waiting", { reason: waiting.reason }) }
  if (!live) return null
  const openFor = live.current ? Math.max(0, now - live.current.since) : null
  if (live.current && openFor !== null && openFor < OPEN_CALL_GRACE_MS) {
    // An ACP agent names its step itself («ls …/gora-messages»): that is clearer than «runs a command».
    const what = live.current.title ? shortTitle(live.current.title) : activityVerb(live.current.tool, live.current.label)
    return { kind: "working", text: translate("shell.background.helper.now", { what, elapsed: formatSpan(openFor) }) }
  }
  if (live.lastEventAt === null) return null
  const silent = Math.max(0, now - live.lastEventAt)
  if (silent >= HUNG_AFTER_MS) return { kind: "hung", text: translate("shell.background.helper.maybeHung", { ago: formatSpan(silent) }) }
  return { kind: "quiet", text: translate("shell.background.helper.lastActivity", { ago: formatSpan(silent) }) }
}

/** The tool calls of a live run as timeline rows, drawn by the chat's own tool rows. */
export function timelineFromLiveSteps(steps: readonly TaskLiveStep[]): TimelinePart[] {
  return steps.map((step) => ({
    kind: "tool" as const,
    key: `live-${step.id}`,
    part: {
      type: `tool-${step.tool}`,
      toolCallId: step.id,
      state: step.done ? (step.isError ? "output-error" : "output-available") : "input-available",
      input: step.title ? { ...step.input, _acpTitle: step.title } : step.input,
      // A finished step has its result as the engine recorded it; a command carries its exit status with it.
      ...(step.done && step.output !== null && step.output !== undefined
        ? step.isError
          ? { errorText: step.output }
          : { output: /^(?:bash|shell)$/i.test(step.tool) ? { stdout: step.output, ...(step.exitCode !== null && step.exitCode !== undefined ? { exit_code: step.exitCode } : {}) } : step.output }
        : {}),
      startedAt: step.at,
    },
  }))
}
