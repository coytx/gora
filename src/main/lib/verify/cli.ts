/**
 * `gora-verify`: the shell side of the ledger, run as `node server.cjs verify ...` (a shim in the agents' PATH does it).
 *
 *   gora-verify run [--id <check>] [--force] [--mem 6g] [--timeout sec] -- <command ...>
 *   gora-verify status
 *
 * A cache hit prints one line on stderr and exits 0 without running anything; a run streams the command's output and
 * exits with its code. Weak models that never call MCP tools still get the cache by using this in a shell.
 */
import { spawn } from "node:child_process"
import { chmodSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { executeVerify, createEnv, planAdhoc, planDefined, type VerifyScope } from "./service"
import { runChecks, type VerifyEnv } from "./runner"
import { snapshotTree } from "./fingerprint"
import { parseMemory } from "../server-resources/slots"
import { CHECKS_FILE } from "./schema"

export const VERIFY_USAGE = "usage: gora-verify run [--id check] [--force] [--mem 6g] [--timeout sec] -- <command...>\n       gora-verify status"

export interface VerifyCliIo { out(text: string): void; err(text: string): void; stdout(chunk: Buffer): void; stderr(chunk: Buffer): void }

const realIo: VerifyCliIo = { out: (t) => console.log(t), err: (t) => console.error(t), stdout: (c) => process.stdout.write(c), stderr: (c) => process.stderr.write(c) }

/** The profile folder the server writes the ledger to. No guess: a made-up folder (the old /tmp fallback) would be a second, world-writable ledger. */
export function defaultProfileRoot(env: NodeJS.ProcessEnv = process.env): string | null {
  return env.GORA_PROFILE?.trim() || null
}

/** Exit code of a flaky run (failed once, passed on the retry): not 0, so `gora-verify run -- test && deploy` stops; not 1, so it is told apart from a failure. */
export const EXIT_FLAKY = 75

export async function runVerifyCommand(argv: string[], io: VerifyCliIo = realIo, scopeOverride: Partial<VerifyScope> = {}): Promise<number> {
  const [sub, ...rest] = argv
  const profileRoot = defaultProfileRoot()
  // Runs in the agent's own shell: its real environment (database url, docker host, venv) is what the command needs.
  const scope: VerifyScope = { cwd: process.cwd(), chatId: process.env.GORA_CHAT_ID ?? "", projectId: null, profileRoot: profileRoot ?? "", runEnv: process.env, ...scopeOverride }
  if ((sub === "run" || sub === "status") && !scope.profileRoot) {
    io.err("gora-verify: GORA_PROFILE is not set (the shim in the agent's PATH sets it); not using a shared guess")
    if (sub === "run") { const at = rest.indexOf("--"); return at >= 0 && rest.length > at + 1 ? runDirect(rest.slice(at + 1)) : 2 }
    return 2
  }
  if (sub === "status") {
    const out = await executeVerify({ action: "status" }, scope)
    if (out.ok === false) { io.err(`gora-verify: ${String(out.error)}`); return 2 }
    for (const row of (out.checks as Array<Record<string, unknown>>)) io.out(`${String(row.status).padEnd(8)} ${String(row.id)}${row.ageMinutes === null ? "" : `  ${row.ageMinutes} min ago`}`)
    const saved = out.saved as { minutes: number; tokensEst: number }
    io.out(`saved: ${saved.minutes} min, ~${saved.tokensEst} tokens`)
    return 0
  }
  if (sub !== "run") { io.err(VERIFY_USAGE); return sub ? 64 : 0 }
  let id = ""
  let force = false
  let mem: number | null = null
  let timeout = 0
  let command: string[] = []
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i]!
    if (a === "--") { command = rest.slice(i + 1); break }
    if (a === "--id") id = rest[++i] ?? ""
    else if (a === "--force") force = true
    else if (a === "--mem") { mem = parseMemory(rest[++i]); if (mem === null) { io.err("gora-verify: --mem needs a size like 6g"); return 64 } }
    else if (a === "--timeout") timeout = Number(rest[++i]) || 0
    else { io.err(`gora-verify: unknown option ${a}\n${VERIFY_USAGE}`); return 64 }
  }
  if (!id && !command.length) { io.err(`gora-verify: no command after --\n${VERIFY_USAGE}`); return 64 }
  const made = await createEnv(scope)
  if ("error" in made) { io.err(`gora-verify: ${made.error}; running the command directly`); return command.length ? runDirect(command) : 2 }
  const env: VerifyEnv = { ...made.env, onData: (chunk, stream) => (stream === "stdout" ? io.stdout(chunk) : io.stderr(chunk)) }
  const defs = made.checks?.file.checks ?? []
  let planned
  if (id) {
    const def = defs.find((d) => d.id === id)
    if (!def) { io.err(`gora-verify: no check "${id}" in ${CHECKS_FILE} (${defs.map((d) => d.id).join(", ") || "none"})`); return 64 }
    planned = planDefined(def)
  } else {
    planned = planAdhoc(env, command.join(" "), defs, scope.cwd)
    // arguments were split by the shell already: keep them as typed
    planned.command = command.map((part) => (/^[\w@%+=:,./-]+$/.test(part) ? part : `'${part.replace(/'/g, `'\\''`)}'`)).join(" ")
    if (planned.adhoc) planned = { ...planned, def: { ...planned.def, ...(mem ? { heavy: { mem: String(mem) } } : {}), ...(timeout ? { timeout } : {}) } }
  }
  const [result] = await runChecks(env, [planned], { force, snapshot: await snapshotTree(env.root, env.fp) })
  if (!result) return 1
  if (result.decision === "cached") {
    io.err(`[verify] cached pass ${result.ageMinutes} min ago (run ${result.runId}), nothing was run. log: ${result.evidence}${result.reasonCode === "cached-untouched" ? "" : ""}`)
    return 0
  }
  if (result.decision === "deduped") io.err(`[verify] an identical run was in flight (run ${result.runId}); waited for it. log: ${result.evidence}`)
  if (result.status === "pass") { io.err(`[verify] pass in ${Math.round(result.durationMs / 1000)}s (run ${result.runId}), log: ${result.evidence}`); return 0 }
  if (result.status === "flaky") { io.err(`[verify] FLAKY: failed once, passed on the retry (run ${result.runId}); not cached, exit ${EXIT_FLAKY}. log: ${result.evidence}`); return EXIT_FLAKY }
  io.err(`[verify] ${result.status.toUpperCase()} (run ${result.runId}), not cached. log: ${result.evidence}`)
  return result.exit && result.exit > 0 ? result.exit : 1
}

function runDirect(command: string[]): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(command[0]!, command.slice(1), { stdio: "inherit" })
    child.on("error", () => resolve(127))
    child.on("exit", (code, signal) => resolve(code ?? (signal ? 143 : 1)))
  })
}

/** Write the `gora-verify` shim next to `gora-slot`. Idempotent; never throws. */
export function installVerifyShim(binDir: string, serverBundle: string, nodePath = process.execPath, profileRoot: string | null = defaultProfileRoot()): boolean {
  try {
    mkdirSync(binDir, { recursive: true })
    const file = join(binDir, "gora-verify")
    const quote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`
    // GORA_PROFILE is set here so the CLI and the server tool always use the same ledger folder
    const profile = profileRoot ? `GORA_PROFILE=${quote(profileRoot)}\nexport GORA_PROFILE\n` : ""
    writeFileSync(file, `#!/bin/sh\n# Written by the Gora server at startup.\n${profile}exec ${quote(nodePath)} ${quote(serverBundle)} verify "$@"\n`)
    chmodSync(file, 0o755)
    return true
  } catch { return false }
}
