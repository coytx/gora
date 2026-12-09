import { mkdtemp, readFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { describe, expect, it } from "vitest"
import { LocalExecutorAuditLog } from "../audit"
import { BrowserCapability } from "../capabilities/browser"
import { UiCapability } from "../capabilities/ui"

describe("redacted UI/browser final outcomes", () => {
  it("records success, native failure and cancellation once without payloads", async () => {
    const directory = await mkdtemp(join(tmpdir(), "executor-outcome-test-")), path = join(directory, "audit.jsonl"), audit = new LocalExecutorAuditLog({ filePath: path })
    const scope: any = { scopes: ["ui.app", "ui.browser"], uiTargets: [{ bundleId: "com.example.Editor" }] }, grant: any = { grantId: "grant", serverId: "srv", profileId: "profile", deviceId: "mac", taskId: "task", runId: "run", chatId: "chat", lineageRoot: ["root"], scopes: scope.scopes }
    const grants: any = { getStatus: () => ({ ok: true, grant: { grant, sessionId: "session" } }), registerOwnedWork: () => () => {} }
    const cmd = (id: string, op: string, args: unknown): any => ({ version: 1, kind: "cmd", commandId: id, grantId: "grant", sessionId: "session", taskId: "task", runId: "run", agentPath: ["root"], scope: op.startsWith("browser.") ? "ui.browser" : "ui.app", op, args })
    const ui = new UiCapability({ grants, audit, permissions: { check: () => true }, native: { windows: async () => [{ id: 1, bundleId: "com.example.Editor", x: 0, y: 0, width: 100, height: 100 }], click: async () => {}, input: async () => { throw new Error("secret typed text") }, screenshot: async () => ({ bytes: Buffer.from("secret pixels"), width: 100, height: 100 }) } })
    try {
      await ui.execute(cmd("click-success", "ui.click", { bundleId: "com.example.Editor", x: 5, y: 5 }), scope)
      await ui.execute(cmd("type-failure", "ui.type", { bundleId: "com.example.Editor", text: "secret typed text" }), scope)
      const abort = new AbortController(); abort.abort()
      await ui.execute(cmd("click-cancel", "ui.click", { bundleId: "com.example.Editor", x: 5, y: 5 }), scope, { signal: abort.signal, emit: () => {} })
      const browser = new BrowserCapability({ grants, audit, createPane: async () => ({ navigate: async () => { throw new Error("secret url") }, click: async () => ({}), type: async () => ({}), screenshot: async () => "secret pixels", close() {} }) })
      await browser.execute(cmd("browser-failure", "browser.navigate", { url: "https://secret.example/private" }), scope)
      const records = await audit.list()
      expect(records.map(r => [r.commandId, r.event])).toEqual(expect.arrayContaining([["click-success", "cmd.completed"], ["type-failure", "cmd.failed"], ["click-cancel", "cmd.cancelled"], ["browser-failure", "cmd.failed"]]))
      expect(records).toHaveLength(4)
      expect(await readFile(path, "utf8")).not.toMatch(/secret typed|secret pixels|secret\.example|secret url|argumentDigest/)
    } finally { await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
  })
})
