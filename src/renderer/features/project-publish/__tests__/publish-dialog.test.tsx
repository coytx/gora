// @vitest-environment jsdom
/** The publish window over a stubbed server: what a newcomer sees at every step, and what each button asks for. */
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { GithubAuthView } from "../../../../shared/github-auth"
import type { OutgoingReport, ProjectRepoState } from "../../../../shared/project-publish"

const server = vi.hoisted(() => ({ state: null as unknown, outgoing: null as unknown, auth: null as unknown, owners: ["octo"] as string[], calls: {} as Record<string, unknown[]> }))
vi.mock("../../../lib/trpc", () => {
  const query = (get: () => unknown) => ({ useQuery: () => { const data = get(); return { data: data ?? undefined, isLoading: !data, isError: false, refetch: () => {} } } })
  const mutation = (name: string) => {
    const call = (input?: unknown) => { (server.calls[name] ??= []).push(input) }
    return { useMutation: () => ({ mutate: call, mutateAsync: async (input: unknown) => call(input), isPending: false, data: undefined }) }
  }
  const utils: unknown = new Proxy(() => {}, { get: (_, key) => (key === "then" ? undefined : utils), apply: () => Promise.resolve() })
  return { trpc: {
    useUtils: () => utils,
    projects: { get: query(() => ({ id: "p1", name: "Сайт" })) },
    githubAuth: { status: query(() => server.auth), owners: query(() => server.owners), start: mutation("start"), cancel: mutation("cancel"), logout: mutation("logout") },
    projectPublish: { state: query(() => server.state), outgoing: query(() => server.outgoing), refresh: mutation("refresh"), publish: mutation("publish"), send: mutation("send"), forget: mutation("forget") },
  } }
})
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

import { TooltipProvider } from "../../../components/ui/tooltip"
import { ProjectPublishDialog } from "../publish-dialog"
import { closeProjectPublish, openProjectPublish } from "../publish-state"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver

const auth = (over: Partial<GithubAuthView> = {}): GithubAuthView => ({ phase: "signedIn", available: true, login: "octo", scopes: ["repo"], code: null, url: null, expiresAt: null, error: null, ...over })
const state = (over: Partial<ProjectRepoState> = {}): ProjectRepoState => ({ kind: "none", branch: null, remote: null, ahead: 0, behind: 0, unsaved: 0, sent: false, suggestedName: "sayt", job: null, ...over })
const report = (over: Partial<OutgoingReport> = {}): OutgoingReport => ({ files: 12, bytes: 2_000_000, savedFiles: 0, savedBytes: 0, versions: 0, unsaved: 12, secrets: [], tooBig: [], partial: false, ...over })
const LINKED = state({ kind: "linked", branch: "main", sent: true, remote: { service: "github", host: "github.com", fullName: "octo/site", webUrl: "https://github.com/octo/site" } })

let root: Root | null = null
const draw = async () => act(async () => root!.render(<QueryClientProvider client={new QueryClient()}><TooltipProvider><ProjectPublishDialog /></TooltipProvider></QueryClientProvider>))
async function open() {
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await draw()
  await act(async () => openProjectPublish("p1"))
}
const text = () => document.body.textContent ?? ""
const button = (label: string) => Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent === label)
const press = (label: string) => act(async () => { button(label)!.click() })

beforeEach(() => { server.state = state(); server.outgoing = report(); server.auth = auth(); server.owners = ["octo"]; server.calls = {} })
afterEach(async () => { await act(async () => closeProjectPublish()); await act(async () => root?.unmount()); root = null; document.body.innerHTML = "" })

describe("a first publication", () => {
  it("counts only what really goes: a file with a key that stays here is not among «Что уйдёт»", async () => {
    server.outgoing = report({ files: 5, bytes: 900, unsaved: 5, secrets: [{ path: ".env", kind: "file", where: "unsaved", isNew: true }] })
    await open()
    const summary = () => document.querySelector("[data-publish-summary]")!.textContent
    expect(summary()).toBe("4 файла")
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-publish-secrets] [role="switch"]')!.click() })
    expect(summary()).toBe("5 файлов")
  })

  it("not signed in: the sign-in is right here, and after it the form is", async () => {
    server.auth = auth({ phase: "signedOut", login: null })
    await open()
    expect(text()).toContain("Войдите в GitHub, и сразу продолжим публикацию")
    await press("Войти через GitHub")
    expect(server.calls.start).toHaveLength(1)
    server.auth = auth()
    await draw()
    expect(document.querySelector<HTMLInputElement>("[data-publish-name]")?.value).toBe("sayt")
  })

  it("shows who is signed in, where it goes and what will be sent; private unless chosen otherwise", async () => {
    await open()
    expect(text()).toContain("Вы вошли как @octo")
    expect(text()).toContain("github.com/octo/sayt")
    expect(document.querySelector("[data-publish-summary]")?.textContent).toMatch(/^12 файлов · 2 /)
    expect(text()).toContain("Видите вы и те, кого добавите")
    await press("Опубликовать")
    expect(server.calls.publish).toEqual([{ projectId: "p1", owner: "octo", name: "sayt", visibility: "private", includeUnsaved: true, allow: [], useExisting: false }])
  })

  it("a key that is only in the folder stays here and stops nothing", async () => {
    server.outgoing = report({ secrets: [{ path: ".env", kind: "file", where: "unsaved" }] })
    await open()
    expect(text()).toContain("Останется здесь")
    expect(button("Опубликовать")!.disabled).toBe(false)
  })

  it("a key in a saved version stops the publication until it is allowed by hand", async () => {
    server.state = state({ kind: "local", ahead: 3 })
    server.outgoing = report({ versions: 3, unsaved: 0, secrets: [{ path: "config.json", kind: "AWS", where: "history" }] })
    await open()
    expect(text()).toContain("ключ AWS · В одной из старых версий")
    expect(button("Опубликовать")!.disabled).toBe(true)
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Отправить config.json"]')!.click())
    await press("Опубликовать")
    expect(server.calls.publish?.[0]).toMatchObject({ allow: ["config.json"] })
  })

  it("a taken name leads back to the name, an empty repository of that name can be used", async () => {
    server.state = state({ kind: "local", ahead: 1, job: { status: "failed", kind: "publish", stage: "creating", code: "nameTaken", detail: "", at: 1 } })
    await open()
    expect(text()).toContain("Такое название на GitHub уже занято")
    expect(button("Сменить название")).toBeDefined()
    server.state = state({ kind: "local", ahead: 1, job: { status: "failed", kind: "publish", stage: "creating", code: "nameTakenEmpty", detail: "", at: 2 } })
    await draw()
    await press("Отправить в него")
    expect(server.calls.publish?.[0]).toMatchObject({ useExisting: true })
  })

  it("opens a stopped publication with the name it was sent under; another name takes the refusal away", async () => {
    server.state = state({ kind: "local", ahead: 1, job: { status: "failed", kind: "publish", stage: "creating", code: "nameTaken", detail: "", at: 1, target: { owner: "octo", name: "shop" } } })
    await open()
    const field = document.querySelector<HTMLInputElement>("[data-publish-name]")!
    expect(field.value).toBe("shop")
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "shop-2")
      field.dispatchEvent(new Event("input", { bubbles: true }))
    })
    expect(server.calls.forget).toHaveLength(1)
  })

  it("tells what is being done, then where the project is", async () => {
    server.state = state({ job: { status: "running", kind: "publish", stage: "sending", percent: 40 } })
    await open()
    expect(text()).toContain("Отправляю файлы · 40%")
    server.state = { ...LINKED, job: { status: "done", kind: "publish", url: "https://github.com/octo/site", at: 1 } }
    await draw()
    expect(text()).toContain("Проект на GitHub")
    expect(document.querySelector('a[href="https://github.com/octo/site"]')).not.toBeNull()
  })
})

describe("a project with a repository", () => {
  it("everything sent: nothing to press but the way there", async () => {
    server.state = LINKED
    server.outgoing = report({ unsaved: 0 })
    await open()
    expect(text()).toContain("octo/site")
    expect(text()).toContain("Всё отправлено")
    expect(button("Отправить")).toBeUndefined()
    expect(server.calls.refresh).toEqual([{ projectId: "p1" }])
  })

  it("sends what is new; takes the other versions first when GitHub has some", async () => {
    server.state = { ...LINKED, ahead: 2 }
    server.outgoing = report({ versions: 2, unsaved: 0 })
    await open()
    expect(text()).toContain("Не отправлены 2 версии")
    await press("Отправить")
    expect(server.calls.send).toEqual([{ projectId: "p1", includeUnsaved: true, allow: [], receiveFirst: false }])
    server.state = { ...LINKED, ahead: 2, behind: 1 }
    await draw()
    await press("Получить и отправить")
    expect(server.calls.send?.[1]).toMatchObject({ receiveFirst: true })
  })

  it("nothing to send, something to get: the button and the result say only that", async () => {
    server.state = { ...LINKED, ahead: 0, behind: 1, unsaved: 0 }
    server.outgoing = report({ versions: 0, unsaved: 0 })
    await open()
    await press("Получить")
    expect(server.calls.send?.[0]).toMatchObject({ receiveFirst: true })
    server.state = { ...LINKED, job: { status: "done", kind: "receive", url: null, at: 1 } }
    await draw()
    expect(text()).toContain("Новое с GitHub получено")
  })

  it("an expired sign-in: the sentence and the sign-in again", async () => {
    server.state = { ...LINKED, ahead: 1, job: { status: "failed", kind: "send", stage: "sending", code: "signIn", detail: "HTTP 401", at: 1 } }
    await open()
    expect(text()).toContain("GitHub не принимает вход")
    expect(text()).not.toContain("Вы вошли как")
    await press("Войти ещё раз")
    expect(server.calls.forget).toHaveLength(1)
    expect(server.calls.start).toHaveLength(1)
  })

  it("another service: says plainly that Gora cannot sign in there, asks for no GitHub sign-in", async () => {
    server.auth = auth({ phase: "signedOut", login: null })
    server.state = { ...LINKED, ahead: 1, remote: { service: "gitlab", host: "gitlab.com", fullName: "team/app", webUrl: "https://gitlab.com/team/app" } }
    server.outgoing = report({ versions: 1, unsaved: 0 })
    await open()
    expect(text()).toContain("Войти в GitLab из Gora пока нельзя")
    expect(button("Войти через GitHub")).toBeUndefined()
    expect(button("Отправить")!.disabled).toBe(false)
  })
})
