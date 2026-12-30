import { describe, expect, it } from "vitest"
import { getResolvedHotkey, isCustomHotkey, isRemappable } from "./shortcut-registry"

describe("the user's own shortcuts", () => {
  const config = { version: 1 as const, bindings: { "open-in-editor": "cmd+shift+j", "undo-archive": "cmd+shift+u" } }

  it("apply where the key is read from settings", () => {
    expect(getResolvedHotkey("open-in-editor", config)).toBe("cmd+shift+j")
    expect(isCustomHotkey("open-in-editor", config)).toBe(true)
  })

  it("are ignored for a shortcut whose handler has a fixed key: hints and settings show the key that works", () => {
    expect(isRemappable("undo-archive")).toBe(false)
    expect(getResolvedHotkey("undo-archive", config)).toBe(getResolvedHotkey("undo-archive", { version: 1, bindings: {} }))
    expect(isCustomHotkey("undo-archive", config)).toBe(false)
  })
})
