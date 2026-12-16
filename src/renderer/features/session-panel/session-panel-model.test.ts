import { describe, expect, it } from "vitest"
import { connectorsFromConfig, connectorsFromSession, connectorState, remoteState } from "./session-panel-model"

describe("connectors", () => {
  it("maps the session's statuses and counts tools per server, problems first", () => {
    const rows = connectorsFromSession(
      [{ name: "web", status: "connected" }, { name: "crm", status: "needs-auth" }, { name: "db", status: "failed" }, { name: "x", status: "pending" }],
      ["Read", "mcp__web__search", "mcp__web__fetch", "mcp__crm__list"],
    )
    expect(rows.map((r) => [r.name, r.state, r.tools])).toEqual([["crm", "needsAuth", 1], ["db", "off", undefined], ["x", "pending", undefined], ["web", "connected", 2]])
  })
  it("reads the configuration for a chat without a session: global servers and its own project's", () => {
    const rows = connectorsFromConfig(
      [
        { projectPath: null, mcpServers: [{ name: "a", status: "connected", tools: [1, 2, 3] }] },
        { projectPath: "/p", mcpServers: [{ name: "b", status: "needs-auth" }, { name: "a", status: "failed" }] },
        { projectPath: "/other", mcpServers: [{ name: "c", status: "connected" }] },
      ],
      "/p",
    )
    expect(rows).toEqual([{ name: "b", state: "needsAuth", tools: undefined }, { name: "a", state: "connected", tools: 3 }])
    expect(connectorsFromConfig(undefined, null)).toEqual([])
  })
  it("treats an unknown status as off", () => {
    expect(connectorState(undefined)).toBe("off")
  })
})

describe("remoteState", () => {
  it("is off on this computer and follows the link when the chat runs on the server", () => {
    expect(remoteState("local", "connected")).toBe("off")
    expect(remoteState("server", "connected")).toBe("on")
    expect(remoteState("server", null)).toBe("on")
    expect(remoteState("server", "connecting")).toBe("connecting")
    expect(remoteState("server", "offline")).toBe("offline")
  })
})
