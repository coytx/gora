import { describe, expect, it, vi } from "vitest"
import { exportMarkdown, importMarkdown } from "./diary-portable"

describe("diary Markdown in the browser", () => {
  it("sends the picked files to the server by content", async () => {
    const call = vi.fn(async () => ({ canceled: false, entries: [] }))
    await importMarkdown(call, { spaceId: "s1" }, { pick: async () => [{ name: "a.md", text: async () => "# A" }] })
    expect(call).toHaveBeenCalledWith("mutation", "diary.importMarkdownFiles", { spaceId: "s1", files: [{ name: "a.md", content: "# A" }] })
  })

  it("does nothing when the picker is closed", async () => {
    const call = vi.fn()
    expect(await importMarkdown(call, {}, { pick: async () => [] })).toEqual({ canceled: true, entries: [] })
    expect(call).not.toHaveBeenCalled()
  })

  it("downloads one entry as .md and a space as .zip", async () => {
    const save = vi.fn()
    const call = vi.fn(async () => ({ files: [{ path: "a.md", content: "# A", assets: [] }], warnings: [] }))
    await exportMarkdown(call, { entryId: "e1" }, { save })
    await exportMarkdown(call, { spaceId: "s1" }, { save })
    expect(save.mock.calls.map(([name]) => name)).toEqual(["a.md", "notes.zip"])
  })
})
