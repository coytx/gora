import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { expandPastedMentions } from "../pasted-mentions"

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "pasted-")) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

function paste(session: string, name: string, text: string): string {
  const dir = join(root, session, "pasted")
  mkdirSync(dir, { recursive: true })
  const file = join(dir, name)
  writeFileSync(file, text)
  return file
}
const token = (kind: string, file: string, size = 5) => `@[${kind}:${size}:hello wor...|${file}]`

describe("expandPastedMentions", () => {
  it("puts the text of a chat's own pasted file into the prompt", () => {
    const file = paste("sub1", "a.txt", "line one\nline two")
    const out = expandPastedMentions(`look ${token("pasted", file)} please`, { sessionsRoot: root, ownSubChatIds: ["sub1"] })
    expect(out).toContain("line one\nline two")
    expect(out).not.toContain("@[pasted:")
    expect(out).toContain("please")
  })

  it("reads a paste filed under the composer's temporary id of a new chat", () => {
    const file = paste("new-chat-1700000000000", "a.txt", "temp text")
    expect(expandPastedMentions(token("pasted", file), { sessionsRoot: root, ownSubChatIds: ["sub1"] })).toContain("temp text")
  })

  it("reads the chat-history kind the same way", () => {
    const file = paste("sub1", "chat-history-ab12.md", "# the conversation")
    expect(expandPastedMentions(token("chatHistory", file), { sessionsRoot: root, ownSubChatIds: ["sub1"] })).toContain("# the conversation")
  })

  it("never reads another chat's paste or a path outside the sessions folder", () => {
    const other = paste("sub9", "a.txt", "secret of another chat")
    const outside = join(root, "outside.txt")
    writeFileSync(outside, "outside")
    for (const file of [other, outside, "/etc/hostname", "/Users/someone/pasted.txt"]) {
      const out = expandPastedMentions(token("pasted", file), { sessionsRoot: root, ownSubChatIds: ["sub1"] })
      expect(out).not.toContain("secret of another chat")
      expect(out).not.toContain("outside")
      expect(out).toContain("could not be read on the server")
    }
  })

  it("says so when the file is not on this machine", () => {
    const out = expandPastedMentions(token("pasted", "/Users/owner/Library/claude-sessions/x/pasted/p.txt", 99), { sessionsRoot: root, ownSubChatIds: ["x"] })
    expect(out).toContain("could not be read on the server")
    expect(out).toContain("99 characters")
  })

  it("inlines the head of a long paste and copies the file into the turn's own folder", () => {
    const file = paste("new-chat-1", "big.txt", "x".repeat(50))
    const out = expandPastedMentions(token("pasted", file), { sessionsRoot: root, ownSubChatIds: ["sub1"], subChatId: "sub1", limit: 10 })
    expect(out).toContain("xxxxxxxxxx\n[truncated]")
    const copy = join(root, "sub1", "pasted", "big.txt")
    expect(out).toContain(copy)
    expect(readFileSync(copy, "utf-8")).toHaveLength(50)
  })

  it("leaves a prompt without such tokens alone", () => {
    const prompt = "plain @[file:local:a.ts] text"
    expect(expandPastedMentions(prompt, { sessionsRoot: root, ownSubChatIds: [] })).toBe(prompt)
  })
})
