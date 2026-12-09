import { createHash } from "node:crypto"
import { realpathSync } from "node:fs"
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  attestPrivateAdapter,
  existingCanonicalRoots,
  isVerifiedPrivateAttestation,
  probePrivatePersistenceBoundary,
} from "./attestation"
import type { PrivateInvocation, PrivateProviderAdapter } from "./contracts"

// Canonical (non-symlink) root-owned executables. /usr/bin/true is itself a
// symlink into a multicall binary on newer distros (Ubuntu 26.04 rust
// coreutils), and the attestation rightly refuses a launch path that is an
// alias, so the fixtures must use the canonical path. The second one must be a
// different file than the first (true and false share one binary there).
const SYSTEM_TRUE = realpathSync("/usr/bin/true")
const SYSTEM_OTHER = ["/usr/bin/false", "/bin/sh", "/usr/bin/env", "/usr/bin/cat"]
  .map((path) => realpathSync(path))
  .find((path) => path !== SYSTEM_TRUE) as string

const hooks = vi.hoisted(() => ({
  /** Runs after each realpath of the scanner, to change links mid-scan. */
  realpath: undefined as undefined | ((path: string) => Promise<void>),
}))
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return {
    ...actual,
    realpath: (async (path: string) => {
      const canonical = await actual.realpath(path)
      await hooks.realpath?.(String(path))
      return canonical
    }) as typeof actual.realpath,
  }
})
const cleanups: string[] = []
afterEach(async () => {
  hooks.realpath = undefined
  for (const path of cleanups.splice(0))
    await rm(path, { recursive: true, force: true })
})
async function fixture(providerId: "claude-code" | "codex" = "claude-code") {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "gora-attestation-alias-")),
  )
  cleanups.push(root)
  const native = join(root, "native"),
    gora = join(root, "gora")
  await mkdir(native)
  await mkdir(gora)
  let calls = 0,
    invoke = async (_input: PrivateInvocation) => {}
  const adapter: PrivateProviderAdapter = {
    providerId,
    mode:
      providerId === "codex"
        ? "codex-exec-ephemeral"
        : "claude-no-session-persistence",
    nativeLogRoots: [native],
    ...(providerId === "codex" ? { executablePath: SYSTEM_TRUE } : {}),
    fingerprint: async () =>
      createHash("sha256")
        .update(
          providerId === "codex"
            ? await readFile(SYSTEM_TRUE)
            : "fixture-executable",
        )
        .update("fixture-account-and-policy")
        .digest("hex"),
    execute: async (input) => {
      calls++
      await invoke(input)
      return "PRIVATE_CANARY_OK"
    },
  }
  const attest = (linkedRoots?: string[], ignoredTrees?: string[]) =>
    attestPrivateAdapter({
      adapter,
      model: "exact-model",
      goraProfileRoots: [gora],
      ...(linkedRoots ? { linkedRoots } : {}),
      ...(ignoredTrees ? { ignoredTrees } : {}),
      persistenceProbe: (canary) => {
        const stored: unknown[] = []
        return probePrivatePersistenceBoundary({
          canary,
          persist: (chunk) => stored.push(structuredClone(chunk)),
          readBack: () => stored,
        })
      },
    })
  return {
    root,
    native,
    gora,
    adapter,
    attest,
    calls: () => calls,
    invoke: (fn: typeof invoke) => {
      invoke = fn
    },
  }
}
const canary = (input: PrivateInvocation) =>
  input.prompt.match(/GORA_PRIVATE_CANARY_[0-9a-f]+/)![0]
async function latest(f: Awaited<ReturnType<typeof fixture>>) {
  const debug = join(f.native, "debug"),
    target = join(debug, "old.log"),
    alias = join(debug, "latest")
  await mkdir(debug)
  await writeFile(target, "ordinary prior diagnostic")
  await symlink("old.log", alias)
  return { debug, target, alias }
}
async function arg0(
  f: Awaited<ReturnType<typeof fixture>>,
  target = SYSTEM_TRUE,
  name = "apply_patch",
  directory = "codex-arg0fixture",
) {
  const path = join(f.native, "tmp", "arg0", directory)
  await mkdir(path, { recursive: true })
  await symlink(target, join(path, name))
  return path
}

describe("private canary canonical persistence scanner", () => {
  it("detects an actual canary persisted through a normal internal latest alias", async () => {
    const f = await fixture(),
      { alias } = await latest(f)
    f.invoke(async (input) => {
      await writeFile(alias, canary(input))
    })
    await expect(f.attest()).rejects.toThrow("PRIVATE_CANARY_PERSISTED")
    expect(f.calls()).toBe(1)
  })

  it("allows latest to move to a new ordinary in-root log between inventories", async () => {
    const f = await fixture(),
      { debug, alias } = await latest(f)
    f.invoke(async () => {
      await writeFile(join(debug, "fresh.log"), "ordinary new diagnostic")
      await unlink(alias)
      await symlink("fresh.log", alias)
    })
    expect(isVerifiedPrivateAttestation(await f.attest())).toBe(true)
  })

  it("detects a canary after latest moves to a newly created in-root log", async () => {
    const f = await fixture(),
      { debug, alias } = await latest(f)
    f.invoke(async (input) => {
      await writeFile(join(debug, "fresh.log"), canary(input))
      await unlink(alias)
      await symlink("fresh.log", alias)
    })
    await expect(f.attest()).rejects.toThrow("PRIVATE_CANARY_PERSISTED")
  })

  it("scans a regular-file alias into another explicitly approved root", async () => {
    const f = await fixture(),
      target = join(f.gora, "shared.log")
    await writeFile(target, "prior diagnostic")
    await symlink(target, join(f.native, "latest"))
    f.invoke(async (input) => {
      await writeFile(target, canary(input))
    })
    await expect(f.attest()).rejects.toThrow("PRIVATE_CANARY_PERSISTED")
  })

  it.each(["external", "directory", "dangling", "cycle"])(
    "refuses an unapproved %s alias before invoking the provider",
    async (kind) => {
      const f = await fixture(),
        alias = join(f.native, "latest")
      if (kind === "external") {
        const target = join(f.root, "external.log")
        await writeFile(target, "ordinary")
        await symlink(target, alias)
      } else if (kind === "directory") await symlink(f.gora, alias)
      else if (kind === "dangling") await symlink("missing.log", alias)
      else {
        await symlink("loop", alias)
        await symlink("latest", join(f.native, "loop"))
      }
      await expect(f.attest()).rejects.toThrow("PRIVATE_CANARY_SCAN_SYMLINK")
      expect(f.calls()).toBe(0)
    },
  )

  it("rejects an unreadable alias target", async () => {
    const f = await fixture(),
      { target } = await latest(f)
    await chmod(target, 0)
    await expect(f.attest()).rejects.toThrow("PRIVATE_CANARY_SCAN_UNREADABLE")
    expect(f.calls()).toBe(0)
  })

  it("refuses a directory alias used as the declared native root", async () => {
    const f = await fixture(),
      alias = join(f.root, "native-alias")
    await symlink(f.native, alias)
    f.adapter.nativeLogRoots = [alias]
    await expect(f.attest()).rejects.toThrow("PRIVATE_CANARY_SCAN_SYMLINK")
    expect(f.calls()).toBe(0)
  })

  it("rejects a declared root redirected to a directory alias during invocation", async () => {
    const f = await fixture(),
      moved = join(f.root, "moved-native")
    f.invoke(async () => {
      await rename(f.native, moved)
      await symlink(moved, f.native)
    })
    await expect(f.attest()).rejects.toThrow("PRIVATE_CANARY_SCAN_SYMLINK")
    expect(f.calls()).toBe(1)
  })

  it("rejects replacement of a real root that moved a canary outside approved roots", async () => {
    const f = await fixture(),
      moved = join(f.root, "moved-native")
    f.invoke(async (input) => {
      await writeFile(join(f.native, "native.log"), canary(input))
      await rename(f.native, moved)
      await mkdir(f.native)
    })
    await expect(f.attest()).rejects.toThrow("PRIVATE_CANARY_SCAN_CHANGED")
    expect(f.calls()).toBe(1)
  })

  it("scans a newly created canonical file only once despite multiple internal aliases", async () => {
    const f = await fixture()
    f.invoke(async () => {
      await writeFile(join(f.native, "fresh.log"), "ordinary diagnostic")
      await symlink("fresh.log", join(f.native, "latest"))
      await symlink("fresh.log", join(f.native, "another"))
    })
    expect((await f.attest()).checkedFiles).toBe(1)
  })
})

/** The shared skills layout: a skill in a linked folder, reached by a
 * directory link from the native root and, through it, from a Gora run. */
async function skills(f: Awaited<ReturnType<typeof fixture>>) {
  const shared = join(f.root, "agents-skills"),
    skill = join(shared, "notes")
  await mkdir(skill, { recursive: true })
  await writeFile(join(skill, "SKILL.md"), "ordinary skill")
  await symlink(shared, join(f.native, "skills"))
  await mkdir(join(f.gora, "run"))
  await symlink(join(f.native, "skills"), join(f.gora, "run", "skills"))
  return { shared, skill }
}

describe("private canary scanner with linked skill folders", () => {
  it("accepts directory aliases into a linked root and scans the root", async () => {
    const f = await fixture(),
      { shared } = await skills(f)
    const proof = await f.attest([shared])
    expect(isVerifiedPrivateAttestation(proof)).toBe(true)
    expect(proof.scannedRoots).toContain(shared)
    expect(f.calls()).toBe(1)
  })

  it("detects a canary written into a skill through the alias", async () => {
    const f = await fixture(),
      { shared } = await skills(f)
    f.invoke(async (input) => {
      await writeFile(
        join(f.gora, "run", "skills", "notes", "SKILL.md"),
        canary(input),
      )
    })
    await expect(f.attest([shared])).rejects.toThrow(
      "PRIVATE_CANARY_PERSISTED",
    )
  })

  it("accepts the mirrored layout and detects a canary behind it", async () => {
    const f = await fixture(),
      shared = join(f.root, "agents-skills"),
      claude = join(f.native, "skills")
    await mkdir(join(claude, "notes"), { recursive: true })
    await writeFile(join(claude, "notes", "SKILL.md"), "ordinary skill")
    await mkdir(shared)
    await symlink(join(claude, "notes"), join(shared, "notes"))
    expect(isVerifiedPrivateAttestation(await f.attest([shared, claude]))).toBe(
      true,
    )
    f.invoke(async (input) => {
      await writeFile(join(shared, "notes", "SKILL.md"), canary(input))
    })
    await expect(f.attest([shared, claude])).rejects.toThrow(
      "PRIVATE_CANARY_PERSISTED",
    )
  })

  it("still refuses a directory alias into an approved root that is not linked", async () => {
    const f = await fixture(),
      { shared } = await skills(f)
    await symlink(f.gora, join(f.native, "latest"))
    await expect(f.attest([shared])).rejects.toThrow(
      "PRIVATE_CANARY_SCAN_SYMLINK",
    )
    expect(f.calls()).toBe(0)
  })

  it("refuses directory aliases without linked roots", async () => {
    const f = await fixture()
    await skills(f)
    await expect(f.attest()).rejects.toThrow("PRIVATE_CANARY_SCAN_SYMLINK")
    expect(f.calls()).toBe(0)
  })

  it.each(["outside", "approved", "dangling", "cycle"])(
    "refuses a %s link inside a linked root",
    async (kind) => {
      const f = await fixture(),
        { shared } = await skills(f),
        alias = join(shared, "other")
      if (kind === "outside") {
        await mkdir(join(f.root, "outside"))
        await symlink(join(f.root, "outside"), alias)
      } else if (kind === "approved") await symlink(f.gora, alias)
      else if (kind === "dangling") await symlink("missing", alias)
      else {
        await symlink("loop", alias)
        await symlink("other", join(shared, "loop"))
      }
      await expect(f.attest([shared])).rejects.toThrow(
        "PRIVATE_CANARY_SCAN_SYMLINK",
      )
      expect(f.calls()).toBe(0)
    },
  )

  it("rejects a skills alias retargeted during the scan", async () => {
    const f = await fixture(),
      { shared } = await skills(f),
      alias = join(f.native, "skills")
    await mkdir(join(shared, "other"))
    let retargeted = false
    hooks.realpath = async (path) => {
      if (path !== alias || retargeted) return
      retargeted = true
      await unlink(alias)
      await symlink(join(shared, "other"), alias)
    }
    await expect(f.attest([shared])).rejects.toThrow(
      "PRIVATE_CANARY_SCAN_CHANGED",
    )
    expect(retargeted).toBe(true)
    expect(f.calls()).toBe(0)
  })

  it("refuses a linked root that is itself a link", async () => {
    const f = await fixture(),
      { shared } = await skills(f),
      alias = join(f.root, "skills-alias")
    await symlink(shared, alias)
    await expect(f.attest([shared, alias])).rejects.toThrow(
      "PRIVATE_CANARY_SCAN_SYMLINK",
    )
    await expect(f.attest(["relative/skills"])).rejects.toThrow(
      "PRIVATE_CANARY_SCAN_ROOT_INVALID",
    )
    expect(f.calls()).toBe(0)
  })

  it("lists the existing linked roots once, by canonical path", async () => {
    const f = await fixture(),
      { shared } = await skills(f)
    await writeFile(join(f.root, "file"), "ordinary")
    expect(
      await existingCanonicalRoots([
        join(f.native, "skills"),
        shared,
        join(f.root, "missing"),
        join(f.root, "file"),
      ]),
    ).toEqual([shared])
  })
})

describe("private Codex standard arg0 executable aliases", () => {
  it("supports only the four standard helpers bound to the exact immutable executable", async () => {
    const f = await fixture("codex")
    for (const name of [
      "apply_patch",
      "applypatch",
      "codex-linux-sandbox",
      "codex-execve-wrapper",
    ])
      await arg0(f, SYSTEM_TRUE, name)
    expect(isVerifiedPrivateAttestation(await f.attest())).toBe(true)
    expect(f.calls()).toBe(1)
  })

  it("continues scanning ordinary files beside approved arg0 helper aliases", async () => {
    const f = await fixture("codex"),
      directory = await arg0(f)
    f.invoke(async (input) => {
      await writeFile(join(directory, "native.log"), canary(input))
    })
    await expect(f.attest()).rejects.toThrow("PRIVATE_CANARY_PERSISTED")
    expect(f.calls()).toBe(1)
  })

  it.each(["target", "basename", "path"])(
    "refuses an arg0 helper with the wrong %s",
    async (kind) => {
      const f = await fixture("codex")
      await arg0(
        f,
        kind === "target" ? SYSTEM_OTHER : SYSTEM_TRUE,
        kind === "basename" ? "other" : "apply_patch",
        kind === "path" ? "other" : "codex-arg0fixture",
      )
      await expect(f.attest()).rejects.toThrow("PRIVATE_CANARY_SCAN_SYMLINK")
      expect(f.calls()).toBe(0)
    },
  )

  it("rejects a helper retargeted during the actual canary invocation", async () => {
    const f = await fixture("codex"),
      directory = await arg0(f),
      helper = join(directory, "apply_patch")
    f.invoke(async () => {
      await unlink(helper)
      await symlink(SYSTEM_OTHER, helper)
    })
    await expect(f.attest()).rejects.toThrow("PRIVATE_CANARY_SCAN_SYMLINK")
    expect(f.calls()).toBe(1)
  })

  it("refuses a mutable runtime-owned executable even when its path exactly matches", async () => {
    const f = await fixture("codex"),
      binary = join(f.root, "mutable-executable")
    await writeFile(binary, "ordinary fixture executable")
    await chmod(binary, 0o755)
    Object.assign(f.adapter, { executablePath: binary })
    await arg0(f, binary)
    await expect(f.attest()).rejects.toThrow("PRIVATE_CANARY_SCAN_SYMLINK")
    expect(f.calls()).toBe(0)
  })

  it("refuses an executable selected through a mutable alias despite an immutable target", async () => {
    const f = await fixture("codex"),
      alias = join(f.root, "executable-alias")
    await symlink(SYSTEM_TRUE, alias)
    Object.assign(f.adapter, { executablePath: alias })
    await arg0(f)
    await expect(f.attest()).rejects.toThrow("PRIVATE_CANARY_SCAN_SYMLINK")
    expect(f.calls()).toBe(0)
  })

  it("scans a helper replaced by a regular canary-bearing file", async () => {
    const f = await fixture("codex"),
      directory = await arg0(f),
      helper = join(directory, "apply_patch")
    f.invoke(async (input) => {
      await unlink(helper)
      await writeFile(helper, canary(input))
    })
    await expect(f.attest()).rejects.toThrow("PRIVATE_CANARY_PERSISTED")
    expect(f.calls()).toBe(1)
  })
})

/** What the plugin installer leaves under ~/.claude (the native root here) and the link in a run's config folder. */
async function plugins(f: Awaited<ReturnType<typeof fixture>>) {
  const dir = join(f.native, "plugins"),
    cache = join(dir, "cache", "mp", "tool", "1.0.0"),
    marketplace = join(dir, "marketplaces", "mp")
  await mkdir(cache, { recursive: true })
  await mkdir(marketplace, { recursive: true })
  await writeFile(join(dir, "installed_plugins.json"), "{}")
  await writeFile(join(cache, "README.md"), "ordinary plugin file")
  await mkdir(join(f.gora, "run"), { recursive: true })
  await symlink(dir, join(f.gora, "run", "plugins"))
  return { dir, cache, marketplace }
}

describe("private canary scanner with installed plugins", () => {
  it("refuses a run's config folder that links ~/.claude/plugins unless it is a linked root, and accepts it once it is", async () => {
    const f = await fixture(),
      { dir } = await plugins(f)
    await expect(f.attest()).rejects.toThrow("PRIVATE_CANARY_SCAN_SYMLINK")
    await expect(f.attest([dir])).resolves.toBeTruthy()
  })

  it("skips the plugin cache and marketplace clones: a link inside installed plugin code, or a tree over the entry limit, does not stop a private run", async () => {
    const f = await fixture(),
      { dir, cache, marketplace } = await plugins(f)
    await symlink("/etc", join(cache, "link"))
    await expect(f.attest([dir])).rejects.toThrow("PRIVATE_CANARY_SCAN_SYMLINK")
    await expect(f.attest([dir], [join(dir, "cache"), join(dir, "marketplaces")])).resolves.toBeTruthy()
    await unlink(join(cache, "link"))
    // 50001 entries in a marketplace clone would hit the limit if they were counted.
    await Promise.all(Array.from({ length: 50 }, async (_, index) => {
      const folder = join(marketplace, `group-${index}`)
      await mkdir(folder)
      await Promise.all(Array.from({ length: 1000 }, (__, file) => writeFile(join(folder, `f${file}`), "x")))
    }))
    await expect(f.attest([dir])).rejects.toThrow("PRIVATE_CANARY_SCAN_LIMIT")
    await expect(f.attest([dir], [join(dir, "cache"), join(dir, "marketplaces")])).resolves.toBeTruthy()
  }, 60_000)

  it("still scans the rest of the plugins folder, so a canary written next to the cache is found", async () => {
    const f = await fixture(),
      { dir } = await plugins(f)
    f.invoke(async (input) => {
      await writeFile(join(dir, "data.log"), canary(input))
    })
    await expect(f.attest([dir], [join(dir, "cache"), join(dir, "marketplaces")])).rejects.toThrow("PRIVATE_CANARY_PERSISTED")
  })
})
