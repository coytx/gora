import { sql } from "drizzle-orm"
import { router, publicProcedure, desktopLocalProcedure } from "../index"
import { getDatabase, projects, chats, subChats } from "../../db"
import { getRuntime } from "../../../runtime"
import { openPathBestEffort } from "../../../runtime/native"
import { transcriptsSync } from "../../transcripts/store"

// Protocol constant (must match main/index.ts)
const IS_DEV = !!process.env.ELECTRON_RENDERER_URL
const PROTOCOL = IS_DEV ? "gora-agents-dev" : "gora-agents"

export const debugRouter = router({
  /**
   * Get system information for debug display
   */
  getSystemInfo: publicProcedure.query(() => {
    // Check protocol registration
    let protocolRegistered = false
    try {
      const { lifecycle } = getRuntime()
      protocolRegistered = process.defaultApp
        ? lifecycle.isDefaultProtocolClient(
            PROTOCOL,
            process.execPath,
            [process.argv[1]!],
          )
        : lifecycle.isDefaultProtocolClient(PROTOCOL)
    } catch {
      protocolRegistered = false
    }

    return {
      version: getRuntime().host.version,
      platform: process.platform,
      arch: process.arch,
      isDev: IS_DEV,
      userDataPath: getRuntime().host.paths.userData,
      protocolRegistered,
    }
  }),

  /**
   * Get database statistics
   */
  getDbStats: publicProcedure.query(() => {
    const db = getDatabase()
    // Counted in SQL: selecting the rows would read every transcript.
    const count = sql<number>`count(*)`
    const projectCount = db.select({ count }).from(projects).get()?.count ?? 0
    const chatCount = db.select({ count }).from(chats).get()?.count ?? 0
    const subChatCount = db.select({ count }).from(subChats).get()?.count ?? 0

    return {
      projects: projectCount,
      chats: chatCount,
      subChats: subChatCount,
    }
  }),

  /**
   * Clear all chats and sub-chats (keeps projects)
   */
  clearChats: publicProcedure.mutation(() => {
    const db = getDatabase()
    // Delete sub_chats first (foreign key constraint)
    transcriptsSync().removeAll()
    db.delete(chats).run()
    console.log("[Debug] Cleared all chats and sub-chats")
    return { success: true }
  }),

  /**
   * Clear all data (projects, chats, sub-chats)
   */
  clearAllData: publicProcedure.mutation(() => {
    const db = getDatabase()
    // Delete in order due to foreign key constraints
    transcriptsSync().removeAll()
    db.delete(chats).run()
    db.delete(projects).run()
    console.log("[Debug] Cleared all database data")
    return { success: true }
  }),

  /**
   * Open userData folder in system file manager
   */
  openUserDataFolder: desktopLocalProcedure.mutation(async () => {
    const userDataPath = getRuntime().host.paths.userData
    await openPathBestEffort(getRuntime().native, userDataPath)
    console.log("[Debug] Opened userData folder:", userDataPath)
    return { success: true }
  }),
})
