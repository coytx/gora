// @vitest-environment jsdom
import { Provider, createStore } from "jotai"
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { TooltipProvider } from "../../../components/ui/tooltip"
import { dockChatContentAtomFamily, dockChatContentWriteAtom } from "../dock-atoms"
import { applyReveal, type DockChatContent, type DockReveal } from "../dock-model"

const openPanel = vi.fn()
vi.mock("../use-dock", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../use-dock")>()),
  useDock: () => ({ openPanel }),
}))
vi.mock("./asset-viewer-body", () => ({
  AssetViewerBody: ({ asset, onClose }: { asset: { assetId: string; name: string }; onClose: () => void }) => (
    <div data-testid="asset-viewer" data-asset={asset.assetId}>
      <button type="button" data-close onClick={onClose}>x</button>
    </div>
  ),
}))
vi.mock("./use-project-drive", () => ({ useProjectDrive: () => null, driveFileOf: () => null }))
vi.mock("../../files/files-code-editor", () => ({ FilesCodeEditor: () => null }))
vi.mock("../../../lib/hotkeys", () => ({ useResolvedHotkeyDisplay: () => null }))
vi.mock("../../details-sidebar/sections/files-tab", () => ({
  FilesTab: ({ worktreePath, onSelectFile }: { worktreePath: string; onSelectFile: (p: string) => void }) => (
    <div data-testid="tree">
      {["src/a.ts", "src/b.ts", "src/c.ts"].map((rel) => (
        <button key={rel} type="button" data-tree-file={rel} onClick={() => onSelectFile(`${worktreePath}/${rel}`)}>
          {rel}
        </button>
      ))}
    </div>
  ),
}))
vi.mock("../../file-viewer/components/file-viewer-body", () => ({
  FileViewerBody: ({ filePath, headerStart, headerEnd }: { filePath: string; headerStart: React.ReactNode; headerEnd?: React.ReactNode }) => (
    <div data-testid="viewer" data-path={filePath}>
      {headerStart}
      {headerEnd}
    </div>
  ),
}))

import { FilesDockTab, type FilesDockTabProps } from "./files-tab"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root | null = null
// the dock's chat record persists to localStorage, which jsdom shares between tests
beforeEach(() => {
  localStorage.clear()
  openPanel.mockReset()
})
afterEach(async () => {
  await act(async () => root?.unmount())
  root = null
  document.body.innerHTML = ""
})

const W = "/w/gora"
const reveal = (store: ReturnType<typeof createStore>, r: DockReveal, chatId = "chat-1") =>
  store.set(dockChatContentWriteAtom, { chatId, update: (prev: DockChatContent) => applyReveal(prev, r) })
const record = (store: ReturnType<typeof createStore>, chatId = "chat-1") => store.get(dockChatContentAtomFamily(chatId)).files

async function render(over: Partial<FilesDockTabProps> = {}, store = createStore()) {
  root = createRoot(document.body.appendChild(document.createElement("div")))
  const props: FilesDockTabProps = { chatId: "chat-1", worktreePath: W, ...over }
  await act(async () =>
    root!.render(
      <Provider store={store}>
        <TooltipProvider>
          <FilesDockTab {...props} />
        </TooltipProvider>
      </Provider>,
    ),
  )
  return store
}

const viewerPath = () => document.querySelector<HTMLElement>('[data-testid="viewer"]')?.dataset.path
const open = (rel: string) => act(async () => void document.querySelector<HTMLElement>(`[data-tree-file="${rel}"]`)!.click())
const btn = (label: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!
const linkBack = () => Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.getAttribute("aria-label") === "Назад к изменениям")

describe("tree and file", () => {
  it("shows the tree and no file until one is chosen", async () => {
    await render()
    expect(document.querySelector('[data-testid="tree"]')).not.toBeNull()
    expect(viewerPath()).toBeUndefined()
  })

  it("a file chosen in the tree opens in the viewer of the same tab and goes into the chat's record", async () => {
    const store = await render()
    await open("src/a.ts")
    expect(viewerPath()).toBe(`${W}/src/a.ts`)
    expect(record(store)?.openFile).toBe(`${W}/src/a.ts`)
  })

  it("a file the dock reveals (a chat link, ⌘P) shows up too", async () => {
    const store = await render()
    await act(async () => reveal(store, { kind: "file", path: `${W}/src/b.ts` }))
    expect(viewerPath()).toBe(`${W}/src/b.ts`)
  })

  it("a reveal may carry a path relative to the working copy", async () => {
    const store = await render()
    await act(async () => reveal(store, { kind: "file", path: "src/c.ts" }))
    expect(viewerPath()).toBe(`${W}/src/c.ts`)
  })

  it("opens on the file remembered for the chat", async () => {
    const store = createStore()
    reveal(store, { kind: "file", path: `${W}/src/b.ts` })
    await render({}, store)
    expect(viewerPath()).toBe(`${W}/src/b.ts`)
  })

  it("without a working copy it says so", async () => {
    await render({ worktreePath: null })
    expect(document.body.textContent).toContain("нет рабочей копии")
  })
})

describe("a file from the chat (asset)", () => {
  const ASSET = { assetId: "abcd1234", name: "отчёт.md", mime: "text/markdown", size: 2048 }
  const assetViewer = () => document.querySelector<HTMLElement>('[data-testid="asset-viewer"]')

  it("an asset reveal shows the asset viewer in the same tab, not the working-copy viewer", async () => {
    const store = await render()
    await act(async () => reveal(store, { kind: "asset", asset: ASSET }))
    expect(assetViewer()?.dataset.asset).toBe("abcd1234")
    expect(viewerPath()).toBeUndefined()
    expect(record(store)?.openAsset).toEqual(ASSET)
  })

  it("opening a file from the tree afterwards replaces it, and ✕ closes it", async () => {
    const store = await render()
    await act(async () => reveal(store, { kind: "asset", asset: ASSET }))
    await open("src/a.ts")
    expect(assetViewer()).toBeNull()
    expect(viewerPath()).toBe(`${W}/src/a.ts`)
    await act(async () => reveal(store, { kind: "asset", asset: ASSET }))
    await act(async () => void document.querySelector<HTMLElement>("[data-close]")!.click())
    expect(assetViewer()).toBeNull()
    expect(record(store)?.openAsset).toBeNull()
  })
})

describe("history ‹ ›", () => {
  it("both are off with one file", async () => {
    await render()
    await open("src/a.ts")
    expect(btn("Назад по файлам").disabled).toBe(true)
    expect(btn("Вперёд по файлам").disabled).toBe(true)
  })

  it("‹ goes back to the previous file and › forward again", async () => {
    const store = await render()
    await open("src/a.ts")
    await open("src/b.ts")
    await open("src/c.ts")
    await act(async () => btn("Назад по файлам").click())
    expect(viewerPath()).toBe(`${W}/src/b.ts`)
    expect(record(store)?.openFile).toBe(`${W}/src/b.ts`)
    await act(async () => btn("Назад по файлам").click())
    expect(viewerPath()).toBe(`${W}/src/a.ts`)
    expect(btn("Назад по файлам").disabled).toBe(true)
    await act(async () => btn("Вперёд по файлам").click())
    expect(viewerPath()).toBe(`${W}/src/b.ts`)
  })

  it("going back does not rewrite the history", async () => {
    const store = await render()
    await open("src/a.ts")
    await open("src/b.ts")
    await act(async () => btn("Назад по файлам").click())
    expect(record(store)).toMatchObject({ history: [`${W}/src/a.ts`, `${W}/src/b.ts`], historyIndex: 0 })
  })

  it("is kept per chat", async () => {
    const store = createStore()
    reveal(store, { kind: "file", path: `${W}/src/other.ts` }, "chat-2")
    await render({}, store)
    await open("src/a.ts")
    expect(record(store, "chat-1")?.history).toEqual([`${W}/src/a.ts`])
    expect(record(store, "chat-2")?.history).toEqual([`${W}/src/other.ts`])
  })
})

describe("«← Изменения»", () => {
  it("is offered for a file opened from the diff and leads back to the same file there", async () => {
    const store = createStore()
    store.set(dockChatContentWriteAtom, {
      chatId: "chat-1",
      update: (prev) => applyReveal({ ...prev, changes: { selectedFile: "src/b.ts" } }, { kind: "file", path: `${W}/src/b.ts`, fromChanges: true }),
    })
    await render({}, store)
    await act(async () => linkBack()!.click())
    expect(openPanel).toHaveBeenCalledWith("changes", { reveal: { kind: "change", path: "src/b.ts" } })
  })

  it("is not offered for a file opened from the tree or a link", async () => {
    await render()
    await open("src/a.ts")
    expect(linkBack()).toBeUndefined()
  })

  it("goes away when another file is chosen", async () => {
    const store = createStore()
    store.set(dockChatContentWriteAtom, {
      chatId: "chat-1",
      update: (prev) => applyReveal({ ...prev, changes: { selectedFile: "src/b.ts" } }, { kind: "file", path: `${W}/src/b.ts`, fromChanges: true }),
    })
    await render({}, store)
    expect(linkBack()).toBeDefined()
    await open("src/c.ts")
    expect(linkBack()).toBeUndefined()
  })
})

describe("the tree's own row: filter, view, breadcrumbs", () => {
  const crumbs = () => Array.from(document.querySelectorAll("[data-files-crumbs] button")).map((b) => b.textContent)

  it("has the filter field and the view menu, and no title of its own (the dock's strip is the header)", async () => {
    await render()
    expect(document.querySelector<HTMLInputElement>("[data-files-filter]")?.placeholder).toBe("Фильтр или ? для поиска")
    expect(document.querySelector("[data-files-view]")?.getAttribute("aria-label")).toBe("Ещё")
    expect(document.querySelector("h1, h2, h3")).toBeNull()
  })

  it("the breadcrumbs start at the project folder and follow the open file", async () => {
    await render()
    expect(crumbs()).toEqual(["gora"])
    await open("src/a.ts")
    expect(crumbs()).toEqual(["gora", "src", "a.ts"])
  })

  it("while a name is typed the row says where the matches come from; Esc clears the field", async () => {
    await render()
    const input = document.querySelector<HTMLInputElement>("[data-files-filter]")!
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!
    await act(async () => {
      setValue.call(input, "cart")
      input.dispatchEvent(new Event("input", { bubbles: true }))
    })
    expect(document.querySelector("[data-files-crumbs]")?.textContent).toBe("Найдено в «gora»")
    await act(async () => void input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })))
    expect(input.value).toBe("")
    expect(crumbs()).toEqual(["gora"])
  })

  it("✕ in the viewer's header closes the file: the tree has the tab to itself again", async () => {
    const store = await render()
    await open("src/a.ts")
    expect(viewerPath()).toBe(`${W}/src/a.ts`)
    await act(async () => btn("Закрыть файл").click())
    expect(viewerPath()).toBeUndefined()
    expect(record(store)?.openFile).toBeNull()
  })

  it("the view the owner chose is kept for the profile", async () => {
    const { filesViewAtom } = await import("./files-tab")
    const store = createStore()
    store.set(filesViewAtom, { by: "type", desc: true, foldersFirst: false, showMuted: false })
    await render({}, store)
    expect(document.querySelector("[data-files-view]")).not.toBeNull()
  })
})
