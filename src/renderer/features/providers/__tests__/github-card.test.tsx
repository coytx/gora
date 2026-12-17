/** The GitHub card without a DOM: server-rendered with tRPC stubbed. */
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import type { GithubAuthView } from "../../../../shared/github-auth"

const data = vi.hoisted(() => ({ status: undefined as unknown }))

vi.mock("../../../lib/trpc", () => {
  const mutation = { useMutation: () => ({ mutate: () => {}, isPending: false }) }
  return {
    trpc: {
      githubAuth: { status: { useQuery: () => ({ data: data.status }) }, start: mutation, cancel: mutation, logout: mutation },
      useUtils: () => ({ githubAuth: { status: { setData: () => {} } } }),
    },
  }
})

import { TooltipProvider } from "../../../components/ui/tooltip"
import { GithubCard } from "../github-card"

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

  it("waiting: the big code, a link to github.com/login/device, «Жду подтверждения…» and a cancel icon", () => {
    const html = render(view({ phase: "waiting", code: "ABCD-1234", url: "https://github.com/login/device", expiresAt: 1 }))
    expect(html).toContain("ABCD-1234")
    expect(html).toContain('href="https://github.com/login/device"')
    expect(html).toContain("Открыть github.com/login/device")
    expect(html).toContain("Жду подтверждения…")
    expect(html).toContain("Отменить вход")
  })

  it("signed in: «Вы вошли как @login», «Выйти» and the revoke link", () => {
    const html = render(view({ phase: "signedIn", login: "octo", scopes: ["repo", "workflow"] }))
    expect(html).toContain("Вы вошли как @octo")
    expect(html).toContain("Выйти")
    expect(html).toContain("repo, workflow")
    expect(html).toContain('href="https://github.com/settings/applications"')
  })

  it("words an error from its code and disables sign-in when gh is missing", () => {
    expect(render(view({ error: "expired" }))).toContain("Код истёк")
    const html = render(view({ available: false, error: "notInstalled" }))
    expect(html).toContain("нет GitHub CLI")
    expect(html).toMatch(/<button[^>]*disabled[^>]*data-github-sign-in|<button[^>]*data-github-sign-in[^>]*disabled/)
  })
})
