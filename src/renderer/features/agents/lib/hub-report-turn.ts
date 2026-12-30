import { HUB_NOTICE_PREFIX } from "../../../../shared/agent-origin"

type Message = { role?: string; parts?: ReadonlyArray<{ type?: string; text?: string }> }

/** The last turn is a report the main chat was told by itself. A failed one is told again later: no sound, no notice. */
export function isHubReportTurn(messages: readonly unknown[]): boolean {
  const asked = (messages as readonly Message[]).findLast((message) => message.role === "user")
  return Boolean(asked?.parts?.some((part) => part.type === "text" && part.text?.startsWith(HUB_NOTICE_PREFIX)))
}
