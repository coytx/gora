/** `sharedFiles.write` takes the whole file as base64: a large one must pass the input check. */
import { describe, expect, it } from "vitest"
import type { SharedFileIndex } from "../../../../../server/finder/shared-files"
import { createHeadlessContext, router } from "../../index"
import { createSharedFilesRouter } from "../finder"

describe("sharedFiles.write", () => {
  const written: Buffer[] = []
  const index = { writeIfVersion: async (_id: string, _version: string, data: Buffer) => { written.push(data); return {} } }
  const app = router({ sharedFiles: createSharedFilesRouter(() => index as unknown as SharedFileIndex) })
  const caller = app.createCaller(createHeadlessContext("test"))
  const write = (base64: string) => caller.sharedFiles.write({ id: "00000000-0000-4000-8000-000000000000", expectedVersion: "0".repeat(64), base64 })

  it.each([0, 1, 2, 3, 6 * 1024 * 1024, 6 * 1024 * 1024 + 1, 20 * 1024 * 1024])("writes %i bytes as they are", async (size) => {
    const data = Buffer.alloc(size, 7)
    await write(data.toString("base64"))
    expect(written.pop()!.equals(data)).toBe(true)
  }, 60_000)

  it.each(["A", "AAA", "A===", "AA=A", "====", "AA A", "AA==AAAA", "AAA-"])("refuses %s", async (bad) => {
    await expect(write(bad)).rejects.toMatchObject({ code: "BAD_REQUEST" })
  })
})
