// @vitest-environment jsdom
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

const fake = vi.hoisted(() => ({ calls: [] as string[], unlock: vi.fn() }))
vi.mock("../../../lib/trpc", () => {
  const idle = { useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }) }
  const query = (name: string) => ({ invalidate: async () => { fake.calls.push(name) } })
  return {
    trpc: {
      // Some query on the screen never answers
      useUtils: () => ({ invalidate: () => { fake.calls.push("all"); return new Promise(() => {}) }, projects: { privateLockStatus: query("status"), list: query("list") } }),
      projects: { privateLockUnlock: { useMutation: () => ({ mutateAsync: fake.unlock, isPending: false }) }, privateLockSetup: idle, privateLockChange: idle },
    },
  }
})
import { PrivateLockDialog } from "../private-lock"

let root: Root
let host: HTMLDivElement
beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  fake.calls = []
  fake.unlock.mockReset()
  host = document.body.appendChild(document.createElement("div"))
  root = createRoot(host)
})
afterEach(() => { act(() => root.unmount()); host.remove() })

const enter = async (pin: string) => {
  const input = document.querySelector<HTMLInputElement>("#private-pin")!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, pin)
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
  await act(async () => { input.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })) })
}

it("opens the project once the lock and the project list are read, without waiting for every other query", async () => {
  fake.unlock.mockResolvedValue({ ok: true })
  const onDone = vi.fn(() => { fake.calls.push("done") }), onOpenChange = vi.fn()
  await act(async () => root.render(<PrivateLockDialog mode="unlock" open onOpenChange={onOpenChange} onDone={onDone} />))
  await enter("1234")
  expect(onOpenChange).toHaveBeenCalledWith(false)
  expect(fake.calls).toEqual(["status", "list", "done", "all"])
})

it("stays open after a wrong code", async () => {
  fake.unlock.mockResolvedValue({ ok: false, reason: "wrong", attemptsLeft: 2, retryAfterSec: 0 })
  const onDone = vi.fn(), onOpenChange = vi.fn()
  await act(async () => root.render(<PrivateLockDialog mode="unlock" open onOpenChange={onOpenChange} onDone={onDone} />))
  await enter("9999")
  expect(onDone).not.toHaveBeenCalled()
  expect(onOpenChange).not.toHaveBeenCalled()
  expect(fake.calls).toEqual([])
})
