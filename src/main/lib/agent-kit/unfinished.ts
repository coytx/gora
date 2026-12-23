/**
 * A turn that ended although the work did not.
 *
 * The loop ends when the model answers without a tool call. That is an answer when the model meant it; it is none when
 *   - the endpoint cut it at its output limit (`length`; some give 2k tokens, thoughts included, unless asked for more);
 *   - the conversation was condensed a moment before: the model reads the notes, says what it knows and stops, as if it had been asked for a report.
 * The owner then had to write «продолжай». Gora asks it itself, a bounded number of times, in the same turn.
 */
export interface PassEnd {
  finishReason: string
  /** The agent kept a list of things to do and every item of it is done. */
  listDone?: boolean
  /** Steps made after the last condensing; null when the pass had none. */
  sinceCompaction: number | null
}
/** A stop this soon after a condensing is not trusted. */
const SOON = 2
export const MAX_NUDGES = 4

export function unfinishedReason(end: PassEnd | null): "cut" | "condensed" | null {
  if (!end) return null
  if (end.finishReason === "length") return "cut"
  return end.finishReason !== "tool-calls" && end.sinceCompaction !== null && end.sinceCompaction <= SOON && !end.listDone ? "condensed" : null
}

// i18n-ignore: instructions for the model
const NUDGE = {
  cut: "[Gora, not the owner] Your last answer was cut off at the output limit. Go on from exactly where it broke off, without repeating it. If a tool call was cut, make it again, in smaller parts when its input is long.",
  condensed: "[Gora, not the owner] The conversation was condensed a moment ago and you stopped right after it. If everything the owner asked for is really done, say so in one or two sentences. Otherwise go on now with the next open step from the notes: call the tools you need and do not ask whether to continue.",
} as const
export const nudgeText = (reason: "cut" | "condensed"): string => NUDGE[reason]
/** Asked for after an answer was cut: room for the thoughts and a long file. */
export const LONG_ANSWER_TOKENS = 32_000
