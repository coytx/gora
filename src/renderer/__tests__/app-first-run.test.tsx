/**
 * The first-run wizard in the app shell (feat/onboarding-wizard): who sees it, in which runtime, and that an
 * existing installation never does. The wizard and overlay components are stubbed; the decision is the real one.
 */
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { Provider as JotaiProvider } from "jotai"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const spy = vi.hoisted(() => ({
  hooks: [] as string[],
  client: [] as string[],
  queries: {} as Record<string, unknown>,
}))

vi.mock("../lib/trpc", () => {
  const terminalHooks = new Set(["useQuery", "useMutation", "useSubscription", "useInfiniteQuery", "useSuspenseQuery"])
  const terminalClient = new Set(["query", "mutate", "subscribe"])
  const anything = (): any =>
    new Proxy(() => Promise.resolve(undefined), { get: () => anything(), apply: () => Promise.resolve(undefined) })
  const hookProxy = (path: string[]): any =>
    new Proxy(() => {}, {
      get(_target, prop) {
        if (typeof prop !== "string") return undefined
        if (prop === "useUtils" || prop === "useContext") return () => anything()
        if (prop === "Provider") return ({ children }: { children: React.ReactNode }) => children
        if (terminalHooks.has(prop)) {
          return () => {
            const key = path.join(".")
            spy.hooks.push(key)
            if (prop === "useMutation") {
              return { mutate: () => {}, mutateAsync: async () => undefined, reset: () => {}, isPending: false, isError: false, error: null, data: undefined }
            }
            if (prop === "useSubscription") return undefined
            return spy.queries[key] ?? { data: undefined, isLoading: true, isError: false, error: null }
          }
        }
        return hookProxy([...path, prop])
      },
    })
  const clientProxy = (path: string[]): any =>
    new Proxy(() => {}, {
      get(_target, prop) {
        if (typeof prop !== "string") return undefined
        if (terminalClient.has(prop)) {
          return () => {
            spy.client.push(path.join("."))
            return prop === "subscribe" ? { unsubscribe: () => {} } : Promise.resolve(undefined)
          }
        }
        return clientProxy([...path, prop])
      },
    })
  return { trpc: hookProxy([]), trpcClient: clientProxy([]) }
})
vi.mock("../lib/runtime-resync", () => ({ useRuntimeCacheResync: () => {} }))
vi.mock("../features/agents/stores/profile-reset", () => ({ useResetStoresOnProfileChange: () => {} }))
vi.mock("../features/agents/atoms", async () => {
  const { atom } = await import("jotai")
  return { selectedProjectAtom: atom<unknown>(null), selectedAgentChatIdAtom: atom<string | null>(null), rootViewAtom: atom("dashboard") }
})
vi.mock("../features/agents/stores/sub-chat-store", () => ({
  useAgentSubChatStore: () => ({ setActiveSubChat: () => {}, addToOpenSubChats: () => {}, setChatId: () => {} }),
}))
vi.mock("../features/layout/agents-layout", () => ({ AgentsLayout: () => <div data-testid="agents-layout">AGENTS_LAYOUT</div> }))
vi.mock("../features/onboarding", () => ({
  ConnectProvidersPage: (props: { wizard?: { index: number; total: number; notes: string[] } }) => <div>CONNECT_PROVIDERS{props.wizard ? ` wizard=${props.wizard.index}/${props.wizard.total} notes=${props.wizard.notes.length}` : ""}</div>,
}))
const snap = vi.hoisted(() => ({ value: { ready: true, state: null } as { ready: boolean; state: unknown } }))
vi.mock("../features/onboarding/onboarding-store", () => ({
  useOnboarding: () => snap.value,
  onboarding: { update: () => Promise.resolve() },
}))
vi.mock("../features/onboarding/onboarding-gate", async () => {
  const actual = await vi.importActual<typeof import("../features/onboarding/onboarding-gate")>("../features/onboarding/onboarding-gate")
  return {
    ...actual,
    OnboardingWizard: ({ state, runtime }: { state: { step: string }; runtime: string }) => <div>WIZARD step={state.step} runtime={runtime}</div>,
    OnboardingOverlays: () => <div>OVERLAYS</div>,
  }
})
vi.mock("../contexts/TRPCProvider", () => ({
  TRPCProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  getQueryClient: () => null,
}))
vi.mock("../contexts/WindowContext", () => ({
  WindowProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  getInitialWindowParams: () => ({}),
  getWindowId: () => "main",
}))
vi.mock("../lib/themes/theme-provider", () => ({ VSCodeThemeProvider: ({ children }: { children: React.ReactNode }) => <>{children}</> }))
vi.mock("../features/agents/hooks/use-provider-availability", () => ({
  useProviderAvailability: () => {
    spy.hooks.push("providers.status")
    return { data: { providers: { "claude-code": { available: true } }, customModel: null, openaiCompatible: [] }, isLoading: false }
  },
  useProviderStatusSubscription: () => {
    spy.hooks.push("providers.onChanged")
  },
}))
vi.mock("../features/agents/hooks/use-provider-credential-migration", () => ({
  useProviderCredentialMigration: () => ({ complete: true, error: null }),
}))
vi.mock("../features/project-orchestrator/hooks", () => ({ useProjectOrchestratorEvents: () => {} }))
vi.mock("../features/settings/models/use-models-config", () => ({ useModelsConfigSync: () => {} }))

import { AppContent } from "../App"
import { appStore } from "../lib/jotai-store"
import { selectedProjectAtom } from "../features/agents/atoms"
import { applyRuntimeTargetStatus, resetRuntimeTargetForTests, type RuntimeTargetStatus } from "../lib/runtime-target"
import { defaultOnboardingState, doneOnboardingState, type OnboardingState } from "../../shared/onboarding"

const project = { id: "home", name: "Home", path: "/tmp/home", gitRemoteUrl: null, gitProvider: null, gitOwner: null, gitRepo: null }
const local: RuntimeTargetStatus = {
  kind: "local", serverId: null, profileId: null, deviceId: null, baseUrl: null, sshHost: null,
  protocolVersion: 1, status: "local", lastError: null, tunnel: null, restartRequired: false, configured: { kind: "local" },
}
const serverTarget = (status: RuntimeTargetStatus["status"]): RuntimeTargetStatus => ({
  ...local, kind: "server", serverId: "srv", profileId: "prof", deviceId: "dev", baseUrl: "http://127.0.0.1:4820", sshHost: "gora.example",
  status, lastError: null,
  configured: { kind: "server", serverId: "srv", profileId: "prof", deviceId: "dev", baseUrl: "http://127.0.0.1:4820", protocolVersion: 1 },
})
const pending = (patch: Partial<OnboardingState> = {}): OnboardingState => ({ ...defaultOnboardingState(), ...patch })
const render = () => renderToStaticMarkup(<JotaiProvider store={appStore}><AppContent /></JotaiProvider>)

beforeEach(() => {
  spy.hooks.length = 0
  spy.client.length = 0
  spy.queries["projects.list"] = { data: [project], isLoading: false, isError: false, error: null }
  // The shell waits for the device role (access.me) before it bootstraps Home or shows the provider screen.
  spy.queries["runtimeTarget.access.me"] = { data: { isOwner: true }, isLoading: false, isError: false, error: null }
  appStore.set(selectedProjectAtom, project)
  resetRuntimeTargetForTests()
  snap.value = { ready: true, state: null }
})
afterEach(() => resetRuntimeTargetForTests())

describe("first-run wizard in the app shell", () => {
  it("a fresh installation shows the wizard instead of the app, and touches no profile procedure", () => {
    applyRuntimeTargetStatus(local)
    snap.value = { ready: true, state: pending() }
    const html = render()
    expect(html).toContain("WIZARD step=name runtime=local")
    expect(html).not.toContain("AGENTS_LAYOUT")
    expect(spy.hooks).not.toContain("projects.ensureHome")
  })

  it("while the state is loading nothing of the app mounts", () => {
    applyRuntimeTargetStatus(local)
    snap.value = { ready: false, state: null }
    const html = render()
    expect(html).not.toContain("AGENTS_LAYOUT")
    expect(html).not.toContain("WIZARD")
    expect(spy.hooks).not.toContain("projects.ensureHome")
  })

  it("an existing installation (done) goes straight to the app", () => {
    applyRuntimeTargetStatus(local)
    snap.value = { ready: true, state: doneOnboardingState("existing-install", 1) }
    const html = render()
    expect(html).toContain("AGENTS_LAYOUT")
    expect(html).not.toContain("WIZARD")
    expect(html).not.toContain("CONNECT_PROVIDERS")
  })

  it("without a state (a browser) the app is shown", () => {
    applyRuntimeTargetStatus(local)
    expect(render()).toContain("AGENTS_LAYOUT")
  })

  it("screen 5 is the providers page in wizard mode even when a provider is already available", () => {
    applyRuntimeTargetStatus(local)
    snap.value = { ready: true, state: pending({ step: "ai", placement: "local", audience: "team" }) }
    const html = render()
    expect(html).toContain("CONNECT_PROVIDERS wizard=")
    expect(html).not.toContain("AGENTS_LAYOUT")
  })

  it("after the restart into the server target the wizard resumes at the AI screen, with the server note", () => {
    applyRuntimeTargetStatus(serverTarget("connected"))
    snap.value = { ready: true, state: pending({ step: "server", placement: "existing", audience: "solo" }) }
    const html = render()
    expect(html).toContain("CONNECT_PROVIDERS wizard=2/3 notes=1")
    expect(html).not.toContain("WIZARD")
  })

  it("a re-run on a connected server asks name and mode only, then AI", () => {
    applyRuntimeTargetStatus(serverTarget("connected"))
    snap.value = { ready: true, state: pending({ step: "mode", reason: "rerun" }) }
    expect(render()).toContain("WIZARD step=mode runtime=server")
  })

  it("the tour offer sits over the real app", () => {
    applyRuntimeTargetStatus(local)
    snap.value = { ready: true, state: pending({ step: "tour" }) }
    const html = render()
    expect(html).toContain("AGENTS_LAYOUT")
    expect(html).toContain("OVERLAYS")
  })

  it("an offline server still gets the offline screen before the wizard", () => {
    applyRuntimeTargetStatus(serverTarget("offline"))
    snap.value = { ready: true, state: pending({ step: "mode" }) }
    const html = render()
    expect(html).toContain("data-server-offline-screen")
    expect(html).not.toContain("WIZARD")
  })
})
