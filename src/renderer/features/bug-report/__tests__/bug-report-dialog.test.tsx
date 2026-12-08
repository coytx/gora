// @vitest-environment jsdom
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { Provider } from "jotai"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { appStore } from "../../../lib/jotai-store"

vi.mock("../../../lib/trpc", () => ({ trpc: { updates: { list: { useQuery: () => ({ data: { serverVersion: "0.0.115" } }) } } } }))
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

import { BugReportHost } from "../bug-report-dialog"
import { bugReportRequestAtom, openBugReport, resetBugReportStateForTest } from "../bug-report-state"

const openExternal = vi.fn().mockResolvedValue(undefined)
const menuHandlers: Array<() => void> = []
let root: Root | null = null

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)) })
const dialog = () => document.querySelector("[data-bug-report]")
const submitButton = () => Array.from(document.querySelectorAll("button")).find((b) => /GitHub/.test(b.textContent ?? "")) as HTMLButtonElement
function type(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value)
  el.dispatchEvent(new Event("input", { bubbles: true }))
}

describe("BugReportHost", () => {
  beforeEach(async () => {
    resetBugReportStateForTest()
    appStore.set(bugReportRequestAtom, null)
    openExternal.mockClear()
    menuHandlers.length = 0
    Object.defineProperty(window, "desktopApi", { configurable: true, value: { platform: "darwin", arch: "arm64", getVersion: async () => "0.0.115", openExternal, onShortcutReportBug: (cb: () => void) => { menuHandlers.push(cb); return () => {} } } })
    ;(window as { goraWeb?: unknown }).goraWeb = undefined
    root = createRoot(document.body.appendChild(document.createElement("div")))
    await act(async () => root!.render(<Provider store={appStore}><BugReportHost /></Provider>))
  })
  afterEach(async () => {
    await act(async () => root?.unmount())
    root = null
    document.body.innerHTML = ""
  })

  it("is closed until asked and opens from the Help menu event", async () => {
    expect(dialog()).toBeNull()
    await act(async () => menuHandlers[0]!())
    expect(dialog()).not.toBeNull()
  })

  it("fills the environment, keeps the error off by default and opens the prefilled URL with it once ticked", async () => {
    await act(async () => openBugReport("Error: bad\n at /Users/rog/x.ts:1"))
    await flush()
    expect(document.querySelector("[data-bug-env]")?.textContent).toContain("macOS (arm64)")
    expect(document.querySelector("[data-bug-env]")?.textContent).toContain("0.0.115")
    expect(document.querySelector("[data-bug-error-preview]")).toBeNull()
    expect(submitButton().disabled).toBe(true)
    await act(async () => { type(document.querySelector("input")!, "Crash on start"); type(document.querySelectorAll("textarea")[0]!, "It closes") })
    expect(submitButton().disabled).toBe(false)
    await act(async () => (document.querySelector("[role=checkbox]") as HTMLElement).click())
    expect(document.querySelector("[data-bug-error-preview]")?.textContent).toBe("Error: bad\n at /Users/~/x.ts:1")
    await act(async () => submitButton().click())
    expect(openExternal).toHaveBeenCalledTimes(1)
    const url = new URL(openExternal.mock.calls[0]![0] as string)
    expect(url.origin + url.pathname).toBe("https://github.com/coytx/gora/issues/new")
    expect(url.searchParams.get("logs")).toBe("Error: bad\n at /Users/~/x.ts:1")
    expect(url.searchParams.get("version")).toBe("0.0.115")
    expect(url.searchParams.get("platform")).toBe("Desktop: macOS (Apple Silicon)")
    expect(appStore.get(bugReportRequestAtom)).toBeNull()
  })

  it("sends no error text when the box stays off", async () => {
    await act(async () => openBugReport("Error: secret"))
    await flush()
    await act(async () => { type(document.querySelector("input")!, "A title"); type(document.querySelectorAll("textarea")[0]!, "Something broke") })
    await act(async () => submitButton().click())
    expect(openExternal).toHaveBeenCalledTimes(1)
    const url = new URL(openExternal.mock.calls[0]![0] as string)
    expect(url.searchParams.get("logs")).toBeNull()
    expect(url.search).not.toContain("secret")
  })
})
