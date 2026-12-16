/**
 * What the owner sees of a question that waits for them: one or more items with options, shown as an answerable card in the
 * main chat, on the task board and in the background-tasks row. Built from a stored `task_questions` row.
 */
export interface OwnerQuestionItem {
  question: string
  header?: string
  options: Array<{ label: string; description?: string }>
  multiSelect?: boolean
}

export interface OwnerQuestionBrief {
  id: string
  /** The main agent's one concrete question when it put it to the owner (ask_owner); the agent's own text for a question that predates it. */
  items: OwnerQuestionItem[]
  /** `text`: answer with one free text (the main agent's wording). `keyed`: answer per original question text (a question that predates ask_owner). */
  mode: "text" | "keyed"
  whyBlocking: string | null
  /** Who asked: the engine of the task agent (the main agent put the question to the owner). */
  source: string
  createdAt: number
  /** The agent's own safe default, when it named one. */
  defaultAnswer: string | null
}

interface StoredShape {
  question?: unknown
  header?: unknown
  options?: unknown
  multiSelect?: unknown
}

function parse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || !raw) return fallback
  try { return JSON.parse(raw) as T } catch { return fallback }
}

/** Build the brief from the raw JSON columns of a question row (`questions_json`, `owner_question_json`). */
export function buildOwnerQuestionBrief(row: {
  id: string
  questionsJson: string
  ownerQuestionJson: string | null
  source: string
  createdAt: number
  defaultAnswer: string | null
}): OwnerQuestionBrief | null {
  const stored = parse<StoredShape[]>(row.questionsJson, [])
  const owner = parse<{ question?: unknown; whyBlocking?: unknown; options?: unknown } | null>(row.ownerQuestionJson, null)
  const ownerText = typeof owner?.question === "string" ? owner.question.trim() : ""
  let items: OwnerQuestionItem[]
  let mode: OwnerQuestionBrief["mode"]
  if (ownerText) {
    const options = Array.isArray(owner?.options) ? (owner!.options as unknown[]).filter((option): option is string => typeof option === "string" && option.trim() !== "") : []
    items = [{ question: ownerText, options: options.map((label) => ({ label })) }]
    mode = "text"
  } else {
    items = stored.flatMap((entry): OwnerQuestionItem[] => {
      if (typeof entry.question !== "string" || !entry.question.trim()) return []
      const options = Array.isArray(entry.options)
        ? (entry.options as Array<{ label?: unknown; description?: unknown }>).flatMap((option) =>
            option && typeof option.label === "string" ? [{ label: option.label, ...(typeof option.description === "string" && option.description ? { description: option.description } : {}) }] : [])
        : []
      return [{ question: entry.question, ...(typeof entry.header === "string" ? { header: entry.header } : {}), options, ...(entry.multiSelect === true ? { multiSelect: true } : {}) }]
    })
    mode = "keyed"
  }
  if (!items.length) return null
  return {
    id: row.id, items, mode,
    whyBlocking: typeof owner?.whyBlocking === "string" && owner.whyBlocking.trim() ? owner.whyBlocking.trim() : null,
    source: row.source, createdAt: row.createdAt, defaultAnswer: row.defaultAnswer?.trim() || null,
  }
}

/** One line of the brief for a list row (the first question). */
export function ownerQuestionLine(brief: Pick<OwnerQuestionBrief, "items">, max = 140): string {
  const line = (brief.items[0]?.question ?? "").replace(/\s+/g, " ").trim()
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line
}
