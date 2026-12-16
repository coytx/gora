/**
 * Small helpers of the Telegram formatting layer that need no markdown parser: HTML escaping, the conservative detector
 * that wraps code-like tokens of plain prose in <code>, HTML back to plain text (the fallback when Telegram refuses the
 * entities), the «expandable» quote for long reports, and the owner-facing text clean-ups (a «-» display name,
 * English «Default if no answer» and «(Recommended)» in the owner's language).
 */

export const escapeHtml = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
export const escapeAttribute = (text: string): string => escapeHtml(text).replace(/"/g, "&quot;")

const BRANCH_PREFIXES = "feat|feature|fix|bugfix|hotfix|chore|release|refactor|docs|test|perf|ci|build|wip|revert|dependabot|renovate|origin|upstream"
/** Not glued to a word, a path, a URL («//host/a.ts», «a.b/c.ts»), an e-mail or a query string. */
const START = String.raw`(?<![\w/\\@:.~?&=#%+-])`

const CODE_TOKEN = new RegExp([
  // A migration id: a 12-14 digit timestamp and a name (Prisma, Rails, Knex).
  String.raw`${START}\d{12,14}_[A-Za-z][A-Za-z0-9_]*(?![\w/-])`,
  // A file path: at least one slash and a final name with a real extension (two or more characters, starts with a letter).
  String.raw`${START}(?:\.{1,2}/|~/|/)?[\w@.+-]+(?:/[\w@.+-]+)*/[\w@.+-]*\w\.[A-Za-z][A-Za-z0-9]{1,7}(?![\w/@-])`,
  // A branch: a well-known prefix, a slash and a name.
  String.raw`${START}(?:${BRANCH_PREFIXES})/[\w.-]*\w(?:/[\w.-]*\w)*(?![\w/@-])`,
  // NAME=value (an environment variable): upper case name of three or more characters.
  String.raw`${START}[A-Z][A-Z0-9_]{2,}=[^\s"'\x60<>,;()\u0000]+`,
  // A git sha: 7-40 lower-case hex characters with at least one digit and one letter.
  String.raw`${START}(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}(?![\w/@-]|\.\w)`,
].join("|"), "g")

/** Characters an NAME=value token must not end with (sentence punctuation the greedy value match swallowed). */
const TRAILING = /[.:!?]+$/

/**
 * Escapes `text` and wraps its code-like tokens in <code>. Conservative: ordinary words, plain numbers, dates,
 * «and/or» and «1.5/2.0» are never touched. `escape` escapes the text between tokens (a caller that escapes the whole text itself passes none). `wrap` receives each finished <code> element (a caller that has its own
 * placeholders for finished HTML holds it there).
 */
export function highlightCode(text: string, wrap: (html: string) => string = (html) => html, escape: (text: string) => string = escapeHtml): string {
  let out = ""
  let last = 0
  for (const match of text.matchAll(CODE_TOKEN)) {
    let token = match[0]
    if (/^[A-Z][A-Z0-9_]{2,}=/.test(token)) token = token.replace(TRAILING, "")
    const start = match.index ?? 0
    out += escape(text.slice(last, start)) + wrap(`<code>${escapeHtml(token)}</code>`)
    last = start + token.length
  }
  return out + escape(text.slice(last))
}

/** Plain text (a bot notice, an agent line) as Telegram HTML: escaped, code-like tokens in <code>. */
export const plainToHtml = (text: string): string => highlightCode(text)

const ENTITIES: Record<string, string> = { "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&amp;": "&" }
/** Telegram HTML back to the text it displays (what goes out when Telegram refuses the entities). */
export const htmlToPlain = (html: string): string =>
  html.replace(/<[^>]+>/g, "").replace(/&(?:lt|gt|quot|#39|amp);/g, (entity) => ENTITIES[entity] ?? entity)

/** Telegram counts the characters of the text after entity parsing, not of the HTML. */
export const displayedLength = (html: string): number => htmlToPlain(html).length

export const TELEGRAM_MESSAGE_LIMIT = 4096
export const TELEGRAM_CAPTION_LIMIT = 1024

/** A body of at least this many displayed characters goes into a collapsed quote. */
export const EXPANDABLE_MIN_CHARS = 700

/**
 * A long report: the first line (the title, when it is bold) stays outside, the rest is one collapsed quote. Code
 * blocks and quotes stay as they are (entities do not nest inside a quote), so such text is left alone.
 */
export function collapseLongReport(html: string, minChars = EXPANDABLE_MIN_CHARS): string {
  if (/<pre|<blockquote/.test(html)) return html
  const lines = html.split("\n")
  const hasTitle = lines.length > 1 && /^<b>.*<\/b>$/.test(lines[0]!)
  const title = hasTitle ? lines.shift()! : null
  const body = lines.join("\n").trim()
  if (displayedLength(body) < minChars) return html
  return `${title ? `${title}\n` : ""}<blockquote expandable>${body}</blockquote>`
}

/** «-», an empty name or only punctuation is not a name (Telegram accounts without a display name). */
export function cleanName(name: string | null | undefined): string {
  const trimmed = (name ?? "").trim()
  return /[\p{L}\p{N}]/u.test(trimmed) ? trimmed : ""
}

export interface FormatTexts { defaultLine: string; recommended: string }

const DEFAULT_LINE = /(^|\n|[.!?…]\s+)(\*\*|_)?Default if no answer(\*\*|_)?\s*:/gi
const RECOMMENDED = /\(\s*Recommended\s*\)/gi

/** The agent's English «Default if no answer:» in the owner's language. */
export const localiseDefault = (text: string, texts: FormatTexts): string => text.replace(DEFAULT_LINE, (_, lead: string) => `${lead}${texts.defaultLine}:`)

/** «(Recommended)» in an option label in the owner's language. */
export const localiseRecommended = (label: string, texts: FormatTexts): string => label.replace(RECOMMENDED, `(${texts.recommended})`)
