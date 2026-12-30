/** The GitHub card without a DOM: server-rendered with tRPC stubbed. */
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import type { GithubAuthView } from "../../../../shared/github-auth"

const data = vi.hoisted(() => ({ status: undefined as unknown, isError: false }))

vi.mock("../../../lib/trpc", () => {
  const mutation = { useMutation: () => ({ mutate: () => {}, isPending: false }) }
  return {
    trpc: {
      githubAuth: { status: { useQuery: () => ({ data: data.status, isError: data.isError }) }, start: mutation, cancel: mutation, logout: mutation },
      useUtils: () => ({ githubAuth: { status: { setData: () => {} } } }),
    },
  }
})

import { TooltipProvider } from "../../../components/ui/tooltip"
import { GithubCard } from "../github-card"
import { githubStatusInterval } from "../use-github-sign-in"

const view = (over: Partial<GithubAuthView> = {}): GithubAuthView => ({
  phase: "signedOut", available: true, login: null, scopes: [], code: null, url: null, expiresAt: null, error: null, ...over,
})
const render = (value: GithubAuthView) => { data.status = value; return renderToStaticMarkup(<TooltipProvider><GithubCard /></TooltipProvider>) }

describe("GitHub card", () => {
  it("signed out: one button «Войти через GitHub»", () => {
    const html = render(view())
    expect(html).toContain("Войти через GitHub")
    expect(html).not.toContain("data-github-code")
  })

  it("waiting: the code, one action that copies it and opens GitHub, «Жду подтверждения…» and a cancel icon", () => {
    const html = render(view({ phase: "waiting", code: "ABCD-1234", url: "https://github.com/login/device", expiresAt: 1 }))
    expect(html).toContain("ABCD-1234")
    expect(html).toContain('href="https://github.com/login/device"')
    expect(html).toContain("Скопировать код и открыть GitHub")
    expect(html).toContain("Жду подтверждения…")
    expect(html).toContain("Отменить вход")
  })

  it("signed in: «Вы вошли как @login», «Выйти» and the revoke link, no technical scopes", () => {
    const html = render(view({ phase: "signedIn", login: "octo", scopes: ["repo", "workflow"] }))
    expect(html).toContain("Вы вошли как @octo")
    expect(html).toContain("Выйти")
    expect(html).not.toContain("workflow")
    expect(html).toContain('href="https://github.com/settings/applications"')
  })

  it("words an error from its code and disables sign-in when gh is missing", () => {
    expect(render(view({ error: "expired" }))).toContain("Код истёк")
    expect(render(view({ error: "revoked" }))).toContain("GitHub больше не принимает этот вход")
    const html = render(view({ available: false, error: "notInstalled" }))
    expect(html).toContain("нет программы для входа в GitHub")
    expect(html).toMatch(/<button[^>]*disabled[^>]*data-github-sign-in|<button[^>]*data-github-sign-in[^>]*disabled/)
  })

  it("someone who is not the owner reads why there is nothing to press", () => {
    data.isError = true
    try {
      data.status = undefined
      expect(renderToStaticMarkup(<TooltipProvider><GithubCard /></TooltipProvider>)).toContain("только владелец")
    } finally { data.isError = false }
  })

  it("looks again while the code waits and while GitHub is being asked, never otherwise", () => {
    expect(githubStatusInterval(view({ phase: "waiting" }))).toBe(2000)
    expect(githubStatusInterval(view({ phase: "signedIn", checking: true }))).toBe(1500)
    expect(githubStatusInterval(view({ phase: "signedIn" }))).toBe(false)
  })
})
