import { describe, expect, it } from "vitest"
import { DEFAULT_FILES_VIEW, ancestorsOf, arrangeEntries, buildLazyTree, crumbsOf, dirsToList, extensionOf, fileKind, matchRange, sanitizeFilesView, treeListingState, type DirEntry } from "./files-tree-lazy"

const dir = (...rows: Array<[string, "file" | "folder"]>): DirEntry[] =>
  rows.map(([path, type]) => ({ name: path.split("/").pop()!, path, type }))

describe("lazy file tree", () => {
  it("shows every folder of the first listing, with no children until the folder is listed", () => {
    const listed = new Map([["", dir(["audits", "folder"], ["src", "folder"], ["a.txt", "file"])]])
    const tree = buildLazyTree(listed)
    expect(tree.map((n) => `${n.type}:${n.path}`)).toEqual(["folder:audits", "folder:src", "file:a.txt"])
    expect(tree[0]!.children).toEqual([])
    expect(tree[2]!.children).toBeUndefined()
  })

  it("fills a folder once its level is listed", () => {
    const listed = new Map([
      ["", dir(["src", "folder"])],
      ["src", dir(["src/app", "folder"], ["src/x.ts", "file"])],
    ])
    expect(buildLazyTree(listed)[0]!.children!.map((n) => n.path)).toEqual(["src/app", "src/x.ts"])
  })

  it("asks only for expanded folders reached through listed levels", () => {
    const listed = new Map([["", dir(["src", "folder"], ["lib", "folder"])], ["src", dir(["src/app", "folder"])]])
    const wanted = dirsToList(listed, new Set(["src", "src/app", "gone/deep", "lib"]))
    expect(wanted).toEqual(["", "src", "lib", "src/app"])
  })

  it("never asks for more than 300 levels", () => {
    const folders = Array.from({ length: 500 }, (_, i) => `d${i}`)
    const listed = new Map([["", dir(...folders.map((f) => [f, "folder"] as [string, "folder"]))]])
    expect(dirsToList(listed, new Set(folders)).length).toBe(300)
  })
})

describe("tree listing state", () => {
  it("is loading until the root is listed, then empty for a folder with nothing in it", () => {
    expect(treeListingState(new Map(), false)).toBe("loading")
    expect(treeListingState(new Map([["", []]]), false)).toBe("empty")
  })
  it("is ready once the root has entries, and failed only when the root could not be read", () => {
    expect(treeListingState(new Map([["", dir(["a.txt", "file"])]]), false)).toBe("ready")
    expect(treeListingState(new Map(), true)).toBe("failed")
  })
})

describe("the owner's view of a level", () => {
  const level: DirEntry[] = [
    { name: "src", path: "src", type: "folder" },
    { name: "node_modules", path: "node_modules", type: "folder", muted: true },
    { name: "b.ts", path: "b.ts", type: "file" },
    { name: "a.md", path: "a.md", type: "file" },
    { name: "file10.ts", path: "file10.ts", type: "file" },
    { name: "file2.ts", path: "file2.ts", type: "file" },
    { name: "Zeta.json", path: "Zeta.json", type: "file" },
  ]
  const names = (view: Partial<typeof DEFAULT_FILES_VIEW>) => arrangeEntries(level, { ...DEFAULT_FILES_VIEW, ...view }).map((e) => e.name)

  it("by name: folders first, numbers in their natural order, case ignored", () => {
    expect(names({})).toEqual(["node_modules", "src", "a.md", "b.ts", "file2.ts", "file10.ts", "Zeta.json"])
  })

  it("the reverse order keeps the folders on top", () => {
    expect(names({ desc: true })).toEqual(["src", "node_modules", "Zeta.json", "file10.ts", "file2.ts", "b.ts", "a.md"])
  })

  it("by type groups the files by extension, then by name", () => {
    expect(names({ by: "type" })).toEqual(["node_modules", "src", "Zeta.json", "a.md", "b.ts", "file2.ts", "file10.ts"])
  })

  it("without «folders first» the folders stand among the files", () => {
    expect(names({ foldersFirst: false })).toEqual(["a.md", "b.ts", "file2.ts", "file10.ts", "node_modules", "src", "Zeta.json"])
  })

  it("service entries can be left out, and the listing itself is never mutated", () => {
    const before = level.map((e) => e.name)
    expect(names({ showMuted: false })).not.toContain("node_modules")
    expect(level.map((e) => e.name)).toEqual(before)
  })

  it("the tree is built in that order on every level", () => {
    const listed = new Map<string, DirEntry[]>([
      ["", [{ name: "src", path: "src", type: "folder" }, { name: "a.md", path: "a.md", type: "file" }]],
      ["src", [{ name: "a.ts", path: "src/a.ts", type: "file" }, { name: "b.ts", path: "src/b.ts", type: "file" }]],
    ])
    const tree = buildLazyTree(listed, "", { ...DEFAULT_FILES_VIEW, desc: true })
    expect(tree.map((n) => n.path)).toEqual(["src", "a.md"])
    expect(tree[0]!.children!.map((n) => n.path)).toEqual(["src/b.ts", "src/a.ts"])
  })

  it("a stored view is repaired field by field", () => {
    expect(sanitizeFilesView(null)).toEqual(DEFAULT_FILES_VIEW)
    expect(sanitizeFilesView({ by: "size", desc: "yes", foldersFirst: false, showMuted: false })).toEqual({ by: "name", desc: false, foldersFirst: false, showMuted: false })
    expect(sanitizeFilesView({ by: "type", desc: true })).toEqual({ by: "type", desc: true, foldersFirst: true, showMuted: true })
  })
})

describe("paths and kinds", () => {
  it("the extension is lower case, and a dotfile has none", () => {
    expect(extensionOf("App.TSX")).toBe("tsx")
    expect(extensionOf(".gitignore")).toBe("")
    expect(extensionOf("Makefile")).toBe("")
    expect(extensionOf("archive.tar.gz")).toBe("gz")
  })

  it("the folders above a path, outermost first", () => {
    expect(ancestorsOf("apps/web/src/main.tsx")).toEqual(["apps", "apps/web", "apps/web/src"])
    expect(ancestorsOf("README.md")).toEqual([])
  })

  it("breadcrumbs start at the project folder; a long path folds its middle", () => {
    expect(crumbsOf("vitrina", null)).toEqual([{ name: "vitrina", path: "" }])
    expect(crumbsOf("vitrina", "apps/web").map((c) => c.name)).toEqual(["vitrina", "apps", "web"])
    const long = crumbsOf("vitrina", "apps/web/src/features/cart/cart.tsx")
    expect(long.map((c) => c.name)).toEqual(["vitrina", "…", "features", "cart", "cart.tsx"])
    expect(long[1]!.path).toBeNull()
    expect(long[2]!.path).toBe("apps/web/src/features")
  })

  it("the kind of a file picks its icon", () => {
    expect(fileKind("main.tsx")).toBe("code")
    expect(fileKind("package.json")).toBe("data")
    expect(fileKind("README.md")).toBe("text")
    expect(fileKind("logo.SVG")).toBe("image")
    expect(fileKind("intro.mp3")).toBe("audio")
    expect(fileKind("demo.mp4")).toBe("video")
    expect(fileKind("Dockerfile")).toBe("code")
    expect(fileKind(".env.example")).toBe("data")
    expect(fileKind("blob.bin")).toBe("other")
  })

  it("finds the matched part of a name, whatever the case", () => {
    expect(matchRange("CartButton.tsx", "button")).toEqual([4, 10])
    expect(matchRange("a.ts", "zzz")).toBeNull()
    expect(matchRange("a.ts", "  ")).toBeNull()
  })
})
