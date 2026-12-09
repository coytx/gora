/**
 * `fetch` for a model on this machine or network (llama.cpp in a container). Node's global fetch gives up after 5 minutes
 * without response headers and without a body byte; a local model chewing through a long prompt sends neither, and the
 * request died as «other side closed». This has no timeout of its own: the caller's AbortSignal (the Stop button) ends it.
 * A dropped connection still surfaces as an error, which `compatibleError` explains.
 */
import http from "node:http"
import https from "node:https"
import { Readable } from "node:stream"

/**
 * One connection per request. A llama.cpp server closes an idle keep-alive connection after a few seconds; Node's pool reuses it a
 * moment later, the request dies with ECONNRESET «socket hang up» before any byte (a live run on the Gora server: 4 of 21 tasks, every
 * retry of the loop hit another dead pooled connection). A fresh connection on a LAN costs nothing next to a prompt read.
 */
const httpAgent = new http.Agent({ keepAlive: false })
const httpsAgent = new https.Agent({ keepAlive: false })

export const localFetch: typeof fetch = (input, init) => new Promise<Response>((resolve, reject) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url)
  const signal = init?.signal ?? undefined
  if (signal?.aborted) { reject(signal.reason ?? new DOMException("Aborted", "AbortError")); return }
  const headers = new Headers(init?.headers)
  const body = init?.body == null ? undefined : typeof init.body === "string" ? init.body : init.body instanceof Uint8Array ? Buffer.from(init.body) : null
  if (body === null) { reject(new TypeError("localFetch sends only string or binary bodies")); return }
  if (body !== undefined && !headers.has("content-length")) headers.set("content-length", String(Buffer.byteLength(body)))
  // No decompression here: the server is asked for the plain body (a compressing proxy in front would hand the JSON parser gzip).
  if (!headers.has("accept-encoding")) headers.set("accept-encoding", "identity")
  const headerObject: Record<string, string> = {}
  headers.forEach((value, name) => { headerObject[name] = value })
  const transport = url.protocol === "https:" ? https : http
  const request = transport.request(url, { method: init?.method ?? "GET", headers: headerObject, agent: url.protocol === "https:" ? httpsAgent : httpAgent }, (response) => {
    if (response.statusCode && response.statusCode >= 300 && response.statusCode < 400 && init?.redirect === "error") {
      response.resume()
      reject(new TypeError("A local model answered with a redirect"))
      return
    }
    const responseHeaders = new Headers()
    for (const [name, value] of Object.entries(response.headers)) {
      if (Array.isArray(value)) for (const item of value) responseHeaders.append(name, item)
      else if (value !== undefined) responseHeaders.set(name, value)
    }
    const noBody = response.statusCode === 204 || response.statusCode === 205 || response.statusCode === 304
    resolve(new Response(noBody ? null : (Readable.toWeb(response) as unknown as ReadableStream<Uint8Array>), {
      status: response.statusCode ?? 200, statusText: response.statusMessage, headers: responseHeaders,
    }))
  })
  const onAbort = () => request.destroy(signal?.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"))
  signal?.addEventListener("abort", onAbort, { once: true })
  request.on("close", () => signal?.removeEventListener("abort", onAbort))
  // A host that vanishes without closing the connection is noticed by the OS (keep-alive probes), not by a timer that would also kill a slow prompt.
  request.on("socket", (socket) => { socket.setKeepAlive(true, 30_000) })
  request.on("error", reject)
  request.end(body)
})
