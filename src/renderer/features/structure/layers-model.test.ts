// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { homeInterfaceMode, layerHasContent, loadInterfaceMode, loadLayer, saveInterfaceMode, saveLayer, LAYER_MODES } from "./layers-model"

beforeEach(() => window.localStorage.clear())
afterEach(() => vi.restoreAllMocks())

describe("layers model", () => {
  it("remembers the layer and the interface mode per project", () => {
    expect(loadLayer("a")).toBeNull()
    saveLayer("a", "interface")
    saveLayer("b", "links")
    saveInterfaceMode("a", "layout")
    expect(loadLayer("a")).toBe("interface")
    expect(loadLayer("b")).toBe("links")
    expect(loadInterfaceMode("a")).toBe("layout")
    expect(loadInterfaceMode("b")).toBeNull()
  })

  it("an invalid stored value is null", () => {
    window.localStorage.setItem("gora:structure:layer:a", "nope")
    window.localStorage.setItem("gora:structure:ifmode:a", "map")
    expect(loadLayer("a")).toBeNull()
    expect(loadInterfaceMode("a")).toBeNull()
  })

  it("swallows a throwing storage", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("denied") })
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("denied") })
    expect(loadLayer("a")).toBeNull()
    expect(loadInterfaceMode("a")).toBeNull()
    expect(() => saveLayer("a", "server")).not.toThrow()
    expect(() => saveInterfaceMode("a", "screens")).not.toThrow()
  })

  it("lists the modes of each layer", () => {
    expect(LAYER_MODES.server).toEqual(["map", "data", "processes", "list", "branches"])
    expect(LAYER_MODES.interface).toEqual(["screens", "layout"])
    expect(LAYER_MODES.links).toEqual(["links"])
  })

  it("the server layer always has content; the others need a client app or design files", () => {
    const none = { hasClientApp: false, hasDesignFiles: false }
    expect(layerHasContent({ layer: "server", ...none })).toBe(true)
    expect(layerHasContent({ layer: "interface", ...none })).toBe(false)
    expect(layerHasContent({ layer: "links", ...none })).toBe(false)
    expect(layerHasContent({ layer: "interface", hasClientApp: true, hasDesignFiles: false })).toBe(true)
    expect(layerHasContent({ layer: "links", hasClientApp: false, hasDesignFiles: true })).toBe(true)
  })

  it("picks the home interface mode", () => {
    expect(homeInterfaceMode({ uxApproved: false, screens: 0 })).toBe("screens")
    expect(homeInterfaceMode({ uxApproved: true, screens: 3 })).toBe("screens")
    expect(homeInterfaceMode({ uxApproved: true, screens: 0 })).toBe("layout")
  })
})
