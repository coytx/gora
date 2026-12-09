/**
 * Tool calls a model writes as text. Some models (LFM, small Qwen/Llama builds, anything behind a server started
 * without `--jinja`) never use the endpoint's `tool_calls`: they print the call in the answer. `parseTextToolCalls`
 * finds those calls, and `withTextToolCalls` is the model middleware that turns them into real tool-call chunks, so
 * the loop executes them instead of showing them as chat.
 *
 * Formats read: Hermes / Qwen `<tool_call>{json}</tool_call>`, Qwen-coder `<function=Name><parameter=k>v</parameter></function>`,
 * Mistral `[TOOL_CALLS][{json}]`, Llama `<|python_tag|>{json}`, LFM `<|tool_call_start|>[Name(k="v")]<|tool_call_end|>`,
 * a JSON object in a code fence, a bare JSON object that is the whole answer, and a bare `Name({json})` / `Name(k="v")`
 * line. The scan balances brackets and braces while it respects strings, so a stray `}` or a `{` in prose around the
 * call does not hide it; a name must be one of the tools offered (aliases like `read_file` are resolved).
 * Text inside `<think>…</think>` is never read as a call.
 */
import type { LanguageModelV3Middleware, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { resolveToolName } from "./repair"

export interface TextToolCall { name: string; input: Record<string, unknown> }
export interface ParsedToolText {
  calls: TextToolCall[]
  /** The answer without the call blocks (trimmed). */
  text: string
}
export interface ParseOptions {
  /** A code fence or a bare JSON object may be a call (only when the model is known to write calls as text). */
  loose?: boolean
  /** The constrained-decoding envelope: `{"tool":…,"arguments":…}` is a call and `{"final":"…"}` is the answer. */
  envelope?: boolean
  /** Property names per tool, in order: positional arguments of `Name(a, b)` are matched to them. */
  params?: Record<string, string[]>
  /** Text of earlier tool results and user messages: a call whose raw text appears in them is a quotation, not the model's call. */
  tainted?: string
  /** Calls are read only when nothing but whitespace follows the last one (a model that is not known to write calls as text). */
  atEnd?: boolean
}

/** Longest stretch a bracket scan reads (a call is never this long), and how many openers a parse may try in all. */
const MAX_SCAN = 65_536
const MAX_ATTEMPTS = 300
let attempts = MAX_ATTEMPTS

const OPEN_MARKERS = ["<tool_call>", "<function=", "[TOOL_CALLS]", "<|python_tag|>", "<|tool_call_start|>"] as const
/** How many characters at the end of `text` could be the start of a call marker (0 for nearly all text: nothing is held back). */
export function markerTailLength(text: string): number {
  const max = Math.min(text.length, Math.max(...OPEN_MARKERS.map((marker) => marker.length)) - 1)
  for (let k = max; k >= 1; k--) {
    const tail = text.slice(text.length - k)
    if (OPEN_MARKERS.some((marker) => marker.startsWith(tail))) return k
  }
  return 0
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

/** The index just past the bracket that closes the one at `start` (`{` or `[`), skipping strings; -1 when it never closes. */
export function balancedEnd(text: string, start: number): number {
  const stack: string[] = []
  let quote: string | null = null
  const limit = Math.min(text.length, start + MAX_SCAN)
  for (let i = start; i < limit; i++) {
    const ch = text[i]!
    if (quote) {
      if (ch === "\\") i++
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'" && stack.length > 0 && isPythonish(text, i)) { quote = ch; continue }
    if (ch === "{" || ch === "[" || ch === "(") stack.push(ch === "{" ? "}" : ch === "[" ? "]" : ")")
    else if (ch === "}" || ch === "]" || ch === ")") {
      if (stack.length === 0) return -1
      // A stray closer that does not match is skipped, not the end of the call.
      if (stack[stack.length - 1] === ch) { stack.pop(); if (stack.length === 0) return i + 1 }
    }
  }
  return -1
}

/** A single quote opens a string only after `(`, `[`, `{`, `,`, `:` or `=` (not in `don't`). */
function isPythonish(text: string, index: number): boolean {
  let i = index - 1
  while (i >= 0 && /\s/.test(text[i]!)) i--
  return i < 0 || "([{,:=".includes(text[i]!)
}

/** `JSON.parse` that forgives what small models get wrong: trailing commas, single quotes, Python literals, comments, fences. */
export function parseLooseJson(raw: string): unknown {
  let text = raw.trim().replace(/^```[a-zA-Z_-]*\s*/, "").replace(/```\s*$/, "").trim()
  try { return JSON.parse(text) } catch { /* repaired below */ }
  // Walk the text: single-quoted strings become double-quoted, Python literals JSON ones, trailing commas and comments go.
  let out = ""
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (ch === '"' || ch === "'") {
      const quote = ch
      let body = ""
      i++
      for (; i < text.length && text[i] !== quote; i++) {
        if (text[i] === "\\" && i + 1 < text.length) {
          const next = text[i + 1]!
          body += next === "'" ? "'" : text[i]! + next
          i++
        } else if (text[i] === '"') body += '\\"'
        else if (text[i] === "\n") body += "\\n"
        else body += text[i]
      }
      out += `"${body}"`
      continue
    }
    if (ch === "/" && text[i + 1] === "/") { while (i < text.length && text[i] !== "\n") i++; continue }
    out += ch
  }
  out = out.replace(/,\s*([}\]])/g, "$1").replace(/\bTrue\b/g, "true").replace(/\bFalse\b/g, "false").replace(/\bNone\b/g, "null")
  // Bare keys: {name: "x"}
  out = out.replace(/([{,]\s*)([A-Za-z_][\w-]*)(\s*:)/g, '$1"$2"$3')
  try { return JSON.parse(out) } catch { return undefined }
}

/** The text with `<think>…</think>` blocks blanked (same length), so nothing in them is read as a call. */
function maskThink(text: string): string {
  return text.replace(/<think>[\s\S]*?(?:<\/think>|$)/g, (block) => " ".repeat(block.length))
}

/** One call from a decoded JSON value: `{name, arguments}`, `{function: {name, arguments}}`, `{tool, args}`, and arrays of those. */
function callsFromValue(value: unknown, names: string[], options: ParseOptions): TextToolCall[] {
  if (Array.isArray(value)) return value.flatMap((item) => callsFromValue(item, names, options))
  if (!isObject(value)) return []
  const fn = isObject(value.function) ? value.function : isObject(value.tool_call) ? value.tool_call : null
  if (fn) return callsFromValue(fn, names, options)
  const rawName = typeof value.name === "string" ? value.name : typeof value.tool === "string" ? value.tool : typeof value.tool_name === "string" ? value.tool_name : typeof value.function_name === "string" ? value.function_name : null
  if (!rawName) return []
  const name = resolveToolName(rawName, names)
  if (!name) return []
  let args: unknown = value.arguments ?? value.parameters ?? value.args ?? value.input ?? value.params
  if (typeof args === "string") args = parseLooseJson(args)
  if (args === undefined || args === null) args = {}
  if (!isObject(args)) return []
  return [{ name, input: args }]
}

/** `<function=Name><parameter=k>v</parameter>…</function>` (Qwen-coder), the body being everything after `<function=`. */
function parseFunctionTag(body: string, names: string[]): { call: TextToolCall; end: number } | null {
  const head = /^([^>\s]+)\s*>/.exec(body)
  if (!head) return null
  const name = resolveToolName(head[1]!.trim(), names)
  if (!name) return null
  const closing = body.indexOf("</function>")
  const inner = closing < 0 ? body.slice(head[0].length) : body.slice(head[0].length, closing)
  // A call that stops inside a parameter was cut off (the token limit): not a call to run.
  if (closing < 0 && !/<\/parameter>\s*$/.test(inner) && /<parameter=/.test(inner)) return null
  const input: Record<string, unknown> = {}
  const re = /<parameter=([^>\s]+)\s*>([\s\S]*?)(?:<\/parameter>|(?=<parameter=)|$)/g
  for (let m = re.exec(inner); m; m = re.exec(inner)) {
    const raw = m[2]!.replace(/^\n/, "").replace(/\n$/, "")
    const trimmed = raw.trim()
    let value: unknown = raw
    if (/^(?:-?\d+(?:\.\d+)?|true|false|null)$/.test(trimmed)) value = JSON.parse(trimmed)
    else if (/^[{[]/.test(trimmed)) { const parsed = parseLooseJson(trimmed); if (parsed !== undefined) value = parsed }
    input[m[1]!] = value
  }
  const end = closing < 0 ? body.length : closing + "</function>".length
  return { call: { name, input }, end }
}

/** A Python-style value: a string, a number, a boolean, None, a list or a dict. */
function pythonValue(raw: string): unknown {
  const text = raw.trim()
  const parsed = parseLooseJson(text)
  if (parsed !== undefined) return parsed
  return text.replace(/^["']|["']$/g, "")
}

/** `Name(k="v", n=1)` or `Name({json})` or `Name(positional)`: the call and where it ends; null when it is not one. */
function parseFunctionStyle(text: string, start: number, names: string[], options: ParseOptions): { call: TextToolCall; end: number } | null {
  const found = parseFunctionStyleRaw(text, start, names, options)
  if (!found) return null
  const known = options.params?.[found.call.name]
  // Only the tool's own parameters: `Name(...)` in prose with other keys is not a call.
  if (known && known.length && Object.keys(found.call.input).some((key) => !known.includes(key))) return null
  return found
}

function parseFunctionStyleRaw(text: string, start: number, names: string[], options: ParseOptions): { call: TextToolCall; end: number } | null {
  const head = /^([A-Za-z_][\w.:-]*)\s*\(/.exec(text.slice(start))
  if (!head) return null
  const name = resolveToolName(head[1]!, names)
  if (!name) return null
  const open = start + head[0].length - 1
  const end = balancedEnd(text, open)
  if (end < 0) return null
  const inside = text.slice(open + 1, end - 1).trim()
  if (inside === "") return { call: { name, input: {} }, end }
  if (inside.startsWith("{")) {
    const value = parseLooseJson(inside)
    return isObject(value) ? { call: { name, input: value }, end } : null
  }
  // Top-level comma split, respecting strings and brackets.
  const parts: string[] = []
  let depth = 0, quote: string | null = null, from = 0
  for (let i = 0; i < inside.length; i++) {
    const ch = inside[i]!
    if (quote) { if (ch === "\\") i++; else if (ch === quote) quote = null; continue }
    if (ch === '"' || ch === "'") quote = ch
    else if ("([{".includes(ch)) depth++
    else if (")]}".includes(ch)) depth--
    else if (ch === "," && depth === 0) { parts.push(inside.slice(from, i)); from = i + 1 }
  }
  parts.push(inside.slice(from))
  const input: Record<string, unknown> = {}
  const order = options.params?.[name] ?? []
  let position = 0
  for (const part of parts) {
    const keyed = /^\s*([A-Za-z_][\w-]*)\s*=\s*([\s\S]*)$/.exec(part)
    if (keyed) input[keyed[1]!] = pythonValue(keyed[2]!)
    else {
      const key = order[position++]
      if (!key) return null
      // Prose in brackets (`Read(the docs first)`) is not an argument: a positional value is a literal.
      if (!/^\s*(?:["'\[{]|-?\d|true\b|false\b|null\b|None\b|True\b|False\b)/.test(part)) return null
      input[key] = pythonValue(part)
    }
  }

  return { call: { name, input }, end }
}

/** The first JSON object or array that starts at or after `from` and parses; its range. */
function firstJsonValue(text: string, from: number): { value: unknown; start: number; end: number } | null {
  for (let i = from; i < text.length; i++) {
    const ch = text[i]!
    if (ch !== "{" && ch !== "[") continue
    if (attempts <= 0) return null
    const end = balancedEnd(text, i)
    if (end < 0) { attempts -= 1; continue }
    const value = parseLooseJson(text.slice(i, end))
    if (value !== undefined) return { value, start: i, end }
    attempts -= 1
  }
  return null
}

/** Read the tool calls out of an answer. See the file header for the formats. */
export function parseTextToolCalls(text: string, toolNames: string[], options: ParseOptions = {}): ParsedToolText {
  const calls: TextToolCall[] = []
  if (!text || toolNames.length === 0) return { calls, text: text ?? "" }
  attempts = MAX_ATTEMPTS
  const masked = maskThink(text)
  let cut: Array<[number, number]> = []
  /** Every block that holds calls: where it is, and whether it is a form that is a call by design inside a fence (loose). */
  let entries: Array<{ calls: TextToolCall[]; start: number; end: number; loose: boolean }> = []
  const take = (found: TextToolCall[], start: number, end: number, loose = false) => { if (found.length) { calls.push(...found); cut.push([start, end]); entries.push({ calls: found, start, end, loose }) } }

  // 1. Tag formats. The closing tag may be missing at the end of a cut-off answer.
  for (const tag of ["<tool_call>", "<|tool_call_start|>"]) {
    const closeTag = tag === "<tool_call>" ? "</tool_call>" : "<|tool_call_end|>"
    let from = 0
    for (;;) {
      const open = masked.indexOf(tag, from)
      if (open < 0) break
      const bodyStart = open + tag.length
      const close = masked.indexOf(closeTag, bodyStart)
      const bodyEnd = close < 0 ? masked.length : close
      const body = text.slice(bodyStart, bodyEnd)
      const blockEnd = close < 0 ? text.length : close + closeTag.length
      let found: TextToolCall[] = []
      const fnTag = body.indexOf("<function=")
      if (fnTag >= 0) {
        let rest = body.slice(fnTag + "<function=".length)
        for (;;) {
          const parsed = parseFunctionTag(rest, toolNames)
          if (!parsed) break
          found.push(parsed.call)
          const next = rest.indexOf("<function=", parsed.end)
          if (next < 0) break
          rest = rest.slice(next + "<function=".length)
        }
      } else {
        const json = firstJsonValue(body, 0)
        if (json) found = callsFromValue(json.value, toolNames, options)
        // LFM: a Python list of calls, `[Name(k="v"), Other(x=1)]`.
        if (!found.length) {
          const inside = body.trim().replace(/^\[/, "").replace(/\]$/, "")
          let at = 0
          while (at < inside.length) {
            const parsed = parseFunctionStyle(inside, at, toolNames, options)
            if (!parsed) { at += 1; continue }
            found.push(parsed.call)
            at = parsed.end
          }
        }
        // Name followed by a JSON object: `<tool_call>Read {"file_path": "a"}`.
        if (!found.length) {
          const named = /^\s*([A-Za-z_][\w.:-]*)\s*[\n:]?\s*([{][\s\S]*)$/.exec(body)
          const name = named ? resolveToolName(named[1]!, toolNames) : null
          const json2 = named ? firstJsonValue(named[2]!, 0) : null
          if (name && json2 && isObject(json2.value)) found = [{ name, input: json2.value }]
        }
      }
      take(found, open, blockEnd)
      from = Math.max(blockEnd, bodyStart)
    }
  }
  // 2. A bare `<function=Name>…` outside a tool_call tag.
  {
    let from = 0
    for (;;) {
      const open = masked.indexOf("<function=", from)
      if (open < 0) break
      if (cut.some(([a, b]) => open >= a && open < b)) { from = open + 1; continue }
      const parsed = parseFunctionTag(text.slice(open + "<function=".length), toolNames)
      if (!parsed) { from = open + 1; continue }
      const end = open + "<function=".length + parsed.end
      take([parsed.call], open, end)
      from = end
    }
  }
  // 3. `[TOOL_CALLS]` (Mistral) and `<|python_tag|>` (Llama).
  for (const marker of ["[TOOL_CALLS]", "<|python_tag|>"]) {
    let from = 0
    for (;;) {
      const open = masked.indexOf(marker, from)
      if (open < 0) break
      const json = firstJsonValue(text, open + marker.length)
      from = open + marker.length
      const after = open + marker.length
      const skip = text.slice(after).length - text.slice(after).replace(/^\s+/, "").length
      // A Llama python_tag call may be `read_file(path="a")` instead of JSON, and it comes before any later JSON.
      const fn = parseFunctionStyle(text, after + skip, toolNames, options)
      if (fn && (!json || json.start >= fn.end || json.start > after + skip + 1)) {
        take([fn.call], open, fn.end)
        from = fn.end
        continue
      }
      if (!json) continue
      const found = callsFromValue(json.value, toolNames, options)
      take(found, open, json.end)
      from = json.end
    }
  }
  // 4. Loose forms: only for a model that writes calls as text.
  if (options.loose || options.envelope) {
    // Code fences holding a call.
    const fence = /```([A-Za-z_-]*)\s*\n?([\s\S]*?)(?:```|$)/g
    for (let m = fence.exec(masked); m; m = fence.exec(masked)) {
      if (cut.some(([a, b]) => m!.index >= a && m!.index < b)) continue
      const body = text.slice(m.index + 3 + m[1]!.length, m.index + m[0].length - (m[0].endsWith("```") ? 3 : 0))
      const json = firstJsonValue(body, 0)
      let found = json ? callsFromValue(json.value, toolNames, options) : []
      if (!found.length) { const fn = parseFunctionStyle(body.trim(), 0, toolNames, options); if (fn) found = [fn.call] }
      take(found, m.index, m.index + m[0].length, true)
    }
    // The whole answer is one call object (or the constrained envelope).
    if (!calls.length) {
      const trimmed = text.trim()
      if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
        const json = firstJsonValue(trimmed, 0)
        if (json && json.start === 0) {
          if (options.envelope && isObject(json.value) && typeof json.value.final === "string" && json.value.tool === undefined && json.value.name === undefined) return { calls, text: json.value.final }
          const found = callsFromValue(json.value, toolNames, options)
          const offset = text.indexOf(trimmed)
          take(found, offset, offset + json.end, true)
        }
      }
    }
    // `Name(...)` at the start of a line.
    if (!calls.length) {
      const line = /(^|\n)[ \t]*(?=[A-Za-z_][\w.:-]*\s*\()/g
      for (let m = line.exec(masked); m; m = line.exec(masked)) {
        // The pattern can match nothing at all (a line that starts right at the cursor): step on, or the scan never ends.
        if (m[0] === "") line.lastIndex = m.index + 1
        const start = m.index + m[0].length
        if (cut.some(([a, b]) => start >= a && start < b)) continue
        const fn = parseFunctionStyle(text, start, toolNames, options)
        if (fn) { take([fn.call], start, fn.end, true); line.lastIndex = fn.end }
      }
    }
  }
  if (!calls.length) return { calls, text }
  // A call that is quoted is not the model's: inside a closed code fence or right after a quote mark (unless the form is a call by design),
  // copied from a tool result or a user message, or (a model not known to write calls as text) followed by more writing.
  {
    const fences: Array<[number, number]> = []
    const fenceRe = /```[\s\S]*?```/g
    for (let m = fenceRe.exec(masked); m; m = fenceRe.exec(masked)) fences.push([m.index, m.index + m[0].length])
    const squash = (value: string) => value.replace(/\s+/g, " ").trim()
    const corpus = options.tainted ? squash(options.tainted) : ""
    const kept = entries.filter((entry) => {
      if (!entry.loose) {
        if (fences.some(([a, b]) => entry.start > a && entry.start < b)) return false
        if (entry.start > 0 && /["'`\u201c\u2018]/.test(text[entry.start - 1]!)) return false
      }
      if (corpus) {
        const raw = squash(text.slice(entry.start, entry.end))
        if (raw.length >= 12 && corpus.includes(raw)) return false
        if (entry.calls.some((call) => { const json = JSON.stringify(call.input); return json.length >= 24 && corpus.includes(json) })) return false
      }
      return true
    })
    if (options.atEnd && kept.length) {
      const last = Math.max(...kept.map((entry) => entry.end))
      if (text.slice(last).replace(/<\/tool_call>|<\|tool_call_end\|>|<\|im_end\|>/g, "").trim() !== "") kept.length = 0
    }
    entries = kept
    calls.length = 0
    for (const entry of kept) calls.push(...entry.calls)
    cut = kept.map((entry): [number, number] => [entry.start, entry.end])
    if (!calls.length) return { calls, text }
  }
  // The text with the call blocks removed.
  cut.sort((a, b) => a[0] - b[0])
  let out = ""
  let at = 0
  for (const [from, to] of cut) {
    if (from < at) continue
    out += text.slice(at, from)
    at = to
  }
  out += text.slice(at)
  // The close tags and markers a call leaves behind.
  out = out.replace(/<\/tool_call>|<\|tool_call_end\|>/g, "")
  return { calls, text: out.replace(/\n{3,}/g, "\n\n").trim() }
}

/** The earliest index in `text` where an unambiguous call marker starts, or -1. */
export function markerIndex(text: string): number {
  let best = -1
  for (const marker of OPEN_MARKERS) {
    const at = text.indexOf(marker)
    if (at >= 0 && (best < 0 || at < best)) best = at
  }
  return best
}

export interface TextToolCallsOptions {
  /**
   * `text`: this model writes its calls as text (or is asked to by the prompt): everything it writes in a step is held
   * until the step ends, then read for calls (the answer streams only when there is none).
   * `marker`: an ordinary model that may slip: text streams live up to the first unambiguous call marker; from there on it is held.
   */
  mode: "text" | "marker"
  /** The constrained envelope (`{"tool":…}` / `{"final":…}`): the whole answer is that JSON. */
  envelope?: boolean
}

let callCounter = 0

/** Chunks of one parsed call, as a model that used `tool_calls` would have produced them. */
function callChunks(call: TextToolCall): LanguageModelV3StreamPart[] {
  const id = `txtcall_${Date.now().toString(36)}${(callCounter++).toString(36)}`
  const input = JSON.stringify(call.input)
  return [
    { type: "tool-input-start", id, toolName: call.name },
    { type: "tool-input-delta", id, delta: input },
    { type: "tool-input-end", id },
    { type: "tool-call", toolCallId: id, toolName: call.name, input },
  ]
}

/** Property names of each tool of a request, in order, for positional arguments. */
function paramsOf(tools: Array<{ name?: string; inputSchema?: any }>): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  for (const tool of tools) if (tool.name) out[tool.name] = Object.keys(tool.inputSchema?.properties ?? {})
  return out
}

/** What the model was told in earlier tool results and user messages: a call that appears there is a quotation. */
export function taintedTextOf(prompt: unknown): string {
  const out: string[] = []
  const partText = (part: any): string => {
    if (!part) return ""
    if (typeof part === "string") return part
    if (part.type === "text") return String(part.text ?? "")
    if (part.type === "tool-result") { const value = part.output?.value ?? part.output; return typeof value === "string" ? value : (() => { try { return JSON.stringify(value) } catch { return "" } })() }
    return ""
  }
  for (const message of Array.isArray(prompt) ? prompt as any[] : []) {
    if (message?.role !== "user" && message?.role !== "tool") continue
    if (typeof message.content === "string") out.push(message.content)
    else if (Array.isArray(message.content)) for (const part of message.content) out.push(partText(part))
  }
  return out.join("\n")
}

/**
 * The model middleware: calls written as text become tool-call chunks. Tool names come from the request's `tools`, or from
 * `names(params)` when the tools are described in the prompt and not sent (see prompted-tools.ts). Calls that are
 * quotations (copied from a tool result or a user message, inside a code fence), calls cut off by the token limit, and
 * (marker mode) calls with writing after them are not run.
 */
export function withTextToolCalls(options: TextToolCallsOptions & { names?: (params: any) => string[] }): LanguageModelV3Middleware {
  return {
    specificationVersion: "v3",
    wrapStream: async ({ doStream, params }) => {
      const result = await doStream()
      const offered = (params.tools ?? []).filter((tool: any) => tool.type === "function") as Array<{ name: string; inputSchema?: any }>
      const names = options.names?.(params) ?? offered.map((tool) => tool.name)
      if (!names.length) return result
      const parseOptions: ParseOptions = { loose: options.mode === "text", envelope: options.envelope, params: paramsOf(offered), tainted: taintedTextOf(params.prompt), atEnd: options.mode === "marker" }
      const live = options.mode === "marker"
      let curId = "txt-0"
      const openIds = new Set<string>()
      let held = ""
      let tail = ""
      let holding = !live
      let nativeCall = false
      let pendingFinish: LanguageModelV3StreamPart | null = null
      type Controller = TransformStreamDefaultController<LanguageModelV3StreamPart>
      const emit = (controller: Controller, delta: string, id = curId) => {
        if (!delta) return
        if (!openIds.has(id)) { openIds.add(id); controller.enqueue({ type: "text-start", id }) }
        controller.enqueue({ type: "text-delta", id, delta })
      }
      const end = (controller: Controller, id = curId) => { if (openIds.delete(id)) controller.enqueue({ type: "text-end", id }) }
      const settle = (controller: Controller) => {
        const all = held + tail
        held = ""; tail = ""
        if (!all && !pendingFinish) { for (const id of [...openIds]) end(controller, id); return }
        const finish = pendingFinish as Extract<LanguageModelV3StreamPart, { type: "finish" }> | null
        // A call cut off by the token limit is not run: the text stays as it was written.
        const truncated = finish?.finishReason?.unified === "length"
        // The constrained envelope cut off by the limit is half a JSON text: an error, not an answer.
        if (truncated && options.envelope && !nativeCall && all.trim().startsWith("{")) {
          // i18n-ignore: provider-style error text
          controller.enqueue({ type: "error", error: new Error("The model's step was cut off by the length limit before the tool call was complete.") })
          if (finish) { controller.enqueue(finish); pendingFinish = null }
          return
        }
        const parsed = nativeCall || truncated ? { calls: [], text: all } : parseTextToolCalls(all, names, parseOptions)
        if (parsed.text) emit(controller, parsed.text)
        for (const id of [...openIds]) end(controller, id)
        for (const call of parsed.calls) for (const chunk of callChunks(call)) controller.enqueue(chunk)
        if (finish) {
          controller.enqueue(parsed.calls.length ? { ...finish, finishReason: { ...finish.finishReason, unified: "tool-calls" } } : finish)
          pendingFinish = null
        }
      }
      const stream = result.stream.pipeThrough(new TransformStream<LanguageModelV3StreamPart, LanguageModelV3StreamPart>({
        transform(chunk, controller) {
          if (chunk.type === "tool-call" || chunk.type === "tool-input-start") { nativeCall = true; controller.enqueue(chunk); return }
          if (chunk.type === "text-start") { curId = chunk.id; return }
          if (chunk.type === "text-delta") {
            curId = chunk.id
            if (nativeCall) { emit(controller, chunk.delta, chunk.id); return }
            if (holding) { held += chunk.delta; return }
            // marker mode: stream up to the first marker, withhold a tail that may be the start of one.
            const pending = tail + chunk.delta
            const at = markerIndex(pending)
            if (at >= 0) { emit(controller, pending.slice(0, at), chunk.id); held = pending.slice(at); tail = ""; holding = true; return }
            const keep = markerTailLength(pending)
            emit(controller, pending.slice(0, pending.length - keep), chunk.id)
            tail = pending.slice(pending.length - keep)
            return
          }
          if (chunk.type === "text-end") {
            // A part with a possible call in it is closed when the step is settled; any other part ends where the model ended it.
            if (!live || holding) return
            emit(controller, tail, chunk.id); tail = ""
            end(controller, chunk.id)
            return
          }
          if (chunk.type === "finish") { pendingFinish = chunk; settle(controller); holding = !live; return }
          if (chunk.type === "error") { for (const id of [...openIds]) end(controller, id); controller.enqueue(chunk); return }
          controller.enqueue(chunk)
        },
        flush(controller) { settle(controller) },
      }))
      return { ...result, stream }
    },
  }
}
