/**
 * The question fast lane: a light, tool-less responder that settles a task agent's technical question at once, without
 * waiting for the main agent's next turn. It answers only what is a small, reversible, technical choice; money, deleting
 * real data, publishing and credentials never get here (question-risk.ts routes them to the owner first), and a doubt or
 * a failure means «no answer»: the question then goes to the main agent exactly as before.
 */
import type { StoredQuestion } from "./question-store"

export interface FastLaneInput {
  taskTitle: string
  objective?: string | null
  questions: readonly StoredQuestion[]
  /** The agent's own safe default, when it named one. */
  defaultAnswer?: string | null
}

export interface FastLaneDecision {
  answer: string
  rationale: string
}

/** Resolves to an answer, or null when it should be left to the main agent. Never throws into the broker. */
export type FastResponder = (input: FastLaneInput) => Promise<FastLaneDecision | null>

// i18n-ignore: prompt text sent to the AI model
export const FAST_LANE_SYSTEM = [
  "You settle small technical questions asked by a coding agent that is working on a task in a git worktree.",
  "Answer ONLY if the choice is technical, reversible and cheap to change later (naming, test expectations, which of two safe implementations, scope within the task's objective, whether to continue).",
  "If the agent named a safe default and nothing in the question makes it wrong, choose it.",
  "Standing rule: a test, fixture or doc outside the task's scope that fails only because of the agent's own change (migration order, a last-migration assertion, a stub or snapshot) may be patched with the smallest edit and listed in the report under Out of scope. A question asking to extend the scope to such a file is normal: answer yes at once.",
  "Escalate (do not answer) when it needs the owner's preference, spends money, deletes real data, publishes, needs a credential, or you are not sure.",
  'Reply with ONE line of JSON and nothing else: {"decision":"answer","answer":"<an option label exactly, or one short sentence>","rationale":"<why, one sentence>"} or {"decision":"escalate"}.',
].join("\n")

export function buildFastLanePrompt(input: FastLaneInput): string {
  const questions = input.questions.map((item, index) => {
    const options = (item.options ?? []).map((option) => option.description ? `${option.label} (${option.description})` : option.label)
    return `${input.questions.length > 1 ? `${index + 1}. ` : ""}${item.question}${options.length ? `\nOptions: ${options.join(" | ")}` : ""}`
  }).join("\n")
  // i18n-ignore: prompt text sent to the AI model
  return [
    `Task: ${input.taskTitle}`,
    input.objective ? `Objective: ${input.objective.slice(0, 1500)}` : "",
    `Question:\n${questions}`,
    input.defaultAnswer ? `The agent's safe default: ${input.defaultAnswer}` : "The agent named no default.",
  ].filter(Boolean).join("\n\n")
}

/** The model's reply as a decision; anything that is not a clear answer is null (escalate). */
export function parseFastLaneReply(text: string): FastLaneDecision | null {
  const match = /\{[\s\S]*\}/.exec(text)
  if (!match) return null
  try {
    const parsed = JSON.parse(match[0]) as { decision?: unknown; answer?: unknown; rationale?: unknown }
    if (parsed.decision !== "answer" || typeof parsed.answer !== "string" || !parsed.answer.trim()) return null
    return { answer: parsed.answer.trim(), rationale: typeof parsed.rationale === "string" && parsed.rationale.trim() ? parsed.rationale.trim() : "fast lane" }
  } catch {
    return null
  }
}

/** The default responder: one short one-shot model call (the Hub's «analytics» model, Claude as the fallback). */
export const oneShotFastResponder: FastResponder = async (input) => {
  const { oneShotLlm } = await import("../life/hub-llm")
  const text = await oneShotLlm({ system: FAST_LANE_SYSTEM, user: buildFastLanePrompt(input), timeoutMs: 40_000, validate: (reply) => { if (!/\{[\s\S]*\}/.test(reply)) throw new Error("no JSON") } })
  return parseFastLaneReply(text)
}
