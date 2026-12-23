/**
 * `kanban.*`: the task board's server half. `autoArchive` says what the board's auto-archive is set to (and what it did
 * last, what is coming), `setAutoArchive` changes it, `syncPins` tells the server which chats the desktop has pinned
 * (pins live in its local storage; a pinned chat is never auto-archived). See lib/kanban/auto-archive.ts.
 */
import { z } from "zod"
import { autoArchiveStatus, isAutoArchiveDays, syncPinnedChats, writeAutoArchiveDays } from "../../kanban/auto-archive"
import { computeKanbanActivity } from "../../kanban/activity"
import { withoutHubChats } from "../device-hub-filter"
import { publicProcedure, router } from "../index"

const chatId = z.string().min(1).max(200)
const days = z.number().nullable().refine((value) => value === null || isAutoArchiveDays(value), "days is null or one of the offered options")

export const kanbanRouter = router({
  /** Chats an agent works in / waits for an answer in / left unfinished, as the server sees them (the board's columns and marks). */
  activity: publicProcedure.query(({ ctx }) => {
    const activity = computeKanbanActivity()
    // A restricted device never learns about chats it may not see.
    return {
      working: withoutHubChats(ctx, activity.working, (id) => id),
      needsInput: withoutHubChats(ctx, activity.needsInput, (id) => id),
      unfinished: withoutHubChats(ctx, activity.unfinished ?? [], (entry) => entry.chatId),
    }
  }),
  autoArchive: publicProcedure.query(() => autoArchiveStatus()),
  setAutoArchive: publicProcedure.input(z.object({ days }).strict()).mutation(({ input }) => ({ days: writeAutoArchiveDays(input.days) })),
  syncPins: publicProcedure
    .input(z.object({ pinned: z.array(chatId).max(5_000), scope: z.array(chatId).max(5_000) }).strict())
    .mutation(({ input }) => ({ pinned: syncPinnedChats(input) })),
})
