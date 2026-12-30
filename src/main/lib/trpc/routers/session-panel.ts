/**
 * `sessionPanel.*`: the session panel's server half (the right dock's «Сессия»). `get` reads the environment of a chat:
 * where it runs, the project and its folder, the instruction files, the agent's memory files. The context numbers and the
 * connectors come from what the engine reported to the client, not from here. `createInstructions` writes a starter CLAUDE.md.
 */
import { TRPCError } from "@trpc/server"
import { eq } from "drizzle-orm"
import path from "node:path"
import { z } from "zod"
import { assertDevicePath } from "../../device-file-scope"
import { chats, getDatabase, projects, subChats } from "../../db"
import { claudeHomePath } from "../../claude-home"
import { claudeConfigDirFor } from "../../engines/claude/config"
import { getRuntime } from "../../../runtime"
import { canSeeProject, isOwnerCaller, viewerOf } from "../../project-visibility"
import { type SessionPanelData, collectSessionEnv, createInstructionFile } from "../../session-panel/info"
import { publicProcedure, router, type Context } from "../index"

const owner = publicProcedure.use(({ ctx, next }) => {
  if (ctx.identity?.kind === "agent") throw new TRPCError({ code: "FORBIDDEN", message: "Owner only" })
  return next()
})

const input = z.object({ chatId: z.string().min(1).max(200), subChatId: z.string().min(1).max(200).nullish() }).strict()

function chatOf(ctx: Context, chatId: string) {
  const chat = getDatabase().select().from(chats).where(eq(chats.id, chatId)).get()
  const project = chat ? getDatabase().select().from(projects).where(eq(projects.id, chat.projectId)).get() : null
  if (!chat || !project || !canSeeProject(viewerOf(ctx), project.id)) throw new TRPCError({ code: "NOT_FOUND", message: "Chat not found" })
  const workdir = chat.worktreePath || project.path || null
  if (workdir) assertDevicePath(ctx, workdir)
  return { chat, project, workdir }
}

export const sessionPanelRouter = router({
  get: owner.input(input).query(async ({ ctx, input: args }): Promise<SessionPanelData> => {
    const { chat, project, workdir } = chatOf(ctx, args.chatId)
    const hub = chat.kind === "hub"
    // The config dir is the sub-chat of THIS chat; the owner's ~/.claude/CLAUDE.md is the owner's alone (a member sees the project's files only).
    const sub = args.subChatId ? getDatabase().select({ chatId: subChats.chatId }).from(subChats).where(eq(subChats.id, args.subChatId)).get() : null
    if (args.subChatId && (!sub || sub.chatId !== chat.id)) throw new TRPCError({ code: "NOT_FOUND", message: "Chat not found" })
    const env = await collectSessionEnv({
      workdir: hub ? null : workdir,
      userClaudeMd: isOwnerCaller(ctx) ? claudeHomePath("CLAUDE.md") : null,
      configDir: args.subChatId ? claudeConfigDirFor(args.subChatId) : null,
    })
    return {
      runsOn: getRuntime().host.kind === "node-server" ? "server" : "local",
      hub,
      kind: chat.kind,
      project: hub ? null : { id: project.id, name: project.name, path: project.path ?? null },
      folder: hub ? null : workdir,
      branch: chat.branch ?? null,
      ...env,
    }
  }),
  createInstructions: owner.input(z.object({ chatId: z.string().min(1).max(200) }).strict()).mutation(async ({ ctx, input: args }) => {
    const { chat, project, workdir } = chatOf(ctx, args.chatId)
    if (chat.kind === "hub" || !workdir) throw new TRPCError({ code: "BAD_REQUEST", message: "The chat has no folder" })
    const folder = path.resolve(workdir)
    return createInstructionFile(folder, project.name)
  }),
})
