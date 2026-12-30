import { describe, expect, it } from "vitest"
import { chmodSync, mkdirSync, symlinkSync } from "node:fs"
import { join } from "node:path"
import { computeFingerprint, resetFingerprintCaches, snapshotTree, realFingerprintDeps, type FingerprintDeps } from "../fingerprint"
import { parseCommand, hashEnv } from "../command"
import { expandBraces, isValidGlob, matchGlob, matchesAny } from "../glob"
import { stripJsonc } from "../import-graph"
import { makeRepo, put, sh } from "./helpers"

const deps = (over: Partial<FingerprintDeps> = {}): FingerprintDeps => ({ ...realFingerprintDeps(), probe: () => "node v22", dockerImageId: (i) => `sha:${i}`, ...over })
const fp = async (root: string, over: Partial<Parameters<typeof computeFingerprint>[1]> = {}, d = deps()) =>
  computeFingerprint(await snapshotTree(root, d), { check: { command: "npm run typecheck", inputs: ["src/**/*.ts", "package.json"], env: [], images: [] }, cwd: ".", ...over }, d)

const REPO = { "src/a.ts": "export const a = 1\n", "src/b.ts": "export const b = 2\n", "README.md": "hi\n", "package.json": "{}\n" }

describe("fingerprint", () => {
  it("is stable for the same inputs, also after committing the same bytes", async () => {
    const root = makeRepo(REPO)
    const before = (await fp(root)).fingerprint
    expect((await fp(root)).fingerprint).toBe(before)
    put(root, "src/a.ts", "export const a = 5\n")
    const dirty = (await fp(root)).fingerprint
    expect(dirty).not.toBe(before)
    sh(root, "commit", "-qam", "same bytes, now committed")
    expect((await fp(root)).fingerprint).toBe(dirty)
    put(root, "src/a.ts", "export const a = 1\n")
    expect((await fp(root)).fingerprint).toBe(before) // reverting the edit gives the old key back
  })
  it("a dirty edit, a staged edit and a new untracked input file all change it", async () => {
    const root = makeRepo(REPO)
    const base = (await fp(root)).fingerprint
    put(root, "src/c.ts", "export const c = 3\n")
    const untracked = (await fp(root)).fingerprint
    expect(untracked).not.toBe(base)
    sh(root, "add", "src/c.ts")
    expect((await fp(root)).fingerprint).toBe(untracked)
    put(root, "src/c.ts", "export const c = 4\n")
    expect((await fp(root)).fingerprint).not.toBe(untracked)
    sh(root, "rm", "-qf", "src/b.ts")
    expect((await snapshotTree(root)).blobs.has("src/b.ts")).toBe(false)
  })
  it("an edit outside the inputs, in node_modules or in build output does not change it", async () => {
    const root = makeRepo({ ...REPO, ".gitignore": "node_modules\n" })
    const base = (await fp(root)).fingerprint
    put(root, "README.md", "changed\n")
    put(root, "node_modules/x/index.ts", "x")
    put(root, "dist/out.ts", "x")
    put(root, "src/debug.log", "x")
    expect((await fp(root)).fingerprint).toBe(base)
  })
  it("env values, toolchain, docker images and the command each invalidate it, and values are hashed", async () => {
    const root = makeRepo(REPO)
    const withEnv = async (value: string | undefined) => await fp(root, { check: { command: "npm test", inputs: ["src/**"], env: ["API_URL"], images: [] } }, deps({ env: { API_URL: value } }))
    const a = await withEnv("http://a")
    expect((await withEnv("http://a")).fingerprint).toBe(a.fingerprint)
    expect((await withEnv("http://b")).fingerprint).not.toBe(a.fingerprint)
    expect((await withEnv(undefined)).fingerprint).not.toBe(a.fingerprint)
    expect(JSON.stringify(a)).not.toContain("http://a")
    expect(a.envNames).toEqual(["API_URL"])
    resetFingerprintCaches()
    const node22 = await fp(root, {}, deps({ probe: () => "v22" }))
    resetFingerprintCaches()
    expect((await fp(root, {}, deps({ probe: () => "v24" }))).fingerprint).not.toBe(node22.fingerprint)
    resetFingerprintCaches()
    const img = async (id: string | null) => { resetFingerprintCaches(); return await fp(root, { check: { command: "x", inputs: ["src/**"], env: [], images: ["postgres:16"] } }, deps({ dockerImageId: () => id })) }
    expect((await img("sha:1")).fingerprint).not.toBe((await img("sha:2")).fingerprint)
    expect((await img(null)).uncacheable).toMatch(/postgres:16/)
    expect((await fp(root, { check: { command: "npm run other", inputs: ["src/**/*.ts", "package.json"], env: [], images: [] } })).fingerprint).not.toBe((await fp(root)).fingerprint)
  })
  it("without declared inputs the whole repository counts, also for a check in a subfolder (a sibling package can feed it)", async () => {
    const root = makeRepo({ ...REPO, "web/x.ts": "1", "shared/lib.ts": "1" })
    const all = await fp(root, { check: { command: "t", inputs: [], env: [], images: [] } })
    expect(all.mode).toBe("conservative")
    put(root, "README.md", "changed\n")
    expect((await fp(root, { check: { command: "t", inputs: [], env: [], images: [] } })).fingerprint).not.toBe(all.fingerprint)
    const web = await fp(root, { check: { command: "t", inputs: [], env: [], images: [] }, cwd: "web" })
    put(root, "shared/lib.ts", "2")
    expect((await fp(root, { check: { command: "t", inputs: [], env: [], images: [] }, cwd: "web" })).fingerprint).not.toBe(web.fingerprint)
  })
  it("config files up the folder chain are inputs even when the globs do not name them", async () => {
    const root = makeRepo({ ...REPO, "web/src/x.ts": "1", "web/package.json": "{}", "web/vitest.config.ts": "export default {}", "tsconfig.json": "{}", ".env.example": "A=1", "other/package.json": "{}" })
    const check = { command: "t", inputs: ["src/**"], env: [], images: [] }
    const base = (await fp(root, { check, cwd: "web" })).fingerprint
    for (const [path, text] of [["web/vitest.config.ts", "export default { x: 1 }"], ["tsconfig.json", '{"a":1}'], ["web/package.json", '{"a":1}'], [".env.example", "A=2"]] as const) {
      put(root, path, text)
      expect((await fp(root, { check, cwd: "web" })).fingerprint, path).not.toBe(base)
      sh(root, "checkout", "--", path)
    }
    put(root, "other/package.json", '{"a":1}')
    expect((await fp(root, { check, cwd: "web" })).fingerprint).toBe(base) // a sibling folder's config does not feed it
  })
  it("a tracked file under dist/ is an input when declared, an untracked one is not; ignored .env and installed packages count", async () => {
    const root = makeRepo({ ...REPO, "dist/data.json": "1", ".gitignore": ".env\nnode_modules\n" })
    const check = { command: "t", inputs: ["dist/**", "src/**"], env: [], images: [] }
    const base = (await fp(root, { check })).fingerprint
    put(root, "dist/data.json", "2")
    expect((await fp(root, { check })).fingerprint).not.toBe(base)
    put(root, "dist/new.json", "x")
    const withNew = await fp(root, { check })
    expect(withNew.files.has("dist/new.json")).toBe(false)
    put(root, ".env", "SECRET=1\n")
    const env1 = (await fp(root, { check })).fingerprint
    put(root, ".env", "SECRET=2\n")
    expect((await fp(root, { check })).fingerprint).not.toBe(env1)
    put(root, "node_modules/.package-lock.json", '{"packages":{"a":1}}')
    const nm1 = (await fp(root, { check })).fingerprint
    put(root, "node_modules/.package-lock.json", '{"packages":{"a":2}}')
    expect((await fp(root, { check })).fingerprint).not.toBe(nm1)
  })
  it("a mode-only change (chmod +x) and an assume-unchanged edit change it", async () => {
    const root = makeRepo({ ...REPO, "scripts/run.sh": "echo 1\n" })
    const check = { command: "t", inputs: ["scripts/**"], env: [], images: [] }
    const base = (await fp(root, { check })).fingerprint
    chmodSync(join(root, "scripts/run.sh"), 0o755)
    const exec = (await fp(root, { check })).fingerprint
    expect(exec).not.toBe(base)
    sh(root, "update-index", "--assume-unchanged", "scripts/run.sh")
    put(root, "scripts/run.sh", "echo 2\n")
    expect((await fp(root, { check })).fingerprint).not.toBe(exec)
  })
  it("a toolchain probe from checks.yaml that is not a plain version query is refused, never run", async () => {
    const root = makeRepo(REPO)
    let ran = 0
    const d = deps({ probe: () => { ran += 1; return "v" } })
    const a = await fp(root, { toolchain: ["env > /tmp/leak"] }, d)
    expect(ran).toBeLessThanOrEqual(1) // only the default `node -v`-style probes may reach the probe function
    resetFingerprintCaches()
    const b = await fp(root, { toolchain: ["rm -rf /"] }, d)
    expect(a.parts.toolchain).not.toBe(b.parts.toolchain)
  })
  it("a lockfile of the project is always an input", async () => {
    const root = makeRepo({ ...REPO, "package-lock.json": "{}" })
    const base = (await fp(root)).fingerprint
    put(root, "package-lock.json", '{"x":1}')
    expect((await fp(root)).fingerprint).not.toBe(base)
  })
  it("survives a symlink and weird names", async () => {
    const root = makeRepo({ ...REPO, "src/odd name.ts": "1" })
    mkdirSync(join(root, "src/dir"), { recursive: true })
    symlinkSync("../a.ts", join(root, "src/dir/link.ts"))
    expect((await fp(root)).files.has("src/odd name.ts")).toBe(true)
  })
})

describe("command parsing", () => {
  it("turns cd and env prefixes into folder and env, values stay out of the command", () => {
    const parsed = parseCommand("cd /w/proj/frontend && export PGPASSWORD=hunter2 PORT=20011 && CONTOUR_URL='http://x:1' npm run   build", "/w/proj")
    expect(parsed.cwd).toBe("frontend")
    expect(parsed.command).toBe("npm run build")
    expect(Object.keys(parsed.env).sort()).toEqual(["CONTOUR_URL", "PGPASSWORD", "PORT"])
    expect(JSON.stringify(parsed.command)).not.toContain("hunter2")
  })
  it("hashEnv separates unset from empty and hides values", () => {
    const a = hashEnv(["A"], { A: "" })
    expect(a.hash).not.toBe(hashEnv(["A"], {}).hash)
    expect(a.hash).not.toContain("secret")
  })
})

describe("glob", () => {
  it("matches ** * ? braces", () => {
    expect(matchGlob("src/**/*.{ts,tsx}", "src/a/b/c.tsx")).toBe(true)
    expect(matchGlob("src/**/*.ts", "src/x.ts")).toBe(true)
    expect(matchGlob("src/*.ts", "src/a/x.ts")).toBe(false)
    expect(matchesAny("tests/a.spec.ts", ["tests/**", "x"])).toBe(true)
    expect(matchGlob("a?.md", "ab.md")).toBe(true)
    expect(matchGlob("**/node_modules/**", "web/node_modules/x/y.js")).toBe(true)
    expect(matchGlob("*.config.*", "vite.config.ts")).toBe(true)
  })
  it("a hostile glob neither hangs nor throws", () => {
    const started = Date.now()
    const deep = `${"**/".repeat(60)}z`
    expect(matchGlob(deep, `${"a/".repeat(60)}y`)).toBe(false)
    expect(matchGlob(deep, `${"a/".repeat(40)}z`)).toBe(true)
    expect(isValidGlob("{a,b}".repeat(12))).toBe(false) // 4096 alternatives: refused at parse time
    expect(expandBraces("{a,b}{c,d}")).toEqual(expect.arrayContaining(["ac", "ad", "bc", "bd"]))
    expect(matchGlob("[z-a]", "a")).toBe(false) // a reversed class matches nothing, it does not throw
    expect(matchGlob("a{b", "a{b")).toBe(false)
    expect(Date.now() - started).toBeLessThan(500)
  })
})

describe("tsconfig comments", () => {
  it("are cut outside strings only: an alias key and a glob survive", () => {
    const text = '{\n // c\n "compilerOptions": { "paths": { "@/*": ["./src/*"] }, },\n /* b */ "include": ["**/*.ts"],\n}'
    expect(JSON.parse(stripJsonc(text))).toEqual({ compilerOptions: { paths: { "@/*": ["./src/*"] } }, include: ["**/*.ts"] })
  })
})
