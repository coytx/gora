/**
 * Finding the text an Edit means. A model copies `old_string` from what Read printed, and weak ones lose the
 * indentation, a trailing space or a line. The ladder tries the exact text first, then ever looser comparisons
 * (trimmed lines, collapsed whitespace, a shifted indentation, first and last line anchors); the first rung that
 * finds the text in exactly one place wins. Two places are never guessed between: the caller reports that.
 * When nothing matches, `closestText` names the nearest lines so the model can copy them.
 */

export type MatchStrategy = "exact" | "line-trimmed" | "whitespace" | "indentation" | "block-anchor"
export interface Match { start: number; end: number; strategy: MatchStrategy }

interface Line { start: number; end: number; text: string }

function splitLines(content: string): Line[] {
  const lines: Line[] = []
  let start = 0
  while (start <= content.length) {
    const next = content.indexOf("\n", start)
    const end = next === -1 ? content.length : next
    lines.push({ start, end, text: content.slice(start, end).replace(/\r$/, "") })
    if (next === -1) break
    start = next + 1
  }
  return lines
}

const trimLine = (line: string) => line.trim()
const squash = (line: string) => line.replace(/\s+/g, " ").trim()
const indentOf = (line: string) => /^[ \t]*/.exec(line)![0]

function exactMatches(content: string, find: string): Match[] {
  const out: Match[] = []
  let from = 0
  while (true) {
    const at = content.indexOf(find, from)
    if (at === -1) break
    out.push({ start: at, end: at + find.length, strategy: "exact" })
    from = at + Math.max(1, find.length)
  }
  return out
}

/** Blocks of consecutive lines of `content` whose normalised text equals the normalised `findLines`. */
function blockMatches(content: string, findLines: string[], normalise: (line: string) => string, strategy: MatchStrategy, same?: (block: string[]) => boolean): Match[] {
  const lines = splitLines(content)
  const want = findLines.map(normalise)
  const out: Match[] = []
  for (let i = 0; i + want.length <= lines.length; i++) {
    let ok = true
    for (let j = 0; j < want.length; j++) {
      if (normalise(lines[i + j]!.text) !== want[j]) { ok = false; break }
    }
    if (!ok) continue
    if (same && !same(lines.slice(i, i + want.length).map((l) => l.text))) continue
    out.push({ start: lines[i]!.start, end: lines[i + want.length - 1]!.end, strategy })
    i += Math.max(0, want.length - 1)
  }
  return out
}

/** The find text inside a line, whitespace runs matching any whitespace: `foo( a,b )` for `foo(a, b)`. */
function inlineWhitespaceMatches(content: string, find: string): Match[] {
  const tokens = find.trim().split(/\s+/).filter(Boolean)
  if (tokens.length < 1 || find.includes("\n")) return []
  const source = tokens.map((token) => token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[ \\t]+")
  if (source.length > 4000) return []
  const out: Match[] = []
  const re = new RegExp(source, "g")
  let m: RegExpExecArray | null
  while ((m = re.exec(content)) !== null) {
    out.push({ start: m.index, end: m.index + m[0].length, strategy: "whitespace" })
    if (m[0].length === 0) re.lastIndex++
  }
  return out
}

function similarity(a: string, b: string): number {
  const x = squash(a)
  const y = squash(b)
  if (x === y) return 1
  if (x.length < 2 || y.length < 2) return 0
  const grams = (s: string) => { const m = new Map<string, number>(); for (let i = 0; i < s.length - 1; i++) { const g = s.slice(i, i + 2); m.set(g, (m.get(g) ?? 0) + 1) } return m }
  const ga = grams(x)
  const gb = grams(y)
  let hit = 0
  for (const [g, n] of ga) hit += Math.min(n, gb.get(g) ?? 0)
  return (2 * hit) / (x.length - 1 + (y.length - 1))
}

/** First and last line must match (trimmed); the lines between must be mostly alike. Only a single candidate counts. */
function anchorMatches(content: string, findLines: string[]): Match[] {
  if (findLines.length < 3) return []
  const lines = splitLines(content)
  const first = trimLine(findLines[0]!)
  const last = trimLine(findLines[findLines.length - 1]!)
  if (!first || !last) return []
  const candidates: Match[] = []
  for (let i = 0; i < lines.length; i++) {
    if (trimLine(lines[i]!.text) !== first) continue
    // The block may be a little longer or shorter than the model remembers.
    for (let len = Math.max(3, findLines.length - 2); len <= findLines.length + 2 && i + len <= lines.length; len++) {
      if (trimLine(lines[i + len - 1]!.text) !== last) continue
      let score = 0
      let count = 0
      for (let j = 1; j < findLines.length - 1; j++) {
        const other = lines[i + Math.min(j, len - 2)]!.text
        score += similarity(findLines[j]!, other)
        count++
      }
      if (count === 0 || score / count >= 0.85) candidates.push({ start: lines[i]!.start, end: lines[i + len - 1]!.end, strategy: "block-anchor" })
      break
    }
  }
  return candidates
}

/** Where `find` occurs in `content`: the matches of the first rung of the ladder that has any. */
export function findMatches(content: string, find: string): Match[] {
  if (!find) return []
  const exact = exactMatches(content, find)
  if (exact.length) return exact
  const findLines = find.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n")
  const trimmed = blockMatches(content, findLines, trimLine, "line-trimmed")
  if (trimmed.length) return trimmed
  const inline = inlineWhitespaceMatches(content, find)
  if (inline.length) return inline
  const squashed = blockMatches(content, findLines, squash, "whitespace")
  if (squashed.length) return squashed
  // The same block with its indentation shifted by a constant.
  const shifted = blockMatches(content, findLines, trimLine, "indentation", (block) => {
    const delta = (line: string, ref: string) => indentOf(line).length - indentOf(ref).length
    const base = delta(block[0]!, findLines[0]!)
    return block.every((line, i) => !line.trim() || delta(line, findLines[i]!) === base)
  })
  if (shifted.length) return shifted
  return anchorMatches(content, findLines)
}

/** `a` re-indented by `delta` characters (negative: fewer), in the character the block already uses. */
function shiftIndent(indent: string, delta: number): string {
  if (delta >= 0) return indent + (indent.includes("\t") ? "\t" : " ").repeat(delta)
  return indent.slice(0, Math.max(0, indent.length + delta))
}

/**
 * `replacement` written in the indentation of the matched block, when the model's `find` had another one (flat,
 * shifted, or its own). A line the replacement keeps from `find` takes the indentation the file has for it; a
 * new line follows the line before it, or the line at its own place when the block keeps its size.
 */
export function reindentReplacement(matchedText: string, find: string, replacement: string, strategy: MatchStrategy): string {
  if (strategy === "exact" || (strategy === "whitespace" && !find.includes("\n"))) return replacement
  const actualLines = matchedText.split("\n")
  const findLines = find.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n")
  if (actualLines.length !== findLines.length) return replacement
  const newLines = replacement.split("\n")
  const used = new Set<number>()
  const out: string[] = []
  let previous: { actual: string; model: string } | null = null
  const firstReal = actualLines.findIndex((line) => line.trim())
  for (let i = 0; i < newLines.length; i++) {
    const line = newLines[i]!
    if (!line.trim()) { out.push(line); continue }
    const text = line.trim()
    const model = indentOf(line)
    let actual: string
    const same = findLines.findIndex((candidate, j) => !used.has(j) && candidate.trim() === text)
    if (same >= 0) { used.add(same); actual = indentOf(actualLines[same]!) }
    else if (newLines.length === findLines.length && findLines[i]!.trim()) {
      actual = shiftIndent(indentOf(actualLines[i]!), model.length - indentOf(findLines[i]!).length)
    } else if (previous) actual = shiftIndent(previous.actual, model.length - previous.model.length)
    else actual = indentOf(actualLines[Math.max(0, firstReal)] ?? "")
    out.push(actual + text)
    previous = { actual, model }
  }
  return out.join("\n")
}

/** A hint for a miss: the lines of `content` most like `find`, with their numbers; null when nothing is close. */
export function closestText(content: string, find: string): string | null {
  const findLines = find.replace(/\n$/, "").split("\n").filter((line) => line.trim())
  if (!findLines.length) return null
  const lines = splitLines(content)
  const size = Math.min(findLines.length, 8)
  let best = { at: -1, score: 0 }
  for (let i = 0; i + size <= lines.length && i < 20_000; i++) {
    let score = 0
    for (let j = 0; j < size; j++) score += similarity(findLines[j]!, lines[i + j]!.text)
    score /= size
    if (score > best.score) best = { at: i, score }
  }
  if (best.at < 0 || best.score < 0.45) return null
  return lines.slice(best.at, best.at + size).map((line, k) => `${String(best.at + k + 1).padStart(6)}\t${line.text.slice(0, 300)}`).join("\n")
}

export interface AppliedEdit { content: string; replacements: number; strategy: MatchStrategy; /** The text a tolerant match replaced (clipped), so the model and the chat see what was changed. */ matchedText?: string }

/**
 * Apply one replacement. Throws a message the model can act on: not found (with the closest lines), found in
 * several places (add context or set replace_all), or identical strings.
 */
export function applyEdit(content: string, edit: { old_string: string; new_string: string; replace_all?: boolean }): AppliedEdit {
  const { old_string, new_string, replace_all } = edit
  if (old_string === new_string) throw new Error("old_string and new_string are the same")
  const matches = findMatches(content, old_string)
  if (matches.length === 0) {
    const near = closestText(content, old_string)
    throw new Error(
      `old_string was not found in the file.${near ? ` The closest text is:\n${near}\nCopy old_string exactly from the Read output (same lines, same indentation).` : " Read the file again and copy old_string exactly from its output."}`,
    )
  }
  if (replace_all && matches[0]!.strategy === "block-anchor") {
    throw new Error("old_string matched only approximately (its first and last lines): replace_all needs an exact copy of the text. Read the file and copy old_string exactly.")
  }
  if (matches.length > 1 && !replace_all) {
    throw new Error(`old_string occurs ${matches.length} times: add more lines around it to make it unique, or set replace_all to change every occurrence`)
  }
  const chosen = replace_all ? matches : [matches[0]!]
  let out = ""
  let at = 0
  for (const m of chosen) {
    out += content.slice(at, m.start) + reindentReplacement(content.slice(m.start, m.end), old_string, new_string, m.strategy)
    at = m.end
  }
  out += content.slice(at)
  return { content: out, replacements: chosen.length, strategy: chosen[0]!.strategy, ...(chosen[0]!.strategy !== "exact" ? { matchedText: content.slice(chosen[0]!.start, chosen[0]!.end).slice(0, 600) } : {}) }
}

export interface PatchHunk { oldStart: number; oldLines: number; newStart: number; newLines: number; lines: string[] }

/** A one-hunk patch between two texts (the changed middle with two lines of context), shaped like Claude's structuredPatch. */
export function structuredPatch(before: string, after: string, context = 2, maxLines = 60): PatchHunk[] {
  if (before === after) return []
  const a = before.split("\n")
  const b = after.split("\n")
  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head++
  let tail = 0
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++
  const from = Math.max(0, head - context)
  const lines: string[] = []
  for (let i = from; i < head; i++) lines.push(` ${a[i]}`)
  const removed = a.slice(head, a.length - tail)
  const added = b.slice(head, b.length - tail)
  for (const line of removed) lines.push(`-${line}`)
  for (const line of added) lines.push(`+${line}`)
  const endA = a.length - tail
  const trailing = a.slice(endA, Math.min(a.length, endA + context))
  for (const line of trailing) lines.push(` ${line}`)
  const clipped = lines.length > maxLines ? [...lines.slice(0, maxLines), `… ${lines.length - maxLines} more lines`] : lines
  return [{ oldStart: from + 1, oldLines: head - from + removed.length + trailing.length, newStart: from + 1, newLines: head - from + added.length + trailing.length, lines: clipped }]
}
