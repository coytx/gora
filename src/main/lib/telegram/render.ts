/**
 * Agent markdown -> Telegram HTML (b, i, u, s, code, pre, a, blockquote), and splitting at Telegram's 4096-character
 * limit on paragraph or code-fence boundaries (a fence is closed at the end of a chunk and reopened in the next).
 * HTML rather than MarkdownV2: escaping is `& < >` and nothing else, so a stray character can never break the message.
 */

import { collapseLongReport, escapeAttribute, escapeHtml, highlightCode, TELEGRAM_CAPTION_LIMIT, TELEGRAM_MESSAGE_LIMIT } from "./format"

export { TELEGRAM_CAPTION_LIMIT, TELEGRAM_MESSAGE_LIMIT }

/** Files go out as documents: the markdown the agent pastes for them (gora-asset links) is not shown as a link. */
const ASSET_LINK = /!?\[([^\]]*)\]\(gora-asset:\/\/[^)\s]+\)/g
const SAFE_LINK = /^(https?:\/\/|tg:\/\/|mailto:)/i

function inline(source: string): string {
  const stash: string[] = []
  const hold = (html: string) => `\u0000${stash.push(html) - 1}\u0000`
  let text = source.replace(ASSET_LINK, (_, label: string) => (label ? `[${label}]` : ""))
  text = text.replace(/`([^`\n]+)`/g, (_, code: string) => hold(`<code>${escapeHtml(code)}</code>`))
  text = text.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (match, label: string, url: string) => (SAFE_LINK.test(url) ? hold(`<a href="${escapeAttribute(url)}">${escapeHtml(label)}</a>`) : match))
  // Code-like tokens of the prose (shas, paths, branches, migration ids, NAME=value) are held as <code> like inline code.
  text = highlightCode(text, hold, (plain) => plain)
  text = escapeHtml(text)
  text = text.replace(/\*\*([^*\n]+?)\*\*|__([^_\n]+?)__/g, (_, a: string, b: string) => `<b>${a ?? b}</b>`)
  text = text.replace(/~~([^~\n]+?)~~/g, "<s>$1</s>")
  text = text.replace(/(^|[^\w*])\*([^*\s][^*\n]*?)\*(?![\w*])/g, "$1<i>$2</i>")
  text = text.replace(/(^|[^\w_])_([^_\s][^_\n]*?)_(?![\w_])/g, "$1<i>$2</i>")
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u0000(\d+)\u0000/g, (_, index: string) => stash[Number(index)] ?? "")
}

const TABLE_ROW = /^\s*\|.*\|\s*$/
const TABLE_RULE = /^\s*\|[\s:|-]*-[\s:|-]*\|\s*$/
const cellsOf = (row: string): string[] => row.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map((cell) => cell.replace(/\\\|/g, "|").trim())

/**
 * Telegram has no tables: `| a | b |` rows (with a `|---|` rule line) become one bullet per data row,
 * «- **first** — second · third». With more than three columns the header stays as a bold line above.
 * Fenced code is left alone. Always called before anything else looks at the markdown, and harmless to call twice.
 */
export function flattenTables(markdown: string): string {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n")
  const out: string[] = []
  let fence: string | null = null
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!
    const open = line.match(/^\s*(```|~~~)/)
    if (open) { fence = fence === null ? open[1]! : fence === open[1] ? null : fence; out.push(line); continue }
    if (fence !== null || !TABLE_ROW.test(line) || !TABLE_RULE.test(lines[index + 1] ?? "")) { out.push(line); continue }
    const header = cellsOf(line)
    index += 2
    const rows: string[][] = []
    while (index < lines.length && TABLE_ROW.test(lines[index]!)) rows.push(cellsOf(lines[index++]!))
    index -= 1
    if (header.length > 3) out.push(`**${header.filter(Boolean).join(" · ")}**`)
    for (const row of rows) {
      const [first, ...rest] = row.filter(Boolean)
      if (first === undefined) continue
      out.push(`- **${first}**${rest.length ? ` — ${rest.join(" · ")}` : ""}`)
    }
  }
  return out.join("\n")
}

/** Markdown to the Telegram HTML subset. Always well-formed: every tag it opens it closes. */
export function markdownToTelegramHtml(markdown: string): string {
  const lines = flattenTables(markdown).split("\n")
  const out: string[] = []
  let index = 0
  while (index < lines.length) {
    const line = lines[index]!
    const fence = line.match(/^\s*(```|~~~)\s*([\w+#.-]*)\s*$/)
    if (fence) {
      const body: string[] = []
      index += 1
      while (index < lines.length && !new RegExp(`^\\s*${fence[1]}\\s*$`).test(lines[index]!)) body.push(lines[index++]!)
      index += 1
      const language = fence[2] ? ` class="language-${escapeAttribute(fence[2])}"` : ""
      out.push(`<pre><code${language}>${escapeHtml(body.join("\n"))}</code></pre>`)
      continue
    }
    if (/^\s*>/.test(line)) {
      const quote: string[] = []
      while (index < lines.length && /^\s*>/.test(lines[index]!)) quote.push(inline(lines[index++]!.replace(/^\s*>\s?/, "")))
      out.push(`<blockquote>${quote.join("\n")}</blockquote>`)
      continue
    }
    const heading = line.match(/^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/)
    if (heading) out.push(`<b>${inline(heading[1]!)}</b>`)
    else if (/^\s*([-*+])\s+/.test(line)) out.push(inline(line.replace(/^(\s*)[-*+]\s+/, (_, space: string) => `${space}• `)))
    else if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) out.push("———")
    else out.push(inline(line))
    index += 1
  }
  return out.join("\n")
}

/** Plain text for the fallback after a "can't parse entities" error: the markdown, without the asset links. */
export function plainText(markdown: string): string {
  return markdown.replace(ASSET_LINK, (_, label: string) => label).slice(0, TELEGRAM_MESSAGE_LIMIT)
}

type Block = { kind: "code"; fence: string; info: string; lines: string[] } | { kind: "text"; lines: string[] }

function blocksOf(markdown: string): Block[] {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n")
  const blocks: Block[] = []
  let current: string[] = []
  const flush = () => { if (current.some((line) => line.trim() !== "")) blocks.push({ kind: "text", lines: current }); current = [] }
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!
    const fence = line.match(/^\s*(```|~~~)\s*([\w+#.-]*)\s*$/)
    if (fence) {
      flush()
      const body: string[] = []
      index += 1
      while (index < lines.length && !new RegExp(`^\\s*${fence[1]}\\s*$`).test(lines[index]!)) body.push(lines[index++]!)
      blocks.push({ kind: "code", fence: fence[1]!, info: fence[2] ?? "", lines: body })
    } else if (line.trim() === "") flush()
    else current.push(line)
  }
  flush()
  return blocks
}

const markdownOf = (block: Block): string =>
  block.kind === "code" ? [`${block.fence}${block.info}`, ...block.lines, block.fence].join("\n") : block.lines.join("\n")

const htmlLength = (markdown: string): number => markdownToTelegramHtml(markdown).length

/** A block that alone is longer than a message, cut by lines (code keeps its fence in every piece), then by words, then hard. */
function splitBlock(block: Block, limit: number): string[] {
  const pieces: string[] = []
  let current: string[] = []
  const wrap = (lines: string[]): string => (block.kind === "code" ? [`${block.fence}${block.info}`, ...lines, block.fence].join("\n") : lines.join("\n"))
  const push = () => { if (current.length) pieces.push(wrap(current)); current = [] }
  const lines = block.lines.flatMap((line) => {
    // A single line longer than a message is cut hard (by words where it can).
    if (htmlLength(wrap([line])) <= limit) return [line]
    const out: string[] = []
    let rest = line
    while (htmlLength(wrap([rest])) > limit) {
      let cut = Math.max(1, Math.floor(rest.length * (limit / Math.max(htmlLength(wrap([rest])), 1)) * 0.9))
      const space = rest.lastIndexOf(" ", cut)
      if (space > cut / 2) cut = space
      // Never inside an inline code span or a link: the marks would be left open on both sides.
      const head = rest.slice(0, cut)
      const tick = head.lastIndexOf("`")
      if ((head.match(/`/g)?.length ?? 0) % 2 === 1 && tick > cut / 4) cut = tick
      const bracket = head.lastIndexOf("[")
      if (bracket > cut / 4 && bracket > head.lastIndexOf(")")) cut = bracket
      out.push(rest.slice(0, cut))
      rest = rest.slice(cut).trimStart()
    }
    out.push(rest)
    return out
  })
  for (const line of lines) {
    if (current.length && htmlLength(wrap([...current, line])) > limit) push()
    current.push(line)
  }
  push()
  return pieces
}

/** Markdown chunks whose HTML each fits one message. Joins blocks greedily; splits only what cannot fit alone. */
export function splitMarkdown(markdown: string, limit = TELEGRAM_MESSAGE_LIMIT): string[] {
  const trimmed = flattenTables(markdown).trim()
  if (!trimmed) return []
  if (htmlLength(trimmed) <= limit) return [trimmed]
  const chunks: string[] = []
  let current = ""
  for (const block of blocksOf(trimmed)) {
    const text = markdownOf(block)
    const parts = htmlLength(text) <= limit ? [text] : splitBlock(block, limit)
    for (const part of parts) {
      const joined = current ? `${current}\n\n${part}` : part
      if (current && htmlLength(joined) > limit) { chunks.push(current); current = part }
      else current = joined
    }
  }
  if (current) chunks.push(current)
  return chunks
}

export interface RenderOptions {
  limit?: number
  /** A long report (a push to the owner): its body goes into a collapsed quote. */
  expandable?: boolean
}

/** Room for `<blockquote expandable></blockquote>` that a chunk may gain. */
const QUOTE_OVERHEAD = 40

/** Each chunk as ready-to-send HTML (and its plain-text fallback). */
export function renderForTelegram(markdown: string, options: number | RenderOptions = {}): Array<{ html: string; plain: string }> {
  const { limit = TELEGRAM_MESSAGE_LIMIT, expandable = false } = typeof options === "number" ? { limit: options } : options
  return splitMarkdown(markdown, expandable ? limit - QUOTE_OVERHEAD : limit).map((chunk) => {
    const html = markdownToTelegramHtml(chunk)
    return { html: expandable ? collapseLongReport(html) : html, plain: plainText(chunk) }
  })
}

/** A caption (a file's text): at most 1024 characters, cut on a line boundary; HTML and its plain fallback. */
export function renderCaption(markdown: string): { html: string; plain: string } | null {
  const parts = splitMarkdown(markdown, TELEGRAM_CAPTION_LIMIT - 8)
  const first = parts[0]
  if (!first) return null
  const more = parts.length > 1
  const html = markdownToTelegramHtml(first)
  const plain = plainText(first)
  return more ? { html: `${html}…`, plain: `${plain.slice(0, TELEGRAM_CAPTION_LIMIT - 1)}…` } : { html, plain: plain.slice(0, TELEGRAM_CAPTION_LIMIT) }
}

export { escapeHtml }
