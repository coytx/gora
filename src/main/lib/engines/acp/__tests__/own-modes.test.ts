/** Plan mode on the engines with modes of their own (Codex, Kimi, Cursor): their read-only mode, the way back, and the permission policy. */
import { describe, expect, it, vi } from "vitest"
import { applyAcpMode, turnPolicy } from "../modes"
import { decideToolPermission } from "../permissions"

vi.mock("../../../acp-agents/capabilities", () => ({ readAcpCaps: () => null }))

const session = () => {
  const setSessionMode = vi.fn(async (_params: { modeId: string }) => ({}))
  const provider = { model: { sessionId: "s1", connection: { setSessionMode } }, getSessionId: () => "s1" } as never
  return { provider, sent: () => setSessionMode.mock.calls.map(([params]) => params.modeId) }
}

describe("own-mode engines", () => {
  it("Codex: plan selects read-only, agent mode puts it back, a chat that never planned is left alone", async () => {
    const { provider, sent } = session()
    expect(await applyAcpMode(provider, { engine: "codex", mode: "agent", spec: null })).toEqual({ modeId: null, readOnly: false })
    expect(await applyAcpMode(provider, { engine: "codex", mode: "plan", spec: null })).toEqual({ modeId: "read-only", readOnly: true })
    await applyAcpMode(provider, { engine: "codex", mode: "agent", spec: null })
    expect(sent()).toEqual(["read-only", "agent"])
  })

  it("Kimi: plan is sent on every plan turn (the agent can leave it itself); a resumed session is put back to default", async () => {
    const { provider, sent } = session()
    await applyAcpMode(provider, { engine: "kimi", mode: "agent", spec: null })
    await applyAcpMode(provider, { engine: "kimi", mode: "agent", spec: null })
    await applyAcpMode(provider, { engine: "kimi", mode: "plan", spec: null })
    await applyAcpMode(provider, { engine: "kimi", mode: "plan", spec: null })
    expect(sent()).toEqual(["default", "plan", "plan"])
  })

  it("refuses commands and edits in plan mode, and Codex's request for a wider sandbox", () => {
    for (const engine of ["codex", "kimi", "cursor"]) {
      const policy = turnPolicy(engine, null, "plan", true)
      for (const kind of ["edit", "execute", "delete"]) expect(decideToolPermission(policy, kind).allow).toBe(false)
      expect(decideToolPermission(policy, "read").allow).toBe(true)
    }
    expect(decideToolPermission(turnPolicy("codex", null, "plan", true), "other").allow).toBe(false)
    expect(decideToolPermission(turnPolicy("codex", null, "agent", false), "execute").allow).toBe(true)
  })
})
