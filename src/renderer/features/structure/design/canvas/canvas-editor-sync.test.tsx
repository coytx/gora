// @vitest-environment jsdom
/** The container of the editor against a fake server: a save makes the board clean, a poll fetches only what changed, images come by ref. */
import { useSyncExternalStore } from "react"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fixtureMedia, loadFixtures } from "../../../../../shared/design-canvas/__tests__/fixtures"
import { serializeBoard } from "../../../../../shared/design-canvas/format"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const fx = loadFixtures()

interface Srv { rev: number; boards: Map<string, { id: string; page: string; text: string; key: string; v1: boolean }> }
const srv: Srv = { rev: 1, boards: new Map() }
const subs = new Set<() => void>()
const bump = () => { srv.rev++; subs.forEach((f) => f()) }
const pathOf = (id: string) => `canvas/pages/ekrany/${id}.jsonl`
const calls = { doc: [] as Array<Record<string, string> | undefined>, media: [] as string[][], save: [] as Array<{ id: string; text: string }> }
const keyCount = { n: 0 }
const putBoard = (id: string, text: string) => { srv.boards.set(pathOf(id), { id, page: fx.board(id).header.page, text, key: `k${++keyCount.n}`, v1: false }) }

const sent: Array<[string, string]> = []
vi.mock("../../../results/use-result-actions", () => ({ sendMessageToChat: async (chat: string, message: string) => { sent.push([chat, message]); return true } }))
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
const place = vi.hoisted(() => ({ calls: [] as Array<Array<{ id: string; x: number; y: number; section?: string | null }>>, wait: null as Promise<void> | null, fail: false }))
vi.mock("../build/use-owner", () => ({ useIsOwner: () => true }))
vi.mock("../../../../lib/trpc", () => {
  const doc = (known?: Record<string, string>) => {
    calls.doc.push(known)
    const all = [...srv.boards.entries()]
    return Promise.resolve({
      rev: String(srv.rev), index: fx.doc.index, variables: fx.doc.variables, components: fx.doc.components, styles: fx.doc.styles, gaps: [],
      paths: all.map(([p]) => p),
      boards: all.filter(([p, b]) => known?.[p] !== b.key).map(([p, b]) => ({ id: b.id, page: b.page, path: p, key: b.key, text: b.text, v1: b.v1 })),
    })
  }
  return {
    trpc: {
      design: {
        canvasRev: { useQuery: () => ({ data: { rev: String(useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f) }, () => srv.rev)), boards: srv.boards.size } }) },
        canvasFontCss: { useQuery: () => ({ data: { css: "" } }) },
        canvasBoardSave: { useMutation: () => ({ mutateAsync: async (i: { id: string; text: string }) => { calls.save.push(i); putBoard(i.id, i.text); bump(); return { path: pathOf(i.id), text: i.text, warnings: 0 } } }) },
        canvasPlace: { useMutation: () => ({ mutateAsync: async (i: { moves: Array<{ id: string; x: number; y: number; section?: string | null }> }) => {
          place.calls.push(i.moves)
          if (place.wait) await place.wait
          if (place.fail) throw new Error("no room")
          const keys: Record<string, string> = {}
          for (const m of i.moves) {
            const old = srv.boards.get(pathOf(m.id))!
            const [head, ...rest] = old.text.split("\n")
            const h = { ...JSON.parse(head!), x: m.x, y: m.y } as Record<string, unknown>
            if (m.section === null) delete h.section; else if (m.section) h.section = m.section
            const { v, kind, id, name, page, x, y, screen, dev, section, ...more } = h
            putBoard(m.id, [JSON.stringify({ v, kind, id, name, page, x, y, ...(screen ? { screen } : {}), ...(dev ? { dev } : {}), ...(section ? { section } : {}), ...more }), ...rest].join("\n"))
            keys[pathOf(m.id)] = srv.boards.get(pathOf(m.id))!.key
          }
          srv.rev++
          return { rev: String(srv.rev), keys, moved: i.moves.length }
        } }) },
        canvasImportJson: { useMutation: () => ({ mutateAsync: async () => ({ boards: 1 }) }) },
        canvasLinksSync: { useMutation: () => ({ mutateAsync: async () => ({ screens: [], journeys: [], skipped: [] }) }) },
        canvasLinkChecks: { useQuery: () => ({ data: { findings: [], suggestions: [] } }) },
        links: { useQuery: () => ({ data: undefined, isLoading: false, isError: false }) },
      },
      designFigma: { fontCss: { useQuery: () => ({ data: undefined }) } },
      useUtils: () => ({ design: {
        canvasDoc: { fetch: (input: { known?: Record<string, string> }) => doc(input.known) },
        canvasMedia: { fetch: (input: { refs: string[] }) => { calls.media.push(input.refs); return Promise.resolve({ media: Object.fromEntries(input.refs.map((r) => [r, fixtureMedia(r) ?? ""])) }) } },
        canvasRev: { invalidate: async () => undefined },
        canvasLinkChecks: { invalidate: async () => undefined },
        links: { invalidate: async () => undefined },
      } }),
    },
  }
})
import { CanvasEditor } from "./canvas-editor"

describe("the editor container keeps in step with the server", () => {
  let host: HTMLDivElement
  let root: Root
  beforeEach(() => {
    place.calls.length = 0; place.wait = null; place.fail = false
    srv.rev = 1; srv.boards.clear(); calls.doc.length = 0; calls.media.length = 0; calls.save.length = 0; keyCount.n = 0
    for (const b of fx.doc.boards) if (b.header.page === "0:1") putBoard(b.header.id, serializeBoard(b))
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} })
    host = document.createElement("div")
    document.body.appendChild(host)
    root = createRoot(host)
  })
  afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals() })

  const q = (sel: string) => host.querySelector(sel) as HTMLElement | null
  const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 30)) })
  const mount = async (chatId?: string) => { await act(async () => root.render(<CanvasEditor projectId="p" chatId={chatId} />)); await settle() }
  const setValue = (el: HTMLInputElement, v: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, v)
    el.dispatchEvent(new Event("input", { bubbles: true }))
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
  })
  const pickLayer = (id: string) => act(async () => { (Array.from(host.querySelectorAll("[data-testid=canvas-layer]")).find((l) => (l as HTMLElement).dataset.layerId === id) as HTMLElement).click() })

  it("after Save the board is clean again: the button goes, the dot goes, the next server change is taken", async () => {
    await mount()
    expect(q("[data-testid=canvas-saved]")).not.toBeNull()
    await pickLayer("1:3")
    await setValue(q("[data-testid='canvas-field-X']") as HTMLInputElement, "77")
    expect((q("[data-testid=canvas-save]") as HTMLButtonElement).disabled).toBe(false)
    expect(host.textContent).toContain("•")
    await act(async () => { q("[data-testid=canvas-save]")!.click() })
    await settle()
    expect(calls.save.length).toBe(1)
    expect(q("[data-testid=canvas-save]")).toBeNull()
    expect(q("[data-testid=canvas-saved]")).not.toBeNull()
    expect(host.textContent).not.toContain("•")
    // an agent changes board 3:1 on the server: its new text is adopted, the saved board keeps the edit
    const other = fx.board("3:1")
    putBoard("3:1", serializeBoard({ ...other, nodes: other.nodes.map((n) => (n.id === "3:6" ? { ...n, characters: "changed on the server" } : n)) }))
    await act(async () => { bump() })
    await settle()
    expect(host.textContent).toContain("changed on the server")
    expect((q("[data-id='1:3']") as HTMLElement).style.left).toBe("77px")
  })

  it("a poll after a change asks for the boards held (their keys) and gets back only the changed one", async () => {
    await mount()
    expect(calls.doc[0]).toEqual({})
    const before = calls.doc.length
    putBoard("3:1", serializeBoard({ ...fx.board("3:1"), nodes: fx.board("3:1").nodes.map((n) => (n.id === "3:6" ? { ...n, characters: "text changed" } : n)) }))
    await act(async () => { bump() })
    await settle()
    expect(calls.doc.length).toBe(before + 1)
    const known = calls.doc.at(-1)!
    expect(Object.keys(known).length).toBe(5)
    expect(known[pathOf("1:1")]).toBeDefined()
    // no change on the server: the revision is the same, nothing is fetched
    await act(async () => { subs.forEach((f) => f()) })
    await settle()
    expect(calls.doc.length).toBe(before + 1)
  })

  it("a board with unsaved edits is not replaced by the server's new version", async () => {
    await mount()
    await pickLayer("1:3")
    await setValue(q("[data-testid='canvas-field-X']") as HTMLInputElement, "99")
    putBoard("1:1", serializeBoard({ ...fx.board("1:1"), nodes: fx.board("1:1").nodes.map((n) => (n.id === "1:3" ? { ...n, x: 5 } : n)) }))
    await act(async () => { bump() })
    await settle()
    expect((q("[data-id='1:3']") as HTMLElement).style.left).toBe("99px")
    expect(host.textContent).toContain("•")
  })

  it("a board that is gone from the server goes from the canvas; images are asked for by ref, once", async () => {
    await mount()
    expect(calls.media.flat()).toEqual(["media/fixture-wide.png"])
    srv.boards.delete(pathOf("5:1"))
    await act(async () => { bump() })
    await settle()
    expect(q("[data-board-wrap='5:1']")).toBeNull()
    expect(q("[data-board-wrap='4:1']")).not.toBeNull()
    expect(calls.media.length).toBe(1)
  })
  it("what an agent drew shows as a note with «Отменить»; undo takes it back and the board is then unsaved", async () => {
    await mount()
    expect(q("[data-testid=canvas-agent]")).toBeNull()
    const other = fx.board("3:1")
    putBoard("3:1", serializeBoard({ ...other, nodes: other.nodes.map((n) => (n.id === "3:6" ? { ...n, characters: "drawn by the agent" } : n)) }))
    await act(async () => { bump() })
    await settle()
    expect(host.textContent).toContain("drawn by the agent")
    expect(q("[data-testid=canvas-agent]")!.textContent).toContain(other.header.name)
    await act(async () => { q("[data-testid=canvas-agent-undo]")!.click() })
    expect(host.textContent).not.toContain("drawn by the agent")
    expect(q("[data-testid=canvas-agent]")).toBeNull()
    expect(host.textContent).toContain("•") // the old text differs from what the server holds: the owner can save it back
  })

  it("«Утвердить» saves the board with the other status (approved or draft); the same button goes back", async () => {
    await mount()
    const first = q("[data-testid=canvas-approve]")!.dataset.approved === "true" ? "approved" : "draft"
    const other = first === "approved" ? "draft" : "approved"
    await act(async () => { q("[data-testid=canvas-approve]")!.click() })
    await settle()
    expect(calls.save.length).toBe(1)
    expect(JSON.parse(calls.save[0]!.text.split("\n")[0]!).status).toBe(other)
    expect(q("[data-testid=canvas-approve]")!.dataset.approved).toBe(String(other === "approved"))
    await act(async () => { q("[data-testid=canvas-approve]")!.click() })
    await settle()
    expect(JSON.parse(calls.save[1]!.text.split("\n")[0]!).status).toBe(first)
  })

  it("«Спросить ИИ» sends the request to the project chat with the screen and the selection named in it", async () => {
    sent.length = 0
    await mount("chat-1")
    await pickLayer("1:3")
    const input = q("[data-testid=canvas-ask-input]") as HTMLInputElement
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Сделай крупнее")
      input.dispatchEvent(new Event("input", { bubbles: true }))
    })
    await act(async () => { q("[data-testid=canvas-ask-send]")!.click() })
    await settle()
    expect(sent).toHaveLength(1)
    expect(sent[0]![0]).toBe("chat-1")
    expect(sent[0]![1]).toContain("1:3")
    expect(sent[0]![1]).toContain("Сделай крупнее")
    expect(sent[0]![1]).toContain(fx.board("1:1").header.name)
  })

  it("«Разложить по секциям» frames the screens at once, keeps it on the server without «Сохранить», and fetches nothing again", async () => {
    await mount()
    expect(q("[data-testid=canvas-section]")).toBeNull()
    await act(async () => { q("[data-testid=canvas-arrange]")!.click() })
    await settle()
    expect(place.calls).toHaveLength(1)
    expect(new Set(place.calls[0]!.map((m) => m.id))).toEqual(new Set(["1:1", "2:1", "3:1", "4:1", "5:1"]))
    expect(host.querySelectorAll("[data-testid=canvas-section]")).toHaveLength(5)
    expect(host.querySelectorAll("[data-testid=canvas-section-row]")).toHaveLength(5)
    // it is no edit: nothing to save, and the server's own answer is not read anew
    expect(q("[data-testid=canvas-save]")).toBeNull()
    expect(q("[data-testid=canvas-saved]")).not.toBeNull()
    await act(async () => { bump() })
    await settle()
    expect(Object.values(calls.doc.at(-1)!)).toEqual([...srv.boards.values()].map((b) => b.key))
    expect(host.querySelectorAll("[data-testid=canvas-section]")).toHaveLength(5)
  })

  it("an agent's change that arrives while the places are on their way keeps them; a refusal puts the boards back", async () => {
    await mount()
    let go: () => void = () => {}
    place.wait = new Promise((r) => { go = r })
    const at = () => q("[data-board-wrap='3:1']")!.style.left
    const before = at()
    await act(async () => { q("[data-testid=canvas-arrange]")!.click() })
    await settle()
    const placed = at()
    expect(placed).not.toBe(before)
    putBoard("3:1", serializeBoard({ ...fx.board("3:1"), nodes: fx.board("3:1").nodes.map((n) => (n.id === "3:6" ? { ...n, characters: "drawn meanwhile" } : n)) }))
    await act(async () => { bump() })
    await settle()
    expect(host.textContent).toContain("drawn meanwhile")
    expect(at()).toBe(placed)
    place.fail = true
    await act(async () => { go() })
    await settle()
    expect(q("[data-board-wrap='1:1']")!.style.left).toBe(`${fx.board("1:1").header.x}px`)
    expect(q("[data-testid=canvas-save]")).toBeNull()
  })

  it("without a chat the bar is off and says so", async () => {
    await mount()
    expect((q("[data-testid=canvas-ask-input]") as HTMLInputElement).disabled).toBe(true)
  })
})
