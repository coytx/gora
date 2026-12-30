import Database from "better-sqlite3"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { forgetNativeSwitches, nativeMode, nativeSwitches, NATIVE_SWITCHES_KEY, setNativeSwitches } from "../switches"

const open = () => {
  const db = new Database(":memory:")
  db.exec("CREATE TABLE hub_runtime (key text PRIMARY KEY, value text)")
  return db
}
let db = open()
beforeEach(() => { db = open(); forgetNativeSwitches() })
afterEach(() => forgetNativeSwitches())

const row = (value: string) => db.prepare("INSERT OR REPLACE INTO hub_runtime VALUES (?, ?)").run(NATIVE_SWITCHES_KEY, value)

describe("native switches", () => {
  it("is all off without a row or an open database, and does not open one", () => {
    expect(Object.values(nativeSwitches(db))).toEqual(Array(8).fill("off"))
    forgetNativeSwitches()
    expect(nativeSwitches().scan).toBe("off")
    expect(nativeMode("scan", {})).toBe("off")
  })

  it("keeps one row, read at most every few seconds; a change through here acts at once", () => {
    expect(nativeSwitches(db, 1000).scan).toBe("off")
    row('{"scan":"on","files":"nonsense"}')
    expect(nativeSwitches(db, 2000).scan).toBe("off")
    expect(nativeSwitches(db, 4001)).toMatchObject({ scan: "on", files: "off" })
    expect(setNativeSwitches({ files: "shadow" }, db)).toMatchObject({ scan: "on", files: "shadow" })
    expect(nativeSwitches(db)).toMatchObject({ scan: "on", files: "shadow" })
    expect(JSON.parse((db.prepare("SELECT value FROM hub_runtime").get() as { value: string }).value)).toMatchObject({ scan: "on", files: "shadow", canvas: "off" })
  })

  it("moves both writers of the design files together", () => {
    expect(() => setNativeSwitches({ canvas: "on" }, db)).toThrow("canvas and design")
    expect(() => setNativeSwitches({ canvas: "on", design: "shadow" }, db)).toThrow()
    // events cannot be compared without a second write: no shadow mode, also not from a stored row
    expect(() => setNativeSwitches({ events: "shadow" }, db)).toThrow(/no shadow mode/)
    setNativeSwitches({ canvas: "on", design: "on" }, db)
    expect(() => setNativeSwitches({ design: "off" }, db)).toThrow()
    // a row written by hand
    row('{"canvas":"on","design":"shadow"}')
    forgetNativeSwitches()
    expect(nativeSwitches(db)).toMatchObject({ canvas: "off", design: "shadow" })
    row('{"events":"shadow","transcripts":"shadow"}')
    forgetNativeSwitches()
    expect(nativeSwitches(db)).toMatchObject({ events: "off", transcripts: "shadow" })
  })

  it("lets the painter act only while the canvas is on", () => {
    expect(() => setNativeSwitches({ paint: "on" }, db)).toThrow("canvas that is on")
    expect(() => setNativeSwitches({ canvas: "shadow", paint: "shadow" }, db)).toThrow("canvas that is on")
    setNativeSwitches({ canvas: "on", design: "on", paint: "on" }, db)
    expect(nativeMode("paint", {})).toBe("on")
    expect(nativeMode("paint", { GORA_NATIVE: "off" })).toBe("off")
    expect(nativeMode("paint", { GORA_NATIVE: "shadow" })).toBe("off")
    // the canvas goes back without asking the painter; the painter rests and resumes with it
    setNativeSwitches({ canvas: "off", design: "off" }, db)
    expect(nativeMode("paint", {})).toBe("off")
    expect(nativeMode("paint", { GORA_NATIVE: "on" })).toBe("on")
    setNativeSwitches({ paint: "off" }, db)
    expect(nativeMode("paint", { GORA_NATIVE: "on" })).toBe("off")
  })

  it("keeps the last known switches when the row cannot be read", () => {
    row('{"scan":"on"}')
    expect(nativeSwitches(db, 1000).scan).toBe("on")
    const broken = { prepare: vi.fn(() => { throw new Error("database is locked") }) }
    expect(nativeSwitches(broken, 9000).scan).toBe("on")
    expect(broken.prepare).toHaveBeenCalled()
  })

  it("lets GORA_NATIVE override every feature", () => {
    expect(nativeMode("events", { GORA_NATIVE: "on" })).toBe("on")
    expect(nativeMode("canvas", { GORA_NATIVE: "shadow" })).toBe("shadow")
    expect(nativeMode("scan", { GORA_NATIVE: "off" })).toBe("off")
    expect(nativeMode("scan", { GORA_NATIVE: "yes" })).toBe("off")
  })
})
