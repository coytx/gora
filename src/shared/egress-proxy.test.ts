import { describe, expect, it } from "vitest"
import {
  buildProxyEnv, bypassesProxy, dispatcherKindFor, matchesNoProxy, noProxyValue, parseProxyUrl,
  proxyUrlWithAuth, publicProxyUrl, redactProxySecrets, splitNoProxy,
} from "./egress-proxy"

const parse = (url: string) => {
  const result = parseProxyUrl(url)
  if (!result.ok) throw new Error(result.reason)
  return result.proxy
}

describe("parseProxyUrl", () => {
  it("accepts socks5, socks5h and http(s) and fills default ports", () => {
    expect(parse("socks5://10.8.0.1:1080")).toMatchObject({ protocol: "socks5:", kind: "socks", host: "10.8.0.1", port: 1080 })
    expect(parse("socks5h://vds.example.org")).toMatchObject({ protocol: "socks5h:", kind: "socks", port: 1080 })
    expect(parse("http://vds.example.org:3128")).toMatchObject({ kind: "http", port: 3128 })
    expect(parse("https://vds.example.org")).toMatchObject({ kind: "http", port: 443 })
  })
  it("reads credentials from the URL, decoded", () => {
    expect(parse("http://al%40ex:p%3Ass@vds.example.org:3128")).toMatchObject({ username: "al@ex", password: "p:ss" })
  })
  it("rejects other schemes, empty and broken input", () => {
    expect(parseProxyUrl("ftp://x:1")).toEqual({ ok: false, reason: "protocol" })
    expect(parseProxyUrl("  ")).toEqual({ ok: false, reason: "empty" })
    expect(parseProxyUrl("not a url")).toEqual({ ok: false, reason: "invalid" })
  })
  it("never prints credentials in the public form", () => {
    const proxy = parse("socks5h://user:secret@vds.example.org:1080")
    expect(publicProxyUrl(proxy)).toBe("socks5h://vds.example.org:1080")
    expect(proxyUrlWithAuth(proxy, "user", "se cret")).toBe("socks5h://user:se%20cret@vds.example.org:1080")
  })
})

describe("redactProxySecrets", () => {
  it("masks the password, the login and any userinfo in an error text", () => {
    const text = "connect failed for socks5h://bob:hunter2@vds:1080 (hunter2)"
    expect(redactProxySecrets(text, "bob", "hunter2")).not.toMatch(/hunter2|bob/)
  })
})

describe("NO_PROXY", () => {
  const list = splitNoProxy(noProxyValue())
  it("names loopback, the docker bridges and the internal services", () => {
    for (const entry of ["localhost", "127.0.0.1", "172.16.0.0/12", "gora-speech", "gora-searxng", "memory-hub"]) expect(list).toContain(entry)
  })
  it("matches hosts, suffixes, CIDR ranges and ports", () => {
    expect(matchesNoProxy("172.21.0.1", 20001, ["172.16.0.0/12"])).toBe(true)
    expect(matchesNoProxy("172.32.0.1", null, ["172.16.0.0/12"])).toBe(false)
    expect(matchesNoProxy("api.example.com", null, [".example.com"])).toBe(true)
    expect(matchesNoProxy("example.com", null, ["*.example.com"])).toBe(true)
    expect(matchesNoProxy("example.org", null, ["*.example.com"])).toBe(false)
    expect(matchesNoProxy("a.test", 8080, ["a.test:9090"])).toBe(false)
    expect(matchesNoProxy("anything", null, ["*"])).toBe(true)
  })
  it("keeps the owner's extra exceptions next to the defaults", () => {
    expect(splitNoProxy(noProxyValue("corp.example.com, 203.0.113.0/24"))).toEqual(expect.arrayContaining(["corp.example.com", "203.0.113.0/24", "localhost"]))
  })
  it("never proxies loopback, private ranges or dotless docker names, whatever the list says", () => {
    for (const host of ["localhost", "127.0.0.1", "[::1]", "172.17.0.1", "10.8.0.1", "192.168.1.4", "gora-speech", "some-new-service", "box.local", "svc.internal", "fd00::1"]) expect(bypassesProxy(host, 80)).toBe(true)
    for (const host of ["api.anthropic.com", "api.telegram.org", "github.com", "8.8.8.8", "172.32.0.1"]) expect(bypassesProxy(host, 443)).toBe(false)
    expect(bypassesProxy("api.example.com", 443, "example.com,.example.com")).toBe(true)
  })
})

describe("buildProxyEnv", () => {
  it("sets all four variables in both spellings", () => {
    const env = buildProxyEnv(parse("http://vds.example.org:3128"), { username: "u", password: "p w" }, "corp.example.com")
    for (const key of ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "https_proxy", "http_proxy", "all_proxy"]) expect(env[key]).toBe("http://u:p%20w@vds.example.org:3128")
    expect(env.NO_PROXY).toBe(env.no_proxy)
    expect(env.NO_PROXY).toContain("corp.example.com")
    expect(env.NO_PROXY).toContain("172.16.0.0/12")
  })
  it("passes a socks5h URL through unchanged so curl and git resolve names on the VDS", () => {
    expect(buildProxyEnv(parse("socks5h://vds:1080"), { username: "", password: "" }).ALL_PROXY).toBe("socks5h://vds:1080")
  })
})

describe("dispatcherKindFor", () => {
  it("is direct when off or without a valid proxy", () => {
    expect(dispatcherKindFor(false, parse("http://v:1"))).toBe("direct")
    expect(dispatcherKindFor(true, null)).toBe("direct")
  })
  it("picks by the proxy kind", () => {
    expect(dispatcherKindFor(true, parse("http://v:1"))).toBe("http-proxy")
    expect(dispatcherKindFor(true, parse("https://v:1"))).toBe("http-proxy")
    expect(dispatcherKindFor(true, parse("socks5://v:1"))).toBe("socks")
    expect(dispatcherKindFor(true, parse("socks5h://v:1"))).toBe("socks")
  })
})
