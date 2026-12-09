"use client"

import { useEffect, useRef, useState } from "react"
import { useLocale, useT } from "../../../lib/i18n"
import { AgentToolCall } from "./agent-tool-call"
import { formatToolDuration } from "./agent-tool-utils"

/** The wait shows a counter once it has lasted this long (in every chat). */
export const WAITING_COUNTER_AFTER_MS = 3000
/** A row that unmounts and mounts again within this window is the same wait (the group row hands over to the message row). */
const SAME_WAIT_MS = 2000

const waits = new Map<string, { start: number; seen: number }>()

/** Milliseconds this sub-chat has been waiting, ticking each second while `active`; the count survives the row being re-mounted. */
export function useWaitElapsed(key: string, active: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  const startRef = useRef<number | null>(null)
  if (startRef.current === null) {
    const known = waits.get(key)
    const t0 = Date.now()
    startRef.current = known && t0 - known.seen < SAME_WAIT_MS ? known.start : t0
    waits.set(key, { start: startRef.current, seen: t0 })
  }
  useEffect(() => {
    if (!active) return
    const timer = setInterval(() => {
      const t = Date.now()
      const wait = waits.get(key)
      if (wait) wait.seen = t
      setNow(t)
    }, 1000)
    return () => {
      clearInterval(timer)
      const wait = waits.get(key)
      if (wait) wait.seen = Date.now()
    }
  }, [active, key])
  return Math.max(0, now - startRef.current)
}

/** The phases an engine reports while a turn has shown nothing (message metadata `phase`) and what the row says for each. */
const PHASE_TITLE_KEYS = {
  tools: "chat.group.phase.tools",
  request: "chat.group.phase.request",
  thinking: "chat.group.phase.thinking",
  /** A local model with one slot is busy with another request: this one waits in line (agent-kit/slot-queue.ts). */
  queued: "chat.group.phase.queued",
} as const

interface AgentWaitingRowProps {
  icon: React.ComponentType<{ className?: string }>
  title: string
  /** Sub-chat the wait belongs to. */
  waitKey: string
  /** What the engine says it is doing (`message.metadata.phase`); an unknown phase keeps the plain title. */
  phase?: unknown
  /** How many requests are in front when the phase is `queued`. */
  queuedAhead?: unknown
}

/** The waiting row of a turn that has produced nothing yet: the phase the engine reports, and how long the wait has been. */
export function AgentWaitingRow({ icon, title, waitKey, phase, queuedAhead }: AgentWaitingRowProps) {
  const t = useT()
  const locale = useLocale()
  const elapsed = useWaitElapsed(waitKey, true)
  const counter = elapsed >= WAITING_COUNTER_AFTER_MS ? formatToolDuration(Math.floor(elapsed / 1000) * 1000, t, locale) : ""
  const phaseKey = typeof phase === "string" && Object.hasOwn(PHASE_TITLE_KEYS, phase) ? PHASE_TITLE_KEYS[phase as keyof typeof PHASE_TITLE_KEYS] : null
  const ahead = phase === "queued" && typeof queuedAhead === "number" && queuedAhead > 1 ? queuedAhead : 0
  return <AgentToolCall icon={icon} title={ahead ? t("chat.group.phase.queuedAhead", { count: ahead }) : phaseKey ? t(phaseKey) : title} subtitle={counter || undefined} isPending={true} isError={false} />
}
