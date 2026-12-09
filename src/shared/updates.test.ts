import { describe, expect, it } from "vitest"
import { checkServerRange, compareReleases as compareRelease, compareVersions, decideUpdate, desktopProductFor, parseManifest, type ReleaseManifest } from "./updates"

const manifest = (over: Partial<ReleaseManifest> = {}): ReleaseManifest => ({
  product: "desktop-mac-arm64", channel: "stable", version: "0.0.114", build: 200, minServerVersion: "0.0.114", artifact: "Gora.zip",
  sha256: "a".repeat(64), size: 10, notes: { ru: "р", en: "e" }, publishedAt: "2026-11-11T00:00:00.000Z", ...over,
})

describe("versions", () => {
  it("orders semver with pre-releases", () => {
    expect(compareVersions("0.0.114", "0.0.113")).toBe(1)
    expect(compareVersions("1.0.0", "1.0.0")).toBe(0)
    expect(compareVersions("1.0.0-beta.2", "1.0.0")).toBe(-1)
    expect(compareVersions("1.0.0-beta.10", "1.0.0-beta.9")).toBe(1)
    expect(compareVersions("2.0.0-beta.39", "2.0.0-beta.38")).toBe(1)
    expect(compareVersions("1.2.0", "1.10.0")).toBe(-1)
  })
  it("breaks a version tie by build", () => {
    expect(compareRelease({ version: "0.0.114", build: 5 }, { version: "0.0.114", build: 4 })).toBe(1)
    expect(compareRelease({ version: "0.0.114", build: 4 }, { version: "0.0.114", build: 4 })).toBe(0)
    expect(compareRelease({ version: "0.0.113", build: 99 }, { version: "0.0.114", build: 1 })).toBe(-1)
  })
})

describe("decideUpdate", () => {
  const base = { current: { version: "0.0.114", build: 100 }, product: "desktop-mac-arm64" as const, channel: "stable" as const, serverVersion: "0.0.114" }
  it("takes a newer build of the same version", () => {
    expect(decideUpdate({ ...base, candidate: manifest({ build: 200 }) })).toEqual({ kind: "update" })
  })
  it("takes a newer version even with a lower build number", () => {
    expect(decideUpdate({ ...base, candidate: manifest({ version: "0.0.115", build: 1 }) })).toEqual({ kind: "update" })
  })
  it("never downgrades and ignores the same build", () => {
    expect(decideUpdate({ ...base, candidate: manifest({ build: 50 }) })).toEqual({ kind: "none", reason: "older" })
    expect(decideUpdate({ ...base, candidate: manifest({ version: "0.0.113", build: 900 }) })).toEqual({ kind: "none", reason: "older" })
    expect(decideUpdate({ ...base, candidate: manifest({ build: 100 }) })).toEqual({ kind: "none", reason: "same" })
  })
  it("refuses another product or channel", () => {
    expect(decideUpdate({ ...base, candidate: manifest({ product: "desktop-win-x64" }) })).toEqual({ kind: "none", reason: "wrong-product" })
    expect(decideUpdate({ ...base, candidate: manifest({ channel: "beta" }) })).toEqual({ kind: "none", reason: "wrong-channel" })
  })
  it("respects the server's supported range", () => {
    expect(decideUpdate({ ...base, serverVersion: "0.0.100", candidate: manifest() })).toEqual({ kind: "none", reason: "server-too-old" })
    expect(decideUpdate({ ...base, serverVersion: "0.0.300", candidate: manifest({ maxServerVersion: "0.0.200" }) })).toEqual({ kind: "none", reason: "server-too-new" })
    expect(checkServerRange("0.0.200", manifest({ maxServerVersion: "0.0.200" }))).toBe("ok")
  })
})

describe("decideUpdate for the GitHub source", () => {
  const base = { current: { version: "0.0.115", build: 1_700_000_000 }, product: "desktop-mac-arm64" as const, channel: "stable" as const }
  it("strict: a same-version build is not an update, a higher version is, whatever the builds", () => {
    expect(decideUpdate({ ...base, serverVersion: null, strictVersion: true, candidate: manifest({ version: "0.0.115", build: 1_800_000_000 }) })).toEqual({ kind: "none", reason: "same" })
    expect(decideUpdate({ ...base, serverVersion: null, candidate: manifest({ version: "0.0.115", build: 1_800_000_000 }) })).toEqual({ kind: "update" })
    expect(decideUpdate({ ...base, serverVersion: null, strictVersion: true, candidate: manifest({ version: "0.0.116", build: 1 }) })).toEqual({ kind: "update" })
    expect(decideUpdate({ ...base, serverVersion: null, strictVersion: true, candidate: manifest({ version: "0.0.114", build: 9e12 }) })).toEqual({ kind: "none", reason: "older" })
  })
  it("a null server version skips the range check (standalone mode)", () => {
    expect(decideUpdate({ ...base, serverVersion: null, candidate: manifest({ version: "0.0.116", minServerVersion: "9.0.0" }) })).toEqual({ kind: "update" })
    expect(decideUpdate({ ...base, serverVersion: "0.0.115", candidate: manifest({ version: "0.0.116", minServerVersion: "9.0.0" }) })).toEqual({ kind: "none", reason: "server-too-old" })
  })
})

describe("parseManifest", () => {
  it("accepts a valid manifest in the server's format", () => {
    const m = parseManifest(JSON.stringify(manifest()))
    expect(m.artifact).toBe("Gora.zip")
    expect(m.build).toBe(200)
  })
  it("refuses unknown fields (the old `file` field included) and bad values", () => {
    expect(() => parseManifest(JSON.stringify({ ...manifest(), extra: 1 }))).toThrow(/unknown field/)
    const { artifact, ...rest } = manifest()
    expect(artifact).toBe("Gora.zip")
    expect(() => parseManifest(JSON.stringify({ ...rest, file: "Gora.zip" }))).toThrow()
    for (const bad of [{ product: "x" }, { channel: "nightly" }, { version: "latest" }, { build: -1 }, { build: 1.5 }, { artifact: "../x.zip" }, { sha256: "zz" }, { size: 0 }, { notes: { ru: "a" } }, { publishedAt: "yesterday" }]) {
      expect(() => parseManifest(JSON.stringify({ ...manifest(), ...bad }))).toThrow()
    }
    expect(() => parseManifest("nope")).toThrow()
    expect(() => parseManifest("[]")).toThrow()
  })
  it("maps platforms to products", () => {
    expect(desktopProductFor("darwin", "arm64")).toBe("desktop-mac-arm64")
    expect(desktopProductFor("win32", "x64")).toBe("desktop-win-x64")
    expect(desktopProductFor("linux", "arm64")).toBeNull()
  })
})
