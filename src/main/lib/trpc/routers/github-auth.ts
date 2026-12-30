import { z } from "zod"
import type { GithubAuthView, GithubRepo } from "../../../../shared/github-auth"
import { getGithubAuthManager, type GithubAuthManager } from "../../github-auth/manager"
import { assertOwnerCaller } from "../../project-visibility"
import { publicProcedure, router } from "../index"

/** Everything here is the owner's: a login that every agent and git on the server then uses. Members, agents and restricted devices are refused. */
const ownerProcedure = publicProcedure.use(({ ctx, next }) => {
  assertOwnerCaller(ctx)
  return next()
})

/**
 * «Войти через GitHub» (Настройки → Интеграции, the publish window, «Из GitHub»). `status` is the poll while the card waits for the owner to
 * approve the code; `start` answers with the code and keeps `gh auth login --web` waiting on the server.
 */
export function createGithubAuthRouter(manager: () => GithubAuthManager = getGithubAuthManager) {
  return router({
    status: ownerProcedure.query((): Promise<GithubAuthView> => manager().status()),
    start: ownerProcedure.mutation((): Promise<GithubAuthView> => manager().start()),
    cancel: ownerProcedure.mutation((): Promise<GithubAuthView> => manager().cancel()),
    logout: ownerProcedure.mutation((): Promise<GithubAuthView> => manager().logout()),
    /** The account and its organisations: where a project can be published. */
    owners: ownerProcedure.query((): Promise<string[]> => manager().listOwners()),
    /** The owner's repositories and those of their organisations, for «Из GitHub» in the new-project dialog. */
    repos: ownerProcedure
      .input(z.object({ refresh: z.boolean().optional() }).optional())
      .query(({ input }): Promise<GithubRepo[]> => manager().listRepos(input?.refresh === true)),
  })
}

export const githubAuthRouter = createGithubAuthRouter()
