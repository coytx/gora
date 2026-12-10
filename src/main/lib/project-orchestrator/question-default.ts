/**
 * The default an agent names for its own question. The broker needs it to apply a safe default when nobody answers in
 * time (question-broker.ts) and the fast lane reads it. Agents rarely fill a separate field, so it is also read from how
 * they already write: an explicit `default`, the option marked «(Recommended)», or a «Default if no answer: ...» line.
 */

/** The options and headers an agent wrote, in the `ask-user-question` shape. */
interface DefaultQuestion {
  question?: unknown
  header?: unknown
  options?: unknown
}

const MAX_DEFAULT_CHARS = 500
const RECOMMENDED = /\(\s*(?:recommended|рекомендуется|рекомендуемый)\s*\)\s*$/i // i18n-ignore: pattern over option labels, not UI
const DEFAULT_LINE = /(?:default\s+if\s+(?:there\s+is\s+)?no\s+answer|default\s+if\s+(?:you\s+)?(?:do\s*n[’']?t|don[’']?t|do\s+not)\s+answer|my\s+default|default\s+answer|по\s+умолчанию|вариант\s+по\s+умолчанию)\s*[:：—-]\s*([^\n]+)/i // i18n-ignore: pattern over what agents write, not UI

function clean(text: string): string | null {
  const value = text.replace(/\s+/g, " ").trim().replace(/^[`"“«]+|[`"”».]+$/g, "").trim()
  return value ? value.slice(0, MAX_DEFAULT_CHARS) : null
}

function optionsOf(question: DefaultQuestion): Array<{ label: string; description: string }> {
  if (!Array.isArray(question.options)) return []
  return question.options.flatMap((option) => {
    const o = option as { label?: unknown; description?: unknown } | null
    return o && typeof o.label === "string" && o.label.trim() ? [{ label: o.label.trim(), description: typeof o.description === "string" ? o.description : "" }] : []
  })
}

/**
 * The agent's declared default for a question, or null. An explicit `default` wins, then the «(Recommended)» option, then
 * a «Default if no answer: ...» line in the text. Only a single question has one default: with several the answer text
 * would address the first alone, so none is derived.
 */
export function deriveDeclaredDefault(questions: unknown, explicit?: unknown): string | null {
  if (typeof explicit === "string") {
    const value = clean(explicit)
    if (value) return value
  }
  if (!Array.isArray(questions) || questions.length !== 1) return null
  const question = questions[0] as DefaultQuestion | null
  if (!question || typeof question !== "object") return null
  const options = optionsOf(question)
  const recommended = options.filter((option) => RECOMMENDED.test(option.label))
  if (recommended.length === 1) return recommended[0]!.label
  const text = [question.question, question.header, ...options.map((option) => option.description)].filter((part): part is string => typeof part === "string")
  for (const part of text) {
    const found = DEFAULT_LINE.exec(part)
    const value = found?.[1] ? clean(found[1]) : null
    if (!value) continue
    // The default names one of the options: the option label is what the agent's permission request can select.
    const lower = value.toLowerCase()
    const named = options.filter((option) => option.label.length >= 3 && lower.includes(option.label.replace(RECOMMENDED, "").trim().toLowerCase()))
    return named.length === 1 ? named[0]!.label : value
  }
  return null
}
