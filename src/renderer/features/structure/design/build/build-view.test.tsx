// @vitest-environment jsdom
import { act, type ReactNode } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { DesignModeDetailProps, DesignModeViewProps } from "../registry"
import { emptyDesignScan } from "../../../../../shared/design-scan"
import { fixtureShots, planFixture, S, shopDesign, SHOP_SCREENS } from "./__tests__/build-fixtures"
import { impactFixture } from "./impact-fixtures"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const h = vi.hoisted(() => ({
  design: undefined as unknown,
  designError: false,
  me: { data: { isOwner: true } as unknown, isError: false },
  shots: {} as Record<string, unknown[]>,
  notes: [] as unknown[],
  impact: undefined as unknown,
  scan: undefined as unknown,
  rescan: vi.fn(async (_i: unknown) => ({}) as unknown),
  plan: vi.fn(async (_i: unknown) => ({}) as unknown),
  accept: vi.fn(async (_i: unknown) => ({})),
  unaccept: vi.fn(async (_i: unknown) => ({})),
  note: vi.fn(async (_i: unknown) => ({})),
  select: vi.fn(),
  taskDetail: vi.fn(async (_i: unknown) => ({ taskChatId: "chat-task-1" }) as unknown),
  invalidate: vi.fn(),
  send: vi.fn(async (_c: string, _m: string) => true),
  toast: { success: vi.fn(), error: vi.fn() },
  refetch: vi.fn(),
}))

vi.mock("../../../../lib/trpc", () => ({
  trpc: {
    useUtils: () => ({
      design: { get: { invalidate: h.invalidate }, scan: { invalidate: h.invalidate }, screenNotes: { invalidate: h.invalidate }, screenShots: { invalidate: h.invalidate } },
      projectOrchestrator: { overview: { invalidate: h.invalidate }, taskDetail: { fetch: h.taskDetail } },
    }),
    runtimeTarget: { access: { me: { useQuery: () => ({ data: h.me.data, isError: h.me.isError }) } } },
    design: {
      get: { useQuery: () => ({ data: h.designError ? undefined : h.design, isError: h.designError, refetch: h.refetch }) },
      screenShots: { useQuery: (input: { screen: string }, opts?: { enabled?: boolean }) => ({ data: opts?.enabled === false ? undefined : h.shots[input.screen], isLoading: false, isError: false, refetch: vi.fn() }) },
      screenNotes: { useQuery: () => ({ data: h.notes, isLoading: false, isError: false }) },
      impact: { useQuery: () => ({ data: h.impact, isLoading: false, isError: false, refetch: h.refetch }) },
      scan: { useQuery: () => ({ data: h.scan, isLoading: false, isError: false }) },
      rescan: { useMutation: () => ({ mutateAsync: h.rescan, isPending: false }) },
      buildMissing: { useMutation: () => ({ mutateAsync: h.plan, isPending: false }) },
      acceptScreen: { useMutation: () => ({ mutateAsync: h.accept, isPending: false }) },
      unacceptScreen: { useMutation: () => ({ mutateAsync: h.unaccept, isPending: false }) },
      noteScreen: { useMutation: () => ({ mutateAsync: h.note, isPending: false }) },
    },
  },
}))
vi.mock("../canvas/board-thumb", () => ({ useCanvasLibrary: () => null, looseScreens: () => [], boardsOfScreen: () => [], ScreenMockup: () => null }))
vi.mock("sonner", () => ({ toast: h.toast }))
vi.mock("../../../results/use-result-actions", () => ({ sendMessageToChat: (c: string, m: string) => h.send(c, m) }))
vi.mock("jotai", async (orig) => ({ ...(await orig<typeof import("jotai")>()), useSetAtom: () => h.select }))

import { BuildDetail } from "./build-detail"
import { BuildView } from "./build-view"

let root: Root | null = null
const q = (sel: string) => document.querySelector<HTMLElement>(sel)
const qa = (sel: string) => Array.from(document.querySelectorAll<HTMLElement>(sel))
const card = (slug: string) => q(`[data-testid=build-card][data-key="${S(slug)}"]`)!
const within = (el: Element, sel: string) => el.querySelector<HTMLElement>(sel)
const click = async (el: Element | null | undefined) => { await act(async () => void (el as HTMLElement).click()) }
const flush = async () => { await act(async () => { await Promise.resolve() }) }
const mount = async (node: ReactNode) => {
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root!.render(node))
}
const viewProps = (over: Partial<DesignModeViewProps> = {}): DesignModeViewProps => ({ projectId: "p1", chatId: "chat-1", layer: "interface", onOpenMode: vi.fn(), selectedKey: null, onSelectKey: vi.fn(), ...over })
const detailProps = (over: Partial<DesignModeDetailProps> = {}): DesignModeDetailProps => ({ projectId: "p1", selectedKey: S("orders.new"), onClose: vi.fn(), chatId: "chat-1", onSelectKey: vi.fn(), onOpenServer: vi.fn(), ...over })

beforeEach(() => {
  h.design = shopDesign()
  h.designError = false
  h.me = { data: { isOwner: true }, isError: false }
  h.shots = {
    [S("orders.new")]: fixtureShots(S("orders.new"), 4),
    [S("orders.list")]: fixtureShots(S("orders.list"), 6),
    [S("orders.detail")]: fixtureShots(S("orders.detail"), 3),
    [S("home")]: fixtureShots(S("home"), 2),
    [S("login")]: fixtureShots(S("login"), 2),
  }
  h.notes = []
  h.impact = impactFixture({ key: S("orders.new") })
  for (const f of [h.rescan, h.plan, h.accept, h.unaccept, h.note, h.select, h.taskDetail, h.invalidate, h.send, h.refetch, h.toast.success, h.toast.error]) f.mockClear()
  h.plan.mockImplementation(async (input: unknown) => planFixture({ dryRun: (input as { dryRun: boolean }).dryRun }))
})
afterEach(async () => {
  await act(async () => root?.unmount())
  root = null
  document.body.innerHTML = ""
})

describe("BuildView: states of the view", () => {
  it("shows a loading state, then an error with a retry when the design cannot be read", async () => {
    h.design = undefined
    await mount(<BuildView {...viewProps()} />)
    expect(q("[data-testid=build-loading]")).not.toBeNull()
    expect(q("[data-testid=build-error]")).toBeNull()
    await act(async () => root!.unmount())
    root = null
    document.body.innerHTML = ""
    h.designError = true
    await mount(<BuildView {...viewProps()} />)
    expect(q("[data-testid=build-error]")!.textContent).toContain("Не удалось")
    await click(q("[data-testid=build-retry]"))
    expect(h.refetch).toHaveBeenCalledTimes(1)
  })

  it("says there is nothing to lay out when the design has no screens, and asks the agent in the project chat", async () => {
    h.design = shopDesign([])
    await mount(<BuildView {...viewProps()} />)
    expect(q("[data-testid=build-empty]")).not.toBeNull()
    expect(q("[data-testid=build-grid]")).toBeNull()
    await click(q("[data-testid=build-ask]"))
    expect(h.send).toHaveBeenCalledWith("chat-1", expect.stringContaining("Опиши экраны"))
    expect(h.toast.success).toHaveBeenCalled()
  })

  it("the empty state's button is off without a chat", async () => {
    h.design = shopDesign([])
    await mount(<BuildView {...viewProps({ chatId: null })} />)
    expect((q("[data-testid=build-ask]") as HTMLButtonElement).disabled).toBe(true)
  })
})

describe("BuildView: the grid", () => {
  it("draws a card per screen with its status chip, in mixed statuses", async () => {
    await mount(<BuildView {...viewProps()} />)
    expect(qa("[data-testid=build-card]")).toHaveLength(8)
    const statuses = Object.fromEntries(qa("[data-testid=build-card]").map((c) => [c.dataset.key, within(c, "[data-testid=build-status]")!.dataset.status]))
    expect(statuses[S("orders.list")]).toBe("accepted")
    expect(statuses[S("orders.new")]).toBe("built")
    expect(statuses[S("orders.detail")]).toBe("drifted")
    expect(statuses[S("refund")]).toBe("in_progress")
    expect(statuses[S("customers")]).toBe("planned")
    expect(within(card("orders.list"), "[data-testid=build-status]")!.textContent).toBe("Принят")
    expect(within(card("customers"), "[data-testid=build-status]")!.textContent).toBe("Запланирован")
  })

  it("says how many screens are accepted and filters by status chip", async () => {
    await mount(<BuildView {...viewProps()} />)
    expect(q("[data-testid=build-summary]")!.textContent).toBe("Принято 2 из 8")
    expect(qa("[data-testid=build-filter]").map((b) => `${b.dataset.filter}:${b.querySelector("span")!.textContent}`)).toEqual(["all:8", "planned:1", "in_progress:1", "built:3", "drifted:1", "accepted:2"])
    await click(q("[data-testid=build-filter][data-filter=drifted]"))
    expect(qa("[data-testid=build-card]").map((c) => c.dataset.key)).toEqual([S("orders.detail")])
    expect(q("[data-testid=build-filter][data-filter=drifted]")!.getAttribute("aria-pressed")).toBe("true")
    await click(q("[data-testid=build-filter][data-filter=all]"))
    expect(qa("[data-testid=build-card]")).toHaveLength(8)
  })

  it("picking a card selects its screen", async () => {
    const props = viewProps({ selectedKey: S("home") })
    await mount(<BuildView {...props} />)
    await click(within(card("orders.new"), "[data-testid=build-card-title]"))
    expect(props.onSelectKey).toHaveBeenCalledWith(S("orders.new"))
    expect(card("home").getAttribute("aria-current")).toBe("true")
  })

  it("draws the first page and a button for the rest in a big project", async () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ slug: `s${i}`, name: `Экран ${i}`, route: `/s${i}`, status: "planned" as const }))
    h.design = shopDesign(many)
    await mount(<BuildView {...viewProps()} />)
    expect(qa("[data-testid=build-card]")).toHaveLength(36)
    expect(q("[data-testid=build-more]")!.textContent).toContain("4")
    await click(q("[data-testid=build-more]"))
    expect(qa("[data-testid=build-card]")).toHaveLength(40)
    expect(q("[data-testid=build-more]")).toBeNull()
  })
})

describe("BuildView: a card's pictures, checks and task", () => {
  it("groups the pictures by window and theme, with a thumbnail per state", async () => {
    await mount(<BuildView {...viewProps()} />)
    const strip = within(card("orders.list"), "[data-testid=build-shot-strip]")!
    // the laptop window opens first (it has the most pictures); the phone is one click away
    expect(within(strip, "[data-testid=build-strip-viewport][aria-pressed=true]")!.dataset.viewport).toBe("desktop")
    expect(qa("[data-testid=build-card][data-key] [data-testid=build-shot]").length).toBeGreaterThan(0)
    const shown = Array.from(strip.querySelectorAll<HTMLElement>("[data-testid=build-shot]"))
    expect(shown.every((s) => s.dataset.viewport === "desktop" && s.dataset.theme === "light")).toBe(true)
    await click(within(strip, "[data-testid=build-strip-viewport][data-viewport=phone]"))
    expect(Array.from(strip.querySelectorAll<HTMLElement>("[data-testid=build-shot]")).every((s) => s.dataset.viewport === "phone")).toBe(true)
    await click(within(strip, "[data-testid=build-strip-theme][data-theme=dark]"))
    expect(Array.from(strip.querySelectorAll<HTMLElement>("[data-testid=build-shot]")).every((s) => s.dataset.theme === "dark")).toBe(true)
  })

  it("a screen without pictures says why, by where it stands", async () => {
    await mount(<BuildView {...viewProps()} />)
    expect(within(card("customers"), "[data-testid=build-no-shots]")!.textContent).toContain("Кода ещё нет")
    expect(within(card("refund"), "[data-testid=build-no-shots]")!.textContent).toContain("Экран строится")
    expect(within(card("settings"), "[data-testid=build-no-shots]")!.textContent).toContain("Снимков нет")
  })

  it("shows the short result of the checks: counts and the failing rules", async () => {
    await mount(<BuildView {...viewProps()} />)
    const checks = within(card("orders.detail"), "[data-testid=build-checks]")!
    expect(within(checks, "[data-testid=build-checks-block]")!.textContent).toBe("2 блокируют")
    expect(within(checks, "[data-testid=build-checks-warn]")!.textContent).toBe("1 предупреждение")
    expect(Array.from(checks.querySelectorAll<HTMLElement>("[data-rule]")).map((li) => li.dataset.rule)).toEqual(["code.raw-values", "code.unplanned-calls", "lint.placeholder-text"])
    expect(within(card("settings"), "[data-testid=build-checks]")!.dataset.clean).toBe("true")
  })

  it("says an acceptance ended when the file or the pictures changed", async () => {
    await mount(<BuildView {...viewProps()} />)
    expect(within(card("login"), "[data-testid=build-acceptance-ended]")!.textContent).toContain("файл экрана изменили")
    expect(within(card("orders.new"), "[data-testid=build-acceptance-ended]")).toBeNull()
  })

  it("the link of a screen being built opens the chat of its task", async () => {
    await mount(<BuildView {...viewProps()} />)
    const link = within(card("refund"), "[data-testid=build-task-link]")!
    expect(link.dataset.running).toBe("true")
    expect(link.textContent).toContain("Идёт сборка")
    await click(link)
    await flush()
    expect(h.taskDetail).toHaveBeenCalledWith({ taskId: "task-refund" })
    expect(h.select).toHaveBeenCalledWith("chat-task-1")
  })

  it("says so when the task's chat is gone, and selects nothing", async () => {
    h.taskDetail.mockResolvedValueOnce(null)
    await mount(<BuildView {...viewProps()} />)
    await click(within(card("refund"), "[data-testid=build-task-link]"))
    await flush()
    expect(h.select).not.toHaveBeenCalled()
    expect(h.toast.error).toHaveBeenCalledWith("Чат задачи не найден")
  })
})

describe("the viewer", () => {
  const open = async () => {
    await mount(<BuildView {...viewProps()} />)
    await click(within(card("orders.list"), "[data-testid=build-shot][data-state=ready]"))
  }

  it("opens a picture large, with the title and a caption", async () => {
    await open()
    expect(q("[data-testid=build-viewer]")).not.toBeNull()
    expect(q("[data-testid=build-viewer-title]")!.textContent).toBe("Заказы")
    expect((q("[data-testid=build-viewer-image]") as HTMLImageElement).src).toContain("gora-asset")
    expect(q("[data-testid=build-viewer-caption]")!.textContent).toContain("Готово · Ноутбук · Светлая тема")
  })

  it("switches the window, the theme and the state, each only to what exists", async () => {
    await open()
    expect(qa("[data-testid=build-viewer-viewport]").map((b) => b.dataset.viewport)).toEqual(["phone", "desktop"])
    await click(q("[data-testid=build-viewer-state][data-state=empty]"))
    expect(q("[data-testid=build-viewer-caption]")!.textContent).toContain("Пусто")
    // the dark theme has no «empty» picture: it shows the dark one that exists, not nothing
    await click(q("[data-testid=build-viewer-theme][data-theme=dark]"))
    expect(q("[data-testid=build-viewer-caption]")!.textContent).toContain("Тёмная тема")
    expect(q("[data-testid=build-viewer-caption]")!.textContent).toContain("Готово")
    await click(q("[data-testid=build-viewer-viewport][data-viewport=phone]"))
    expect(q("[data-testid=build-viewer-caption]")!.textContent).toContain("Телефон")
    expect(qa("[data-testid=build-viewer-state]").map((b) => b.dataset.state)).toEqual(["ready"])
  })

  it("walks with the arrows and the keyboard, and closes with Escape and with the cross", async () => {
    await open()
    const before = q("[data-testid=build-viewer-caption]")!.textContent
    await click(q("[data-testid=build-viewer-next]"))
    expect(q("[data-testid=build-viewer-caption]")!.textContent).not.toBe(before)
    await click(q("[data-testid=build-viewer-prev]"))
    expect(q("[data-testid=build-viewer-caption]")!.textContent).toBe(before)
    await act(async () => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" })))
    expect(q("[data-testid=build-viewer-caption]")!.textContent).not.toBe(before)
    await act(async () => void document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })))
    expect(q("[data-testid=build-viewer]")).toBeNull()
    await click(within(card("orders.list"), "[data-testid=build-shot]"))
    await click(q("[data-testid=build-viewer-close]"))
    expect(q("[data-testid=build-viewer]")).toBeNull()
  })

  it("says so when a picture cannot be loaded", async () => {
    await open()
    await act(async () => void q("[data-testid=build-viewer-image]")!.dispatchEvent(new Event("error")))
    expect(q("[data-testid=build-viewer-failed]")).not.toBeNull()
  })
})

describe("accept and withdraw", () => {
  it("accepts a built screen with a comment, recording the pictures the owner is looking at", async () => {
    await mount(<BuildView {...viewProps()} />)
    await click(within(card("orders.new"), "[data-testid=build-accept]"))
    const form = within(card("orders.new"), "[data-testid=build-accept-form]")!
    expect(form.dataset.mode).toBe("accept")
    await act(async () => {
      const area = within(form, "[data-testid=build-accept-comment]") as HTMLTextAreaElement
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, "Хорошо, но кнопку выше")
      area.dispatchEvent(new Event("input", { bubbles: true }))
    })
    await click(within(form, "[data-testid=build-accept-confirm]"))
    expect(h.accept).toHaveBeenCalledWith({ projectId: "p1", screen: S("orders.new"), comment: "Хорошо, но кнопку выше", seenShotIds: fixtureShots(S("orders.new"), 4).map((s) => s.id) })
    expect(h.toast.success).toHaveBeenCalledWith("Экран принят")
    expect(h.invalidate).toHaveBeenCalled()
    expect(within(card("orders.new"), "[data-testid=build-accept-form]")).toBeNull()
  })

  it("a screen with no picture is accepted only after the owner ticks «without snapshots»", async () => {
    await mount(<BuildView {...viewProps()} />)
    await click(within(card("settings"), "[data-testid=build-accept]"))
    const form = within(card("settings"), "[data-testid=build-accept-form]")!
    const confirm = within(form, "[data-testid=build-accept-confirm]") as HTMLButtonElement
    expect(confirm.disabled).toBe(true)
    await click(within(form, "[data-testid=build-accept-ack]"))
    expect(confirm.disabled).toBe(false)
    await click(confirm)
    expect(h.accept).toHaveBeenCalledWith({ projectId: "p1", screen: S("settings"), withoutShots: true })
  })

  it("shows the server's refusal and leaves the form open", async () => {
    h.accept.mockRejectedValueOnce(new Error("The pictures changed while you were looking: look at the new ones, then accept."))
    await mount(<BuildView {...viewProps()} />)
    await click(within(card("orders.new"), "[data-testid=build-accept]"))
    await click(within(card("orders.new"), "[data-testid=build-accept-confirm]"))
    expect(h.toast.error).toHaveBeenCalledWith(expect.stringContaining("pictures changed"))
    expect(within(card("orders.new"), "[data-testid=build-accept-form]")).not.toBeNull()
  })

  it("an accepted screen offers «Отменить приёмку», and the comment says what to fix", async () => {
    await mount(<BuildView {...viewProps()} />)
    expect(within(card("orders.list"), "[data-testid=build-accept]")).toBeNull()
    await click(within(card("orders.list"), "[data-testid=build-unaccept]"))
    const form = within(card("orders.list"), "[data-testid=build-accept-form]")!
    expect(form.dataset.mode).toBe("unaccept")
    await act(async () => {
      const area = within(form, "[data-testid=build-accept-comment]") as HTMLTextAreaElement
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, "Сдвинулась шапка")
      area.dispatchEvent(new Event("input", { bubbles: true }))
    })
    await click(within(form, "[data-testid=build-accept-confirm]"))
    expect(h.unaccept).toHaveBeenCalledWith({ projectId: "p1", screen: S("orders.list"), comment: "Сдвинулась шапка" })
    expect(h.toast.success).toHaveBeenCalledWith("Приёмка отменена")
  })

  it("cancelling the form changes nothing", async () => {
    await mount(<BuildView {...viewProps()} />)
    await click(within(card("orders.new"), "[data-testid=build-accept]"))
    await click(within(card("orders.new"), "[data-testid=build-accept-cancel]"))
    expect(h.accept).not.toHaveBeenCalled()
    expect(within(card("orders.new"), "[data-testid=build-accept]")).not.toBeNull()
  })

  it("the screens that are not built cannot be accepted, and say why", async () => {
    await mount(<BuildView {...viewProps()} />)
    for (const [slug, reason] of [["customers", "planned"], ["refund", "in-progress"], ["orders.detail", "drifted"]] as const) {
      const button = within(card(slug), "[data-testid=build-accept]") as HTMLButtonElement
      expect(button.disabled).toBe(true)
      expect(button.dataset.reason).toBe(reason)
      expect(within(card(slug), "[data-testid=build-accept-reason]")!.textContent).not.toBe("")
    }
  })
})

describe("owner-only buttons", () => {
  it("a device that is not the owner's sees accept, withdraw and «Собрать недостающее» off, with the reason", async () => {
    h.me = { data: { isOwner: false }, isError: false }
    await mount(<BuildView {...viewProps()} />)
    const build = q("[data-testid=build-missing]") as HTMLButtonElement
    expect(build.disabled).toBe(true)
    expect(q("[data-testid=build-missing-reason]")!.textContent).toContain("только владелец")
    for (const el of [within(card("orders.new"), "[data-testid=build-accept]"), within(card("orders.list"), "[data-testid=build-unaccept]")]) {
      expect((el as HTMLButtonElement).disabled).toBe(true)
      expect(el!.dataset.reason).toBe("not-owner")
    }
    await click(build)
    expect(h.plan).not.toHaveBeenCalled()
  })

  it("nothing is offered while the role is not known, and the desktop's own profile (no server to ask) is the owner's", async () => {
    h.me = { data: undefined, isError: false }
    await mount(<BuildView {...viewProps()} />)
    expect((q("[data-testid=build-missing]") as HTMLButtonElement).disabled).toBe(true)
    await act(async () => root!.unmount())
    root = null
    document.body.innerHTML = ""
    h.me = { data: undefined, isError: true }
    await mount(<BuildView {...viewProps()} />)
    expect((q("[data-testid=build-missing]") as HTMLButtonElement).disabled).toBe(false)
  })

  it("an owner has them on", async () => {
    await mount(<BuildView {...viewProps()} />)
    expect((q("[data-testid=build-missing]") as HTMLButtonElement).disabled).toBe(false)
    expect((within(card("orders.new"), "[data-testid=build-accept]") as HTMLButtonElement).disabled).toBe(false)
  })
})

describe("«Собрать недостающее»", () => {
  const openDialog = async () => {
    await mount(<BuildView {...viewProps()} />)
    await click(q("[data-testid=build-missing]"))
    await flush()
  }

  it("first runs the dry run, and lists the tasks in order with what each waits for", async () => {
    await openDialog()
    expect(h.plan).toHaveBeenCalledWith({ projectId: "p1", dryRun: true })
    const tasks = qa("[data-testid=build-plan-task]")
    expect(tasks.map((t) => t.dataset.kind)).toEqual(["base", "server", "screen", "screen"])
    expect(tasks[3]!.textContent).toContain("Экран «Возврат»")
    expect(within(tasks[3]!, "[data-testid=build-plan-waits]")!.textContent).toBe("Ждёт: Основа: токены, оболочка приложения, общие компоненты, Сервер: POST /api/orders/:id/refund")
    expect(q("[data-testid=build-plan-count]")!.textContent).toContain("4 задачи")
    // nothing was created yet
    expect(h.plan).toHaveBeenCalledTimes(1)
  })

  it("says why screens are left out, by the reason", async () => {
    await openDialog()
    const groups = qa("[data-testid=build-plan-skip-group]")
    expect(groups.map((g) => g.dataset.code)).toEqual(["not-approved", "already-built"])
    expect(groups[0]!.textContent).toContain("Экран не утверждён")
    expect(within(groups[0]!, "[data-testid=build-plan-skip]")!.textContent).toContain("Настройки")
    expect(groups[1]!.textContent).toContain("Код экрана уже есть")
  })

  it("creating makes the tasks and lists them with links to their chats", async () => {
    h.plan.mockImplementation(async (input: unknown) => {
      const dry = (input as { dryRun: boolean }).dryRun
      const plan = planFixture({ dryRun: dry })
      return dry ? plan : { ...plan, tasks: plan.tasks.map((t, i) => ({ ...t, taskId: `t${i}`, created: i !== 0 })) }
    })
    await openDialog()
    await click(q("[data-testid=build-plan-confirm]"))
    await flush()
    expect(h.plan).toHaveBeenLastCalledWith({ projectId: "p1", dryRun: false })
    expect(h.toast.success).toHaveBeenCalledWith("Созданы 3 задачи")
    const made = qa("[data-testid=build-plan-created]")
    expect(made.map((m) => m.dataset.created)).toEqual(["false", "true", "true", "true"])
    expect(q("[data-testid=build-plan-confirm]")).toBeNull()
    await click(qa("[data-testid=build-missing-dialog] [data-testid=build-task-link]")[1])
    await flush()
    expect(h.taskDetail).toHaveBeenCalledWith({ taskId: "t1" })
    expect(h.select).toHaveBeenCalledWith("chat-task-1")
    expect(h.invalidate).toHaveBeenCalled()
  })

  it("a blocked plan says exactly what blocks it, and cannot be confirmed", async () => {
    h.plan.mockResolvedValue(planFixture({ blocked: { code: "brand-not-approved", message: "The owner has not approved the brand." }, tasks: [], skipped: [] }))
    await openDialog()
    const blocked = q("[data-testid=build-plan-blocked]")!
    expect(blocked.dataset.code).toBe("brand-not-approved")
    expect(blocked.textContent).toContain("Бренд не утверждён")
    expect(blocked.textContent).toContain("Утвердите бренд")
    expect((q("[data-testid=build-plan-confirm]") as HTMLButtonElement).disabled).toBe(true)
    expect(q("[data-testid=build-plan-nothing]")).toBeNull()
  })

  it("says there is nothing to build when every approved screen has code, and lists what was skipped", async () => {
    h.plan.mockResolvedValue(planFixture({ tasks: [] }))
    await openDialog()
    expect(q("[data-testid=build-plan-nothing]")).not.toBeNull()
    expect((q("[data-testid=build-plan-confirm]") as HTMLButtonElement).disabled).toBe(true)
    expect(qa("[data-testid=build-plan-skip]")).toHaveLength(2)
  })

  it("shows the warnings and how many screens did not fit this batch", async () => {
    h.plan.mockResolvedValue(planFixture({ warnings: ["The brand is not approved: the existing project builds on its own styles."], deferred: 4 }))
    await openDialog()
    expect(q("[data-testid=build-plan-warnings]")!.textContent).toContain("Проект существующий")
    expect(q("[data-testid=build-plan-deferred]")!.textContent).toContain("4")
  })

  it("an error of the dry run has a retry that asks again", async () => {
    h.plan.mockRejectedValueOnce(new Error("The structure map is off for this project"))
    await openDialog()
    expect(q("[data-testid=build-plan-error]")!.textContent).toContain("The structure map is off")
    await click(q("[data-testid=build-plan-retry]"))
    await flush()
    expect(qa("[data-testid=build-plan-task]")).toHaveLength(4)
  })

  it("a failure of the creation keeps the plan open and says so", async () => {
    await openDialog()
    h.plan.mockRejectedValueOnce(new Error("The design has changes that are not committed."))
    await click(q("[data-testid=build-plan-confirm]"))
    await flush()
    expect(h.toast.error).toHaveBeenCalledWith("The design has changes that are not committed.")
    expect(q("[data-testid=build-plan-confirm]")).not.toBeNull()
  })

  it("closes without creating anything", async () => {
    await openDialog()
    await click(q("[data-testid=build-plan-close]"))
    expect(q("[data-testid=build-missing-dialog]")).toBeNull()
    expect(h.plan).toHaveBeenCalledTimes(1)
  })
})

describe("the stored scan and «Пересканировать»", () => {
  it("says the statuses come from a stored scan, and that the code was never scanned when it was not", async () => {
    await mount(<BuildView {...viewProps()} />)
    expect(q("[data-testid=build-rescan-text]")!.dataset.scanned).toBe("false")
    expect(q("[data-testid=build-rescan-text]")!.textContent).toContain("ещё не разбирали")
  })

  it("shows when the last scan was made", async () => {
    h.scan = { ...emptyDesignScan(1_765_000_000_000) }
    await mount(<BuildView {...viewProps()} />)
    expect(q("[data-testid=build-rescan-text]")!.dataset.scanned).toBe("true")
    expect(q("[data-testid=build-rescan-text]")!.textContent).toContain("последнему разбору кода")
    h.scan = undefined
  })

  it("rescans on a click, refreshes the design and says so; a failure is said and keeps the page", async () => {
    await mount(<BuildView {...viewProps()} />)
    await click(q("[data-testid=build-rescan-button]"))
    expect(h.rescan).toHaveBeenCalledWith({ projectId: "p1" })
    expect(h.toast.success).toHaveBeenCalledWith("Код разобран заново")
    expect(h.invalidate).toHaveBeenCalled()
    h.rescan.mockRejectedValueOnce(new Error("The scan could not read the project"))
    await click(q("[data-testid=build-rescan-button]"))
    expect(h.toast.error).toHaveBeenCalledWith("The scan could not read the project")
    expect(q("[data-testid=build-grid]")).not.toBeNull()
  })
})

describe("BuildDetail", () => {
  it("shows the status, the grouped pictures, the checks with every finding, and the notes", async () => {
    h.notes = [{ id: "note-a1", screen: S("orders.new"), text: "Кнопка слишком низко", kind: "unaccepted", at: 1_765_000_000_000 }, { id: "note-a2", screen: S("orders.new"), text: "Принято с оговоркой", kind: "accepted", at: 1_765_000_100_000 }]
    h.design = shopDesign(SHOP_SCREENS.map((s) => (s.slug === "orders.new" ? { ...s, notes: [{ id: "note-a2", screen: S("orders.new"), text: "Принято с оговоркой", kind: "accepted", at: 1_765_000_100_000 }] } : s)))
    await mount(<BuildDetail {...detailProps()} />)
    expect(q("[data-testid=canvas-detail-title]")!.textContent).toBe("Новый заказ")
    expect(q("[data-testid=build-status]")!.dataset.status).toBe("built")
    expect(q("[data-testid=build-shot-strip]")).not.toBeNull()
    expect(qa("[data-testid=build-detail-finding]").map((f) => f.dataset.rule)).toEqual(["shots.coverage", "lint.accent-overuse"])
    // newest first, with what kind of note each is
    expect(qa("[data-testid=build-note]").map((n) => n.dataset.kind)).toEqual(["accepted", "unaccepted"])
  })

  it("the owner writes a note to the card; any other device only reads", async () => {
    await mount(<BuildDetail {...detailProps()} />)
    await act(async () => {
      const area = q("[data-testid=build-note-text]") as HTMLTextAreaElement
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, "Проверь ошибку на телефоне")
      area.dispatchEvent(new Event("input", { bubbles: true }))
    })
    await click(q("[data-testid=build-note-save]"))
    expect(h.note).toHaveBeenCalledWith({ projectId: "p1", screen: S("orders.new"), text: "Проверь ошибку на телефоне" })
    await act(async () => root!.unmount())
    root = null
    document.body.innerHTML = ""
    h.me = { data: { isOwner: false }, isError: false }
    await mount(<BuildDetail {...detailProps()} />)
    expect(q("[data-testid=build-note-form]")).toBeNull()
    expect(q("[data-testid=build-note-readonly]")).not.toBeNull()
    expect((q("[data-testid=build-accept]") as HTMLButtonElement).disabled).toBe(true)
  })

  it("has the «Влияние» section: what a change of this screen touches, with jumps", async () => {
    h.impact = impactFixture({
      key: S("orders.new"),
      groups: { screens: [{ key: S("orders.list"), depth: 1, via: S("orders.new") }], requests: [{ key: "endpoint:POST /api/orders", depth: 1, via: S("orders.new") }] } as never,
      tasks: [{ taskId: "t9", title: "Экран «Новый заказ»", status: "running", key: S("orders.new") }],
    })
    const props = detailProps()
    await mount(<BuildDetail {...props} />)
    const section = q("[data-section=impact]")!
    expect(section.textContent).toContain("Влияние")
    expect(within(section, "[data-testid=impact-summary]")!.textContent).toBe("Изменение заденет 2 элемента")
    expect(Array.from(section.querySelectorAll<HTMLElement>("[data-testid=impact-group]")).map((g) => g.dataset.group)).toEqual(["screens", "requests"])
    expect(within(section, "[data-testid=impact-task]")!.textContent).toContain("running")
    await click(within(section, "[data-testid=impact-jump][data-kind=select]"))
    expect(props.onSelectKey).toHaveBeenCalledWith(S("orders.list"))
    // a request has no card to jump to in this view
    expect(section.querySelectorAll("[data-testid=impact-jump]")).toHaveLength(1)
  })

  it("says the screen is gone when the design no longer has it", async () => {
    await mount(<BuildDetail {...detailProps({ selectedKey: S("nope") })} />)
    expect(q("[data-testid=build-detail-loading]")!.textContent).toContain("больше нет")
  })

  it("has «Принять» for a built screen and the link of a running task", async () => {
    await mount(<BuildDetail {...detailProps({ selectedKey: S("refund") })} />)
    expect(q("[data-testid=build-task-link]")!.dataset.running).toBe("true")
    expect((q("[data-testid=build-accept]") as HTMLButtonElement).disabled).toBe(true)
  })
})
