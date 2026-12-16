import { Agent, ProxyAgent } from "undici"
import { describe, expect, it, vi } from "vitest"
import { EgressRouter, createEgressDispatcher } from "../dispatcher"
import { EMPTY_EGRESS_PROXY, EgressProxyError, EgressProxyManager, describeFailure, parseIpAnswer, type StoredEgressProxy } from "../manager"
import { parseProxyUrl } from "../../../../shared/egress-proxy"

function setup(over: { env?: NodeJS.ProcessEnv; runs?: Array<{ id: string; provider: string; startedAt: number }>; fetchIpText?: (url: string) => Promise<string> } = {}) {
  let stored: StoredEgressProxy = { ...EMPTY_EGRESS_PROXY }
  let credentials = { username: "", password: "" }
  let clock = 1_000
  const original = new Agent()
  let global: unknown = original
  const env: NodeJS.ProcessEnv = over.env ?? { PATH: "/bin" }
  const manager = new EgressProxyManager({
    load: () => stored,
    save: (value) => { stored = value },
    credentials: async () => credentials,
    setCredentials: async (value) => { credentials = value },
    encryptionAvailable: () => true,
    listActiveRuns: () => over.runs ?? [],
    env,
    getGlobalDispatcher: () => global as never,
    setGlobalDispatcher: (value) => { global = value },
    now: () => clock,
    ...(over.fetchIpText ? { fetchIpText: over.fetchIpText } : {}),
  })
  return { manager, env, original, tick: (to: number) => { clock = to }, get stored() { return stored }, get credentials() { return credentials }, get global() { return global } }
}

describe("EgressProxyManager env injection", () => {
  it("leaves the environment alone while off", async () => {
    const s = setup({ env: { PATH: "/bin" } })
    await s.manager.configure({ url: "http://vds.example.org:3128" })
    expect(s.env.HTTPS_PROXY).toBeUndefined()
    expect(s.global).toBe(s.original)
  })

  it("sets the proxy variables on enable and restores the previous values on disable", async () => {
    const s = setup({ env: { PATH: "/bin", HTTPS_PROXY: "http://corp:8080" } })
    await s.manager.configure({ url: "http://vds.example.org:3128", username: "u", password: "p" })
    await s.manager.setEnabled(true)
    for (const key of ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "https_proxy", "http_proxy", "all_proxy"]) expect(s.env[key]).toBe("http://u:p@vds.example.org:3128")
    expect(s.env.NO_PROXY).toContain("localhost")
    expect(s.env.NO_PROXY).toContain("172.16.0.0/12")
    expect(s.env.NO_PROXY).toContain("gora-speech")
    await s.manager.setEnabled(false)
    expect(s.env.HTTPS_PROXY).toBe("http://corp:8080")
    expect(s.env.HTTP_PROXY).toBeUndefined()
    expect(s.env.NO_PROXY).toBeUndefined()
    expect(s.global).toBe(s.original)
  })

  it("applies the saved state at startup without counting it as a switch", async () => {
    const s = setup()
    await s.manager.configure({ url: "socks5h://vds:1080" })
    await s.manager.setEnabled(true)
    const env2: NodeJS.ProcessEnv = {}
    const again = new EgressProxyManager({
      load: () => s.stored, save: () => undefined, credentials: async () => s.credentials, setCredentials: async () => undefined,
      encryptionAvailable: () => true, listActiveRuns: () => [], env: env2, getGlobalDispatcher: () => s.original, setGlobalDispatcher: () => undefined,
    })
    await again.init()
    expect(env2.ALL_PROXY).toBe("socks5h://vds:1080")
  })

  it("refuses to enable without a valid URL and rejects other schemes", async () => {
    const s = setup()
    await expect(s.manager.setEnabled(true)).rejects.toMatchObject({ code: "NO_URL" })
    await expect(s.manager.configure({ url: "ftp://x:1" })).rejects.toBeInstanceOf(EgressProxyError)
  })

  it("moves credentials typed into the URL to the credential store, keeping the stored URL clean", async () => {
    const s = setup()
    await s.manager.configure({ url: "http://bob:hunter2@vds.example.org:3128" })
    expect(s.stored.url).toBe("http://vds.example.org:3128")
    expect(s.credentials).toEqual({ username: "bob", password: "hunter2" })
    const status = await s.manager.status()
    expect(status).toMatchObject({ username: "bob", hasPassword: true })
    expect(JSON.stringify(status)).not.toContain("hunter2")
  })

  it("keeps the password when only the URL changes, clears it with an empty one", async () => {
    const s = setup()
    await s.manager.configure({ url: "http://vds:3128", username: "bob", password: "pw" })
    await s.manager.configure({ url: "http://vds:3129" })
    expect(s.credentials.password).toBe("pw")
    await s.manager.configure({ password: "" })
    expect(s.credentials.password).toBe("")
  })
})

describe("runs started before the switch", () => {
  it("lists the live runs older than the last switch", async () => {
    const s = setup({ runs: [{ id: "old", provider: "claude", startedAt: 500 }, { id: "new", provider: "codex", startedAt: 1_500 }] })
    await s.manager.configure({ url: "http://vds:3128" })
    s.tick(1_000)
    await s.manager.setEnabled(true)
    s.tick(2_000)
    const status = await s.manager.status()
    expect(status.switchedAt).toBe(1_000)
    expect(status.runsBeforeSwitch.map((run) => run.id)).toEqual(["old"])
  })
})

describe("IP check", () => {
  it("parses JSON and plain answers and rejects anything else", () => {
    expect(parseIpAnswer('{"ip":"203.0.113.7"}')).toBe("203.0.113.7")
    expect(parseIpAnswer("2001:db8::1\n")).toBe("2001:db8::1")
    expect(parseIpAnswer("<html>blocked</html>")).toBeNull()
  })

  it("remembers the IP seen through the proxy and falls back to the second service", async () => {
    const calls: string[] = []
    const s = setup({ fetchIpText: async (url) => { calls.push(url); if (calls.length === 1) throw new Error("timeout"); return "203.0.113.7\n" } })
    await s.manager.configure({ url: "http://vds:3128" })
    expect(await s.manager.check()).toEqual({ ip: "203.0.113.7" })
    expect(calls).toHaveLength(2)
    expect((await s.manager.status()).lastIp).toMatchObject({ ip: "203.0.113.7", viaProxy: true })
  })

  it("records the last error without the proxy password", async () => {
    const s = setup({ fetchIpText: async () => { throw new Error("socks5h://bob:hunter2@vds:1080 refused") } })
    await s.manager.configure({ url: "socks5h://vds:1080", username: "bob", password: "hunter2" })
    const result = await s.manager.check()
    expect("error" in result && result.error).not.toMatch(/hunter2/)
    expect((await s.manager.status()).lastError?.message).toContain("refused")
  })
})

describe("describeFailure", () => {
  it("shows the cause behind undici's «fetch failed»", () => {
    const error = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:9"), { code: "ECONNREFUSED" }) })
    expect(describeFailure(error)).toBe("fetch failed: connect ECONNREFUSED 127.0.0.1:9")
    expect(describeFailure(new Error("plain"))).toBe("plain")
  })
})

describe("dispatcher choice", () => {
  const proxy = (url: string) => { const r = parseProxyUrl(url); if (!r.ok) throw new Error(url); return r.proxy }
  const auth = { username: "", password: "" }

  it("is none while off", () => {
    expect(createEgressDispatcher({ enabled: false, proxy: proxy("http://v:1"), auth })).toBeNull()
    expect(createEgressDispatcher({ enabled: true, proxy: null, auth })).toBeNull()
  })

  it("uses a ProxyAgent for http(s) and a connector-based Agent for socks", () => {
    const http = createEgressDispatcher({ enabled: true, proxy: proxy("http://v:3128"), auth })!
    expect(http.kind).toBe("http-proxy")
    expect(http.dispatcher).toBeInstanceOf(EgressRouter)
    const socks = createEgressDispatcher({ enabled: true, proxy: proxy("socks5h://v:1080"), auth })!
    expect(socks.kind).toBe("socks")
  })

  it("routes loopback and docker names directly and everything else to the proxy", () => {
    const direct = new Agent()
    const proxied = new ProxyAgent("http://v:3128")
    const router = new EgressRouter(direct, proxied)
    expect(router.routeFor("http://127.0.0.1:3000")).toBe("direct")
    expect(router.routeFor("http://localhost:8080")).toBe("direct")
    expect(router.routeFor("http://gora-speech:8000")).toBe("direct")
    expect(router.routeFor("http://172.21.0.1:20001")).toBe("direct")
    expect(router.routeFor("https://api.telegram.org")).toBe("proxy")
    const spyDirect = vi.spyOn(direct, "dispatch").mockReturnValue(true)
    const spyProxied = vi.spyOn(proxied, "dispatch").mockReturnValue(true)
    router.dispatch({ origin: "http://gora-searxng:8080", path: "/", method: "GET" }, {} as never)
    router.dispatch({ origin: "https://api.anthropic.com", path: "/", method: "GET" }, {} as never)
    expect(spyDirect).toHaveBeenCalledTimes(1)
    expect(spyProxied).toHaveBeenCalledTimes(1)
  })
})
