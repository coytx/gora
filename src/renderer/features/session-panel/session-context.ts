import { atom } from "jotai"
import { atomFamily } from "jotai/utils"
import { useEffect } from "react"
import { appStore } from "../../lib/jotai-store"
import { type ContextReport, latestContextReport } from "../../../shared/context-breakdown"
import type { ContextTokenData } from "../agents/lib/use-context-token-data"

/**
 * What the chat view tells the session panel about a sub-chat's context: the same numbers the composer's meter reads
 * (`useContextTokenData`), plus the engine's report when the last answer carried one. Published by the chat view, read by
 * the dock's «Сессия», so the panel never recomputes from the messages.
 */
export interface SessionContextSnapshot {
  provider: string | null
  /** The context in use, tokens */
  used: number
  window: number | null
  /** `used` is a character-count estimate, not an engine reading */
  estimated: boolean
  report: ContextReport | null
  /** Counts the finished turns: the panel refreshes what it reads from the server when it changes */
  turn: number
  streaming: boolean
}

export const sessionContextAtomFamily = atomFamily((_subChatId: string) => atom<SessionContextSnapshot | null>(null))

const sameSnapshot = (a: SessionContextSnapshot | null, b: SessionContextSnapshot): boolean =>
  !!a && a.provider === b.provider && a.used === b.used && a.window === b.window && a.estimated === b.estimated &&
  a.report === b.report && a.turn === b.turn && a.streaming === b.streaming

/** Publishes a sub-chat's context to the panel; call it from the chat view that owns the messages. */
export function usePublishSessionContext(
  subChatId: string,
  messages: ReadonlyArray<{ role?: string; metadata?: unknown }>,
  provider: string | null | undefined,
  tokenData: ContextTokenData,
  isStreaming: boolean,
): void {
  const report = latestContextReport(messages)
  const answers = messages.reduce((count, message) => (message.role === "assistant" ? count + 1 : count), 0)
  // While a turn streams the answer count grows; the panel's refresh is keyed to a turn that has ended
  const turn = isStreaming ? -1 : answers
  useEffect(() => {
    if (!subChatId) return
    const family = sessionContextAtomFamily(subChatId)
    const previous = appStore.get(family)
    const stableTurn = turn === -1 ? (previous?.turn ?? 0) : turn
    const next: SessionContextSnapshot = {
      provider: provider ?? null,
      used: tokenData.totalInputTokens,
      window: tokenData.contextWindow,
      estimated: tokenData.estimated,
      report,
      turn: stableTurn,
      streaming: isStreaming,
    }
    if (!sameSnapshot(previous, next)) appStore.set(family, next)
  }, [subChatId, provider, tokenData.totalInputTokens, tokenData.contextWindow, tokenData.estimated, report, turn, isStreaming])
}
