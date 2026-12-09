import { describe, expect, it } from "vitest"
import type { ReleaseManifest } from "../../../shared/updates"
import { autoAsksGithub, chooseOffer, type SourceOffer } from "../source-select"

const offer = (source: "server" | "github", version: string, build = 1): SourceOffer => ({
  source, manifest: { product: "desktop-linux-x64", channel: "stable", version, build, minServerVersion: "0.0.1", artifact: "a.AppImage", sha256: "a".repeat(64), size: 1, notes: { ru: "", en: "" }, publishedAt: "2026-12-09T00:00:00.000Z" } as ReleaseManifest,
})

describe("chooseOffer", () => {
  it("takes the highest version", () => {
    expect(chooseOffer([offer("server", "0.0.115"), offer("github", "0.0.116")], "auto")?.source).toBe("github")
    expect(chooseOffer([offer("server", "0.0.117"), offer("github", "0.0.116")], "auto")?.source).toBe("server")
    expect(chooseOffer([offer("github", "0.0.117-beta.1"), offer("server", "0.0.116")], "auto")?.source).toBe("github")
  })
  it("prefers the server at the same version whatever the builds, in any order", () => {
    expect(chooseOffer([offer("github", "0.0.116", 9_999_999_999), offer("server", "0.0.116", 5)], "auto")?.source).toBe("server")
    expect(chooseOffer([offer("server", "0.0.116", 5), offer("github", "0.0.116", 9_999_999_999)], "auto")?.source).toBe("server")
  })
  it("the setting restricts the sources; nothing in, nothing out", () => {
    const both = [offer("server", "0.0.118"), offer("github", "0.0.116")]
    expect(chooseOffer(both, "github")?.source).toBe("github")
    expect(chooseOffer(both, "server")?.source).toBe("server")
    expect(chooseOffer([offer("github", "0.0.116")], "server")).toBeNull()
    expect(chooseOffer([], "auto")).toBeNull()
  })
})

describe("autoAsksGithub", () => {
  it("asks everywhere except a Mac whose app has a signing identity", () => {
    expect(autoAsksGithub("linux", null)).toBe(true)
    expect(autoAsksGithub("win32", null)).toBe(true)
    expect(autoAsksGithub("darwin", "adhoc")).toBe(true)
    expect(autoAsksGithub("darwin", null)).toBe(true)
    expect(autoAsksGithub("darwin", "identity")).toBe(false)
  })
})
