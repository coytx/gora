import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { denyReason, GUARD_PREFIX, type GuardContext } from "../guard"

let base = ""
let ctx: GuardContext
beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "gora-guard-")))
  const proj = join(base, "proj")
  const data = join(base, "profile", "data")
  mkdirSync(join(data, "assets"), { recursive: true })
  mkdirSync(join(base, "profile", "claude-sessions"), { recursive: true })
  mkdirSync(proj, { recursive: true })
  for (const f of [".env", ".env.local", ".env.example", "prod.env", "readme.md"]) writeFileSync(join(proj, f), "x")
  writeFileSync(join(data, "secrets.key"), "k")
  writeFileSync(join(data, "agents.db"), "d")
  writeFileSync(join(data, "assets", "a.png"), "p")
  symlinkSync(join(proj, ".env"), join(proj, "link.txt"))
  ctx = {
    cwd: proj,
    protectedDirs: [data, join(base, "profile", "claude-sessions")],
    allowedSubdirs: ["assets"],
    secretNames: ["OPENAI_API_KEY"],
    home: base,
  }
})
afterAll(() => rmSync(base, { recursive: true, force: true }))

const bash = (command: string) => denyReason("Bash", { command }, ctx)

describe("guard: brackets of a glob", () => {
  it("text of a program that only looks like a glob does not break the check", () => {
    expect(bash("python3 -I - <<'EOF'\nR(**SHELL,filters=[filter-bar],list=[feed-card,skeleton,empty-state],**{right-rail:[rail-widget]})\nEOF")).toBeNull()
    expect(bash("echo [z-a] [] [!] [[:nope:] [\\]")).toBeNull()
  })
  it("a bracket still finds the protected file behind it, negated, reversed and POSIX ones too", () => {
    for (const glob of [".[e]nv", ".[a-f]nv", ".[!x]nv", ".[^x]nv", ".[[:alpha:]]nv", ".[]e]nv", ".[z-a]nv"]) expect(bash(`cat ${glob}`), glob).toContain(GUARD_PREFIX)
    expect(bash("cat .[!e]nv")).toBeNull()
  })
})

describe("guard: the chat's own pasted folder", () => {
  let own = ""
  let other = ""
  let mine: GuardContext
  beforeAll(() => {
    own = join(base, "profile", "claude-sessions", "sub-own", "pasted")
    other = join(base, "profile", "claude-sessions", "sub-other", "pasted")
    mkdirSync(own, { recursive: true })
    mkdirSync(other, { recursive: true })
    writeFileSync(join(own, "chat-history-0123456789ab.md"), "history")
    writeFileSync(join(own, "pasted_1.txt"), "pasted")
    writeFileSync(join(other, "chat-history-ba9876543210.md"), "someone else's")
    writeFileSync(join(base, "profile", "claude-sessions", "sub-own", "session.jsonl"), "{}")
    symlinkSync(join(base, "profile", "data", "agents.db"), join(own, "db-link.md"))
    symlinkSync(join(other, "chat-history-ba9876543210.md"), join(own, "other-link.md"))
    mine = { ...ctx, ownDirs: [own] }
  })
  const read = (path: string, context: GuardContext = mine) => denyReason("Read", { file_path: path }, context)
  const run = (command: string, context: GuardContext = mine) => denyReason("Bash", { command }, context)

  it("the agent reads the handed-over history and pasted texts of its own chat", () => {
    expect(read(join(own, "chat-history-0123456789ab.md"))).toBeNull()
    expect(read(join(own, "pasted_1.txt"))).toBeNull()
    expect(run(`cat ${join(own, "chat-history-0123456789ab.md")}`)).toBeNull()
    expect(run(`grep -n "шапка" ${join(own, "chat-history-0123456789ab.md")} | head -20`)).toBeNull()
    expect(denyReason("Grep", { pattern: "шапка", path: own }, mine)).toBeNull()
  })
  it("without the allowance (another chat's agent) the same files stay closed", () => {
    expect(read(join(own, "chat-history-0123456789ab.md"), ctx)).toContain(GUARD_PREFIX)
    expect(run(`cat ${join(own, "pasted_1.txt")}`, ctx)).toContain(GUARD_PREFIX)
  })
  it("another chat's folder, the rest of its own session folder and the data directory stay closed", () => {
    expect(read(join(other, "chat-history-ba9876543210.md"))).toContain(GUARD_PREFIX)
    expect(read(join(base, "profile", "claude-sessions", "sub-own", "session.jsonl"))).toContain(GUARD_PREFIX)
    expect(read(join(own, "..", "..", "sub-other", "pasted", "chat-history-ba9876543210.md"))).toContain(GUARD_PREFIX)
    expect(run(`cat ${join(own, "pasted_1.txt")} ${join(other, "chat-history-ba9876543210.md")}`)).toContain(GUARD_PREFIX)
    expect(run(`cat ${join(own, "pasted_1.txt")} ${join(base, "profile", "data", "agents.db")}`)).toContain(GUARD_PREFIX)
    expect(run(`cd ${own}/../../sub-other/pasted && cat chat-history-ba9876543210.md`)).toContain(GUARD_PREFIX)
    expect(run(`ls ${join(base, "profile", "claude-sessions")}`)).toContain(GUARD_PREFIX)
  })
  it("a link inside the folder does not open what it points at", () => {
    expect(read(join(own, "db-link.md"))).toContain(GUARD_PREFIX)
    expect(read(join(own, "other-link.md"))).toContain(GUARD_PREFIX)
    expect(run(`cat ${join(own, "db-link.md")}`)).toContain(GUARD_PREFIX)
  })
  it("the Write tool still cannot put files there", () => {
    expect(denyReason("Write", { file_path: join(own, "x.md"), content: "x" }, mine)).toContain(GUARD_PREFIX)
  })
})

describe("guard: Bash", () => {
  it.each([
    "cat .env", "cat ./.env", "head -n1 .env.local", "less prod.env", "grep KEY .env", "cat < .env", "cp .env /tmp/x",
    "cd /tmp && cat " + "PROJ/.env", "cat .e*", "cat .env*", "cat *.env", "cat .en?", "base64 .env", "cat link.txt",
    "printenv", "printenv HOME", "env", "env | sort", "export -p", "export", "declare -x", "set", "set | grep KEY",
    "cat /proc/self/environ", "tr '\\0' '\\n' < /proc/1/environ", "echo $GORA_PAIR_INTERNAL_SECRET",
    "python3 -c 'import os; print(os.environ)'", "node -e 'console.log(process.env)'", "sudo printenv",
    "echo $OPENAI_API_KEY", "echo \"${OPENAI_API_KEY}\"", "printf %s $OPENAI_API_KEY",
    "cat PROFILE/data/secrets.key", "sqlite3 PROFILE/data/agents.db .dump", "ls PROFILE/claude-sessions", "cat PROFILE/data/agents.db",
    "FOO=1 cat .env", "true && cat .env", "cat .env | head",
    "bash -c 'cat .e*'", "sh -c \"printenv\"", "eval \"cat .env\"", "python3 -c \"print(open('.env').read())\"",
    "node -e \"console.log(require('fs').readFileSync('.env','utf8'))\"", "env -u FOO", "env FOO=bar", "git add -f .env",
    "awk 'BEGIN{for(k in ENVIRON)print k,ENVIRON[k]}'", "perl -e 'print %ENV'", "cat /proc/self/environ",
  ])("denies %s", (cmd) => {
    const command = cmd.replace("PROJ", join(base, "proj")).replace(/PROFILE/g, join(base, "profile"))
    expect(bash(command)).toContain(GUARD_PREFIX)
  })

  it.each([
    "ls -la", "git status", "cat readme.md", "cat .env.example", "npm run dev", "env FOO=bar node app.js", "node -e 'console.log(process.env.PORT)'",
    "python3 -c 'import os; print(os.environ.get(\"HOME\"))'", "docker run --env-file .env myimage", "docker run --env-file=.env myimage", "ls .env", "rm .env",
    "git check-ignore .env", "git commit -m 'document .env handling'", "python3 -c 'print(1)'", "env -u FOO node app.js", "bash -c 'ls -la'", "echo $HOME", "echo hello", "export FOO=1", "set -e", "cat PROFILE/data/assets/a.png", "test -f .env && echo yes", "git add .gitignore",
  ])("allows %s", (cmd) => {
    expect(bash(cmd.replace(/PROFILE/g, join(base, "profile")))).toBeNull()
  })
})

describe("guard: file tools", () => {
  it("denies /proc environ for the file tools", () => {
    expect(denyReason("Read", { file_path: "/proc/self/environ" }, ctx)).toContain(GUARD_PREFIX)
    expect(denyReason("Grep", { path: "/proc/1/environ", pattern: "KEY" }, ctx)).toContain(GUARD_PREFIX)
  })

  it("Read and friends", () => {
    expect(denyReason("Read", { file_path: join(base, "proj", ".env") }, ctx)).toContain(GUARD_PREFIX)
    expect(denyReason("Read", { file_path: ".env.local" }, ctx)).toContain(GUARD_PREFIX)
    expect(denyReason("Read", { file_path: join(base, "proj", "link.txt") }, ctx)).toContain(GUARD_PREFIX)
    expect(denyReason("Read", { file_path: join(base, "profile", "data", "secrets.key") }, ctx)).toContain(GUARD_PREFIX)
    expect(denyReason("Read", { file_path: join(base, "profile", "data", "agents.db") }, ctx)).toContain(GUARD_PREFIX)
    expect(denyReason("NotebookEdit", { notebook_path: join(base, "proj", ".env") }, ctx)).toContain(GUARD_PREFIX)
    expect(denyReason("Read", { file_path: join(base, "proj", ".env.example") }, ctx)).toBeNull()
    expect(denyReason("Read", { file_path: join(base, "proj", "readme.md") }, ctx)).toBeNull()
    expect(denyReason("Read", { file_path: join(base, "profile", "data", "assets", "a.png") }, ctx)).toBeNull()
  })
  it("Grep and Glob", () => {
    expect(denyReason("Grep", { pattern: "KEY", path: join(base, "proj", ".env") }, ctx)).toContain(GUARD_PREFIX)
    expect(denyReason("Grep", { pattern: "KEY", glob: "**/.env*" }, ctx)).toContain(GUARD_PREFIX)
    expect(denyReason("Grep", { pattern: "KEY", glob: "*.ts" }, ctx)).toBeNull()
    expect(denyReason("Grep", { pattern: "x", path: join(base, "profile", "data") }, ctx)).toContain(GUARD_PREFIX)
    expect(denyReason("Glob", { pattern: "*", path: join(base, "profile", "claude-sessions") }, ctx)).toContain(GUARD_PREFIX)
    expect(denyReason("Glob", { pattern: "**/.env*" }, ctx)).toBeNull()
  })
  it("Write may create .env files, Edit may not; the data dir is closed to both", () => {
    expect(denyReason("Write", { file_path: join(base, "proj", ".env") }, ctx)).toBeNull()
    expect(denyReason("Edit", { file_path: join(base, "proj", ".env") }, ctx)).toContain(GUARD_PREFIX)
    expect(denyReason("Write", { file_path: join(base, "profile", "data", "x.txt") }, ctx)).toContain(GUARD_PREFIX)
    expect(denyReason("Write", { file_path: join(base, "profile", "data", "secrets.key") }, ctx)).toContain(GUARD_PREFIX)
    expect(denyReason("Edit", { file_path: join(base, "proj", "readme.md") }, ctx)).toBeNull()
  })
  it("unknown tools and malformed input are allowed", () => {
    expect(denyReason("WebFetch", { url: "x" }, ctx)).toBeNull()
    expect(denyReason("Bash", null, ctx)).toBeNull()
    expect(denyReason("Read", {}, ctx)).toBeNull()
  })
})
