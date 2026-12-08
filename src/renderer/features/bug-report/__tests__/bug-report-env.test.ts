import { describe, expect, it } from "vitest"
import { environmentFrom } from "../bug-report-env"

const base = { electron: false, phone: false, nodePlatform: "", arch: "", userAgent: "", android: false, appVersion: "0.0.115", serverVersion: "0.0.115", language: "en" }

describe("environmentFrom", () => {
  it("desktop on an Intel Mac", () => {
    expect(environmentFrom({ ...base, electron: true, nodePlatform: "darwin", arch: "x64" })).toMatchObject({ surface: "desktop", os: "macOS", arch: "x64", platform: "desktop-mac-intel" })
  })
  it("browser and phone shell", () => {
    expect(environmentFrom({ ...base, userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64)" })).toMatchObject({ surface: "web", os: "Windows", platform: "web" })
    expect(environmentFrom({ ...base, phone: true, userAgent: "Mozilla/5.0 (iPhone)" })).toMatchObject({ surface: "phone", os: "iOS", platform: "web" })
    expect(environmentFrom({ ...base, phone: true, android: true, userAgent: "Android" }).platform).toBe("android")
  })
  it("unknown versions say so", () => {
    expect(environmentFrom({ ...base, electron: true, nodePlatform: "linux", arch: "arm64", appVersion: "", serverVersion: null })).toMatchObject({ appVersion: "unknown", serverVersion: "unknown", platform: "linux" })
  })
})
