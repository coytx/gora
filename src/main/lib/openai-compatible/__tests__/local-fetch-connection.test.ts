import http from "node:http"
import type { AddressInfo } from "node:net"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { localFetch } from "../local-fetch"

describe("localFetch connections", () => {
  const seen: Array<string | undefined> = []
  let server: http.Server
  let port = 0
  beforeAll(async () => {
    server = http.createServer((req, res) => { seen.push(req.headers.connection); res.end("ok") })
    server.keepAliveTimeout = 30
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    port = (server.address() as AddressInfo).port
  })
  afterAll(() => { server.close() })

  it("opens a connection per request, so a server that closes idle connections never meets a dead pooled one", async () => {
    for (let i = 0; i < 3; i++) {
      const response = await localFetch(`http://127.0.0.1:${port}/v1`, { method: "POST", body: "{}" })
      expect(await response.text()).toBe("ok")
      await new Promise((resolve) => setTimeout(resolve, 60))
    }
    expect(seen).toEqual(["close", "close", "close"])
  })
})
