/** The health of plugin MCP servers: probed in the background, kept for a while, never a guess. */
import { describe, expect, it } from "vitest"
import { createServerHealth, probeReason } from "../health"
import type { ConnectFn } from "../mcp-client"
import type { GoraMcpServer } from "../mcp-registry"

const server = (name: string, extra: Partial<GoraMcpServer> = {}): GoraMcpServer => ({ name, owner: `catalog:${name}`, transport: "http", url: `https://${name}.example.com/mcp`, ...extra })
const client = (tools: string[], closed: string[], name: string) => ({ listTools: async () => ({ tools: tools.map((tool) => ({ name: tool, description: `${tool} does` })) }), close: async () => { closed.push(name) } }) as never

describe("server health", () => {
  it("answers «checking» at once, then what the server said, and closes the connection", async () => {
    const closed: string[] = []
    let connects = 0
    const connect: ConnectFn = async (given) => { connects += 1; return client(["search", "open"], closed, given.name) }
    const health = createServerHealth({ connect })
    expect(health.read([{ server: server("a") }])).toEqual({ a: { status: "checking" } })
    await health.idle()
    expect(health.read([{ server: server("a") }])).toEqual({ a: { status: "connected", tools: [{ name: "search", description: "search does" }, { name: "open", description: "open does" }] } })
    expect(closed).toEqual(["a"])
    expect(connects).toBe(1)
  })

  it("tells a refused sign-in from a failure, and passes on why a server is not started", async () => {
    const connect: ConnectFn = async (given) => { throw new Error(given.name === "auth" ? "HTTP 401 Unauthorized from https://auth.example.com/mcp?token=abc" : "spawn /usr/local/bin/thing ENOENT") }
    const health = createServerHealth({ connect })
    health.read([{ server: server("auth") }, { server: server("broken") }])
    await health.idle()
    const read = health.read([{ server: server("auth") }, { server: server("broken") }, { name: "off", off: "disabled" }, { name: "setup", off: "needs-setup" }])
    expect(read.auth).toEqual({ status: "needs-auth", error: "HTTP 401 Unauthorized from auth.example.com" })
    expect(read.broken!.status).toBe("error")
    expect(read.broken!.error).not.toContain("/usr/local")
    expect(read.off).toEqual({ status: "disabled" })
    expect(read.setup).toEqual({ status: "needs-setup" })
  })

  it("checks again when asked, when the configuration changed, and when the answer is old", async () => {
    let connects = 0
    let now = 1_000
    const connect: ConnectFn = async (given) => { connects += 1; return client([], [], given.name) }
    const health = createServerHealth({ connect, now: () => now })
    health.read([{ server: server("a") }]); await health.idle()
    health.read([{ server: server("a") }]); await health.idle()
    expect(connects).toBe(1)
    health.read([{ server: server("a", { url: "https://other.example.com/mcp" }) }]); await health.idle()
    expect(connects).toBe(2)
    health.forget(["a"])
    expect(health.read([{ server: server("a", { url: "https://other.example.com/mcp" }) }])).toEqual({ a: { status: "checking" } })
    await health.idle()
    expect(connects).toBe(3)
    now += 10 * 60_000
    // An old answer is shown while it is checked again.
    expect(health.read([{ server: server("a", { url: "https://other.example.com/mcp" }) }]).a!.status).toBe("connected")
    await health.idle()
    expect(connects).toBe(4)
  })

  it("keeps secrets and paths out of the reason", () => {
    expect(probeReason(new Error("Bearer abc123 rejected")).text).toBe("Bearer … rejected")
    expect(probeReason(new Error("fetch https://x.example.com/a/b?key=1 failed")).text).toBe("fetch x.example.com failed")
    expect(probeReason(new Error("403 Forbidden")).auth).toBe(true)
    expect(probeReason(new Error("ECONNREFUSED")).auth).toBe(false)
  })
})
