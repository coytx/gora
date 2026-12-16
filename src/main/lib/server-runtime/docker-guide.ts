/**
 * The "Server runtime" section of the agent environment guide: what an agent
 * on a server backend is told about the Docker it can use. Gated on the
 * configuration of the process (DOCKER_HOST, GORA_AGENT_DOCKER_ADDR,
 * GORA_AGENT_DOCKER_PORTS); the desktop app and servers without it get nothing.
 */
import { existsSync } from "node:fs"

type Env = Record<string, string | undefined>

/** Where agent containers' published ports are reached when only the port range is configured. */
const DEFAULT_PORTS = "20000-20999"

/** The Docker feature is ON when DOCKER_HOST is a unix socket that exists or a tcp URL. */
export function isAgentDockerEnabled(env: Env = process.env, socketExists: (path: string) => boolean = existsSync): boolean {
  const host = env.DOCKER_HOST?.trim()
  if (!host) return false
  if (host.startsWith("tcp://")) return host.length > "tcp://".length
  if (!host.startsWith("unix://")) return false
  const socketPath = host.slice("unix://".length)
  return socketPath.length > 0 && socketExists(socketPath)
}

// i18n-ignore: instructions for the model
/** The guide section for agents ('' when the feature is off). */
export function buildDockerGuide(env: Env = process.env, socketExists: (path: string) => boolean = existsSync): string {
  if (!isAgentDockerEnabled(env, socketExists)) return ""
  const addr = env.GORA_AGENT_DOCKER_ADDR?.trim()
  const ports = env.GORA_AGENT_DOCKER_PORTS?.trim() || DEFAULT_PORTS
  const first = ports.split("-")[0]?.trim() || "20000"
  const lines = [
    "# Server runtime",
    "You run inside Gora's server backend and can run and test what you build yourself:",
    "- docker, docker compose and docker buildx work here. They talk to a rootless Docker daemon owned by your own user, so containers have no more rights than you. Bind mounts of your project folder work, and files written by containers stay yours.",
    "- Use it for databases, web servers, queues and other services (Postgres, Redis, nginx, Caddy and so on) and to run the real stack end to end. Do not tell the user Docker is unavailable.",
    ...(addr
      ? [`- Publish ports only in the range ${ports} (ports: ["${first}:3000"]) and reach them at http://${addr}:<port>. Other ports are unreachable from here, and none are open to the internet. The project preview can open http://${addr}:<port> too.`]
      : []),
    "- Give every container a memory limit, name compose projects after your project, and run docker compose down when you finish testing. Containers of a task that ended (or sat idle for 2 hours) are stopped automatically, stopped ones are removed after 24 hours, and anything running longer than 24 hours is stopped, unless labelled gora.keep=true. Label what you start with --label gora.task=<your task id> so it is cleaned with the task; a stack other work depends on gets gora.keep=true.",
    "- Never use privileged, network_mode: host or a host Docker socket. Never stop, remove or prune containers, volumes or images you did not create. Images unused for 7 days are removed by a reaper (label gora.keep=true to protect one).",
    "- Keep database data in named volumes, keep .env files out of images, and never print secrets. Containers get the owner's secrets only through the `secrets` tool (write_env writes a gitignored .env) and `docker run --env-file .env` / compose `env_file`; never read the file back.",
    "- Testing here publishes nothing; real hosting of a site is a separate step for the owner.",
  ]
  return lines.join("\n")
}
