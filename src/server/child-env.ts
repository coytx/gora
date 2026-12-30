import { existsSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"

/**
 * The environment of everything the server starts: agent engines (Claude,
 * ACP agents, Codex) and their shells, project checks of an integration,
 * previews and terminals. All of them are built from `process.env`.
 *
 * The image sets NODE_ENV=production for the server itself. Inherited by an
 * agent's shell it makes package managers skip devDependencies and test
 * runners load production builds, so the owner's projects fail to install,
 * typecheck and test. The server bundle has its own NODE_ENV compiled in
 * (scripts/build-server.mjs `define`) and does not read the variable at run
 * time, so it is removed here once, before anything is spawned.
 */
export function releaseOwnNodeEnv(env: NodeJS.ProcessEnv = process.env): void {
  delete env.NODE_ENV
}

/** Where the Agent SDK's own debug lines go: memory, not the profile's disk. */
export const SDK_DEBUG_FILE = "/dev/shm/gora-sdk/debug.txt"

/**
 * The Agent SDK appends a debug line per message with a synchronous write from this process, whether asked to or not
 * (`~/.claude/debug/<id>.txt`). On a busy hard disk each of them can hold the event loop for seconds, so the file goes to
 * shared memory. Agents do not inherit the setting (`buildClaudeEnv` drops it).
 */
export function keepSdkDebugOffDisk(env: NodeJS.ProcessEnv = process.env, file: string = SDK_DEBUG_FILE): void {
  if (env.CLAUDE_CODE_DEBUG_LOGS_DIR || !existsSync(dirname(dirname(file)))) return
  try {
    mkdirSync(dirname(file), { recursive: true })
    env.CLAUDE_CODE_DEBUG_LOGS_DIR = file
  } catch { /* the SDK keeps its own place */ }
}
