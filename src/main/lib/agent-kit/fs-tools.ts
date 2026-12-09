/**
 * The file tools an API agent gets with the kit, shaped like Claude Code's so the chat draws the same rows:
 * Grep (pattern, path, glob, output_mode, -i/-n/-A/-B/-C, head_limit, type, multiline), MultiEdit (atomic) and
 * TodoWrite, and the stricter Write / Edit (read the file first, refuse a file that changed since, tolerant
 * matching of old_string, a patch in the result). Plain functions of their dependencies: workspace-tools.ts
 * hands in its path fence so a link cannot lead out of the folder from any of them.
 */
import { readdir, readFile, stat, writeFile, mkdir } from "node:fs/promises"
import path from "node:path"
import vm from "node:vm"
import { tool } from "ai"
import { z } from "zod"
import { isEnvFileName } from "../secrets/guard"
import { applyEdit, structuredPatch } from "./edit-match"
import { ancestorLayers, isIgnored, loadIgnoreLayer, type IgnoreLayer } from "./gitignore"

export interface KitFsDeps {
  cwd: string
  resolveInside: (root: string, input: string) => string
  globToRegExp: (pattern: string) => RegExp
  /** File -> the modification time it had when the agent last read or wrote it. */
  reads: Map<string, number>
  skippedDirs: ReadonlySet<string>
  maxWriteChars: number
  /**
   * Grep reads files nobody named, so every candidate passes this first (the secrets guard's read rule: .env files,
   * the vault's key files, private-project folders, Gora's own data). Called once per search; the function it returns
   * says whether a file may be read. Without it only the built-in .env rule applies.
   */
  readFilter?: () => (file: string) => boolean
}

const GREP_FILE_LIMIT = 20_000
const GREP_FILE_BYTES = 2_000_000
const GREP_DEFAULT_LIMIT = 250
const GREP_HITS_PER_FILE = 2_000
/** One file's scan may not take longer than this: a pattern that backtracks without end is stopped, not waited for. */
const GREP_SCAN_MS = 2_000
/** The whole search may not take longer than this (checked between files). */
const GREP_TOTAL_MS = 20_000
const TYPE_EXTENSIONS: Record<string, string[]> = {
  js: [".js", ".jsx", ".mjs", ".cjs"], ts: [".ts", ".tsx", ".mts", ".cts"], py: [".py"], go: [".go"], rust: [".rs"], java: [".java"],
  c: [".c", ".h"], cpp: [".cpp", ".cc", ".cxx", ".hpp", ".h"], cs: [".cs"], php: [".php"], rb: [".rb"], ruby: [".rb"], swift: [".swift"], kotlin: [".kt", ".kts"],
  md: [".md", ".markdown"], json: [".json"], yaml: [".yml", ".yaml"], html: [".html", ".htm"], css: [".css", ".scss", ".less"], sh: [".sh", ".bash"], sql: [".sql"], toml: [".toml"], vue: [".vue"], svelte: [".svelte"],
}

/** Line numbers (0-based) that match, found inside a vm with a timeout so one bad pattern cannot freeze the server. */
const SCAN_CONTEXT = vm.createContext(Object.create(null))
const SCAN_SCRIPT = new vm.Script(`(function () {
  var re = new RegExp(__src, __flags)
  var out = []
  if (!__multi) {
    var lines = __text.split("\\n")
    for (var i = 0; i < lines.length; i++) { if (re.test(lines[i])) { out.push(i); if (out.length >= __cap) break } }
    return out
  }
  var starts = [0]
  for (var p = __text.indexOf("\\n"); p >= 0; p = __text.indexOf("\\n", p + 1)) starts.push(p + 1)
  var g = new RegExp(__src, __flags + "g")
  var m
  var last = -1
  while ((m = g.exec(__text)) !== null) {
    var lo = 0, hi = starts.length - 1
    while (lo < hi) { var mid = (lo + hi + 1) >> 1; if (starts[mid] <= m.index) lo = mid; else hi = mid - 1 }
    if (lo !== last) { out.push(lo); last = lo }
    if (out.length >= __cap) break
    if (m[0].length === 0) g.lastIndex++
  }
  return out
})()`)

function scanFile(text: string, source: string, flags: string, multiline: boolean): number[] {
  const context = SCAN_CONTEXT as Record<string, unknown>
  context.__text = text; context.__src = source; context.__flags = flags; context.__multi = multiline; context.__cap = GREP_HITS_PER_FILE
  try {
    return Array.from(SCAN_SCRIPT.runInContext(SCAN_CONTEXT, { timeout: GREP_SCAN_MS }) as number[])
  } catch (error) {
    if (/timed out/i.test(String((error as { message?: unknown })?.message ?? ""))) throw new Error("The pattern takes too long to match (it backtracks): simplify the regular expression, or narrow the search with path, glob or type.")
    throw error
  } finally { context.__text = "" }
}

const rel = (root: string, file: string) => path.relative(root, file).split(path.sep).join("/")

export function createKitFileTools(deps: KitFsDeps): Record<string, any> {
  const { cwd, resolveInside, reads } = deps
  const root = path.resolve(cwd)

  const requireFresh = (file: string, display: string, info: { mtimeMs: number }, verb: string) => {
    const seen = reads.get(file)
    if (seen === undefined) throw new Error(`${display} exists and you have not read it in this chat: Read it first, then ${verb} it.`)
    if (seen !== info.mtimeMs) throw new Error(`${display} changed after you read it (a command, the owner or another agent wrote to it). Read it again, then ${verb} it.`)
  }
  const remember = async (file: string) => { const info = await stat(file).catch(() => null); if (info) reads.set(file, info.mtimeMs) }

  const Write = tool({
    description: "Create or overwrite a file in the working folder (missing folders are created). Read an existing file first and prefer Edit for a change. Returns the patch of what changed.",
    inputSchema: z.object({ file_path: z.string().min(1), content: z.string() }),
    execute: async ({ file_path, content }) => {
      if (content.length > deps.maxWriteChars) throw new Error("Content is too large for one Write: write it in parts or build it with Bash")
      const file = resolveInside(cwd, file_path)
      const existing = await stat(file).catch(() => null)
      if (existing?.isDirectory()) throw new Error(`${file_path} is a folder`)
      if (existing) requireFresh(file, file_path, existing, "overwrite")
      const before = existing ? await readFile(file, "utf8").catch(() => "") : ""
      await mkdir(path.dirname(file), { recursive: true })
      await writeFile(file, content, "utf8")
      await remember(file)
      return { ok: true, type: existing ? "update" : "create", filePath: file_path, path: rel(root, file) || file_path, bytes: Buffer.byteLength(content), structuredPatch: structuredPatch(before, content) }
    },
  })

  const editInput = z.object({ old_string: z.string().min(1), new_string: z.string(), replace_all: z.boolean().optional() })
  const loadForEdit = async (file_path: string) => {
    const file = resolveInside(cwd, file_path)
    const info = await stat(file).catch(() => null)
    if (!info) throw new Error(`File not found: ${file_path}`)
    if (info.isDirectory()) throw new Error(`${file_path} is a folder`)
    requireFresh(file, file_path, info, "edit")
    return { file, original: await readFile(file, "utf8") }
  }

  const Edit = tool({
    description: "Replace text in a file in the working folder. old_string must occur exactly once unless replace_all is true; copy it from the Read output (small differences in whitespace are tolerated). Read the file first. Returns the patch.",
    inputSchema: editInput.extend({ file_path: z.string().min(1) }),
    execute: async ({ file_path, old_string, new_string, replace_all }) => {
      const { file, original } = await loadForEdit(file_path)
      const applied = applyEdit(original, { old_string, new_string, replace_all })
      await writeFile(file, applied.content, "utf8")
      await remember(file)
      return {
        ok: true, path: file_path, filePath: file_path, replacements: applied.replacements,
        ...(applied.strategy !== "exact" ? { matched: applied.strategy, matchedText: applied.matchedText } : {}),
        structuredPatch: structuredPatch(original, applied.content),
      }
    },
  })

  const MultiEdit = tool({
    description: "Make several edits to one file in a single call, in order; each edit sees the result of the one before. All or nothing: if one edit cannot be applied the file is left unchanged. Read the file first.",
    inputSchema: z.object({ file_path: z.string().min(1), edits: z.array(editInput).min(1).max(50) }),
    execute: async ({ file_path, edits }) => {
      const { file, original } = await loadForEdit(file_path)
      let content = original
      let replacements = 0
      for (const [index, edit] of edits.entries()) {
        try {
          const applied = applyEdit(content, edit)
          content = applied.content
          replacements += applied.replacements
        } catch (error) {
          throw new Error(`Edit ${index + 1} of ${edits.length} failed: ${error instanceof Error ? error.message : String(error)}\nNo change was made to the file.`)
        }
      }
      await writeFile(file, content, "utf8")
      await remember(file)
      return { ok: true, path: file_path, filePath: file_path, edits: edits.length, replacements, structuredPatch: structuredPatch(original, content) }
    },
  })

  const TodoWrite = tool({
    description: "Keep the task list of this work. Send the whole list each time: content (imperative), status (pending, in_progress, completed) and activeForm (present tense). One task in_progress at a time; mark each completed as soon as it is done.",
    inputSchema: z.object({
      todos: z.array(z.object({
        content: z.string().min(1),
        status: z.enum(["pending", "in_progress", "completed"]),
        activeForm: z.string().optional(),
      })).max(100),
    }),
    execute: async ({ todos }) => `Todos have been modified successfully (${todos.filter((t) => t.status === "completed").length} of ${todos.length} done). Keep using the list to track your progress and go on with the current task.`,
  })

  const tools: Record<string, any> = { MultiEdit, TodoWrite, Grep: createGrep(deps) }
  tools.Write = Write
  tools.Edit = Edit
  return tools
}

function createGrep(deps: KitFsDeps) {
  const { cwd, resolveInside } = deps
  const root = path.resolve(cwd)
  return tool({
    description: "Search file contents with a regular expression (JavaScript syntax) under the working folder or a folder or file inside it. output_mode: files_with_matches (default: the paths), content (matching lines, with -n line numbers and -A/-B/-C context) or count. Filter with glob (`*.ts`, `src/**/*.tsx`) or type (js, ts, py, go, rust, java, md, json …). head_limit caps the lines or files returned. .git, node_modules and what .gitignore leaves out (build output, dependencies, logs) are skipped; name a path inside one to search it anyway.",
    inputSchema: z.object({
      pattern: z.string().min(1).describe("Regular expression."),
      path: z.string().optional().describe("File or folder to search; default: the working folder."),
      glob: z.string().optional(),
      output_mode: z.enum(["content", "files_with_matches", "count"]).optional(),
      "-i": z.boolean().optional().describe("Ignore case."),
      "-n": z.boolean().optional().describe("Show line numbers (content mode; default true)."),
      "-A": z.number().int().min(0).max(50).optional(),
      "-B": z.number().int().min(0).max(50).optional(),
      "-C": z.number().int().min(0).max(50).optional(),
      type: z.string().optional(),
      head_limit: z.number().int().min(1).max(5000).optional(),
      multiline: z.boolean().optional().describe("Let the pattern span lines (. matches a newline)."),
    }),
    execute: async (input, callOptions) => {
      const abortSignal = (callOptions as { abortSignal?: AbortSignal } | undefined)?.abortSignal
      const startedAt = Date.now()
      const mayRead = deps.readFilter?.() ?? (() => true)
      const mode = input.output_mode ?? "files_with_matches"
      let regex: RegExp
      try { regex = new RegExp(input.pattern, `${input["-i"] ? "i" : ""}${input.multiline ? "ms" : "m"}`) } catch (error) {
        throw new Error(`Invalid regular expression: ${error instanceof Error ? error.message : String(error)}`)
      }
      const target = resolveInside(cwd, input.path || ".")
      const targetInfo = await stat(target).catch(() => null)
      if (!targetInfo) throw new Error(`Path not found: ${input.path}`)
      const globRe = input.glob ? deps.globToRegExp(input.glob.replace(/^\.\//, "")) : null
      const globBase = input.glob ? !input.glob.includes("/") : false
      const exts = input.type ? TYPE_EXTENSIONS[input.type.toLowerCase()] : undefined
      if (input.type && !exts) throw new Error(`Unknown type "${input.type}": use glob instead`)
      const limit = input.head_limit ?? GREP_DEFAULT_LIMIT
      const before = input["-B"] ?? input["-C"] ?? 0
      const after = input["-A"] ?? input["-C"] ?? 0
      const showNumbers = input["-n"] ?? true

      const files: string[] = []
      let visited = 0
      let capped = false
      // What .gitignore leaves out is not searched (build output, dependencies); a path named explicitly is searched whatever it is.
      const baseLayers = targetInfo.isDirectory() ? await ancestorLayers(root, target) : []
      const walk = async (dir: string, layers: IgnoreLayer[]): Promise<void> => {
        if (capped) return
        let entries
        try { entries = await readdir(dir, { withFileTypes: true }) } catch { return }
        entries.sort((a, b) => a.name.localeCompare(b.name))
        // The folder's own .gitignore applies to it and below (the root and the start folder were loaded by ancestorLayers).
        const own = dir === target || dir === root ? null : await loadIgnoreLayer(dir)
        const here = own ? [...layers, own] : layers
        for (const entry of entries) {
          if (capped) return
          const absolute = path.join(dir, entry.name)
          if (entry.isDirectory()) { if (!deps.skippedDirs.has(entry.name) && !isIgnored(here, absolute, true)) await walk(absolute, here); continue }
          if (!entry.isFile()) continue
          if (isIgnored(here, absolute, false)) continue
          // A file the owner keeps secrets in is not searched, whatever the pattern.
          if (isEnvFileName(entry.name) || !mayRead(absolute)) continue
          if (++visited > GREP_FILE_LIMIT) { capped = true; return }
          files.push(absolute)
        }
      }
      if (targetInfo.isDirectory()) await walk(target, baseLayers)
      else if (!isEnvFileName(path.basename(target)) && mayRead(target)) files.push(target)

      const matchedFiles: string[] = []
      const counts: Array<[string, number]> = []
      const out: string[] = []
      let totalMatches = 0
      let truncated = capped
      for (const file of files) {
        if (abortSignal?.aborted) throw new Error("Search stopped")
        if (Date.now() - startedAt > GREP_TOTAL_MS) { truncated = true; break }
        const display = rel(root, file)
        if (exts && !exts.includes(path.extname(file).toLowerCase())) continue
        if (globRe && !globRe.test(globBase ? path.basename(file) : display)) continue
        const info = await stat(file).catch(() => null)
        if (!info || info.size > GREP_FILE_BYTES) continue
        const buffer = await readFile(file).catch(() => null)
        if (!buffer || buffer.subarray(0, 4096).includes(0)) continue
        const text = buffer.toString("utf8")
        const lines = text.split("\n")
        const hits = scanFile(text, regex.source, regex.flags, Boolean(input.multiline))
        if (hits.length === 0) continue
        totalMatches += hits.length
        matchedFiles.push(display)
        counts.push([display, hits.length])
        if (mode === "content") {
          const shown = new Set<number>()
          for (const hit of hits) for (let i = Math.max(0, hit - before); i <= Math.min(lines.length - 1, hit + after); i++) shown.add(i)
          const hitSet = new Set(hits)
          let last = -2
          for (const i of [...shown].sort((a, b) => a - b)) {
            if (last >= 0 && i > last + 1 && (before || after)) out.push("--")
            const sep = hitSet.has(i) ? ":" : "-"
            const line = lines[i]!.length > 500 ? `${lines[i]!.slice(0, 500)}…` : lines[i]!
            out.push(`${display}${sep}${showNumbers ? `${i + 1}${sep}` : ""}${line}`)
            last = i
          }
          if (out.length >= limit) { truncated = true; break }
        } else if ((mode === "files_with_matches" ? matchedFiles.length : counts.length) >= limit) { truncated = true; break }
      }
      if (mode === "content") {
        const content = out.slice(0, limit).join("\n")
        return { mode, numFiles: matchedFiles.length, filenames: matchedFiles, numLines: Math.min(out.length, limit), totalMatches, content: content || "No matches found", ...(truncated ? { truncated: true } : {}) }
      }
      if (mode === "count") return { mode, numFiles: counts.length, filenames: matchedFiles, totalMatches, content: counts.map(([f, n]) => `${f}:${n}`).join("\n") || "No matches found", ...(truncated ? { truncated: true } : {}) }
      return { mode, numFiles: matchedFiles.length, filenames: matchedFiles.slice(0, limit), ...(truncated ? { truncated: true } : {}) }
    },
  })
}
