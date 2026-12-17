// The Files tab's lazy tree: one listed level per folder (files.listDir), a pure model apart from React.

export interface FileTreeNode {
  id: string
  name: string
  type: "file" | "folder"
  path: string
  /** A formerly ignored entry (build output, binary, log): shown dimmed. */
  muted?: boolean
  children?: FileTreeNode[]
}

/** One level of a folder as `files.listDir` returns it. */
export interface DirEntry {
  name: string
  path: string
  type: "file" | "folder"
  muted?: boolean
  link?: boolean
}

/**
 * The tree of the folders listed so far: a folder whose level is not loaded yet has no children (it is
 * fetched when the folder opens), so every folder of a huge project shows from the first listing.
 */
export function buildLazyTree(dirs: ReadonlyMap<string, readonly DirEntry[]>, dir = "", view?: FilesView): FileTreeNode[] {
  const level = dirs.get(dir) ?? []
  return (view ? arrangeEntries(level, view) : level).map((entry) =>
    entry.type === "folder"
      ? { id: entry.path, name: entry.name, type: "folder", path: entry.path, muted: entry.muted, children: dirs.has(entry.path) ? buildLazyTree(dirs, entry.path, view) : [] }
      : { id: entry.path, name: entry.name, type: "file", path: entry.path, muted: entry.muted },
  )
}

// ============================================================================
// How a level is shown: order, folders first, service entries
// ============================================================================

/** The owner's view of the tree, kept between sessions. `files.listDir` gives names and kinds only, so the order is by name or by type. */
export interface FilesView {
  by: "name" | "type"
  /** Я–А instead of А–Я */
  desc: boolean
  foldersFirst: boolean
  /** Dimmed service entries (node_modules, build output, logs) are listed too */
  showMuted: boolean
}

export const DEFAULT_FILES_VIEW: FilesView = { by: "name", desc: false, foldersFirst: true, showMuted: true }

/** A stored view is data: anything odd falls back to the default field by field. */
export function sanitizeFilesView(raw: unknown): FilesView {
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}
  return {
    by: r.by === "type" ? "type" : "name",
    desc: r.desc === true,
    foldersFirst: r.foldersFirst !== false,
    showMuted: r.showMuted !== false,
  }
}

/** The extension the type order goes by: lower case, without the dot; "" for a name without one (and for dotfiles). */
export function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".")
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ""
}

const byNameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" })

/** One level in the owner's order. Pure; the input (the server's own order: folders first, by name) is not mutated. */
export function arrangeEntries(entries: readonly DirEntry[], view: FilesView): DirEntry[] {
  const shown = view.showMuted ? [...entries] : entries.filter((entry) => !entry.muted)
  const direction = view.desc ? -1 : 1
  return shown.sort((a, b) => {
    if (view.foldersFirst && a.type !== b.type) return a.type === "folder" ? -1 : 1
    if (view.by === "type" && a.type === "file" && b.type === "file") {
      const byType = byNameCollator.compare(extensionOf(a.name), extensionOf(b.name))
      if (byType !== 0) return byType * direction
    }
    return byNameCollator.compare(a.name, b.name) * direction
  })
}

// ============================================================================
// Paths: breadcrumbs, the folders above an entry
// ============================================================================

/** The folders above a path, outermost first: "a/b/c.ts" gives ["a", "a/b"]. */
export function ancestorsOf(path: string): string[] {
  const parts = path.split("/").filter(Boolean)
  const out: string[] = []
  for (let i = 1; i < parts.length; i++) out.push(parts.slice(0, i).join("/"))
  return out
}

export interface Crumb {
  name: string
  /** Relative to the project; "" is the project folder itself. Null for the «…» that stands for the folded middle. */
  path: string | null
}

/**
 * The breadcrumbs of a path: the project folder, then every part. A long path keeps the root and its last `tail`
 * parts and folds the middle into one «…», so the row never wraps and the place the owner is in stays readable.
 */
export function crumbsOf(rootName: string, path: string | null, tail = 3): Crumb[] {
  const parts = (path ?? "").split("/").filter(Boolean)
  const all: Crumb[] = [{ name: rootName, path: "" }, ...parts.map((name, i) => ({ name, path: parts.slice(0, i + 1).join("/") }))]
  if (parts.length <= tail + 1) return all
  return [all[0]!, { name: "…", path: null }, ...all.slice(-tail)]
}

// ============================================================================
// Kinds of files (which of Gora's icons a row gets)
// ============================================================================

export type FileKind = "code" | "data" | "text" | "image" | "audio" | "video" | "other"

const KIND_BY_EXTENSION: Record<string, FileKind> = {}
const kinds: Array<[FileKind, string]> = [
  ["code", "ts tsx js jsx mjs cjs mts cts py rb go rs java kt swift c h cc cpp hpp cs php sh bash zsh fish ps1 sql css scss sass less html htm vue svelte astro lua dart ex exs erl hs scala clj r m mm pl gradle dockerfile makefile graphql gql proto tf"],
  ["data", "json jsonc json5 yaml yml toml xml csv tsv ini env lock conf cfg plist properties"],
  ["text", "md mdx txt rst adoc log pdf doc docx rtf odt"],
  ["image", "png jpg jpeg gif webp avif svg ico bmp tif tiff heic psd fig"],
  ["audio", "mp3 wav ogg flac m4a aac opus"],
  ["video", "mp4 mov webm mkv avi m4v"],
]
for (const [kind, list] of kinds) for (const ext of list.split(" ")) KIND_BY_EXTENSION[ext] = kind

/** The kind of a file by its name: the extension, else a few well-known names without one. */
export function fileKind(name: string): FileKind {
  const lower = name.toLowerCase()
  // Dotfiles are settings whatever follows the dot (.env.example, .gitignore, .npmrc)
  if (lower.startsWith(".")) return "data"
  const ext = extensionOf(lower)
  if (ext) return KIND_BY_EXTENSION[ext] ?? "other"
  if (lower === "dockerfile" || lower === "makefile" || lower === "caddyfile" || lower === "procfile") return "code"
  if (lower === "readme" || lower === "license" || lower === "changelog") return "text"
  return "other"
}

/** Where `query` sits in `name` (case-insensitive), for the bold part of a search result; null when it does not. */
export function matchRange(name: string, query: string): [number, number] | null {
  const q = query.trim().toLowerCase()
  if (!q) return null
  const at = name.toLowerCase().indexOf(q)
  return at < 0 ? null : [at, at + q.length]
}

/** At most this many folder levels are listed at once (the persisted expanded set can name thousands). */
const MAX_LOADED_DIRS = 300

/**
 * The folder levels to list: the root, then every expanded folder reached through levels that are already
 * listed (a stale expanded path of a folder that no longer exists is never asked for).
 */
export function dirsToList(dirs: ReadonlyMap<string, readonly DirEntry[]>, expanded: ReadonlySet<string>): string[] {
  const out = [""]
  for (let i = 0; i < out.length && out.length < MAX_LOADED_DIRS; i++) {
    for (const entry of dirs.get(out[i]!) ?? []) {
      if (entry.type === "folder" && expanded.has(entry.path) && out.length < MAX_LOADED_DIRS) out.push(entry.path)
    }
  }
  return out
}

/**
 * What the tree area shows: «loading» only until the root level is listed. A root that listed no entries is an
 * empty (or non-git) project folder, a finished listing; a root that could not be read is a failure.
 */
export function treeListingState(dirs: ReadonlyMap<string, readonly DirEntry[]>, rootFailed: boolean): "loading" | "empty" | "failed" | "ready" {
  if ((dirs.get("")?.length ?? 0) > 0) return "ready"
  if (dirs.has("")) return "empty"
  return rootFailed ? "failed" : "loading"
}
