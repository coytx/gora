/**
 * Who a task agent's question goes to. Always the project's main agent: task agents and their helpers never put a question
 * in front of the owner. The hard rules live in code, not in a model's judgment: a question about money, deleting, publishing,
 * credentials or anything irreversible (and every question when the owner's policy is «always ask me») is marked high-risk,
 * and the main agent may not decide it itself: it puts one concrete question to the owner (ask_owner), as a card in the main chat.
 */
import { kv, type KvSqlite } from "../db/kv"

export type QuestionRisk = "normal" | "high"
/**
 * main-first: the main agent settles the simple, the hard rules go to the owner (default).
 * always-owner: every question goes to the owner.
 * autonomous: the main agent answers everything itself, the hard rules included; the owner is never the deadline fallback.
 */
export type QuestionRouting = "main-first" | "always-owner" | "autonomous"

/** The parts of a question the rules read (the `ask-user-question` format). */
export interface RiskQuestion {
  question?: string
  header?: string
  options?: Array<{ label?: string; description?: string }>
}

export interface RiskAssessment {
  risk: QuestionRisk
  /** Rule names that fired (stable ids, also shown to the main agent). */
  reasons: string[]
}


/**
 * A question is the owner's when it asks to PERFORM a money or destructive action, not when its text merely names a
 * symbol or a test: `ledger.deposit.record`, a `delete_user` helper, «drop the 'last migration' assert». Before the rules read
 * it, code is blanked out (backtick spans, dotted / snake_case / path identifiers) and so is deleting something that is no
 * real data (a test, an assert, a fixture, a cache, a build dir, a branch, a comment).
 */
const CODE_SPAN = /`[^`\n]*`/g
const IDENTIFIER = /(?<![\w./-])[A-Za-z_][\w-]*(?:[._/][\w-]+)+(?:\(\))?/g
const BENIGN_TARGET = /\b(?:delet(?:e|ing)|remov(?:e|ing)|drop(?:ping)?|erase|purge|wipe|clear|clean(?:ing)? up)\s+(?:(?:the|a|an|this|that|these|those|my|your|our|old|stale|unused|obsolete|duplicate|temporary|local|redundant|failing|flaky|last|first|extra|useless|dead)\s+)*(?:['"“«][^'"”»\n]{0,40}['"”»]\s+|(?:(?!and\b|or\b|all\b|data\b|database\b|prod\w*\b|users?\b|customers?\b|live\b|real\b|main\b|master\b|release\b|nightly\b|backups?\b)[\w-]+\s+){0,2})(?:tests?|specs?|asserts?|assertions?|expectations?|fixtures?|mocks?|stubs?|caches?|tmp|temp|build|dist|node_modules|branch(?:es)?|worktrees?|comments?|imports?|dead code|todos?|screenshots?|lockfile|lines?|logging|debug (?:output|logs?))\b/gi

export function blankCode(text: string): string {
  return text.replace(CODE_SPAN, " ").replace(IDENTIFIER, " ")
}

function blankBenignActions(text: string): string {
  return text.replace(BENIGN_TARGET, " ")
}

/**
 * Hard-destructive and money commands are read on the RAW text, backticks included: an agent quotes the very command it
 * asks about («Run `DROP TABLE orders`?», «`git push --force`?»), and blanking code spans must never hide those. The
 * blanking only calms soft words (a `delete_user` helper, a dotted symbol).
 */
const RAW_HARD: Array<{ id: string; pattern: RegExp }> = [
  // i18n-ignore: pattern over what agents write, not UI
  { id: "delete", pattern: /\brm\s+-\w*[rf]\w*\b|\bdrop\s+(?:table|database|schema|collection)\b|\btruncate\s+(?:table\s+)?\w|\bdelete\s+from\s+\w|\bgit\s+push\b[^\n`]*\s(?:--force\b|-f\b)|\bforce[- ]push\b|\breset\s+--hard\b|\bgit\s+clean\s+-\w*f|\b(?:delet(?:e|ing)|remov(?:e|ing)|drop)\s+(?:the\s+)?(?:main|master|prod\w*|release)\s+branch/i },
  // i18n-ignore: pattern over what agents write, not UI
  { id: "money", pattern: /\bstripe\b|\bpaddle\b|\bpaypal\b|\b(?:charge|refund|payout|transfer)\s+(?:the\s+|a\s+)?(?:customer|card|money|funds|payment|user|\$|€|\d)/i },
]

const RULES: Array<{ id: string; pattern: RegExp }> = [
  // i18n-ignore: pattern over what agents write, not UI
  { id: "money", pattern: /\b(pay(?:ment|ing)?|paid|purchase|buy(?:ing)?|billing|invoice|charge[sd]?|refund|subscription|checkout|credit card|spend(?:ing)?|cost[s]? (?:money|\$)|top[- ]?up(?!\s+(?:[\w-]+\s+){0,3}(?:screen|sheet|padding|flow|modal|button|layout|ui|page|dialog|banner|label|icon|animation|style|css|spacing|margin|копирайт|экран|кнопк|отступ|вёрстк|верстк))|\$\s?\d|€\s?\d|usd|eur)\b|оплат|платёж|платеж|куп(?:ить|им|ить)|покуп|счёт|счет на|списан|подписк|тарифиц|деньг|руб(?:л|\.)|₽/i },
  // i18n-ignore: pattern over what agents write, not UI
  { id: "delete", pattern: /\b(delet(?:e|ing)|remove permanently|drop (?:the )?(?:table|database|schema|collection)|wipe|destroy|purge|truncate|rm -rf|force[- ]push|reset --hard|erase)\b|удал[иья]|удалени|удалю|сотр[её]м|стереть|очист(?:ить|им) (?:баз|все)/i },
  // i18n-ignore: pattern over what agents write, not UI
  { id: "publish", pattern: /\b(publish|deploy(?:ing)? to (?:prod|production|live)|go live|release to|send (?:an? )?(?:e-?mail|message|newsletter)|tweet|announce|merge (?:to|into) (?:main|master|production)|push to (?:main|master|prod))\b|опубликов|выложить|задеплоить на прод|выкатить|разослать|отправить (?:письм|рассылк)|в прод(?:акшен)?\b/i },
  // i18n-ignore: pattern over what agents write, not UI
  { id: "credentials", pattern: /\b(password|passphrase|api[ _-]?key|secret key|access token|private key|credential[s]?|login (?:and|with)|2fa|one-time code)\b|парол|токен доступа|ключ api|api-ключ|секретн|учётн(?:ые|ую) данн|логин и/i },
  // i18n-ignore: pattern over what agents write, not UI
  { id: "irreversible", pattern: /\b(irreversib|cannot be undone|can't be undone|no way back|permanent(?:ly)?|point of no return|production database|live data|migrat(?:e|ion) (?:the )?(?:prod|production|live))\b|необратим|нельзя отменить|без возможности отката|навсегда|боев(?:ую|ой) баз/i },
]

/**
 * A request to leave plan mode (an ACP agent's «Yes, restore previous mode», «Yes, and auto-accept edits», «Ready to
 * implement?», «approve the plan»): a technical step the lead settles, whatever the plan text says (a plan about payments is
 * not a payment). What the plan then does is gated where it runs, not by this question.
 */
const PLAN_MODE_DISTINCT = /restore (?:the )?previous mode|auto-accept edits|manually approve edits/i
const PLAN_MODE_ANY = /^(?:yes|no|да|нет)\b|restore (?:the )?previous mode|auto-accept edits|manually approve edits|keep planning|stay in plan mode/i // i18n-ignore: pattern over option labels, not UI

// i18n-ignore: pattern over what agents write, not UI
const PLAN_BODY_HARD = /\b(rm -rf|drop (?:table|database)|truncate table|force[- ]push|reset --hard|production database|live data|wipe|send (?:the |a )?payment|transfer (?:the )?(?:money|funds))\b|боев(?:ую|ой) баз|переведи деньги/i

/** Only the ACP shape counts: every option is one of the plan-mode choices and at least one is distinctive (not a bare Yes/No). */
export function isPlanModeExit(questions: readonly RiskQuestion[]): boolean {
  if (!questions.length) return false
  const labels = questions.flatMap((item) => (item.options ?? []).map((option) => `${option.label ?? ""}`.trim()))
  return labels.length > 0 && labels.every((label) => PLAN_MODE_ANY.test(label)) && labels.some((label) => PLAN_MODE_DISTINCT.test(label))
}

function questionText(questions: readonly RiskQuestion[]): string {
  return questions
    .map((item) => [item.header, item.question, ...(item.options ?? []).flatMap((option) => [option.label, option.description])]
      .filter((part): part is string => typeof part === "string" && part.length > 0).join(" "))
    .join("\n")
}

/**
 * The agent's own default answer is read against the hard rules too, plus the words that make a default unsafe to apply unseen
 * («overwrite the existing data», «yes, run the migration»): an auto-applied default must never be the risky choice.
 */
const DEFAULT_UNSAFE = /\b(?:overwrit\w*|clobber\w*|discard(?:ing)?\s+(?:all|the|any)|(?:run|apply|execute)\s+(?:the\s+|a\s+|all\s+)?(?:db\s+|database\s+)?migrations?|migrate|wipe|replace\s+(?:all|the\s+existing))\b/i // i18n-ignore: pattern over what agents write, not UI
export function isRiskyDefault(text: string): boolean {
  return assessQuestionRisk([{ question: text }]).risk === "high" || DEFAULT_UNSAFE.test(text)
}

/**
 * Whether the agent's own default may be applied when nobody answers: only for a question with no risk reason at all (an
 * ordinary technical one, or one the owner-queue re-reading gave back to the main agent). A default is a bare label read
 * without the question's meaning («Yes (Recommended)» to «Delete all uploads?»), so a question routed to the owner for
 * delete, money, credentials, publishing or irreversibility is never settled unseen. A hard command (RAW_HARD) or a default
 * that itself reads risky also blocks it. `reasons` are the stored ones when the caller has them; otherwise the rules are read again.
 */
export function canApplyDefaultUnseen(questions: readonly RiskQuestion[], defaultText: string | null | undefined, reasons?: readonly string[]): boolean {
  if (!defaultText?.trim() || isRiskyDefault(defaultText)) return false
  const text = questionText(questions)
  if (RAW_HARD.some((rule) => rule.pattern.test(text))) return false
  // The stored reasons may be empty because an older rule set missed the text: the current rules read it again every time.
  return assessQuestionRisk(questions).reasons.length === 0 && (reasons ?? []).length === 0
}

/** Read the question (and anything the agent declared about it) against the hard rules. */
export function assessQuestionRisk(questions: readonly RiskQuestion[], declared?: { risk?: unknown }): RiskAssessment {
  // The plan body is not read for a plan-mode exit (a plan about payments is not a payment); the header and the option labels still are.
  const planExit = isPlanModeExit(questions)
  const text = planExit
    ? questions.map((item) => [item.header, ...(item.options ?? []).map((option) => option.label)].filter((part): part is string => typeof part === "string").join(" ")).join("\n")
    : questionText(questions)
  const read = blankBenignActions(blankCode(text))
  const reasons = RULES.filter((rule) => rule.pattern.test(read)).map((rule) => rule.id)
  for (const rule of RAW_HARD) if (!reasons.includes(rule.id) && rule.pattern.test(text)) reasons.push(rule.id)
  // The labels are written by the agent, so a plan-mode look-alike must not hide a body that names a hard-destructive step.
  if (planExit && !reasons.length && questions.some((item) => PLAN_BODY_HARD.test(`${item.question ?? ""}`))) reasons.push("irreversible")
  // An agent that calls its own question high-risk is believed; one that calls it low is not (the rules decide).
  if (declared?.risk === "high" && !reasons.includes("declared")) reasons.push("declared")
  return { risk: reasons.length ? "high" : "normal", reasons }
}

const POLICY_KEY = "question_routing"
const policyKey = (orchestratorChatId?: string) => (orchestratorChatId ? `${POLICY_KEY}:${orchestratorChatId}` : POLICY_KEY)
export const DEFAULT_QUESTION_ROUTING: QuestionRouting = "main-first"

export function isQuestionRouting(value: unknown): value is QuestionRouting {
  return value === "main-first" || value === "always-owner" || value === "autonomous"
}

/** The owner's policy: the project's own setting, else the global one, else main agent first. */
export function getQuestionRouting(orchestratorChatId?: string, sqlite?: KvSqlite): QuestionRouting {
  try {
    for (const key of [policyKey(orchestratorChatId), POLICY_KEY]) {
      const stored = kv.get(key, sqlite)
      if (isQuestionRouting(stored)) return stored
    }
  } catch {
    // No profile open: the default.
  }
  return DEFAULT_QUESTION_ROUTING
}

export function setQuestionRouting(routing: QuestionRouting, orchestratorChatId?: string, sqlite?: KvSqlite): QuestionRouting {
  if (!isQuestionRouting(routing)) throw new Error(`Unknown question routing: ${String(routing)}`)
  kv.set(policyKey(orchestratorChatId), routing, sqlite)
  return routing
}

const DEADLINE_KEY = "question_deadline_minutes"
const deadlineKey = (orchestratorChatId?: string) => (orchestratorChatId ? `${DEADLINE_KEY}:${orchestratorChatId}` : DEADLINE_KEY)
export const DEFAULT_QUESTION_DEADLINE_MINUTES = 10
export const MIN_QUESTION_DEADLINE_MINUTES = 1
export const MAX_QUESTION_DEADLINE_MINUTES = 240

const clampDeadline = (minutes: number): number =>
  Math.min(MAX_QUESTION_DEADLINE_MINUTES, Math.max(MIN_QUESTION_DEADLINE_MINUTES, Math.round(minutes)))

/** What the project itself set (null: it follows the global setting). */
export function getOwnQuestionPolicy(orchestratorChatId: string, sqlite?: KvSqlite): { routing: QuestionRouting | null; deadlineMinutes: number | null } {
  try {
    const routing = kv.get(policyKey(orchestratorChatId), sqlite)
    const deadline = Number(kv.get(deadlineKey(orchestratorChatId), sqlite))
    return {
      routing: isQuestionRouting(routing) ? routing : null,
      deadlineMinutes: Number.isFinite(deadline) && deadline > 0 ? clampDeadline(deadline) : null,
    }
  } catch {
    return { routing: null, deadlineMinutes: null }
  }
}

/** How long the main agent has to answer a task's question before it is woken again: the project's own value, else the global one, else 10 minutes. */
export function getQuestionDeadlineMinutes(orchestratorChatId?: string, sqlite?: KvSqlite): number {
  try {
    for (const key of [deadlineKey(orchestratorChatId), DEADLINE_KEY]) {
      const stored = Number(kv.get(key, sqlite))
      if (Number.isFinite(stored) && stored > 0) return clampDeadline(stored)
    }
  } catch {
    // No profile open: the default.
  }
  return DEFAULT_QUESTION_DEADLINE_MINUTES
}

/** `null` drops the project's own value (it follows the global one again); for the global key it restores the default. */
export function setQuestionDeadlineMinutes(minutes: number | null, orchestratorChatId?: string, sqlite?: KvSqlite): number {
  if (minutes === null) kv.remove(deadlineKey(orchestratorChatId), sqlite)
  else kv.set(deadlineKey(orchestratorChatId), String(clampDeadline(minutes)), sqlite)
  return getQuestionDeadlineMinutes(orchestratorChatId, sqlite)
}

const FAST_LANE_KEY = "question_fast_lane"
const AUTO_DEFAULT_KEY = "question_auto_apply_default"
const flagKey = (key: string, orchestratorChatId?: string) => (orchestratorChatId ? `${key}:${orchestratorChatId}` : key)

function readFlag(key: string, orchestratorChatId: string | undefined, sqlite: KvSqlite | undefined, fallback: boolean): boolean {
  try {
    for (const k of [flagKey(key, orchestratorChatId), key]) {
      const stored = kv.get(k, sqlite)
      if (stored === "on" || stored === "off") return stored === "on"
    }
  } catch {
    // No profile open: the default.
  }
  return fallback
}

/** Fast lane: a technical question is answered by a light responder at once, without waiting for the main agent's turn (default on). */
export const getQuestionFastLane = (orchestratorChatId?: string, sqlite?: KvSqlite): boolean => readFlag(FAST_LANE_KEY, orchestratorChatId, sqlite, true)
export function setQuestionFastLane(enabled: boolean, orchestratorChatId?: string, sqlite?: KvSqlite): boolean {
  kv.set(flagKey(FAST_LANE_KEY, orchestratorChatId), enabled ? "on" : "off", sqlite)
  return enabled
}

/** When a technical question stays unanswered for the deadline and the agent named a safe default, apply it instead of escalating (default on). */
export const getQuestionAutoApplyDefault = (orchestratorChatId?: string, sqlite?: KvSqlite): boolean => readFlag(AUTO_DEFAULT_KEY, orchestratorChatId, sqlite, true)
export function setQuestionAutoApplyDefault(enabled: boolean, orchestratorChatId?: string, sqlite?: KvSqlite): boolean {
  kv.set(flagKey(AUTO_DEFAULT_KEY, orchestratorChatId), enabled ? "on" : "off", sqlite)
  return enabled
}

/** Drop the project's own routing so it follows the global one again. */
export function clearQuestionRouting(orchestratorChatId: string, sqlite?: KvSqlite): void {
  kv.remove(policyKey(orchestratorChatId), sqlite)
}

/** One line for the main agent's context: which question mode the owner chose for this project. */
export function questionRoutingContextLine(routing: QuestionRouting): string {
  // i18n-ignore: text for the main agent
  switch (routing) {
    case "autonomous":
      return "Question mode: AUTONOMOUS. You answer every task question yourself, including money, publishing and irreversible ones; the owner is not asked and nothing escalates to them on a deadline. Record each decision with a one-line rationale (action=answer). ask_owner only for what you physically cannot do without the owner: a password, credential, 2FA code or access they must enter."
    case "always-owner":
      return "Question mode: ALWAYS ASK THE OWNER. You do not answer task questions yourself: put each one to the owner with action=ask_owner (ONE concrete question); it appears to them as a card in this chat and on the task board, and their answer reaches the task by itself."
    default:
      return "Question mode: MAIN AGENT FIRST. Task agents never ask the owner: every question comes to you. Settle technical, reversible, tiny-cost ones yourself; money, publishing, deleting, credentials and irreversible ones are marked, you put them to the owner with action=ask_owner (a card in this chat). An unanswered question wakes you again; it never goes to the owner by itself."
  }
}

export interface QuestionRoute {
  /** Always the main agent; the owner is asked only by the main agent (ask_owner). */
  to: "main"
  risk: QuestionRisk
  reasons: string[]
}

/** Decide how a question is flagged. It always goes to the main agent; `risk` and `reasons` tell it whether it may decide alone. */
export function routeQuestion(
  questions: readonly RiskQuestion[],
  options: { routing?: QuestionRouting; declared?: { risk?: unknown } } = {},
): QuestionRoute {
  const assessment = assessQuestionRisk(questions, options.declared)
  if (options.routing === "always-owner") return { to: "main", risk: "high", reasons: [...assessment.reasons, "owner_policy"] }
  // «Decides everything itself»: the rules still name the risk (the main agent reads it), but it decides.
  if (options.routing === "autonomous") return { to: "main", risk: assessment.risk, reasons: assessment.reasons }
  if (assessment.risk === "high") return { to: "main", risk: "high", reasons: assessment.reasons }
  return { to: "main", risk: "normal", reasons: [] }
}

/**
 * A blocked report that only tells where the work stands (paused for a server update, WIP committed, on hold) and asks nothing.
 * It is a notice for the main chat, not a question: opening one would put a «delete»/«money» word of its prose to the owner.
 */
const NOTICE_WORDS = /\b(?:paused|on hold|wip[- ]commit(?:ted)?|committed\s+(?:as\s+)?wip|work[- ]in[- ]progress\s+commit)\b|приостановлен|на паузе/i // i18n-ignore: pattern over what agents write, not UI
/** A real blocker states what it needs; a report that says so is a question even when it also says «paused». */
const BLOCKER_WORDS = /\b(?:need(?:s|ed)?|requires?|required|waiting\s+(?:for|on)|awaiting|blocked\s+(?:by|on)|missing|cannot|can't|unable|depends\s+on|no\s+access|please)\b|нужн|нужен|требуется|жд[уёе]м?\b|ожидаю|не могу|нет доступа|пожалуйста/i // i18n-ignore: pattern over what agents write, not UI
export function isNoticeReport(summary: string): boolean {
  return NOTICE_WORDS.test(summary) && !summary.includes("?") && !BLOCKER_WORDS.test(summary)
}
