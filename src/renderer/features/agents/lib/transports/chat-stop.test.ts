import { describe, expect, it } from "vitest"
import { bindChatStop, stopKeepingHelpers, stopIntent } from "./chat-stop"

describe("what a Stop tells the server about the main chat's helpers", () => {
  it("is known while the stream is aborted, through the transport too, and gone afterwards", async () => {
    const seen: Array<boolean | undefined> = []
    const chat = { stop: async () => { seen.push(stopIntent("sub")) } }
    bindChatStop(chat, () => ({ stopViewer: () => { seen.push(stopIntent("sub")); return true } }))
    await stopKeepingHelpers("sub", true, () => chat.stop())
    await stopKeepingHelpers("sub", false, () => chat.stop())
    await chat.stop()
    expect(seen).toEqual([true, true, false, false, undefined, undefined])
  })
})
