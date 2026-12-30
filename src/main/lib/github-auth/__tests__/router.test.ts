/** Every githubAuth procedure is the owner's: agent tokens are refused before the manager is touched. */
import { describe, expect, it, vi } from "vitest"
import { createGithubAuthRouter } from "../../trpc/routers/github-auth"
import { DEVICE_PROCEDURE_AREAS } from "../../../../shared/device-role-map"
import type { GithubAuthManager } from "../manager"

const VIEW = { phase: "signedOut", available: true, login: null, scopes: [], code: null, url: null, expiresAt: null, error: null }

function setup() {
  const manager = {
    status: vi.fn(async () => VIEW),
    start: vi.fn(async () => VIEW),
    cancel: vi.fn(async () => VIEW),
    logout: vi.fn(async () => VIEW),
    listRepos: vi.fn(async () => []),
    listOwners: vi.fn(async () => ["octo"]),
  }
  const router = createGithubAuthRouter(() => manager as unknown as GithubAuthManager)
  const caller = (identity: unknown) => router.createCaller({ identity, getWindow: () => null } as never)
  return { manager, caller }
}

describe("githubAuth router", () => {
  it("serves the local window and an owner device", async () => {
    const { caller, manager } = setup()
    expect((await caller({ kind: "local-renderer", windowId: 1 }).status()).phase).toBe("signedOut")
    await caller({ kind: "internal", source: "test" }).start()
    expect(manager.start).toHaveBeenCalledOnce()
  })

  it("refuses agent tokens on every procedure", async () => {
    const { caller, manager } = setup()
    const agent = caller({ kind: "agent", tokenId: "t", scopes: ["*"] })
    for (const call of [() => agent.status(), () => agent.start(), () => agent.cancel(), () => agent.logout(), () => agent.repos(), () => agent.owners()]) {
      await expect(call()).rejects.toMatchObject({ code: "FORBIDDEN" })
    }
    expect(manager.status).not.toHaveBeenCalled()
    expect(manager.start).not.toHaveBeenCalled()
  })

  it("is classified owner-only in the device role map, in the closed settings area", () => {
    for (const name of ["status", "start", "cancel", "logout", "repos", "owners"]) {
      expect(DEVICE_PROCEDURE_AREAS[`githubAuth.${name}`], name).toMatchObject({ area: "settings", ownerOnly: true })
    }
  })
})
