/**
 * The lifecycle ticks once a second forever and pushes its state into the
 * menu-bar indicator. The native adapter rebuilds the tray menu and the Dock
 * menu on every update, so an unchanged state must not reach it.
 */
import { describe, expect, it, vi } from "vitest"
import type { ExecutorGrantView, ExecutorLocalState } from "../../../../shared/executor-protocol/local-api"
import { ExecutorIndicator, type ExecutorMenuEntry } from "../indicator"
import { MENU_ICONS } from "../menu-icons"

const idle: ExecutorLocalState = { enabled: false, connection: "stopped", grants: [], requests: [], handoffs: [] }
const grant = (grantId: string, remainingMs: number): ExecutorGrantView =>
  ({ grantId, taskId: "task", runId: "run", chatId: "chat", agentPath: ["agent"], scopes: ["ui.browser"], state: "active", remainingMs })

function indicator() {
  const update = vi.fn()
  const stop = vi.fn()
  return { update, stop, indicator: new ExecutorIndicator({ update, dispose() {} }, stop) }
}

describe("menu-bar indicator updates", () => {
  it("rebuilds the menus once for a state that does not change", () => {
    const h = indicator()
    for (let tick = 0; tick < 60; tick += 1) h.indicator.update(structuredClone(idle))
    expect(h.update).toHaveBeenCalledTimes(1)
  })

  it("rebuilds when what is shown changes, and only then", () => {
    const h = indicator()
    h.indicator.update(idle)
    h.indicator.update({ ...idle, enabled: true, connection: "connected", grants: [grant("grt-1", 10 * 60_000)] })
    expect(h.update).toHaveBeenCalledTimes(2)
    // Same minute on the label: nothing to redraw.
    h.indicator.update({ ...idle, enabled: true, connection: "connected", grants: [grant("grt-1", 10 * 60_000 - 1_000)] })
    expect(h.update).toHaveBeenCalledTimes(2)
    // The minute changed.
    h.indicator.update({ ...idle, enabled: true, connection: "connected", grants: [grant("grt-1", 9 * 60_000)] })
    expect(h.update).toHaveBeenCalledTimes(3)
    h.indicator.update(idle)
    expect(h.update).toHaveBeenCalledTimes(4)
  })

  it("rebuilds when the same labels would stop another grant", () => {
    const h = indicator()
    const state = (grantId: string): ExecutorLocalState => ({ ...idle, enabled: true, connection: "connected", grants: [grant(grantId, 10 * 60_000)] })
    h.indicator.update(state("grt-1"))
    h.indicator.update(state("grt-2"))
    expect(h.update).toHaveBeenCalledTimes(2)
    const entries = h.update.mock.calls[1]![1] as ExecutorMenuEntry[]
    entries.find(entry => entry.submenu)!.submenu!.find(entry => entry.icon === "off")!.click!()
    expect(h.stop).toHaveBeenCalledWith("grt-2")
  })

  it("shows nothing without access, and marks a request and a pause", () => {
    const h = indicator()
    const mode = (state: Partial<ExecutorLocalState>) => { h.indicator.update({ ...idle, enabled: true, connection: "connected", ...state }); return h.update.mock.lastCall![2] }
    expect(mode({})).toBe("off")
    expect(mode({ grants: [grant("grt-1", 60_000)] })).toBe("on")
    expect(mode({ grants: [{ ...grant("grt-1", 60_000), state: "suspended" }] })).toBe("paused")
    expect(mode({ requests: [{ requestId: "req-1" }] as unknown as ExecutorLocalState["requests"] })).toBe("asks")
  })

  it("keeps every line of the menu short: what is allowed is a list in its own submenu", () => {
    const h = indicator()
    h.indicator.update({ ...idle, enabled: true, connection: "connected", standing: { scopes: ["terminal", "files.rw", "ui.app", "ui.browser", "ui.preview", "install.typed"], duration: "until-off", startedAt: 1, deadlineAt: null, vaultPaused: false } })
    const entries = h.update.mock.lastCall![1] as ExecutorMenuEntry[]
    const labels = entries.flatMap(entry => [entry, ...(entry.submenu ?? [])]).flatMap(entry => entry.label ?? [])
    expect(labels).toHaveLength(10)
    expect(Math.max(...labels.map(label => label.length))).toBeLessThanOrEqual(30)
  })

  it("has only PNG pictures: the menu bar cannot draw SVG and would stay empty", () => {
    for (const pair of Object.values(MENU_ICONS)) for (const data of pair) expect(Buffer.from(data, "base64").subarray(1, 4).toString()).toBe("PNG")
  })
})
