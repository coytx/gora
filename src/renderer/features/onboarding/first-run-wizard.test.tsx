// @vitest-environment jsdom
import React, { act, useState } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("../../lib/i18n", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/i18n")>()
  const { createTranslator } = await import("../../../shared/i18n")
  const { catalogs } = await import("../../../shared/i18n/catalogs")
  const translate = createTranslator(catalogs)
  return { ...actual, useT: () => (key: string, params?: Record<string, string | number>) => translate("ru", key, params) }
})
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }))
vi.mock("../../components/ui/logo", () => ({ Logo: () => null }))
const connect = vi.hoisted(() => vi.fn(async (_input: unknown) => ({ restartRequired: true })))
const restart = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock("../../lib/trpc", () => ({
  trpcClient: {
    runtimeTarget: { restart: { mutate: restart }, connect: { mutate: connect } },
    // the installer that the server step mounts only needs to start up quietly here
    serverInstaller: { config: { query: async () => ({ imageConfigured: true, image: { origin: "env", ref: "x" }, phonePairingConfigured: true }) }, resumeInfo: { query: async () => null }, watch: { subscribe: () => ({ unsubscribe: () => undefined }) }, discover: { query: async () => [] } },
  },
}))
vi.mock("motion/react", () => import("../../lib/__tests__/motion-test-double").then((m) => m.motionModule))

import { click, mountHost, typeInto } from "../studio/studio-test-dom"
import { motionDouble } from "../../lib/__tests__/motion-test-double"
import { FirstRunWizard } from "./first-run-wizard"
import { Character } from "./wizard-character"
import { applyOnboardingPatch, defaultOnboardingState, type OnboardingPatch, type OnboardingState } from "../../../shared/onboarding"
import type { LocalCheckResult } from "../../../shared/onboarding"

let dom: ReturnType<typeof mountHost>
let patches: OnboardingPatch[]
let localCheck: () => Promise<LocalCheckResult | null>
const updateUser = vi.fn(async (user: unknown) => user)
const q = (selector: string) => dom.host.querySelector(selector) as HTMLElement | null
const text = () => dom.host.textContent ?? ""
const button = (label: string) => Array.from(dom.host.querySelectorAll("button")).find((b) => b.textContent?.includes(label)) as HTMLButtonElement | undefined
const radio = (label: string) => Array.from(dom.host.querySelectorAll('[role="radio"]')).find((b) => b.textContent?.includes(label)) as HTMLButtonElement | undefined
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve() })
const stepLine = () => q("[data-step-bar] [role=img]")?.getAttribute("aria-label") ?? ""
const aside = () => q("[data-wizard-aside]")

/** The wizard with a state of its own that follows the patches, as the real store does. */
function Wizard({ initial, serverAvailable = true }: { initial?: Partial<OnboardingState>; serverAvailable?: boolean }) {
  const [state, setState] = useState<OnboardingState>({ ...defaultOnboardingState("fresh"), ...initial })
  const controller = {
    update: async (patch: OnboardingPatch) => { patches.push(patch); setState((s) => applyOnboardingPatch(s, patch, 1)) },
    localCheck: () => localCheck(),
  }
  return <FirstRunWizard state={state} runtime="local" controller={controller as never} serverAvailable={serverAvailable} />
}

async function mount(initial?: Partial<OnboardingState>, serverAvailable = true) {
  await dom.render(<Wizard initial={initial} serverAvailable={serverAvailable} />)
  await flush()
}

beforeEach(() => {
  dom = mountHost()
  patches = []
  localCheck = async () => ({ status: "ok", items: [{ id: "disk", status: "ok", detail: "212" }, { id: "git", status: "ok", detail: "git 2.45" }, { id: "tools", status: "ok", detail: "1.0.3" }] })
  ;(window as { desktopApi?: unknown }).desktopApi = { getUser: async () => ({ name: "Анна" }), updateUser, openExternal: async () => undefined }
  updateUser.mockClear()
})
afterEach(() => { motionDouble.reduced = false; dom.unmount(); document.body.innerHTML = ""; delete (window as { desktopApi?: unknown }).desktopApi })

describe("the window", () => {
  it("is two columns: the logo and the named step bar on the left, the picture, the helper and its remark on the right", async () => {
    await mount()
    expect(q("[data-onboarding-wizard]")?.className).toContain("grid-cols-2")
    expect(text()).toContain("Gora")
    expect(stepLine()).toBe("Шаг 1 из 5 · Знакомство")
    expect(aside()?.getAttribute("data-wizard-aside")).toBe("art")
    expect(q("[data-wizard-art]")?.textContent).toContain("Настройка — это три коротких вопроса")
    expect(q("[data-wizard-say]")?.textContent).toContain("Gora бесплатна для вас и для команды до 5 человек")
    // the helper is the pixel snake, drawn from a sprite strip so its pixels stay square
    expect(q("[data-character] [data-snake-anim=idle]")).not.toBeNull()
    // the right column has a surface of its own, not the app's panel token
    expect(aside()?.className).toContain("bg-[#fafafa]")
    expect(aside()?.className).toContain("dark:bg-[#1b1d20]")
  })

  it("has a «Помощь» button that opens in-app answers, not an outside page", async () => {
    const openExternal = vi.fn(async () => undefined)
    ;(window as { desktopApi?: { openExternal?: unknown } }).desktopApi!.openExternal = openExternal
    await mount()
    expect(q("[data-wizard-help]")?.textContent).toContain("Помощь")
    expect(q("[data-wizard-help-panel]")).toBeNull()
    await click(q("[data-wizard-help]"))
    expect(q("[data-wizard-help-panel]")?.textContent).toContain("Частые вопросы")
    expect(q("[data-wizard-help-panel]")?.textContent).toContain("Пароль не подходит?")
    expect(openExternal).not.toHaveBeenCalled()
    await click(q("[data-wizard-help-close]"))
    expect(q("[data-wizard-help-panel]")).toBeNull()
  })

  it("hides the right column under 860 px and shrinks the paddings under 1090 px", async () => {
    await mount()
    expect(aside()?.className).toContain("max-[860px]:hidden")
    expect(q("[data-onboarding-wizard]")?.className).toContain("max-[860px]:grid-cols-1")
    expect(q("[data-onboarding-wizard] section")?.className).toContain("max-[1090px]:px-9")
  })

  it("«← Назад» lives at the bottom left, is hidden on the first screen and shown from the second", async () => {
    await mount()
    expect(q("[data-wizard-back]")?.getAttribute("aria-hidden")).toBe("true")
    await typeInto(q("input") as HTMLInputElement, "Анна")
    await click(button("Продолжить"))
    await flush()
    expect(q("[data-wizard-back]")?.getAttribute("aria-hidden")).toBe("false")
    expect(q("[data-wizard-back]")?.textContent).toContain("Назад")
    // exactly one arrow, whatever the screen
    expect(dom.host.querySelectorAll("[data-wizard-back]").length).toBe(1)
  })
})

describe("screen 1: the name", () => {
  it("asks one question in plain words; the terms open a plain note; the statistics sit behind «Анонимная статистика», off", async () => {
    await mount()
    expect(text()).toContain("Добро пожаловать в Gora")
    expect(text()).toContain("Как вас зовут?")
    expect(text()).toContain("Так вас будут видеть коллеги и ИИ-помощники")
    expect(text()).toContain("Вас пригласили или сервер Gora уже есть?")
    expect(q("[data-terms-note]")).toBeNull()
    await click(button("условия использования"))
    expect(q("[data-terms-note]")?.textContent).toContain("до 5 сотрудников")
    await click(button("Анонимная статистика"))
    expect(text()).toContain("Отправлять анонимную статистику установки")
    expect(dom.host.querySelector('[role="checkbox"]')?.getAttribute("aria-checked")).toBe("false")
  })

  it("prefills the name Gora already knows and saves it before going on", async () => {
    await mount()
    const input = q("input") as HTMLInputElement
    expect(input.value).toBe("Анна")
    await typeInto(input, "  Анна   Петрова ")
    await click(button("Продолжить"))
    await flush()
    expect(updateUser).toHaveBeenCalledWith({ name: "Анна Петрова" })
    expect(patches).toEqual([{ stats: false, step: "mode" }])
    expect(text()).toContain("Кто будет работать в Gora?")
  })

  it("starts with a language picker that shows the current language by its own name", async () => {
    await mount()
    const trigger = q("[data-wizard-language] [data-wizard-language-trigger]")
    expect(trigger).not.toBeNull()
    expect(trigger?.getAttribute("role")).toBe("combobox")
    expect(trigger?.textContent).toMatch(/Русский|English|Deutsch|Français|Español|Italiano|Português|Polski|Nederlands|Українська|Čeština|Svenska/)
  })

  it("offers all 12 languages, and a first launch follows the system language until one is picked", async () => {
    const { wizardLocales } = await import("./wizard-language")
    expect(wizardLocales("ru")).toEqual(["ru", "en", "de", "fr", "es", "it", "pt", "pl", "nl", "uk", "cs", "sv"])
    window.localStorage.removeItem("gora:locale")
    await mount()
    expect(JSON.parse(window.localStorage.getItem("gora:locale") ?? "null")).toBe("system")
  })

  it("an empty name stays on the screen with the message under the field", async () => {
    await mount()
    await typeInto(q("input") as HTMLInputElement, "   ")
    await click(button("Продолжить"))
    await flush()
    expect(q('[role="alert"]')?.textContent).toBe("Введите имя")
    expect(patches).toEqual([])
  })

  it("«Подключиться» (invited, or a server exists) goes to the join path", async () => {
    await mount()
    await click(q("[data-wizard-join]"))
    await flush()
    expect(patches).toEqual([{ stats: false, step: "server", placement: "existing" }])
    expect(text()).toContain("Как вы подключаетесь?")
    expect(stepLine()).toBe("Шаг 2 из 3 · Подключение")
  })
})

describe("screen 2: who works", () => {
  it("greets by name, explains agents, and the picture follows the choice", async () => {
    await mount({ step: "mode" })
    expect(text()).toContain("Кто будет работать в Gora?")
    expect(text()).toContain("Можно начать одному и позвать людей позже.")
    expect(q("[data-wizard-say]")?.textContent).toContain("Приятно познакомиться, Анна")
    expect(q("[data-wizard-say]")?.textContent).toContain("ИИ-помощники (их ещё называют агентами)")
    expect(q("[data-wizard-art]")?.textContent).not.toContain("Коллеги")
    await click(radio("Я и команда"))
    expect(q("[data-wizard-art]")?.textContent).toContain("Коллеги")
    await click(button("Продолжить"))
    await flush()
    expect(patches).toEqual([{ audience: "team", step: "where" }])
  })

  it("back goes to the name", async () => {
    await mount({ step: "mode" })
    await click(q("[data-wizard-back]"))
    expect(patches).toEqual([{ step: "name" }])
  })
})

describe("screen 3: where Gora works", () => {
  it("offers two places and a link for an own computer; a solo person is advised to start here, a team to rent", async () => {
    await mount({ step: "where", audience: "solo" })
    expect(radio("На этом компьютере")?.textContent).toContain("Советуем для начала")
    expect(radio("На сервере в интернете")?.textContent).not.toContain("Советуем")
    expect(dom.host.querySelectorAll('[role="radio"]').length).toBe(2)
    expect(text()).toContain("Есть свой компьютер, который всегда включён?")
    expect(radio("На этом компьютере")?.getAttribute("aria-checked")).toBe("true")
    dom.unmount(); dom = mountHost()
    await mount({ step: "where", audience: "team" })
    expect(radio("На сервере в интернете")?.textContent).toContain("Советуем для команды")
    expect(radio("На сервере в интернете")?.getAttribute("aria-checked")).toBe("true")
  })

  it("the step bar and the picture follow the choice: local is a three-step path, a server a five-step one", async () => {
    await mount({ step: "where", audience: "solo" })
    expect(stepLine()).toBe("Шаг 2 из 3 · Место")
    expect(q("[data-wizard-art]")?.textContent).toContain("Этот компьютер")
    expect(q("[data-wizard-say]")?.textContent).toContain("Gora хранит всё в одной своей папке")
    expect(q("[data-wizard-art]")?.textContent).toContain("Телефон и команду можно добавить позже")
    await click(radio("На сервере в интернете"))
    expect(stepLine()).toBe("Шаг 2 из 5 · Место")
    expect(q("[data-wizard-art]")?.textContent).toContain("Сервер")
    expect(q("[data-wizard-art]")?.textContent).toContain("Gora работает круглосуточно")
    expect(q("[data-wizard-say]")?.textContent).toContain("Сервер — это компьютер в интернете")
  })

  it("«Поставить Gora на него» goes to the own-computer path; Continue with this computer goes to the check", async () => {
    await mount({ step: "where", audience: "solo" })
    await click(q("[data-wizard-own]"))
    await flush()
    expect(patches).toEqual([{ step: "server", placement: "own" }])
  })

  it("local: Continue records the place and goes to the check", async () => {
    await mount({ step: "where", audience: "solo" })
    await click(button("Продолжить"))
    await flush()
    expect(patches).toEqual([{ step: "check", placement: "local" }])
  })

  it("without the server installer in this build the server choice is closed with an honest tag", async () => {
    await mount({ step: "where", audience: "team" }, false)
    const rent = radio("На сервере в интернете")!
    expect(rent.disabled).toBe(true)
    expect(rent.textContent).toContain("Появится в следующем обновлении")
    expect(q("[data-wizard-say]")?.textContent).toContain("Начните на этом компьютере")
    expect(q("[data-wizard-own]")).toBeNull()
    await click(button("Продолжить"))
    await flush()
    expect(patches).toEqual([{ step: "check", placement: "local" }])
  })
})

describe("the local check", () => {
  it("shows the three things being checked, then «Готово» in plain words with the details behind «Что проверено»", async () => {
    let release: (value: LocalCheckResult) => void = () => undefined
    localCheck = () => new Promise<LocalCheckResult>((resolve) => { release = resolve })
    await mount({ step: "check", placement: "local", audience: "solo" })
    expect(text()).toContain("Проверяем компьютер…")
    expect(dom.host.querySelectorAll("[data-row-state='wait']").length).toBe(3)
    expect(button("Продолжить")).toBeUndefined()
    await act(async () => release({ status: "ok", items: [{ id: "disk", status: "ok", detail: "212" }, { id: "git", status: "ok", detail: "git 2.45" }, { id: "tools", status: "ok", detail: "1.0.3" }] }))
    await flush()
    expect(text()).toContain("Готово. Gora работает на этом компьютере")
    expect(text()).toContain("Компьютер подходит, ничего ставить не нужно.")
    expect(stepLine()).toBe("Шаг 3 из 3 · Готово")
    expect(q("[data-wizard-back]")?.textContent).toContain("Выбрать другое место")
    await click(button("Что проверено"))
    expect(text()).toContain("212 ГБ")
    await click(button("Продолжить"))
    expect(patches).toEqual([{ step: "ai" }])
  })

  it("a remark does not block: the rows show and Continue still works", async () => {
    localCheck = async () => ({ status: "warn", items: [{ id: "disk", status: "warn", detail: "3.1" }, { id: "git", status: "ok", detail: "git 2.45" }, { id: "tools", status: "ok", detail: "1.0.3" }] })
    await mount({ step: "check", placement: "local", audience: "solo" })
    expect(text()).toContain("Gora заработает, но есть замечания")
    // whole gigabytes in plain text, and no version numbers in the rows
    expect(dom.host.querySelector("[data-row-state='warn']")?.textContent).toContain("3 ГБ")
    expect(text()).not.toContain("3.1")
    expect(text()).not.toContain("git 2.45")
    expect(text()).toContain("Сохранение версий файлов")
    // one primary, «Проверить снова» is a link in the line under it
    expect(Array.from(dom.host.querySelectorAll("button")).filter((b) => b.className.includes("h-12")).length).toBe(1)
    expect(q("[data-recheck]")?.closest("p")).not.toBeNull()
    expect(button("Проверить снова")).toBeDefined()
    await click(button("Продолжить"))
    expect(patches).toEqual([{ step: "ai" }])
  })

  it("a check that could not run still lets the person continue", async () => {
    localCheck = async () => null
    await mount({ step: "check", placement: "local", audience: "solo" })
    expect(text()).toContain("Не удалось выполнить проверку. Продолжить можно.")
    expect(button("Продолжить")).toBeDefined()
  })
})

describe("joining a server that already exists", () => {
  it("asks what the person has, then shows the connection form beside a sample of where the owner gets the code", async () => {
    await mount({ step: "server", placement: "existing" })
    expect(text()).toContain("Как вы подключаетесь?")
    expect(q("[data-wizard-say]")?.textContent).toContain("ничего устанавливать не нужно")
    expect(radio("У меня свой сервер Gora")?.getAttribute("aria-checked")).toBe("true")
    await click(button("Продолжить"))
    expect(text()).toContain("Подключение к серверу Gora")
    // the wizard's own two fields, not the settings tab
    expect(q("[data-connect-existing]")).not.toBeNull()
    expect(text()).toContain("Адрес сервера")
    expect(text()).toContain("Код даёт владелец сервера")
    expect(q("[data-connect]")?.textContent).toContain("Подключиться")
    expect(q("[data-wizard-art]")?.textContent).toContain("K7M2-9QXD")
    expect(stepLine()).toBe("Шаг 2 из 3 · Подключение")
    // one screen back is the question again, not the wizard's previous step
    await click(q("[data-wizard-back]"))
    expect(text()).toContain("Как вы подключаетесь?")
    expect(patches).toEqual([])
  })

  it("connects with the address and the code through the same call as Settings, then the wizard moves on and the app restarts", async () => {
    connect.mockClear()
    restart.mockClear()
    await mount({ step: "server", placement: "existing" })
    await click(button("Продолжить"))
    await click(q("[data-connect]"))
    expect(text()).toContain("Введите адрес сервера")
    expect(connect).not.toHaveBeenCalled()
    const [host, code] = Array.from(dom.host.querySelectorAll("input")) as HTMLInputElement[]
    await typeInto(host!, "203.0.113.10")
    await typeInto(code!, "K7M2-9QXD")
    await click(q("[data-connect]"))
    await flush()
    expect(connect).toHaveBeenCalledWith({ sshHost: "203.0.113.10", bootstrapCode: "K7M2-9QXD" })
    expect(patches).toEqual([{ step: "ai" }])
    expect(restart).toHaveBeenCalledTimes(1)
  })

  it("the first screen of the join path leads back to the name and forgets the place", async () => {
    await mount({ step: "server", placement: "existing" })
    await click(q("[data-wizard-back]"))
    expect(patches).toEqual([{ step: "name", placement: null }])
  })
})

describe("the helper and motion", () => {
  it("the helper's picture is a replaceable asset: a given picture replaces the silhouette", async () => {
    await dom.render(<Character url="/assets/onboarding/character.png" />)
    const image = q("[data-character] img") as HTMLImageElement
    expect(q("[data-character]")?.getAttribute("data-character")).toBe("image")
    expect(image.getAttribute("src")).toBe("/assets/onboarding/character.png")
    expect(image.getAttribute("alt")).toBe("Помощник Gora")
    expect(q("[data-character] svg")).toBeNull()
  })

  it("with reduced motion the wizard still shows everything and every step change is a plain crossfade", async () => {
    motionDouble.reduced = true
    await mount()
    expect(q("[data-motion]")?.getAttribute("data-motion")).toBe("reduced")
    expect(stepLine()).toBe("Шаг 1 из 5 · Знакомство")
    await click(button("Продолжить"))
    await flush()
    expect(text()).toContain("Кто будет работать в Gora?")
    expect(q("[data-motion]")?.getAttribute("data-motion")).toBe("reduced")
  })
})
