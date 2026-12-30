// @vitest-environment jsdom
import { Provider, createStore } from "jotai"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { TooltipProvider } from "../../../components/ui/tooltip"
import { filteredDiffFilesAtom, filteredSubChatIdAtom } from "../../agents/atoms"
import { dockChatContentAtomFamily, dockChatContentWriteAtom } from "../dock-atoms"
import { patchChanges } from "./chat-tab-store"

/** The chat's record in the dock store, as the tab and the dock's «Открыть X» see it. */
const remember = (store: ReturnType<typeof createStore>, patch: Parameters<typeof patchChanges>[1], chatId = "chat-1") =>
  store.set(dockChatContentWriteAtom, { chatId, update: (prev) => patchChanges(prev, patch) })
const memory = (store: ReturnType<typeof createStore>, chatId = "chat-1") => store.get(dockChatContentAtomFamily(chatId)).changes
const openPanel = vi.fn()

// The heavy neighbours are replaced: this file tests what the tab itself does.
const commitMock = vi.fn()
const pushMock = vi.fn()
let commitOptions: { onCommitSuccess?: () => void; onMessageGenerated?: (m: string) => void } = {}

vi.mock("../use-dock", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../use-dock")>()),
  useDock: () => ({ openPanel }),
}))
vi.mock("./changes-git-bar", () => ({ ChangesGitBar: () => <div data-testid="git-bar" /> }))
vi.mock("../../agents/main/diff-sidebar-body", () => ({
  DiffBody: (props: { initialSelectedFile: string | null }) => <div data-testid="diff" data-file={props.initialSelectedFile ?? ""} />,
  CommitDetails: () => <div data-testid="commit-details" />,
}))
vi.mock("../../changes/components/history-view", () => ({ HistoryView: () => <div data-testid="history" /> }))
vi.mock("../../changes/components/commit-input/use-commit-actions", () => ({
  useCommitActions: (options: typeof commitOptions) => {
    commitOptions = options
    return { commit: commitMock, isPending: false, isGenerating: false }
  },
}))
vi.mock("../../changes/components/file-list-item", () => ({
  FileListItem: (props: {
    filePath: string
    isSelected?: boolean
    isChecked: boolean
    onSelect: () => void
    onCheckboxChange: () => void
    onOpenInFilePreview?: () => void
    onDiscard?: () => void
    onToggleViewed?: () => void
    isViewed: boolean
  }) => (
    <div
      data-file-item
      title={props.filePath}
      data-selected={String(!!props.isSelected)}
      data-viewed={String(props.isViewed)}
      onClick={props.onSelect}
    >
      <button
        type="button"
        data-discard
        onClick={(e) => {
          e.stopPropagation()
          props.onDiscard?.()
        }}
      />
      <button
        type="button"
        data-viewed-toggle
        onClick={(e) => {
          e.stopPropagation()
          props.onToggleViewed?.()
        }}
      />
      <button
        type="button"
        role="checkbox"
        aria-checked={props.isChecked}
        onClick={(e) => {
          e.stopPropagation()
          props.onCheckboxChange()
        }}
      />
      <button
        type="button"
        data-open-preview
        onClick={(e) => {
          e.stopPropagation()
          props.onOpenInFilePreview?.()
        }}
      />
    </div>
  ),
}))
vi.mock("../../changes/hooks/use-push-action", () => ({ usePushAction: () => ({ push: pushMock, isPending: false }) }))
const discardMocks = vi.hoisted(() => ({
  discardChanges: vi.fn(async () => ({ success: true })),
  deleteUntracked: vi.fn(async () => ({ success: true })),
  discardMultipleChanges: vi.fn(async () => ({ success: true })),
  deleteMultipleUntracked: vi.fn(async () => ({ success: true })),
}))
vi.mock("../../../lib/trpc", () => ({
  trpc: {
    external: { openInFinder: { useMutation: () => ({ mutate: vi.fn() }) }, openInApp: { useMutation: () => ({ mutate: vi.fn() }) } },
    changes: Object.fromEntries(
      Object.entries(discardMocks).map(([name, fn]) => [name, { useMutation: () => ({ mutateAsync: fn }) }]),
    ),
  },
}))
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
const publish = vi.hoisted(() => ({ open: vi.fn(), owner: true }))
vi.mock("../../structure/design/build/use-owner", () => ({ useIsOwner: () => publish.owner }))
vi.mock("../../project-publish/publish-state", () => ({ openProjectPublish: publish.open }))

import { ChangesTab, type ChangesTabProps } from "./changes-tab"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root | null = null
beforeEach(() => {
  // the per-chat memory persists to localStorage, which jsdom shares between tests
  localStorage.clear()
  openPanel.mockReset()
  commitMock.mockReset().mockResolvedValue(true)
  pushMock.mockReset()
  publish.open.mockReset()
  publish.owner = true
  commitOptions = {}
  for (const fn of Object.values(discardMocks)) fn.mockClear()
})
afterEach(async () => {
  await act(async () => root?.unmount())
  root = null
  document.body.innerHTML = ""
})

const diffFile = (path: string, extra: object = {}) => ({
  key: `${path}->${path}`,
  oldPath: path,
  newPath: path,
  diffText: "",
  isBinary: false,
  additions: 1,
  deletions: 0,
  ...extra,
})

function makeProps(over: Partial<ChangesTabProps> = {}): ChangesTabProps {
  return {
    chatId: "chat-1",
    worktreePath: "/w/gora",
    visible: true,
    currentBranch: "main",
    diffStats: { isLoading: false, hasChanges: true, fileCount: 2, additions: 12, deletions: 3 },
    setDiffStats: vi.fn(),
    diffContent: null,
    setDiffContent: vi.fn(),
    parsedFileDiffs: [diffFile("src/a.ts"), diffFile("src/b.ts")],
    setParsedFileDiffs: vi.fn(),
    prefetchedFileContents: {},
    setPrefetchedFileContents: vi.fn(),
    fetchDiffStats: vi.fn(),
    gitStatus: { pushCount: 0, pullCount: 0, hasUpstream: true },
    onRefresh: vi.fn(),
    ...over,
  }
}

async function render(props: ChangesTabProps, store = createStore()) {
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () =>
    root!.render(
      <Provider store={store}>
        <TooltipProvider>
          <ChangesTab {...props} />
        </TooltipProvider>
      </Provider>,
    ),
  )
  return store
}

const text = () => document.body.textContent ?? ""
const diffFileAttr = () => document.querySelector<HTMLElement>('[data-testid="diff"]')?.dataset.file
const rows = () => Array.from(document.querySelectorAll<HTMLElement>("[data-file-item]"))
const button = (label: string) => Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent?.startsWith(label))!
const messageField = () => document.querySelector<HTMLTextAreaElement>("textarea")!

async function typeMessage(value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!
    setter.call(messageField(), value)
    messageField().dispatchEvent(new Event("input", { bubbles: true }))
  })
}

describe("the list and the diff", () => {
  it("lists the changed files, selects them all and shows the first in the diff", async () => {
    await render(makeProps())
    expect(rows().map((row) => row.title)).toEqual(["src/a.ts", "src/b.ts"])
    expect(text()).toContain("Выбраны все 2")
    expect(diffFileAttr()).toBe("src/a.ts")
    // the totals live in the chat header and on the tab; the list does not repeat them
    expect(text()).not.toContain("+12")
  })

  it("a click on a row shows that file in the diff, remembers it for the chat and filters the diff to it", async () => {
    const store = await render(makeProps())
    await act(async () => rows()[1]!.click())
    expect(diffFileAttr()).toBe("src/b.ts")
    expect(store.get(filteredDiffFilesAtom)).toEqual(["src/b.ts"])
    expect(memory(store)?.selectedFile).toBe("src/b.ts")
  })

  it("comes back to the file remembered for the chat", async () => {
    const store = createStore()
    remember(store, { selectedFile: "src/b.ts" })
    await render(makeProps(), store)
    expect(diffFileAttr()).toBe("src/b.ts")
    expect(store.get(filteredDiffFilesAtom)).toEqual(["src/b.ts"])
  })

  it("falls back to the first file when the remembered one is gone, without forgetting it", async () => {
    const store = createStore()
    remember(store, { selectedFile: "src/later.ts" })
    await render(makeProps(), store)
    expect(diffFileAttr()).toBe("src/a.ts")
    // a reveal for a file the list does not have yet must still find its place after the next refresh
    expect(memory(store)?.selectedFile).toBe("src/later.ts")
  })

  it("follows a reveal: a git badge selects a file of the list", async () => {
    const store = await render(makeProps())
    expect(diffFileAttr()).toBe("src/a.ts")
    await act(async () => remember(store, { selectedFile: "src/b.ts", segment: "changes" }))
    expect(diffFileAttr()).toBe("src/b.ts")
  })

  it("«Открыть в просмотре файла» selects the row's file and shows «Файлы» with it, remembering it came from the diff", async () => {
    const store = await render(makeProps())
    await act(async () => Array.from(document.querySelectorAll<HTMLElement>("[data-open-preview]"))[1]!.click())
    // the row's file is the selection «← Изменения» will come back to
    expect(memory(store)?.selectedFile).toBe("src/b.ts")
    expect(openPanel).toHaveBeenCalledWith("files", {
      reveal: { kind: "file", path: "/w/gora/src/b.ts", fromChanges: true },
    })
  })

  it("shows only one sub-chat's files when the review filter is set, and clears it", async () => {
    const store = createStore()
    store.set(filteredSubChatIdAtom, "sc-1")
    await render(
      makeProps({ subChats: [{ id: "sc-1", name: "Ревью", filePaths: ["src/b.ts"], fileCount: 1 }] }),
      store,
    )
    expect(rows().map((row) => row.title)).toEqual(["src/b.ts"])
    await act(async () => document.querySelector<HTMLButtonElement>('button[title="Показать все изменения"]')!.click())
    expect(store.get(filteredSubChatIdAtom)).toBeNull()
    expect(rows()).toHaveLength(2)
  })

  it("without a working copy there is nothing to show", async () => {
    await render(makeProps({ worktreePath: null }))
    expect(text()).toContain("нет рабочей копии")
  })
})

describe("history", () => {
  it("«История» switches the segment, remembers it and swaps the commit box away", async () => {
    const store = await render(makeProps())
    expect(document.querySelector("textarea")).not.toBeNull()
    await act(async () => button("История").click())
    expect(memory(store)?.segment).toBe("history")
    expect(document.querySelector("textarea")).toBeNull()
    expect(document.querySelector('[data-testid="history"]')).not.toBeNull()
  })

  it("opens on the segment remembered for the chat", async () => {
    const store = createStore()
    remember(store, { segment: "history" })
    await render(makeProps(), store)
    expect(document.querySelector("textarea")).toBeNull()
    expect(document.querySelector('[data-testid="history"]')).not.toBeNull()
  })
})

describe("commit", () => {
  it("«Сохранить версию» commits the checked files with the typed message", async () => {
    await render(makeProps())
    await typeMessage("Чиню вход")
    await act(async () => button("Сохранить версию").click())
    expect(commitMock).toHaveBeenCalledWith({ message: "Чиню вход", filePaths: ["src/a.ts", "src/b.ts"] })
    expect(pushMock).not.toHaveBeenCalled()
  })

  it("an unchecked file stays out of the commit", async () => {
    await render(makeProps())
    await act(async () => Array.from(document.querySelectorAll<HTMLElement>('button[role="checkbox"]'))[0]!.click())
    expect(text()).toContain("Выбрано 1 из 2 файлов")
    await act(async () => button("Сохранить версию").click())
    expect(commitMock).toHaveBeenCalledWith({ message: "", filePaths: ["src/b.ts"] })
  })

  it("«Сохранить и отправить» pushes after a commit that worked", async () => {
    await render(makeProps())
    await act(async () => button("Сохранить и отправить").click())
    expect(commitMock).toHaveBeenCalledTimes(1)
    expect(pushMock).toHaveBeenCalledTimes(1)
  })

  it("and does not push after a commit that failed", async () => {
    commitMock.mockResolvedValue(false)
    await render(makeProps())
    await act(async () => button("Сохранить и отправить").click())
    expect(pushMock).not.toHaveBeenCalled()
  })

  it("push is off while the remote is ahead, commit is not", async () => {
    await render(makeProps({ gitStatus: { pushCount: 0, pullCount: 2, hasUpstream: true } }))
    expect(button("Сохранить и отправить").disabled).toBe(true)
    expect(button("Сохранить версию").disabled).toBe(false)
  })

  it("keeps the message draft for the chat", async () => {
    vi.useFakeTimers()
    try {
      const store = await render(makeProps())
      await typeMessage("Черновик")
      await act(async () => void vi.advanceTimersByTime(500))
      expect(memory(store)?.commitDraft).toBe("Черновик")
    } finally {
      vi.useRealTimers()
    }
  })

  it("starts with the draft remembered for the chat", async () => {
    const store = createStore()
    remember(store, { commitDraft: "Старый черновик" })
    await render(makeProps(), store)
    expect(messageField().value).toBe("Старый черновик")
  })

  it("a message the agent wrote lands in the field", async () => {
    await render(makeProps())
    await act(async () => commitOptions.onMessageGenerated?.("feat: док"))
    expect(messageField().value).toBe("feat: док")
  })

  it("after a successful commit the draft, the diff caches and the stats are reset and the stats are refetched", async () => {
    vi.useFakeTimers()
    try {
      const props = makeProps()
      const store = await render(props)
      await typeMessage("готово")
      await act(async () => commitOptions.onCommitSuccess?.())
      expect(messageField()?.value ?? "").toBe("")
      expect(props.setParsedFileDiffs).toHaveBeenCalledWith(null)
      expect(props.setDiffContent).toHaveBeenCalledWith(null)
      expect(props.setPrefetchedFileContents).toHaveBeenCalledWith({})
      expect(props.setDiffStats).toHaveBeenCalledWith({ fileCount: 0, additions: 0, deletions: 0, isLoading: true, hasChanges: false })
      expect(props.fetchDiffStats).not.toHaveBeenCalled()
      await act(async () => void vi.advanceTimersByTime(2000))
      expect(props.fetchDiffStats).toHaveBeenCalledTimes(1)
      expect(memory(store)?.commitDraft ?? "").toBe("")
      expect(memory(store)?.selectedFile ?? null).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("discard, «просмотрен» and the keyboard in the list", () => {
  const three = () => [diffFile("src/a.ts"), diffFile("src/b.ts"), diffFile("src/new.ts", { isNewFile: true, oldPath: "/dev/null" })]
  const confirmButton = (label: string) =>
    Array.from(document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')).find((b) => b.textContent === label)

  it("discarding a changed file asks first, then checks it out and refreshes", async () => {
    const props = makeProps()
    await render(props)
    await act(async () => rows()[1]!.querySelector<HTMLButtonElement>("[data-discard]")!.click())
    expect(document.body.textContent).toContain("Отменить изменения в «b.ts»?")
    expect(discardMocks.discardChanges).not.toHaveBeenCalled()
    await act(async () => confirmButton("Отменить изменения")!.click())
    expect(discardMocks.discardChanges).toHaveBeenCalledWith({ worktreePath: "/w/gora", filePath: "src/b.ts" })
    expect(props.onRefresh).toHaveBeenCalled()
  })

  it("a new file is deleted, not checked out", async () => {
    await render(makeProps({ parsedFileDiffs: three() }))
    await act(async () => rows()[2]!.querySelector<HTMLButtonElement>("[data-discard]")!.click())
    expect(document.body.textContent).toContain("Удалить «new.ts»?")
    await act(async () => confirmButton("Удалить")!.click())
    expect(discardMocks.deleteUntracked).toHaveBeenCalledWith({ worktreePath: "/w/gora", filePath: "src/new.ts" })
    expect(discardMocks.discardChanges).not.toHaveBeenCalled()
  })

  it("⇧-click highlights a range from the shown file; discard on it acts on the whole range", async () => {
    await render(makeProps({ parsedFileDiffs: three() }))
    await act(async () => void rows()[2]!.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true })))
    // The shown file did not change, the range is highlighted
    expect(diffFileAttr()).toBe("src/a.ts")
    expect(rows().map((r) => r.dataset.selected)).toEqual(["true", "true", "true"])
    await act(async () => rows()[1]!.querySelector<HTMLButtonElement>("[data-discard]")!.click())
    expect(document.body.textContent).toContain("Отменить изменения в 3 файлах?")
    await act(async () => confirmButton("Отменить изменения")!.click())
    expect(discardMocks.discardMultipleChanges).toHaveBeenCalledWith({ worktreePath: "/w/gora", filePaths: ["src/a.ts", "src/b.ts"] })
    expect(discardMocks.deleteMultipleUntracked).toHaveBeenCalledWith({ worktreePath: "/w/gora", filePaths: ["src/new.ts"] })
    // A plain click clears the highlight
    await act(async () => rows()[1]!.click())
    expect(rows().map((r) => r.dataset.selected)).toEqual(["false", "true", "false"])
  })

  it("↑ ↓ on the list move the shown file", async () => {
    await render(makeProps({ parsedFileDiffs: three() }))
    const list = document.querySelector<HTMLElement>('[aria-label="Изменённые файлы"]')!
    const key = (k: string) => act(async () => void list.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true })))
    await key("ArrowDown")
    expect(diffFileAttr()).toBe("src/b.ts")
    await key("ArrowDown")
    await key("ArrowDown")
    expect(diffFileAttr()).toBe("src/new.ts")
    await key("ArrowUp")
    expect(diffFileAttr()).toBe("src/b.ts")
  })

  it("«Отметить просмотренным» from the list marks the file viewed for the chat", async () => {
    await render(makeProps())
    await act(async () => rows()[0]!.querySelector<HTMLButtonElement>("[data-viewed-toggle]")!.click())
    expect(rows()[0]!.dataset.viewed).toBe("true")
    await act(async () => rows()[0]!.querySelector<HTMLButtonElement>("[data-viewed-toggle]")!.click())
    expect(rows()[0]!.dataset.viewed).toBe("false")
  })
})

describe("a project that is not on GitHub yet", () => {
  const plain = { pushCount: 0, pullCount: 0, hasUpstream: false, notARepo: true }

  it("a plain folder: says why there is no history and opens the publish window", async () => {
    await render(makeProps({ projectId: "p1", gitStatus: plain }))
    await act(async () => button("Опубликовать на GitHub").click())
    expect(publish.open).toHaveBeenCalledWith("p1")
  })

  it("offers nothing to publish to anyone but the owner", async () => {
    publish.owner = false
    await render(makeProps({ projectId: "p1", gitStatus: plain }))
    expect(text()).toContain("Истории изменений пока нет")
    expect(button("Опубликовать на GitHub")).toBeUndefined()
  })

  it("«Сохранить и отправить» saves the version and goes on in the window, no push without an address", async () => {
    await render(makeProps({ projectId: "p1", gitStatus: { pushCount: 0, pullCount: 0, hasUpstream: false, remoteHost: null } }))
    await act(async () => button("Сохранить и отправить").click())
    expect(commitMock).toHaveBeenCalled()
    expect(pushMock).not.toHaveBeenCalled()
    expect(publish.open).toHaveBeenCalledWith("p1")
  })
})
