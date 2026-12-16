// @vitest-environment jsdom
import { createStore, Provider } from "jotai"
import React, { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"

vi.mock("../../contexts/WindowContext", () => ({ getWindowId: () => "main" }))

import { dockScopeFor, useDock, useDockChatContent, useDockScope, type UseDock } from "./use-dock"
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: Array<() => void> = []
afterEach(() => {
  cleanups.splice(0).forEach((fn) => fn())
  localStorage.clear()
})

function mount(projectId: string, chatId: string) {
  const store = createStore()
  const out: { dock?: UseDock; content?: ReturnType<typeof useDockChatContent>[0] } = {}
  function Probe() {
    useDockScope({ projectId, chatId, hasWorktree: true })
    out.dock = useDock()
    out.content = useDockChatContent(chatId)[0]
    return null
  }
  const el = document.createElement("div")
  const root = createRoot(el)
  act(() => root.render(<Provider store={store}><Probe /></Provider>))
  cleanups.push(() => act(() => root.unmount()))
  return out
}

it("dockScopeFor keys Hub as `hub` and drops chat context there", () => {
  expect(dockScopeFor({ projectId: "p", chatId: "c", hub: true, hasWorktree: true })).toEqual({
    projectKey: "hub",
    chatId: null,
    ctx: { hub: true, hasWorktree: false, hasPlan: false, hasStructure: false, hasArtifact: false },
  })
  expect(dockScopeFor({ projectId: "p", chatId: "c", hasPlan: true }).projectKey).toBe("p")
})

it("an artifact card opens «Артефакт» for the chat that has no record yet: the open applies and writes the record", () => {
  const out = mount("p1", "c1")
  expect(out.dock!.ctx.hasArtifact).toBe(false)
  let result: ReturnType<UseDock["openPanel"]> | undefined
  act(() => {
    result = out.dock!.openPanel("artifact", { reveal: { kind: "artifact", assetId: "a1b2c3" } })
  })
  expect(result?.shown).toBe(true)
  expect(out.content!.artifact?.assetId).toBe("a1b2c3")
  expect(out.dock!.view.right.open).toBe(true)
  // without the reveal there is nothing to show: the tab does not apply
  act(() => {
    out.dock!.closeDock("right")
  })
  expect(out.dock!.openPanel("artifact").shown).toBe(false)
})

it("useDock follows the provided scope and its actions change the view", () => {
  const out = mount("p1", "c1")
  expect(out.dock!.projectKey).toBe("p1")
  // open by default: the session panel is on screen, «Файлы» is not yet
  expect(out.dock!.view.right.open).toBe(true)
  expect(out.dock!.isShown("files")).toBe(false)
  act(() => {
    out.dock!.openPanel("files", { reveal: { kind: "file", path: "src/a.ts" } })
  })
  expect(out.dock!.view.right.upper.active).toBe("files")
  expect(out.dock!.isShown("files")).toBe(true)
  expect(out.content!.files?.openFile).toBe("src/a.ts")
  act(() => {
    out.dock!.togglePanel("files")
  })
  expect(out.dock!.view.right.open).toBe(false)
  act(() => {
    out.dock!.togglePanel("terminal")
    out.dock!.resize({ sections: { terminal: 300 } })
    out.dock!.maximize("right")
  })
  expect(out.dock!.view.right.open).toBe(true)
  expect(out.dock!.state.maximized).toBe("right")
  expect(out.dock!.layout.sections.terminal).toEqual({ open: true, height: 300 })
  act(() => {
    out.dock!.toggleSection("terminal")
  })
  expect(out.dock!.isShown("terminal")).toBe(false)
  act(() => {
    out.dock!.maximize(null)
    out.dock!.reset("terminal")
  })
  expect(out.dock!.state.maximized).toBeNull()
  expect(out.dock!.layout.sections.terminal).toEqual({ open: false, height: 280 })
})
