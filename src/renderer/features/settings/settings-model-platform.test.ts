// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const setPlatform = (platform: string) => { ;(window as unknown as { desktopApi?: { platform: string } }).desktopApi = { platform } }
beforeEach(() => vi.resetModules())
afterEach(() => { ;(window as unknown as { desktopApi?: unknown }).desktopApi = undefined })

describe("Mac-only settings", () => {
  it("are not listed on Windows and Linux", async () => {
    for (const platform of ["win32", "linux"]) {
      vi.resetModules(); setPlatform(platform)
      const model = await import("./settings-model")
      expect(model.SETTINGS_SECTIONS.some(section => section.id === "ai:mac")).toBe(false)
      const devices = model.SETTINGS_SECTIONS.find(section => section.id === "server:devices")!
      expect(devices.anchors.map(anchor => anchor.id)).not.toContain("mac-access")
      // an old deep link lands on a page that exists
      const route = model.resolveSettingsRoute("ai:mac")
      expect(model.SETTINGS_SECTIONS.some(section => section.group === route.group && section.section === route.section)).toBe(true)
    }
  })

  it("stay on the Mac", async () => {
    setPlatform("darwin")
    const model = await import("./settings-model")
    expect(model.SETTINGS_SECTIONS.some(section => section.id === "ai:mac")).toBe(true)
    expect(model.SETTINGS_SECTIONS.find(section => section.id === "server:devices")!.anchors.map(anchor => anchor.id)).toContain("mac-access")
  })
})

describe("the browser build", () => {
  it("keeps «My servers» and leaves this Mac's parts of the page out", async () => {
    ;setPlatform("darwin"); ;(window as unknown as { goraWeb?: unknown }).goraWeb = { web: true }
    const model = await import("./settings-model")
    expect(model.SETTINGS_TABS["server:connection"]!.map(tab => tab.id)).toEqual(["servers"])
    expect(model.SETTINGS_SECTIONS.find(section => section.id === "server:connection")!.anchors.map(anchor => anchor.id)).toEqual(["servers"])
    expect(model.settingsTabForRoute("server:connection")).toBe("servers")
    // Starting with the computer is this app's own setting.
    expect(model.SETTINGS_SECTIONS.find(section => section.id === "general:general")!.anchors.map(anchor => anchor.id)).not.toContain("startup")
    ;(window as unknown as { goraWeb?: unknown }).goraWeb = undefined
  })
})
