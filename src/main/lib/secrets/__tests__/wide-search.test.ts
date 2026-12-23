import { describe, expect, it } from "vitest"
import { denyReason, type GuardContext } from "../guard"
import { shellCommands, WIDE_PREFIX } from "../wide-search"

const files = "/srv/gora/files"
const cwd = `${files}/workspaces/shop`
const ctx: GuardContext = { cwd, protectedDirs: [], secretNames: [], home: "/home/gora", wideRoots: [`${files}/workspaces`, files, "/srv/gora/profile"] }
const bash = (command: string, c = ctx) => denyReason("Bash", { command }, c)

describe("no search over the whole storage", () => {
  it("refuses a walk that starts at or above the folder of all projects", () => {
    for (const command of [
      'grep -rl "needle" /srv/gora --include=*.js --include=*.mjs -s | grep -v /files/workspaces/ | head',
      'grep -rnE "a|b;c" /srv/gora/files',
      "grep --recursive -e x -- /srv",
      "grep -rn -m 5 needle /",
      "cd /srv/gora && grep -r needle .",
      "cd ../.. && rg needle",
      "rg -g '*.ts' needle ../",
      "rg --files /srv/gora/files/workspaces",
      "find /srv/gora -name '*.ts'",
      "find / -type f -name x 2>/dev/null",
      "find -L /srv/gora/files/workspaces -name package.json",
      "du -sh /srv/gora/files/workspaces/*",
      "ls -laR /srv/gora/files",
      "tree /srv/gora/files",
      "fd package.json /srv/gora",
      "sudo timeout 60 grep -r x /srv/gora",
      'bash -c "grep -r x /srv/gora"',
      "X=$(grep -rl x /srv/gora)",
    ]) expect(bash(command), command).toContain(WIDE_PREFIX)
  })

  it("leaves everything else alone", () => {
    for (const command of [
      "grep -rn needle src",
      "grep -rn / src",
      'grep -rnE "/srv/gora|/srv" .',
      "grep needle /srv/gora/files/list.txt",
      `grep -rn needle ${cwd}`,
      `grep -rn needle ${files}/workspaces/other/src`,
      "rg needle",
      "rg /srv/gora src",
      "find . -name '*.ts'",
      "find /srv/gora/files/workspaces -maxdepth 2 -name package.json",
      "find ../other -name x",
      "ls -la /srv/gora/files/workspaces",
      "tree -L 2 /srv/gora/files",
      "du -sh node_modules",
      "echo 'grep -r x /srv/gora'",
      "git log --oneline # grep -r x /srv/gora",
      "cat a.txt | grep -r x src 2>&1 | head",
    ]) expect(bash(command), command).toBeNull()
  })

  it("covers the Grep and Glob tools, and does nothing without a storage", () => {
    expect(denyReason("Grep", { pattern: "x", path: "/srv/gora" }, ctx)).toContain(WIDE_PREFIX)
    expect(denyReason("Grep", { pattern: "x" }, ctx)).toBeNull()
    expect(denyReason("Glob", { pattern: "/srv/gora/files/**/*.ts" }, ctx)).toContain(WIDE_PREFIX)
    expect(denyReason("Glob", { pattern: "**/*.ts", path: `${files}/workspaces` }, ctx)).toContain(WIDE_PREFIX)
    expect(denyReason("Glob", { pattern: "**/*.ts" }, ctx)).toBeNull()
    expect(denyReason("Glob", { pattern: "*", path: `${files}/workspaces` }, ctx)).toBeNull()
    expect(bash("grep -r x /", { ...ctx, wideRoots: [] })).toBeNull()
  })

  it("splits a line into commands with the quotes honoured", () => {
    expect(shellCommands(`a "b | c" 'd;e' f\\ g && h 2>&1 | i`)).toEqual([["a", "b | c", "d;e", "f g"], ["h", "2>&1"], ["i"]])
  })
})
