/**
 * The model of a chat's own helpers (the CLI's Agent tool and workflow agents) when the agent names none.
 *
 * The CLI gives them the chat's model. An agent on the strongest model that fans out work would start many helpers on it, at the
 * top price for ordinary work. So under a top model unnamed helpers run on Sonnet; an agent that needs more for a piece
 * still names the model itself (the variable is a default, not a ban). `GORA_HELPER_MODEL` sets another one, `inherit` switches it off.
 */
export function helperModelFor(model: string | null | undefined, env: NodeJS.ProcessEnv = process.env): string | null {
  const own = env.GORA_HELPER_MODEL?.trim()
  if (own) return own === "inherit" ? null : own
  return /fable|mythos|opus/i.test(model ?? "") ? "sonnet" : null
}
