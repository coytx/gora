/**
 * A small .gitignore matcher for Grep (and anything else that walks a project): the files git itself leaves out
 * (build output, dependencies, logs) are not searched, so a search does not drown in `dist/` and `.next/`.
 * Supports what real .gitignore files use: comments, negation (`!`), a trailing `/` for folders only, anchoring by a
 * leading or inner `/`, `*`, `?`, `[a-z]`, `**`, one file per folder (the nearest one wins) and `.git/info/exclude`.
 */
import { readFile } from "node:fs/promises"
import path from "node:path"

/** A cloned repository's .gitignore is untrusted text: bounded so no pattern in it can make a search slow. */
const MAX_RULES = 2_000
const MAX_PATTERN_CHARS = 200
const MAX_WILDCARDS = 4

export interface IgnoreRule { negate: boolean; dirOnly: boolean; regex: RegExp }

function escapeRegex(char: string): string {
  return /[.+^${}()|\\]/.test(char) ? `\\${char}` : char
}

function translate(pattern: string): string {
  let out = ""
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        i++
        if (pattern[i + 1] === "/") { i++; out += "(?:.*/)?" } else out += ".*"
      } else out += "[^/]*"
    } else if (c === "?") out += "[^/]"
    else if (c === "[") {
      const end = pattern.indexOf("]", i + 2)
      if (end < 0) out += "\\["
      else { out += `[${pattern.slice(i + 1, end).replace(/^!/, "^").replace(/\\/g, "\\\\")}]`; i = end }
    } else if (c === "\\" && i + 1 < pattern.length) { out += escapeRegex(pattern[++i]!) }
    else out += escapeRegex(c)
  }
  return out
}

/** The rules of one ignore file's text. */
export function parseIgnore(text: string): IgnoreRule[] {
  const rules: IgnoreRule[] = []
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.replace(/(?<!\\)\s+$/, "")
    if (rules.length >= MAX_RULES) break
    if (!line || line.startsWith("#") || line.length > MAX_PATTERN_CHARS) continue
    // Runs of `*` are one wildcard; a pattern with many wildcards is skipped (the files stay searched).
    line = line.replace(/\*{3,}/g, "**")
    if ((line.match(/\*+/g) ?? []).length > MAX_WILDCARDS) continue
    const negate = line.startsWith("!")
    if (negate) line = line.slice(1)
    if (line.startsWith("\\#") || line.startsWith("\\!")) line = line.slice(1)
    const dirOnly = line.endsWith("/")
    if (dirOnly) line = line.slice(0, -1)
    if (!line) continue
    const anchored = line.includes("/")
    const body = translate(line.replace(/^\//, ""))
    rules.push({ negate, dirOnly, regex: new RegExp(anchored ? `^${body}$` : `(?:^|/)${body}$`) })
  }
  return rules
}

/** One folder's rules with the folder they apply under (absolute). */
export interface IgnoreLayer { base: string; rules: IgnoreRule[] }

export async function loadIgnoreLayer(dir: string, file = ".gitignore"): Promise<IgnoreLayer | null> {
  const text = await readFile(path.join(dir, file), "utf8").catch(() => null)
  if (text === null) return null
  const rules = parseIgnore(text)
  return rules.length ? { base: dir, rules } : null
}

/** Whether git would leave `absolute` out, given the layers of its ancestors (outermost first). */
export function isIgnored(layers: readonly IgnoreLayer[], absolute: string, isDir: boolean): boolean {
  let ignored = false
  for (const layer of layers) {
    const relative = path.relative(layer.base, absolute).split(path.sep).join("/")
    if (!relative || relative.startsWith("..")) continue
    for (const rule of layer.rules) {
      if (rule.dirOnly && !isDir) continue
      if (rule.regex.test(relative)) ignored = !rule.negate
    }
  }
  return ignored
}

/** The layers that apply at the top of a walk that starts at `start` inside `root`: the root's, `.git/info/exclude` and every folder down to `start`. */
export async function ancestorLayers(root: string, start: string): Promise<IgnoreLayer[]> {
  const layers: IgnoreLayer[] = []
  const exclude = await loadIgnoreLayer(path.join(root, ".git", "info"), "exclude")
  if (exclude) layers.push({ base: root, rules: exclude.rules })
  const chain: string[] = [root]
  const relative = path.relative(root, start)
  if (relative && !relative.startsWith("..")) {
    let current = root
    for (const part of relative.split(path.sep)) { current = path.join(current, part); chain.push(current) }
  }
  for (const dir of chain) {
    const layer = await loadIgnoreLayer(dir)
    if (layer) layers.push(layer)
  }
  return layers
}
