import http from "node:http"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { createWebTools, guardedLookup, htmlToText, isPrivateAddress, webFetch, webFetchUrlProblem, webSearch, WEB_FETCH_MAX_CHARS, type RawResponse, type RequestFn } from "../web-tools"

const page = (body: string, headers: Record<string, string> = {}, status = 200): RawResponse => ({ status, headers: { "content-type": "text/html; charset=utf-8", ...headers }, body: Buffer.from(body), truncated: false })
const requestOf = (routes: Record<string, RawResponse | Error>): RequestFn & { seen: string[] } => {
  const seen: string[] = []
  const fn = ((async (url: URL) => {
    seen.push(url.toString())
    const route = routes[url.toString()]
    if (!route) throw new Error(`no route ${url}`)
    if (route instanceof Error) throw route
    return route
  }) as unknown as RequestFn & { seen: string[] })
  fn.seen = seen
  return fn
}

describe("WebFetch refuses private networks", () => {
  it.each([
    "http://localhost/", "http://127.0.0.1:4820/health", "http://[::1]/", "http://10.0.0.5/x", "http://192.168.1.1/", "http://172.21.0.1:8080/",
    "http://169.254.169.254/latest/meta-data/", "http://100.64.0.1/", "http://0.0.0.0/", "http://searxng/", "http://gora-server:4820/", "http://printer.local/", "http://db.internal/",
    "http://[::ffff:127.0.0.1]/", "http://[fd00::1]/", "http://metadata.google.internal/",
  ])("%s", (url) => { expect(webFetchUrlProblem(url) ?? "").toMatch(/private network|Not a valid/) })

  it("accepts a public page and refuses other schemes and credentials", () => {
    expect(webFetchUrlProblem("https://example.com/docs?a=1")).toBeNull()
    expect(webFetchUrlProblem("https://1.1.1.1/")).toBeNull()
    expect(webFetchUrlProblem("file:///etc/passwd")).toMatch(/http and https/)
    expect(webFetchUrlProblem("ftp://example.com/")).toMatch(/http and https/)
    expect(webFetchUrlProblem("https://user:pw@example.com/")).toMatch(/login/)
    expect(webFetchUrlProblem("not a url")).toMatch(/valid/)
  })

  it("address ranges", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.0.1", "169.254.169.254", "100.100.0.1", "0.0.0.0", "224.0.0.1", "::1", "fe80::1", "fd12::1", "::ffff:10.0.0.1"]) expect(isPrivateAddress(ip), ip).toBe(true)
    for (const ip of ["1.1.1.1", "8.8.8.8", "172.32.0.1", "93.184.216.34", "2606:4700:4700::1111"]) expect(isPrivateAddress(ip), ip).toBe(false)
  })

  it("a name that resolves to a private address is refused when the connection is made (DNS cannot lead inward)", async () => {
    const result = await new Promise<{ error: Error | null; address?: unknown }>((resolve) => guardedLookup("localhost", {}, (error, address) => resolve({ error, address })))
    expect(result.error?.message).toMatch(/private network/)
  })

  describe("against a real local server", () => {
    let server: http.Server
    let port = 0
    beforeAll(async () => { server = http.createServer((_req, res) => res.end("secret")); await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)); port = (server.address() as { port: number }).port })
    afterAll(() => { server.close() })
    it("is never reached", async () => {
      await expect(webFetch({ url: `http://127.0.0.1:${port}/` })).rejects.toThrow(/private network/)
      await expect(webFetch({ url: `http://localhost:${port}/` })).rejects.toThrow(/private network/)
    })
  })
})

describe("WebFetch reads a page", () => {
  it("turns HTML into text with headings and links, drops scripts and styles", async () => {
    const request = requestOf({ "https://example.com/": page("<html><head><title>T</title><style>p{}</style></head><body><h1>Hello</h1><script>evil()</script><p>See <a href=\"https://x.dev/a\">the docs</a> &amp; more</p><ul><li>one</li><li>two</li></ul></body></html>") })
    const result = await webFetch({ url: "https://example.com/", prompt: "docs" }, { request })
    expect(result.content).toContain("# Hello")
    expect(result.content).toContain("[the docs](https://x.dev/a) & more")
    expect(result.content).toContain("- one")
    expect(result.content).not.toContain("evil")
    expect(result.content).not.toContain("p{}")
    expect(result.prompt).toBe("docs")
    expect(htmlToText("<p>a</p><p>b</p>")).toBe("a\n\nb")
  })

  it("follows redirects by hand and checks every hop", async () => {
    const request = requestOf({
      "https://example.com/a": page("", { location: "/b" }, 302),
      "https://example.com/b": page("<p>arrived</p>"),
      "https://example.com/evil": page("", { location: "http://169.254.169.254/latest/meta-data/" }, 301),
      "https://example.com/loop": page("", { location: "/loop" }, 302),
    })
    expect((await webFetch({ url: "https://example.com/a" }, { request })).finalUrl).toBe("https://example.com/b")
    await expect(webFetch({ url: "https://example.com/evil" }, { request })).rejects.toThrow(/private network/)
    expect(request.seen).not.toContain("http://169.254.169.254/latest/meta-data/")
    await expect(webFetch({ url: "https://example.com/loop" }, { request })).rejects.toThrow(/Too many redirects/)
  })

  it("caps what the model gets and says so; refuses binary pages and error statuses", async () => {
    const big = "x".repeat(WEB_FETCH_MAX_CHARS + 5000)
    const request = requestOf({
      "https://example.com/big": page(big, { "content-type": "text/plain" }),
      "https://example.com/pic": page("PNG", { "content-type": "image/png" }),
      "https://example.com/gone": page("nope", {}, 404),
      "https://example.com/json": page("{\"a\":1}", { "content-type": "application/json" }),
    })
    const long = await webFetch({ url: "https://example.com/big" }, { request })
    expect(long.truncated).toBe(true)
    expect(long.content.length).toBeLessThan(WEB_FETCH_MAX_CHARS + 100)
    await expect(webFetch({ url: "https://example.com/pic" }, { request })).rejects.toThrow(/not a text page/)
    await expect(webFetch({ url: "https://example.com/gone" }, { request })).rejects.toThrow(/HTTP 404/)
    expect((await webFetch({ url: "https://example.com/json" }, { request })).content).toBe("{\"a\":1}")
  })

  it("a page that does not answer is given up on, with the time said", async () => {
    const slow: RequestFn = (_url, { signal }) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))))
    await expect(webFetch({ url: "https://example.com/slow" }, { request: slow, timeoutMs: 30 })).rejects.toThrow(/did not answer within/)
  })
})

describe("WebSearch", () => {
  const answer = (results: unknown[], status = 200) => (async () => new Response(JSON.stringify({ results }), { status, headers: { "content-type": "application/json" } })) as unknown as typeof fetch
  const hits = [
    { title: "A", url: "https://a.dev/x", content: "alpha" },
    { title: "B", url: "https://www.b.org/y", content: "beta" },
    { title: "Broken", url: "http:///go/v1/abc", content: "" },
    { title: "C", url: "https://docs.c.io/z", content: "gamma" },
  ]
  it("reads the JSON, drops results without a real address, and filters by domain", async () => {
    const all = await webSearch({ query: "q" }, { baseUrl: "http://searxng:8080", fetcher: answer(hits) })
    expect(all.results.map((r) => r.title)).toEqual(["A", "B", "C"])
    const only = await webSearch({ query: "q", allowed_domains: ["b.org"] }, { baseUrl: "http://searxng:8080", fetcher: answer(hits) })
    expect(only.results.map((r) => r.title)).toEqual(["B"])
    const without = await webSearch({ query: "q", blocked_domains: ["c.io", "a.dev"] }, { baseUrl: "http://searxng:8080", fetcher: answer(hits) })
    expect(without.results.map((r) => r.title)).toEqual(["B"])
  })
  it("asks JSON format of the configured service and says what went wrong", async () => {
    let asked = ""
    const spy = (async (url: URL) => { asked = url.toString(); return new Response("{}", { status: 200 }) }) as unknown as typeof fetch
    await webSearch({ query: "tsconfig paths" }, { baseUrl: "http://searxng:8080", fetcher: spy })
    expect(asked).toContain("http://searxng:8080/search?")
    expect(asked).toContain("format=json")
    expect(asked).toContain("q=tsconfig+paths")
    await expect(webSearch({ query: "q" }, { baseUrl: "http://s:8080", fetcher: answer([], 403) })).rejects.toThrow(/JSON output/)
    await expect(webSearch({ query: "q" }, { baseUrl: "http://s:8080", fetcher: answer([], 429) })).rejects.toThrow(/rate-limiting/)
  })
  it("is limited to 30 searches a minute for the whole server", async () => {
    const now = () => 5_000_000
    let failure: Error | null = null
    for (let i = 0; i < 40 && !failure; i++) await webSearch({ query: "q" }, { baseUrl: "http://s:8080", fetcher: answer([]), now }).catch((error) => { failure = error })
    expect(String(failure)).toMatch(/Too many searches/)
  })
  it("WebSearch is offered only when a SearXNG is configured", () => {
    expect(Object.keys(createWebTools({ searchUrl: null }))).toEqual(["WebFetch"])
    expect(Object.keys(createWebTools({ searchUrl: "http://searxng:8080" })).sort()).toEqual(["WebFetch", "WebSearch"])
  })
})
