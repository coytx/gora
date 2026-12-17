import { describe, expect, it, vi } from "vitest"
import { UPLOAD_MAX_BYTES, collectDropped, dragHasFiles, toBase64, uploadItems, uploadTargetDir, type UploadChunkRequest, type UploadTransport } from "./project-upload-client"

function fakeFile(name: string, text: string, size = text.length): File {
  const file = new File([text], name)
  if (size !== text.length) Object.defineProperty(file, "size", { value: size })
  return file
}

function transport(fail: (request: UploadChunkRequest, call: number) => unknown = () => null) {
  const calls: UploadChunkRequest[] = []
  let n = 0
  const api: UploadTransport = {
    chunk: vi.fn(async (request) => {
      calls.push(request)
      const error = fail(request, n++)
      if (error) throw error
      return { received: request.offset, done: false }
    }),
    discard: vi.fn(async () => ({})),
  }
  return { api, calls }
}

describe("uploadItems", () => {
  it("sends a file in chunks into the folder and reports progress", async () => {
    const { api, calls } = transport()
    const progress = vi.fn()
    const summary = await uploadItems([{ file: fakeFile("a.txt", "abcdefg"), relativeDir: "" }], { dir: "docs", transport: api, chunkBytes: 3, onProgress: progress })
    expect(calls.map((c) => [c.offset, atob(c.base64)])).toEqual([[0, "abc"], [3, "def"], [6, "g"]])
    expect(new Set(calls.map((c) => c.uploadId)).size).toBe(1)
    expect(calls.every((c) => c.dir === "docs" && c.name === "a.txt" && c.size === 7)).toBe(true)
    expect(summary).toEqual({ uploaded: ["a.txt"], failed: [], cancelled: false })
    expect(progress).toHaveBeenLastCalledWith(expect.objectContaining({ filesDone: 1, files: 1, bytesSent: 7, bytes: 7 }))
  })

  it("sends an empty file as one call and keeps the folders of a dropped directory", async () => {
    const { api, calls } = transport()
    const summary = await uploadItems([{ file: fakeFile("e.txt", ""), relativeDir: "set/inner" }], { dir: "", transport: api })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ offset: 0, size: 0, base64: "", relativeDir: "set/inner" })
    expect(summary.uploaded).toEqual(["set/inner/e.txt"])
  })

  it("refuses a file over the limit without sending a byte", async () => {
    const { api, calls } = transport()
    const summary = await uploadItems([{ file: fakeFile("big.bin", "x", UPLOAD_MAX_BYTES + 1), relativeDir: "" }, { file: fakeFile("ok.txt", "ok"), relativeDir: "" }], { dir: "", transport: api })
    expect(summary.failed).toEqual([{ name: "big.bin", reason: "tooBig" }])
    expect(summary.uploaded).toEqual(["ok.txt"])
    expect(calls.map((c) => c.name)).toEqual(["ok.txt"])
  })

  it("repeats a chunk that failed once, drops a file whose upload keeps failing, and goes on", async () => {
    const { api, calls } = transport((request, call) => (call === 0 ? new Error("network") : request.name === "bad.txt" ? Object.assign(new Error("no"), { data: { code: "BAD_REQUEST" } }) : null))
    const summary = await uploadItems([{ file: fakeFile("a.txt", "a"), relativeDir: "" }, { file: fakeFile("bad.txt", "b"), relativeDir: "" }, { file: fakeFile("c.txt", "c"), relativeDir: "" }], { dir: "", transport: api })
    expect(calls.filter((c) => c.name === "a.txt")).toHaveLength(2)
    expect(summary.uploaded).toEqual(["a.txt", "c.txt"])
    expect(summary.failed).toEqual([{ name: "bad.txt", reason: "error", message: "no" }])
    expect(api.discard).toHaveBeenCalledTimes(1)
  })

  it("stops when cancelled", async () => {
    const { api, calls } = transport()
    const controller = new AbortController()
    controller.abort()
    const summary = await uploadItems([{ file: fakeFile("a.txt", "a"), relativeDir: "" }], { dir: "", transport: api, signal: controller.signal })
    expect(summary.cancelled).toBe(true)
    expect(calls).toHaveLength(0)
  })
})

describe("helpers", () => {
  it("encodes bytes as base64", () => {
    expect(toBase64(new TextEncoder().encode("hello"))).toBe("aGVsbG8=")
    expect(toBase64(new Uint8Array(70_000)).length).toBe(Math.ceil(70_000 / 3) * 4)
  })

  it("picks the folder an upload goes to", () => {
    expect(uploadTargetDir(null)).toBe("")
    expect(uploadTargetDir({ path: "src/ui", type: "folder" })).toBe("src/ui")
    expect(uploadTargetDir({ path: "src/ui/a.ts", type: "file" })).toBe("src/ui")
    expect(uploadTargetDir({ path: "a.ts", type: "file" })).toBe("")
  })

  it("tells a drag of files from a drag of the tree's own rows", () => {
    expect(dragHasFiles(["Files", "text/plain"])).toBe(true)
    expect(dragHasFiles(["text/plain"])).toBe(false)
    expect(dragHasFiles(undefined)).toBe(false)
  })

  it("collects loose files, and walks dropped folders through their entries", async () => {
    const a = fakeFile("a.txt", "a")
    const b = fakeFile("b.txt", "b")
    const fileEntry = (file: File) => ({ isFile: true, isDirectory: false, name: file.name, file: (ok: (f: File) => void) => ok(file) })
    let served = false
    const folder = { isFile: false, isDirectory: true, name: "set", createReader: () => ({ readEntries: (ok: (e: unknown[]) => void) => { ok(served ? [] : [fileEntry(b)]); served = true } }) }
    const items = [
      { kind: "file", webkitGetAsEntry: () => fileEntry(a) },
      { kind: "file", webkitGetAsEntry: () => folder },
    ]
    const out = await collectDropped({ items: items as never, files: [a] as never })
    expect(out.map((i) => `${i.relativeDir}|${i.file.name}`)).toEqual(["|a.txt", "set|b.txt"])
    expect((await collectDropped({ items: [] as never, files: [a, b] as never })).map((i) => i.file.name)).toEqual(["a.txt", "b.txt"])
  })
})
