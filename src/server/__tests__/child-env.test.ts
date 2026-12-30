/**
 * The server's own NODE_ENV never reaches what it starts (agent engines and
 * their shells, project checks), and the image carries the package managers
 * and tools those shells call. On Nov 8 every agent shell on the server had
 * NODE_ENV=production and no pnpm, jq or xz.
 */
import { execFile } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { afterEach, describe, expect, it, vi } from "vitest"
import { execWithShellEnv } from "../../main/lib/git/shell-env"
import { keepSdkDebugOffDisk, releaseOwnNodeEnv } from "../child-env"

const execFileAsync = promisify(execFile)
const PRINT_NODE_ENV = ["-e", "process.stdout.write(String(process.env.NODE_ENV))"]

afterEach(() => {
  vi.unstubAllEnvs()
})

describe("the server's NODE_ENV", () => {
  it("is removed from the given environment and nothing else is", () => {
    const env: NodeJS.ProcessEnv = { NODE_ENV: "production", PATH: "/usr/bin", HOME: "/srv/gora/profile/home" }
    releaseOwnNodeEnv(env)
    expect(env).toEqual({ PATH: "/usr/bin", HOME: "/srv/gora/profile/home" })
  })

  it("is not inherited by a child process or a project check once released", async () => {
    vi.stubEnv("NODE_ENV", "production")
    expect((await execFileAsync(process.execPath, PRINT_NODE_ENV)).stdout).toBe("production")
    releaseOwnNodeEnv()
    expect((await execFileAsync(process.execPath, PRINT_NODE_ENV)).stdout).toBe("undefined")
    // The way an integration runs `pnpm run typecheck`.
    expect((await execWithShellEnv(process.execPath, PRINT_NODE_ENV)).stdout).toBe("undefined")
  })

  it("is released by the server before it parses its arguments or starts anything", () => {
    const main = readFileSync(join(process.cwd(), "src/server/main.ts"), "utf8")
    const release = main.indexOf("\n  releaseOwnNodeEnv()\n")
    expect(release).toBeGreaterThan(-1)
    expect(release).toBeLessThan(main.indexOf("createNodeRuntime({"))
  })
})

describe("the Agent SDK's debug file", () => {
  it("goes to memory where there is shared memory, and a place set by hand stays", () => {
    const shm = mkdtempSync(join(tmpdir(), "gora-shm-"))
    try {
      const file = join(shm, "gora-sdk", "debug.txt")
      const env: NodeJS.ProcessEnv = {}
      keepSdkDebugOffDisk(env, file)
      expect(env).toEqual({ CLAUDE_CODE_DEBUG_LOGS_DIR: file })
      expect(existsSync(join(shm, "gora-sdk"))).toBe(true)
      const own: NodeJS.ProcessEnv = { CLAUDE_CODE_DEBUG_LOGS_DIR: "/elsewhere/log.txt" }
      keepSdkDebugOffDisk(own, file)
      expect(own.CLAUDE_CODE_DEBUG_LOGS_DIR).toBe("/elsewhere/log.txt")
      const none: NodeJS.ProcessEnv = {}
      keepSdkDebugOffDisk(none, join(shm, "missing", "gora-sdk", "debug.txt"))
      expect(none).toEqual({})
    } finally { rmSync(shm, { recursive: true, force: true }) }
  })
})

describe("the server image", () => {
  const dockerfile = readFileSync(join(process.cwd(), "deploy/server/Dockerfile"), "utf8")
  const runtime = dockerfile.slice(dockerfile.indexOf("AS runtime"))

  it("installs jq and xz next to the other agent tools", () => {
    const apt = runtime.slice(runtime.indexOf("apt-get install"), runtime.indexOf("rm -rf /var/lib/apt/lists"))
    expect(apt).toMatch(/\bjq\b/)
    expect(apt).toMatch(/\bxz-utils\b/)
  })

  it("enables Corepack's pnpm and yarn without a download prompt", () => {
    expect(runtime).toMatch(/^RUN corepack enable$/m)
    expect(runtime).toMatch(/^ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0$/m)
    // Shims are created as root, before the image switches to the service user.
    expect(runtime.indexOf("RUN corepack enable")).toBeLessThan(runtime.indexOf("USER 999:995"))
  })

  it("ships a pinned, checksum-verified docker client and plugins, root-owned, before USER", () => {
    expect(dockerfile).toMatch(/^FROM \$\{NODE_IMAGE\} AS dockercli$/m)
    for (const name of ["DOCKER", "COMPOSE", "BUILDX"]) {
      expect(dockerfile).toMatch(new RegExp(`^ARG ${name}_SHA256=[0-9a-f]{64}$`, "m"))
    }
    expect(dockerfile).toMatch(/^ARG DOCKER_VERSION=29\.9\.1$/m)
    expect(dockerfile).toContain("sha256sum --check --strict")
    const user = runtime.indexOf("USER 999:995")
    for (const dest of ["/usr/local/bin/docker", "/usr/local/lib/docker/cli-plugins/"]) {
      const at = runtime.indexOf(dest)
      expect(at).toBeGreaterThan(-1)
      expect(at).toBeLessThan(user)
    }
    expect(runtime).toMatch(/COPY --from=dockercli --chmod=0755 \S+ \/usr\/local\/bin\/docker/)
  })
})
