// @vitest-environment jsdom
import React, { act } from "react"
import { Provider } from "jotai"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { LimitsOverview } from "../../../shared/usage-limits"
import type { SystemStatus } from "../../../shared/status-bar"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const NOW = Date.UTC(2026, 10, 26, 9, 0)
const HOUR = 3_600_000
const state = vi.hoisted(() => ({
  limits: null as unknown,
  system: null as unknown,
  egress: null as unknown,
  toggle: vi.fn(),
  target: { kind: "server", status: "connected", sshHost: "gora.example" } as Record<string, unknown> | null,
  refresh: vi.fn(),
  query: vi.fn(),
  actions: { openConnectionSettings: vi.fn(), openMcpSettings: vi.fn(), openServersSettings: vi.fn(), openTaskBoard: vi.fn(), openTerminals: vi.fn(), openChat: vi.fn(), openMacAccessSettings: vi.fn(), openProxySettings: vi.fn() },
  openLimits: vi.fn(),
}))

vi.mock("../../lib/i18n", () => ({
  useT: () => (key: string, params?: Record<string, unknown>) => (params ? `${key} ${JSON.stringify(params)}` : key),
  useLocale: () => "ru",
}))
vi.mock("../../lib/trpc", () => ({
  trpc: {
    useUtils: () => ({ limits: { overview: { setData: vi.fn() } }, egressProxy: { status: { setData: vi.fn() } } }),
    egressProxy: { status: { useQuery: () => ({ data: state.egress }) }, setEnabled: { useMutation: () => ({ mutate: state.toggle, isPending: false }) } },
    limits: { refresh: { useMutation: () => ({ mutate: state.refresh, isPending: false }) } },
    localModels: { installing: { useQuery: () => ({ data: [] }) } },
    system: { status: { useQuery: (input: unknown, options: unknown) => { state.query(input, options); return { data: state.system } } } },
  },
}))
vi.mock("../limits/use-usage-limits", () => ({ useUsageLimits: () => ({ data: state.limits }), useNow: () => NOW, openLimitsSettings: state.openLimits }))
vi.mock("../../lib/runtime-target", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/runtime-target")>()),
  useRuntimeTarget: () => ({ target: state.target }),
}))
vi.mock("./status-bar-actions", () => state.actions)

import { TooltipProvider } from "../../components/ui/tooltip"
import { isFullscreenAtom, statusBarEnabledAtom } from "../../lib/atoms"
import { appStore } from "../../lib/jotai-store"
import { StatusBar, SYSTEM_STATUS_POLL_MS, linkStateOf } from "./status-bar"

const limits: LimitsOverview = {
  at: NOW,
  providers: [
    {
      key: "claude:1", family: "claude", label: "Claude", account: null, plan: "max", providerIds: ["claude-code"], credits: null, updatedAt: NOW, source: "run",
      note: "percent-unavailable", blockedUntil: null, estimate: null,
      windows: [
        { id: "five_hour", kind: "session", minutes: 300, usedPercent: null, resetsAt: NOW + 2 * HOUR + 48 * 60_000 },
        { id: "seven_day", kind: "week", minutes: 10080, usedPercent: null, resetsAt: NOW + 102 * HOUR },
      ],
    },
    {
      key: "codex", family: "codex", label: "Codex", account: null, plan: null, providerIds: ["codex"], credits: null, updatedAt: NOW, source: "poll", note: null, blockedUntil: null, estimate: null,
      windows: [
        { id: "codex:primary", kind: "session", minutes: 300, usedPercent: 86, resetsAt: NOW + 3 * HOUR },
        { id: "codex:secondary", kind: "week", minutes: 10080, usedPercent: 100, resetsAt: NOW + 30 * HOUR },
      ],
    },
  ],
}
const system: SystemStatus = {
  at: NOW, memory: { heapUsed: 3.2 * 1024 ** 3, heapLimit: 4 * 1024 ** 3, rss: 3.6 * 1024 ** 3 }, uptimeSec: 7200,
  runs: { active: 3, subagents: 1 }, terminals: 4, mcp: { connected: ["atlas", "blender"], total: 3, checkedAt: NOW - HOUR }, servers: { total: 2, reachable: 1, names: ["prod", "stage"] },
}

let root: Root
let host: HTMLDivElement
beforeEach(() => {
  state.limits = limits
  state.system = system
  state.target = { kind: "server", status: "connected", sshHost: "gora.example" }
  state.query.mockClear()
  Object.values(state.actions).forEach((fn) => fn.mockClear())
  state.refresh.mockClear()
  state.toggle.mockClear()
  state.egress = null
  state.openLimits.mockClear()
  appStore.set(statusBarEnabledAtom, true)
  appStore.set(isFullscreenAtom, false)
  host = document.createElement("div")
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const mount = () => act(async () => root.render(<Provider store={appStore}><TooltipProvider><StatusBar /></TooltipProvider></Provider>))
const bar = () => host.querySelector("[data-status-bar]")
const item = (name: string) => host.querySelector(`[data-item="${name}"]`) as HTMLButtonElement | null
const click = (element: Element | null) => act(async () => { (element as HTMLElement).click() })

describe("StatusBar", () => {
  it("is drawn by default and hidden by «Строка состояния»", async () => {
    await mount()
    expect(bar()).not.toBeNull()
    await act(async () => appStore.set(statusBarEnabledAtom, false))
    expect(bar()).toBeNull()
    await act(async () => appStore.set(statusBarEnabledAtom, true))
    expect(bar()).not.toBeNull()
  })

  it("is not drawn in fullscreen", async () => {
    await mount()
    await act(async () => appStore.set(isFullscreenAtom, true))
    expect(bar()).toBeNull()
  })

  it("lists each provider's limits; «—» stands for a percent the provider did not give", async () => {
    await mount()
    const [claude, codex] = Array.from(host.querySelectorAll('[data-item="limit"]'))
    expect(claude!.getAttribute("data-limit")).toBe("claude:1")
    expect(claude!.getAttribute("data-tone")).toBe("neutral")
    const claudeText = claude!.querySelector(".gora-sbar-text")!.textContent!
    expect(claudeText.startsWith("— ")).toBe(true)
    expect(claudeText.split(" · ")).toHaveLength(2)
    expect((claude!.querySelector(".gora-sbar-meter > span") as HTMLElement).style.width).toBe("0%")
    expect(codex!.getAttribute("data-tone")).toBe("critical")
    expect(Array.from(codex!.querySelectorAll(".gora-sbar-text [data-tone]")).map((node) => node.getAttribute("data-tone"))).toEqual(["warning", "critical"])
    expect(codex!.querySelector(".gora-sbar-text")!.textContent).toContain("86% ")
    expect((codex!.querySelector(".gora-sbar-meter > span") as HTMLElement).style.width).toBe("100%")
  })

  it("opens the limits page on a provider and refreshes on the refresh button", async () => {
    await mount()
    await click(item("limit"))
    expect(state.openLimits).toHaveBeenCalledTimes(1)
    await click(item("refresh"))
    expect(state.refresh).toHaveBeenCalledTimes(1)
  })

  it("shows the runtime's state from one polled query and opens the right place on click", async () => {
    await mount()
    expect(state.query.mock.calls[0]![1]).toMatchObject({ enabled: true, refetchInterval: SYSTEM_STATUS_POLL_MS, refetchIntervalInBackground: false })
    expect(SYSTEM_STATUS_POLL_MS).toBeGreaterThanOrEqual(15_000)
    expect(SYSTEM_STATUS_POLL_MS).toBeLessThanOrEqual(30_000)
    expect(item("runs")!.textContent).toBe("3")
    expect(item("terminals")!.textContent).toBe("4")
    expect(item("mcp")!.textContent).toBe("2")
    expect(item("servers")!.textContent).toBe("2")
    expect(item("memory")!.getAttribute("data-tone")).toBe("warning")
    expect(item("link")!.getAttribute("data-link")).toBe("connected")
    await click(item("runs"))
    await click(item("terminals"))
    await click(item("mcp"))
    await click(item("servers"))
    await click(item("link"))
    expect(state.actions.openTaskBoard).toHaveBeenCalledTimes(1)
    expect(state.actions.openTerminals).toHaveBeenCalledTimes(1)
    expect(state.actions.openMcpSettings).toHaveBeenCalledTimes(1)
    expect(state.actions.openServersSettings).toHaveBeenCalledTimes(1)
    expect(state.actions.openConnectionSettings).toHaveBeenCalledTimes(1)
  })

  it("keeps the link dot when nothing else is known, and stops polling while the server is away", async () => {
    state.limits = { at: NOW, providers: [] }
    state.system = undefined
    state.target = { kind: "server", status: "offline", reconnect: { attempt: 2 } }
    await mount()
    expect(host.querySelector('[data-side="limits"]')).toBeNull()
    expect(item("runs")).toBeNull()
    expect(item("memory")).toBeNull()
    expect(item("link")!.getAttribute("data-link")).toBe("reconnecting")
    expect(state.query.mock.calls[0]![1]).toMatchObject({ enabled: false })
  })

  it("leaves out what the runtime does not have", async () => {
    state.system = { ...system, terminals: 0, mcp: null, servers: { total: 0, reachable: 0, names: [] }, runs: { active: 0, subagents: 0 } }
    await mount()
    expect(item("runs")!.textContent).toBe("0")
    expect(item("terminals")).toBeNull()
    expect(item("mcp")).toBeNull()
    expect(item("servers")).toBeNull()
  })
})

describe("«Прокси / VDS» quick switch", () => {
  const egress = (over: Record<string, unknown> = {}) => ({ enabled: false, active: false, url: "socks5h://10.8.0.1:1080", lastIp: null, lastError: null, runsBeforeSwitch: [], ...over })

  it("is not drawn until a proxy address is saved", async () => {
    await mount()
    expect(item("egress")).toBeNull()
  })

  it("flips «Весь исходящий трафик через VDS» on a click and shows the state", async () => {
    state.egress = egress()
    await mount()
    expect(item("egress")!.hasAttribute("data-on")).toBe(false)
    await click(item("egress"))
    expect(state.toggle).toHaveBeenCalledWith({ enabled: true })
  })

  it("shows the route as on and turns it off on a click", async () => {
    state.egress = egress({ enabled: true, active: true, runsBeforeSwitch: [{ id: "r1", provider: "claude", startedAt: 1 }] })
    await mount()
    expect(item("egress")!.hasAttribute("data-on")).toBe(true)
    await click(item("egress"))
    expect(state.toggle).toHaveBeenLastCalledWith({ enabled: false })
  })
})

describe("linkStateOf", () => {
  const target = (over: Record<string, unknown>) => ({ kind: "server", status: "connected", ...over }) as never
  it("maps the runtime target to the dot", () => {
    expect(linkStateOf(null)).toBe("offline")
    expect(linkStateOf(target({ kind: "local", status: "local" }))).toBe("local")
    expect(linkStateOf(target({}))).toBe("connected")
    expect(linkStateOf(target({ status: "connecting" }))).toBe("reconnecting")
    expect(linkStateOf(target({ status: "offline", reconnect: { attempt: 1 } }))).toBe("reconnecting")
    expect(linkStateOf(target({ status: "offline" }))).toBe("offline")
    expect(linkStateOf(target({ status: "unauthenticated" }))).toBe("offline")
    expect(linkStateOf(target({ status: "version-mismatch" }))).toBe("offline")
  })
})
