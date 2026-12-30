import { eq } from "drizzle-orm"
import { TRPCError } from "@trpc/server"
import { z } from "zod"
import type { GitFailureCode } from "../../../../shared/git-failure"
import type { OutgoingReport, ProjectRepoState, PublishErrorCode, PublishJob } from "../../../../shared/project-publish"
import { getDatabase, projects } from "../../db"
import { getGitRemoteInfo } from "../../git"
import { getGithubAuthManager } from "../../github-auth/manager"
import { createGhRunner } from "../../github-auth/runner"
import { ProjectPublishService, publishFailureOf, type PublishProject } from "../../project-publish/service"
import { assertOwnerCaller } from "../../project-visibility"
import { publicProcedure, router } from "../index"

/** A project leaves the server under the owner's GitHub login: members, agents and restricted devices are refused. */
const ownerProcedure = publicProcedure.use(({ ctx, next }) => {
  assertOwnerCaller(ctx)
  return next()
})

let shared: ProjectPublishService | null = null
function service(): ProjectPublishService {
  return (shared ??= new ProjectPublishService({
    gh: createGhRunner(),
    login: () => getGithubAuthManager().login(),
    onSignInRefused: () => getGithubAuthManager().recheck(),
    onLinked: async (projectId) => {
      const project = findProject(projectId)
      const git = await getGitRemoteInfo(project.path)
      getDatabase().update(projects).set({ gitRemoteUrl: git.remoteUrl, gitProvider: git.provider, gitOwner: git.owner, gitRepo: git.repo }).where(eq(projects.id, projectId)).run()
    },
  }))
}

function findProject(projectId: string): PublishProject {
  const project = getDatabase().select({ id: projects.id, name: projects.name, path: projects.path }).from(projects).where(eq(projects.id, projectId)).get()
  if (!project) throw new TRPCError({ code: "NOT_FOUND", message: "Not found" })
  return project
}

const projectInput = z.object({ projectId: z.string().min(1) })
const allow = z.array(z.string().max(4096)).max(500).optional()

/** «GitHub проекта»: publish a project, send its next versions, take the service's ones (`project-publish/service.ts`). */
export function createProjectPublishRouter(get: () => ProjectPublishService = service, find: (id: string) => PublishProject = findProject) {
  return router({
    state: ownerProcedure.input(projectInput).query(({ input }): Promise<ProjectRepoState> => get().state(find(input.projectId))),
    outgoing: ownerProcedure.input(projectInput).query(({ input }): Promise<OutgoingReport> => get().outgoing(find(input.projectId))),
    /** Asks the service what is new; a refusal comes back as a code next to the state that is known. */
    refresh: ownerProcedure.input(projectInput).mutation(async ({ input }): Promise<{ state: ProjectRepoState; error: PublishErrorCode | GitFailureCode | null }> => {
      const project = find(input.projectId)
      try {
        return { state: await get().refresh(project), error: null }
      } catch (error) {
        return { state: await get().state(project), error: publishFailureOf(error).code }
      }
    }),
    publish: ownerProcedure
      .input(projectInput.extend({
        owner: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/).optional(),
        name: z.string().max(200),
        visibility: z.enum(["private", "public"]),
        includeUnsaved: z.boolean(),
        useExisting: z.boolean().optional(),
        allow,
      }))
      .mutation(({ input: { projectId, ...input } }): PublishJob => get().publish(find(projectId), input)),
    send: ownerProcedure
      .input(projectInput.extend({ includeUnsaved: z.boolean(), receiveFirst: z.boolean().optional(), allow }))
      .mutation(({ input: { projectId, ...input } }): PublishJob => get().send(find(projectId), input)),
    /** The result of the last job was read. */
    forget: ownerProcedure.input(projectInput).mutation(({ input }) => { get().forget(input.projectId) }),
  })
}

export const projectPublishRouter = createProjectPublishRouter()
