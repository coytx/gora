/**
 * The global search («Поиск по Gora»): the ranking and grouping, pure. The component feeds it what the app already
 * loads (sections, work projects, chats, people, pages, settings) and gets groups of results back.
 * Matching ignores case and treats «ё» as «е». A title that starts with the query ranks above one with a word that
 * starts with it, which ranks above a plain substring.
 */

export const GROUP_LIMIT = 6
export const RECENT_LIMIT = 5

export type SearchGroupId = "sections" | "projects" | "chats" | "people" | "pages" | "settings" | "commands" | "recentProjects" | "recentChats"

export interface ProjectIconData { id: string; iconAssetId?: string | null; iconPath?: string | null; updatedAt?: string | Date | null }

export interface SearchSources {
  /** The rail's sections and «Доска задач», «Все проекты», «Настройки»: `id` is the rail id or "board" | "projects" | "settings". */
  sections: { id: string; title: string }[]
  projects: { id: string; name: string; project: ProjectIconData; activity: number; /** Put away under «Архив»: found by name, after the live ones, marked with `archivedLabel`. */ archived?: boolean }[]
  /** The muted mark on the right of an archived project («в архиве»). */
  archivedLabel?: string
  /** Chats of the projects, the main chat left out. */
  chats: { id: string; name: string; projectName: string; activity: number }[]
  people: { id: string; name: string; relation: string }[]
  /** `context` is the muted words on the right, already worded («Пространство «Работа»»). */
  pages: { id: string; spaceId: string; title: string; context: string; activity: number }[]
  /** Settings pages and the sections inside them (the settings' own search index). */
  settings: { group: string; section: string; anchor?: string; title: string; context: string; keywords: string }[]
  /** Actions of the app («Сообщить об ошибке»): found by the title or the keywords, run on Enter. */
  commands?: { id: string; title: string; keywords: string }[]
}

export type SearchRef =
  | { kind: "section"; id: string }
  | { kind: "project"; id: string; project: ProjectIconData }
  | { kind: "chat"; id: string }
  | { kind: "person"; id: string; name: string }
  | { kind: "page"; id: string; spaceId: string }
  | { kind: "setting"; group: string; section: string; anchor?: string }
  | { kind: "command"; id: string }

export interface SearchResult {
  key: string
  group: SearchGroupId
  title: string
  /** Muted, on the right: the project of a chat, the relation of a person, the space of a page. */
  context: string
  /** Which parts of the title matched, as [start, end) offsets into the title. */
  ranges: [number, number][]
  ref: SearchRef
}

export interface SearchGroup {
  id: SearchGroupId
  items: SearchResult[]
  /** How many matched in all (the group shows `items.length` of them until it is expanded). */
  total: number
}

/** Lower case, «ё» as «е» (written as escapes: the language-pack scan reads Cyrillic literals as interface text). Keeps the length, so offsets into the result are offsets into the original. */
const YO = String.fromCharCode(0x451)
const YE = String.fromCharCode(0x435)
export const normalize = (value: string): string => value.toLowerCase().split(YO).join(YE)

const isWordChar = (char: string | undefined) => !!char && /[\p{L}\p{N}]/u.test(char)

/** 0 = starts with the needle, 1 = a word starts with it, 2 = inside, -1 = no match. Both already normalized. */
export function tierOf(haystack: string, needle: string): number {
  if (!needle) return -1
  let index = haystack.indexOf(needle)
  if (index < 0) return -1
  if (index === 0) return 0
  while (index >= 0) {
    if (!isWordChar(haystack[index - 1])) return 1
    index = haystack.indexOf(needle, index + 1)
  }
  return 2
}

/** Where the needle sits in the haystack: a word start when there is one, else the first occurrence. */
function locate(haystack: string, needle: string): [number, number] | null {
  let index = haystack.indexOf(needle)
  if (index < 0) return null
  const first = index
  while (index >= 0) {
    if (!isWordChar(haystack[index - 1])) return [index, index + needle.length]
    index = haystack.indexOf(needle, index + 1)
  }
  return [first, first + needle.length]
}

const tokensOf = (query: string) => normalize(query).trim().split(/\s+/).filter(Boolean)

/** The rank of a title for a query (lower is better), or -1. A phrase beats separate words; every word must match. */
export function rankTitle(title: string, query: string): number {
  const text = normalize(title)
  const phrase = normalize(query).trim()
  if (!phrase) return -1
  const whole = tierOf(text, phrase)
  if (whole >= 0) return whole
  const tokens = tokensOf(query)
  if (tokens.length < 2) return -1
  let worst = 1
  for (const token of tokens) {
    const tier = tierOf(text, token)
    if (tier < 0) return -1
    worst = Math.max(worst, tier)
  }
  return worst
}

/** The matched parts of a title, merged, for the emphasis. Empty when the lengths differ after lower-casing. */
export function matchRanges(title: string, query: string): [number, number][] {
  const text = normalize(title)
  if (text.length !== title.length) return []
  const phrase = normalize(query).trim()
  if (!phrase) return []
  const whole = locate(text, phrase)
  if (whole) return [whole]
  const found = tokensOf(query).map((token) => locate(text, token)).filter((range): range is [number, number] => !!range)
  found.sort((a, b) => a[0] - b[0])
  const merged: [number, number][] = []
  for (const range of found) {
    const last = merged[merged.length - 1]
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1])
    else merged.push([range[0], range[1]])
  }
  return merged
}

interface Candidate { result: SearchResult; rank: number; activity: number; order: number }

function ranked(candidates: Candidate[]): Candidate[] {
  return candidates.sort((a, b) => a.rank - b.rank || b.activity - a.activity || a.order - b.order)
}

function group(id: SearchGroupId, candidates: Candidate[], expanded: ReadonlySet<SearchGroupId>, limit: number): SearchGroup | null {
  if (candidates.length === 0) return null
  const items = ranked(candidates).map((candidate) => candidate.result)
  return { id, items: expanded.has(id) ? items : items.slice(0, limit), total: items.length }
}

/**
 * The groups for a query. An empty query gives the recent chats and projects (the most recently active) and the sections;
 * `expanded` lists the groups the owner opened with «Показать все N».
 */
export function searchAll(sources: SearchSources, query: string, expanded: ReadonlySet<SearchGroupId> = new Set(), limit = GROUP_LIMIT): SearchGroup[] {
  const q = query.trim()
  const out: SearchGroup[] = []
  const push = (value: SearchGroup | null) => { if (value) out.push(value) }

  if (!q) {
    const byActivity = <T extends { activity: number }>(rows: readonly T[]) => rows.map((row, order) => ({ row, order })).sort((a, b) => b.row.activity - a.row.activity || a.order - b.order).slice(0, RECENT_LIMIT)
    const none = new Set<SearchGroupId>()
    push(group("recentChats", byActivity(sources.chats).map(({ row, order }) => ({ result: chatResult(row, [], "recentChats"), rank: 0, activity: row.activity, order })), none, RECENT_LIMIT))
    push(group("recentProjects", byActivity(sources.projects.filter((row) => !row.archived)).map(({ row, order }) => ({ result: projectResult(row, [], "recentProjects"), rank: 0, activity: row.activity, order })), none, RECENT_LIMIT))
    push(group("sections", sources.sections.map((row, order) => ({ result: sectionResult(row, []), rank: 0, activity: 0, order })), expanded, limit))
    return out
  }

  const pick = <T,>(rows: readonly T[], title: (row: T) => string, make: (row: T, ranges: [number, number][]) => SearchResult, activity: (row: T) => number = () => 0, extra?: (row: T) => number, penalty?: (row: T) => number): Candidate[] =>
    rows.flatMap((row, order) => {
      let rank = rankTitle(title(row), q)
      if (rank < 0 && extra) rank = extra(row)
      if (rank >= 0 && penalty) rank += penalty(row)
      return rank < 0 ? [] : [{ result: make(row, matchRanges(title(row), q)), rank, activity: activity(row), order }]
    })

  push(group("sections", pick(sources.sections, (r) => r.title, sectionResult), expanded, limit))
  push(group("projects", pick(sources.projects, (r) => r.name, (r, ranges) => projectResult(r, ranges, "projects", sources.archivedLabel), (r) => r.activity, undefined, (r) => (r.archived ? 10 : 0)), expanded, limit))
  push(group("chats", pick(sources.chats, (r) => r.name, (r, ranges) => chatResult(r, ranges, "chats"), (r) => r.activity), expanded, limit))
  // A person is found by the name; the relation («Друг») finds them too, after the name matches
  push(group("people", pick(sources.people, (r) => r.name, personResult, () => 0, (r) => (rankTitle(r.relation, q) >= 0 ? 2 : -1)), expanded, limit))
  push(group("pages", pick(sources.pages, (r) => r.title, pageResult, (r) => r.activity), expanded, limit))
  // A setting is found by its title, then (after the titles) by the words the settings' index keeps for it
  const words = tokensOf(q)
  push(group("settings", pick(sources.settings, (r) => r.title, settingResult, () => 0, (r) => {
    const keywords = normalize(r.keywords)
    return words.every((word) => keywords.includes(word)) ? 3 : -1
  }), expanded, limit))
  push(group("commands", pick(sources.commands ?? [], (r) => r.title, commandResult, () => 0, (r) => {
    const keywords = normalize(r.keywords)
    return words.every((word) => keywords.includes(word)) ? 3 : -1
  }), expanded, limit))
  return out
}

/** The results in the order they are drawn: what the arrow keys walk through. */
export const flatResults = (groups: readonly SearchGroup[]): SearchResult[] => groups.flatMap((entry) => entry.items)

/** The next highlighted index for an arrow key, wrapping around. */
export function stepIndex(current: number, delta: 1 | -1, count: number): number {
  if (count <= 0) return 0
  return (current + delta + count) % count
}

function sectionResult(row: SearchSources["sections"][number], ranges: [number, number][]): SearchResult {
  return { key: `section:${row.id}`, group: "sections", title: row.title, context: "", ranges, ref: { kind: "section", id: row.id } }
}
function projectResult(row: SearchSources["projects"][number], ranges: [number, number][], groupId: SearchGroupId, archivedLabel = ""): SearchResult {
  return { key: `project:${row.id}`, group: groupId, title: row.name, context: row.archived ? archivedLabel : "", ranges, ref: { kind: "project", id: row.id, project: row.project } }
}
function chatResult(row: SearchSources["chats"][number], ranges: [number, number][], groupId: SearchGroupId): SearchResult {
  return { key: `chat:${row.id}`, group: groupId, title: row.name, context: row.projectName, ranges, ref: { kind: "chat", id: row.id } }
}
function personResult(row: SearchSources["people"][number], ranges: [number, number][]): SearchResult {
  return { key: `person:${row.id}`, group: "people", title: row.name, context: row.relation, ranges, ref: { kind: "person", id: row.id, name: row.name } }
}
function pageResult(row: SearchSources["pages"][number], ranges: [number, number][]): SearchResult {
  return { key: `page:${row.id}`, group: "pages", title: row.title, context: row.context, ranges, ref: { kind: "page", id: row.id, spaceId: row.spaceId } }
}
function settingResult(row: SearchSources["settings"][number], ranges: [number, number][]): SearchResult {
  return { key: `setting:${row.group}:${row.section}:${row.anchor ?? ""}`, group: "settings", title: row.title, context: row.context, ranges, ref: { kind: "setting", group: row.group, section: row.section, ...(row.anchor ? { anchor: row.anchor } : {}) } }
}
function commandResult(row: NonNullable<SearchSources["commands"]>[number], ranges: [number, number][]): SearchResult {
  return { key: `command:${row.id}`, group: "commands", title: row.title, context: "", ranges, ref: { kind: "command", id: row.id } }
}
