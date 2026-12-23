/**
 * Ports that agents' Docker containers publish, read from Docker's own API on the socket in DOCKER_HOST (one small
 * request, no `docker` process). Nothing in the server's own process list listens on them, so the port scan cannot see them.
 */
import { request } from "node:http"

export interface PublishedPort {
  /** The published port, the one the preview opens. */
  port: number
  /** The port inside the container. */
  target: number
  /** Compose project, else the container's name. */
  label: string
  /** Compose working directory first, then the folders mounted into the container: whose project it is. */
  paths: string[]
}

const COMPOSE = "com.docker.compose.project"
const MAX_ANSWER = 8 * 1024 * 1024

/** `GET /containers/json`: the running containers' published TCP ports, each once (IPv4 and IPv6 are listed apart). */
export function parsePublishedPorts(containers: unknown): PublishedPort[] {
  const found = new Map<number, PublishedPort>()
  for (const container of Array.isArray(containers) ? containers : []) {
    const labels: Record<string, string> = container?.Labels ?? {}
    const mounts = (container?.Mounts ?? []).map((mount: { Source?: unknown }) => mount?.Source)
    const paths = [labels[`${COMPOSE}.working_dir`], ...mounts].filter((path): path is string => typeof path === "string" && path.startsWith("/"))
    const label = labels[COMPOSE] || String(container?.Names?.[0] ?? "").replace(/^\//, "")
    for (const entry of container?.Ports ?? []) {
      if (entry?.Type !== "tcp" || !Number.isInteger(entry.PublicPort) || found.has(entry.PublicPort)) continue
      found.set(entry.PublicPort, { port: entry.PublicPort, target: Number(entry.PrivatePort), label, paths })
    }
  }
  return [...found.values()]
}

/** Published ports now; an empty list without a Docker socket or when Docker does not answer. */
export function readPublishedPorts(dockerHost: string | undefined = process.env.DOCKER_HOST, timeoutMs = 3_000): Promise<PublishedPort[]> {
  if (!dockerHost?.startsWith("unix://")) return Promise.resolve([])
  return new Promise((resolve) => {
    const req = request({ socketPath: dockerHost.slice("unix://".length), path: "/containers/json", headers: { Host: "docker" }, timeout: timeoutMs }, (res) => {
      const chunks: Buffer[] = []
      let size = 0
      res.on("data", (chunk: Buffer) => {
        size += chunk.length
        if (size > MAX_ANSWER) req.destroy(new Error("answer too large"))
        else chunks.push(chunk)
      })
      res.on("error", () => resolve([]))
      res.on("end", () => {
        try {
          resolve(res.statusCode === 200 ? parsePublishedPorts(JSON.parse(Buffer.concat(chunks).toString("utf8"))) : [])
        } catch {
          resolve([])
        }
      })
    })
    req.on("timeout", () => req.destroy(new Error("timeout")))
    req.on("error", () => resolve([]))
    req.end()
  })
}
