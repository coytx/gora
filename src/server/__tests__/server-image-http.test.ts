import { spawn } from "node:child_process"
import { createServer, request, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { gunzipSync } from "node:zlib"
import { afterEach, describe, expect, it } from "vitest"
import { DEVICE_HTTP_PATH_RULES, decideDeviceHttpPath, normalizeRole } from "../../shared/device-roles"
import { createServerImageHandler } from "../server-image-http"

const OWNER = { deviceId: "d1", role: { preset: "owner" }, permissions: {} } as never
const VIEWER = { deviceId: "d2", role: { preset: "viewer" }, permissions: {} } as never

let server: Server | null = null
afterEach(() => { server?.close(); server = null })

async function call(handler: ReturnType<typeof createServerImageHandler>, path: string, caller: unknown, method = "GET"): Promise<{ status: number; body: Buffer }> {
  server = createServer((req, res) => { void handler(req, res, new URL(req.url ?? "/", "http://x").pathname, caller as never) })
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as AddressInfo
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method }, (res) => {
      const chunks: Buffer[] = []
      res.on("data", (chunk: Buffer) => chunks.push(chunk))
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }))
      res.on("error", reject)
    })
    req.on("error", reject)
    req.end()
  })
}

const echo = (text: string, code = 0) => () => spawn("sh", ["-c", `printf %s '${text}'; exit ${code}`], { stdio: ["ignore", "pipe", "ignore"] })

describe("GET /installer/image-info and /installer/image", () => {
  it("tells an owner the image reference when docker can read it", async () => {
    const handler = createServerImageHandler({ selfRef: async () => "", imageId: async () => "", env: { GORA_IMAGE: "gora-server:1.2" }, inspect: async () => 0 })
    const { status, body } = await call(handler, "/installer/image-info", OWNER)
    expect(status).toBe(200)
    expect(JSON.parse(body.toString())).toEqual({ available: true, ref: "gora-server:1.2" })
  })

  it("says why it cannot: no reference, no docker CLI, no such image", async () => {
    const info = async (env: Record<string, string>, inspect: () => Promise<number | null>) =>
      JSON.parse((await call(createServerImageHandler({ selfRef: async () => "", imageId: async () => "", env, inspect }), "/installer/image-info", OWNER)).body.toString())
    expect(await info({}, async () => 0)).toEqual({ available: false, reason: "no-ref" })
    server?.close()
    expect(await info({ GORA_IMAGE: "gora-server:1" }, async () => null)).toEqual({ available: false, reason: "no-docker" })
    server?.close()
    expect(await info({ GORA_IMAGE: "gora-server:1" }, async () => 1)).toEqual({ available: false, reason: "no-image" })
  })

  it("refuses a reference that could be an option or shell syntax", async () => {
    const handler = createServerImageHandler({ selfRef: async () => "", imageId: async () => "", env: { GORA_IMAGE: "--privileged;rm" }, inspect: async () => 0 })
    expect(JSON.parse((await call(handler, "/installer/image-info", OWNER)).body.toString())).toEqual({ available: false, reason: "no-ref" })
  })

  it("is owner-only, both paths", async () => {
    const handler = createServerImageHandler({ selfRef: async () => "", imageId: async () => "", env: { GORA_IMAGE: "gora-server:1" }, inspect: async () => 0, save: echo("x") })
    expect((await call(handler, "/installer/image-info", VIEWER)).status).toBe(403)
    server?.close()
    expect((await call(handler, "/installer/image", VIEWER)).status).toBe(403)
    server?.close()
    expect((await call(handler, "/installer/image", undefined)).status).toBe(403)
  })

  it("streams the docker save output gzipped", async () => {
    const handler = createServerImageHandler({ selfRef: async () => "", imageId: async () => "", env: { GORA_IMAGE: "gora-server:1" }, inspect: async () => 0, save: echo("tar-bytes-of-the-image"), log: () => undefined })
    const { status, body } = await call(handler, "/installer/image", OWNER)
    expect(status).toBe(200)
    expect(gunzipSync(body).toString()).toBe("tar-bytes-of-the-image")
  })

  it("answers 409 with the reason when there is no image to save, and rejects other methods and paths", async () => {
    const handler = createServerImageHandler({ selfRef: async () => "", imageId: async () => "", env: { GORA_IMAGE: "gora-server:1" }, inspect: async () => null })
    const got = await call(handler, "/installer/image", OWNER)
    expect(got.status).toBe(409)
    expect(JSON.parse(got.body.toString())).toMatchObject({ error: "image_unavailable", reason: "no-docker" })
    server?.close()
    expect((await call(handler, "/installer/image", OWNER, "POST")).status).toBe(405)
    server?.close()
    expect((await call(handler, "/installer/other", OWNER)).status).toBe(404)
  })

  it("falls back to the image of the running container when GORA_IMAGE is empty, and sends the content id", async () => {
    const handler = createServerImageHandler({ env: {}, selfRef: async () => "gora-server:0.0.114-x", imageId: async () => "sha256:abc", inspect: async () => 0 })
    expect(JSON.parse((await call(handler, "/installer/image-info", OWNER)).body.toString())).toEqual({ available: true, ref: "gora-server:0.0.114-x", id: "sha256:abc" })
  })

  it("sends one image at a time: a second request while one streams gets 429", async () => {
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const slow = () => spawn("sh", ["-c", "printf a; sleep 1; printf b"], { stdio: ["ignore", "pipe", "ignore"] })
    const handler = createServerImageHandler({ env: { GORA_IMAGE: "gora-server:1" }, inspect: async () => 0, save: slow, log: () => undefined })
    server = createServer((req, res) => { void handler(req, res, new URL(req.url ?? "/", "http://x").pathname, OWNER) })
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve))
    const { port } = server.address() as AddressInfo
    const get = () => new Promise<{ status: number; headers: Record<string, unknown> }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path: "/installer/image", method: "GET" }, (res) => { res.resume(); res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers })); res.on("error", reject) })
      req.on("error", reject); req.end()
    })
    // Fire the second request only once the first one is streaming (its headers arrived), not after a fixed delay:
    // on a loaded CI runner the first spawn can take longer than any fixed wait.
    let streaming: () => void = () => undefined
    const started = new Promise<void>((resolve) => { streaming = resolve })
    const first = new Promise<{ status: number }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path: "/installer/image", method: "GET" }, (res) => { streaming(); res.resume(); res.on("end", () => resolve({ status: res.statusCode ?? 0 })); res.on("error", reject) })
      req.on("error", reject); req.end()
    })
    await started
    expect((await get()).status).toBe(429)
    expect((await first).status).toBe(200)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect((await get()).status).toBe(200)
    release(); await gate
  })

  it("the /installer prefix has no rule in the role table, so a future entry cannot open it silently", () => {
    expect(Object.hasOwn(DEVICE_HTTP_PATH_RULES, "/installer")).toBe(false)
  })

  it("the /installer prefix has no rule for any role but the owner (the transport refuses them before the handler)", () => {
    expect(decideDeviceHttpPath({ preset: "owner" }, "/installer", "GET", "/installer/image").allowed).toBe(true)
    for (const role of [normalizeRole("viewer"), normalizeRole("projects"), normalizeRole("custom", { areas: { files: "full", projects: "full" } })]) {
      expect(decideDeviceHttpPath(role, "/installer", "GET", "/installer/image").allowed).toBe(false)
    }
  })
})
