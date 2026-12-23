import { afterEach, describe, expect, it, vi } from "vitest"
import { connectCdp } from "../screenshot-tool"

class FakeSocket {
  static OPEN = 1
  static last: FakeSocket
  readyState = 1
  onopen?: () => void
  onclose?: () => void
  onerror?: () => void
  onmessage?: (e: { data: string }) => void
  constructor() { FakeSocket.last = this; queueMicrotask(() => this.onopen?.()) }
  send() { /* a closed socket drops it silently */ }
  close() { this.readyState = 3; this.onclose?.() }
}
afterEach(() => vi.unstubAllGlobals())

describe("the browser goes away in the middle of a picture", () => {
  it("rejects what was asked before and after, instead of waiting for ever", async () => {
    vi.stubGlobal("WebSocket", FakeSocket)
    const cdp = await connectCdp("ws://x")
    const before = cdp.send("Page.enable")
    FakeSocket.last.close()
    await expect(before).rejects.toThrow("browser closed")
    await expect(cdp.send("Page.captureScreenshot")).rejects.toThrow("browser closed")
  })
})
