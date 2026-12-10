// Argument parsing and output of the `gora` CLI (entry: ../bin/gora.mjs).
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { parseArgs } from "node:util"
import {
  CliError,
  connect,
  defaultTokenFile,
  describeError,
  resolveAgentToken,
  resolveDeviceToken,
  resolveEndpoint,
} from "./client.mjs"
import {
  attachRun,
  cancelRun,
  cancelTask,
  createToken,
  drainEnd,
  drainStart,
  drainStatus,
  drainWait,
  getRun,
  isTerminal,
  listActiveRuns,
  listTasks,
  listTokens,
  readPrompt,
  revokeToken,
  runForTask,
  sendToChat,
  sendToTask,
  waitForQueuedRun,
} from "./commands.mjs"

export const USAGE = `gora — talk to a Gora server from scripts and agents

usage:
  gora send (--chat <chatId> [--sub-chat <id>] | --task <taskId>) [--model <m>] [--provider <p>]
            (--file prompt.md | --prompt "text" | < stdin) [--mode agent|plan] [--cwd <dir>]
            [--client-message-id <id>] [--force | --no-queue] [--wait | --follow] [--json]
  gora status <runId> | --task <taskId>  [--follow] [--wait] [--text | --answer] [--timeout <sec>] [--json]
            --text (alias --answer) waits for the run and prints its final answer only; --follow streams it; --wait adds the final text to the status
  gora tasks [--project <id>] [--status <s>] [--json]
  gora runs --active [--sub-chat <id>] [--json]
  gora cancel <runId> | --task <taskId>
  gora drain start [--reason <text>] [--ttl <sec>] [--wait] [--timeout <sec>] [--ignore <runIds>]   hold new turns, tell tasks to save and stop (scope runtime:drain)
  gora drain status | wait [--timeout <sec>] | end
  gora whoami
  gora token create --name <n> [--scopes a,b] [--ttl-days N] [--save [file]]   (owner only)
  gora token list | gora token revoke <id|name>                               (owner only)

send to a chat whose turn is still running: the message is queued behind it and starts the next turn ("queued"; with --wait/--follow
it waits for that turn). --no-queue refuses instead; --force interrupts the running turn and replaces it.

connection:
  --url <http://127.0.0.1:port>   or $GORA_URL; default: the desktop's server-endpoint.json
  --endpoint-file <path>          or $GORA_ENDPOINT_FILE
  --token-file <path>             agent token file (or $GORA_TOKEN / $GORA_TOKEN_FILE; default ~/.config/gora/agent-token)
  --device-token-file <path>      owner commands only (default: the desktop's server-connection.token)

exit codes: 0 ok · 1 error · 2 usage · 3 run finished but not completed`

const OPTIONS = {
  url: { type: "string" },
  "endpoint-file": { type: "string" },
  "token-file": { type: "string" },
  "device-token-file": { type: "string" },
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  chat: { type: "string" },
  "sub-chat": { type: "string" },
  task: { type: "string" },
  model: { type: "string" },
  provider: { type: "string" },
  mode: { type: "string" },
  cwd: { type: "string" },
  file: { type: "string", short: "f" },
  prompt: { type: "string", short: "p" },
  "client-message-id": { type: "string" },
  force: { type: "boolean" },
  wait: { type: "boolean" },
  follow: { type: "boolean" },
  text: { type: "boolean" },
  answer: { type: "boolean" },
  "no-queue": { type: "boolean" },
  timeout: { type: "string" },
  project: { type: "string" },
  status: { type: "string" },
  active: { type: "boolean" },
  name: { type: "string" },
  scopes: { type: "string" },
  "ttl-days": { type: "string" },
  reason: { type: "string" },
  ignore: { type: "string" },
  ttl: { type: "string" },
  save: { type: "boolean" },
}

function readStdin(stdin) {
  if (!stdin || stdin.isTTY) return undefined
  try {
    return readFileSync(stdin.fd ?? 0, "utf8")
  } catch {
    return undefined
  }
}

/**
 * Run the CLI. `io` = { out, err, env, stdin, connectImpl } (injectable for
 * tests). Returns the exit code; never calls process.exit.
 */
export async function main(argv, io = {}) {
  const out = io.out ?? ((text) => process.stdout.write(text))
  const err = io.err ?? ((text) => process.stderr.write(text))
  const env = io.env ?? process.env
  let parsed
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true })
  } catch (error) {
    err(`${error.message}\n\n${USAGE}\n`)
    return 2
  }
  const { values: opts, positionals } = parsed
  if (opts.answer) opts.text = true
  if (opts.force && opts["no-queue"]) {
    err("gora: --force and --no-queue contradict each other\n")
    return 2
  }
  const [command, ...rest] = positionals
  if (opts.help || !command || command === "help") {
    out(`${USAGE}\n`)
    return command || opts.help ? 0 : 2
  }
  const print = (value, human) => out(opts.json ? `${JSON.stringify(value, null, 2)}\n` : `${human ?? JSON.stringify(value, null, 2)}\n`)
  const timeoutMs = opts.timeout ? Number(opts.timeout) * 1000 : undefined

  let session = null
  const open = async (token) => {
    const endpoint = resolveEndpoint({ url: opts.url, env, endpointFile: opts["endpoint-file"] })
    session = await (io.connectImpl ?? connect)({ ...endpoint, token })
    return session
  }
  const openAgent = () => open(resolveAgentToken({ tokenFile: opts["token-file"], env }))

  /** Wait/follow a run; exit 3 when it ends in anything but completed. */
  const watch = async (runId, { follow, text, start }) => {
    const result = await attachRun(session, runId, {
      onText: follow ? (delta) => out(delta) : undefined,
      timeoutMs,
    })
    if (follow) out("\n")
    const run = await getRun(session, runId)
    if (text && !follow) out(`${result.finalText}\n`)
    else if (!follow) {
      const human = `${run.id} ${run.status}${run.errorText ? ` — ${run.errorText}` : ""}\n\n${result.finalText}`
      print({ ...run, finalText: result.finalText, ...(start ? { start } : {}) }, human)
    }
    if (follow || text) err(`run ${run.id} ${run.status}${run.errorText ? ` — ${run.errorText}` : ""}\n`)
    return run.status === "completed" ? 0 : 3
  }

  try {
    switch (command) {
      case "whoami": {
        await openAgent()
        const me = await session.client.query("runtime.whoami")
        print({ ...me, baseUrl: session.baseUrl })
        return 0
      }

      case "send": {
        if (!!opts.chat === !!opts.task) throw new CliError("send needs exactly one of --chat or --task", 2)
        const prompt = readPrompt({ file: opts.file, prompt: opts.prompt, stdin: opts.file || opts.prompt ? undefined : readStdin(io.stdin ?? process.stdin) })
        await openAgent()
        if (opts.task) {
          if (opts.model || opts.provider) throw new CliError("--model/--provider are fixed by the task; omit them with --task", 2)
          const sent = await sendToTask(session, { taskId: opts.task, prompt })
          const waiting = opts.wait || opts.follow
          if (!waiting || !opts.json) print(sent, `task ${sent.taskId} ${sent.status}`)
          if (!waiting) return 0
          // The task runner starts the run asynchronously; poll briefly for its id.
          let runId = null
          for (let attempt = 0; attempt < 40 && !runId; attempt += 1) {
            ;({ runId } = await runForTask(session, opts.task))
            if (!runId) await new Promise((resolve) => setTimeout(resolve, 250))
          }
          if (!runId) throw new CliError(`Task ${opts.task} has not started a run yet; check with \`gora status --task ${opts.task}\``)
          err(`run ${runId}\n`)
          return await watch(runId, { follow: opts.follow, text: false, start: sent })
        }
        if (opts.mode && !["agent", "plan"].includes(opts.mode)) throw new CliError("--mode must be agent or plan", 2)
        const started = await sendToChat(session, {
          chatId: opts.chat,
          subChatId: opts["sub-chat"],
          model: opts.model,
          provider: opts.provider,
          mode: opts.mode,
          cwd: opts.cwd,
          prompt,
          clientMessageId: opts["client-message-id"],
          force: opts.force,
          queue: !opts["no-queue"],
        })
        const waiting = opts.wait || opts.follow
        const line = started.queued
          ? `queued behind run ${started.activeRunId} (position ${started.position}); it starts when that turn ends`
          : `run ${started.runId} ${started.status}${started.deduplicated ? " (deduplicated)" : ""}`
        if (!waiting) print(started, line)
        else if (!opts.json) err(`${line}\n`)
        if (!waiting) return 0
        if (started.queued) {
          started.runId = await waitForQueuedRun(session, { subChatId: started.subChatId, clientMessageId: started.clientMessageId, timeoutMs })
          if (!opts.json) err(`run ${started.runId} accepted\n`)
        }
        return await watch(started.runId, { follow: opts.follow, text: false, start: started })
      }

      case "status": {
        await openAgent()
        let runId = rest[0]
        if (opts.task) {
          const { task, runId: taskRun } = await runForTask(session, opts.task)
          if (!taskRun && !opts.text) {
            print(task, `task ${task.id} ${task.status} (no active run)`)
            return 0
          }
          runId = taskRun ?? runId
          if (!runId) throw new CliError(`Task ${task.id} has no run to read`)
        }
        if (!runId) throw new CliError("status needs a run id or --task", 2)
        if (opts.follow || opts.wait || opts.text) {
          return await watch(runId, { follow: opts.follow, text: opts.text })
        }
        const run = await getRun(session, runId)
        print(run, `${run.id} ${run.status}${run.errorText ? ` — ${run.errorText}` : ""}`)
        return 0
      }

      case "tasks": {
        await openAgent()
        const rows = await listTasks(session, { projectId: opts.project, status: opts.status })
        print(rows, rows.map((t) => [t.id, t.status, t.provider ?? "-", t.model ?? "-", t.project, t.title].join("\t")).join("\n") || "(no tasks)")
        return 0
      }

      case "runs": {
        if (!opts.active) throw new CliError("runs supports --active only (use `gora status <runId>` for one run)", 2)
        await openAgent()
        const runs = await listActiveRuns(session, opts["sub-chat"] ? { subChatId: opts["sub-chat"] } : {})
        print(runs, runs.map((r) => [r.id, r.status, r.provider, r.chatId, r.subChatId, new Date(r.acceptedAt).toISOString()].join("\t")).join("\n") || "(no active runs)")
        return 0
      }

      case "cancel": {
        await openAgent()
        if (opts.task) {
          const task = await cancelTask(session, opts.task)
          print(task, `task ${task.id} ${task.status}`)
          return 0
        }
        if (!rest[0]) throw new CliError("cancel needs a run id or --task", 2)
        const result = await cancelRun(session, rest[0])
        print(result, result.cancelled ? `cancelled ${rest[0]}` : `run ${rest[0]} was not running`)
        return 0
      }

      case "drain": {
        const sub = rest[0]
        await openAgent()
        const ignoreRuns = opts.ignore ? opts.ignore.split(",").map((id) => id.trim()).filter(Boolean) : undefined
        const line = (s) => `drain ${s.active ? "on" : "off"}; ${s.idle ? "idle" : `${s.activeRuns.length} active run(s)${(s.childRuns ?? []).length ? ` (${s.childRuns.length} helper(s), ${s.childRuns.filter((c) => c.state === "stopping").length} stopping)` : ""}`}; ` +
          `saving ${s.tasks.filter((t) => t.state === "saving").length}/${s.tasks.length}; parked ${s.parked.length}; open questions ${s.openQuestions}`
        if (sub === "start") {
          let status = await drainStart(session, { reason: opts.reason, ttlSeconds: opts.ttl ? Number(opts.ttl) : undefined })
          if (!opts.wait) {
            print(status, line(status))
            return 0
          }
          const waited = await drainWait(session, { ignoreRuns, timeoutMs: timeoutMs ?? 120_000, onTick: (s) => { if (!opts.json) err(`${line(s)}\n`) } })
          status = waited.status
          print(status, line(status))
          return waited.timedOut ? 3 : 0
        }
        if (sub === "status") {
          const status = await drainStatus(session, { ignoreRuns })
          print(status, line(status))
          return 0
        }
        if (sub === "wait") {
          const waited = await drainWait(session, { ignoreRuns, timeoutMs: timeoutMs ?? 120_000, onTick: (s) => { if (!opts.json) err(`${line(s)}\n`) } })
          print(waited.status, line(waited.status))
          return waited.timedOut ? 3 : 0
        }
        if (sub === "end") {
          const result = await drainEnd(session)
          print(result, `drain ended; ${result.resumed} task(s) continue`)
          return 0
        }
        throw new CliError("drain needs start, status, wait or end", 2)
      }

      case "token": {
        const sub = rest[0]
        await open(resolveDeviceToken({ deviceTokenFile: opts["device-token-file"], env }))
        if (sub === "create") {
          if (!opts.name) throw new CliError("token create needs --name", 2)
          const created = await createToken(session, {
            name: opts.name,
            scopes: opts.scopes ? opts.scopes.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
            ttlDays: opts["ttl-days"] ? Number(opts["ttl-days"]) : undefined,
          })
          if (opts.save) {
            const file = rest[1] ?? defaultTokenFile(env)
            mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
            writeFileSync(file, `${created.token}\n`, { mode: 0o600 })
            chmodSync(file, 0o600)
            const { token: _token, ...record } = created
            print({ ...record, savedTo: file }, `created ${record.id} (${record.name}) scopes=${record.scopes.join(",")} → ${file}`)
          } else {
            err(`created ${created.id} (${created.name}) scopes=${created.scopes.join(",")}; the token is shown once:\n`)
            print(created, created.token)
          }
          return 0
        }
        if (sub === "list") {
          const tokens = await listTokens(session)
          print(tokens, tokens.map((t) => [t.id, t.name, t.scopes.join(","), t.revokedAt ? "revoked" : "active",
            t.lastSeenAt ? new Date(t.lastSeenAt).toISOString() : "never"].join("\t")).join("\n") || "(no agent tokens)")
          return 0
        }
        if (sub === "revoke") {
          if (!rest[1]) throw new CliError("token revoke needs an id or name", 2)
          const result = await revokeToken(session, rest[1])
          print(result, `revoked ${result.tokenId}`)
          return 0
        }
        throw new CliError("token needs create, list or revoke", 2)
      }

      default:
        throw new CliError(`unknown command "${command}"\n\n${USAGE}`, 2)
    }
  } catch (error) {
    if (error instanceof CliError) {
      err(`gora: ${error.message}\n`)
      return error.exitCode
    }
    err(`gora: ${describeError(error)}\n`)
    return 1
  } finally {
    await session?.close()
  }
}
