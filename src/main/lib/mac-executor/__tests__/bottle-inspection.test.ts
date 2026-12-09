import { gzipSync } from "node:zlib"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { inspectBottleArchive } from "../capabilities/bottle-inspection"

function entry(name: string, text: string, type = "0", link = "") {
  const header = Buffer.alloc(512), data = Buffer.from(text)
  header.write(name); header.write("0000644\0", 100); header.write(data.length.toString(8).padStart(11, "0") + "\0", 124); header.fill(32, 148, 156); header.write(type, 156); header.write(link, 157); header.write("ustar\0", 257)
  header.write(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0") + "\0 ", 148)
  return Buffer.concat([header, data, Buffer.alloc((512 - data.length % 512) % 512)])
}
describe("bounded official bottle inspection", () => {
  it("checks non-block-aligned entries and detects control payload without extraction", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bottle-inspect-test-")), path = join(dir, "sample.bottle.tar.gz")
    try {
      await writeFile(path, gzipSync(Buffer.concat([entry("sample/1.0/bin/sample", "binary"), entry("sample/1.0/.brew/sample.rb", "class Sample < Formula\nend"), Buffer.alloc(1024)])))
      expect(await inspectBottleArchive(path, "sample", new AbortController().signal)).toEqual({ containsAgentControl: false })
      await writeFile(path, gzipSync(Buffer.concat([entry("sample/1.0/agent.sh", "gora executor relay"), Buffer.alloc(1024)])))
      expect(await inspectBottleArchive(path, "sample", new AbortController().signal)).toEqual({ containsAgentControl: true })
    } finally { await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
  })
  it.each([entry("../escape", "x"), entry("sample/1.0/bin/link", "", "2", "../../../../outside")])("rejects escaping paths and links", async bytes => {
    const dir = await mkdtemp(join(tmpdir(), "bottle-escape-test-")), path = join(dir, "sample.bottle.tar.gz")
    try { await writeFile(path, gzipSync(Buffer.concat([bytes, Buffer.alloc(1024)]))); await expect(inspectBottleArchive(path, "sample", new AbortController().signal)).rejects.toThrow() } finally { await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
  })
})
