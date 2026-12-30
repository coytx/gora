import { describe, expect, it } from "vitest"
import { buildImportGraph, closure, dependents, jsSpecifiers, pySpecifiers } from "../import-graph"
import { snapshotTree } from "../fingerprint"
import { changedFiles, scopeTests, sourceOfTest, isTestFile } from "../select"
import { parseChecks } from "../schema"
import { parseYamlLite } from "../yaml-lite"
import { realFingerprintDeps } from "../fingerprint"
import { makeRepo, put, sh } from "./helpers"

const REPO = {
  "tsconfig.json": '{ /* c */ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["src/*"] } } }',
  "src/util.ts": "export const u = 1\n",
  "src/lib.ts": 'import { u } from "./util"\nexport const l = u\n',
  "src/app.ts": 'import { l } from "@/lib"\nexport const a = l\n',
  "src/other.ts": "export const o = 1\n",
  "src/unused.ts": "export const x = 1\n",
  "src/dyn.ts": "export const d = (n: string) => import(n)\n",
  "tests/app.spec.ts": 'import { a } from "../src/app"\n',
  "tests/other.spec.ts": 'import { o } from "../src/other"\n',
  "tests/dyn.spec.ts": 'import { d } from "../src/dyn"\n',
  "py/pkg/__init__.py": "",
  "py/pkg/core.py": "VALUE = 1\n",
  "py/pkg/api.py": "from .core import VALUE\n",
  "py/tests/test_api.py": "from pkg.api import VALUE\n",
}

describe("yaml and checks file", () => {
  it("reads the checks.yaml subset", () => {
    const { file, warnings } = parseChecks(`version: 1
toolchain: [node --version, npm --version]
checks:
  - id: typecheck
    command: npm run typecheck
    cwd: frontend
    inputs: ["frontend/**/*.{ts,tsx}", "frontend/package.json"]   # globs
    env: [NODE_ENV, CONTOUR_BACKEND_URL]
    images: [postgres:16]
    timeout: 600
    heavy: { mem: 4g }
    deps: auto
  - id: e2e-smoke
    command: |
      npx playwright test
        tests/smoke
    heavy: true
    needs: [typecheck]
    scope: tests
  - id: bad id!
    command: x
`)
    expect(file.checks.map((c) => c.id)).toEqual(["typecheck", "e2e-smoke"])
    expect(file.checks[0]).toMatchObject({ cwd: "frontend", timeout: 600, deps: "auto", env: ["NODE_ENV", "CONTOUR_BACKEND_URL"], heavy: { mem: "4g" }, images: ["postgres:16"] })
    expect(file.checks[1]!.command).toContain("tests/smoke")
    expect(file.checks[1]).toMatchObject({ heavy: true, needs: ["typecheck"], scope: "tests", retry: true })
    expect(file.toolchain).toEqual(["node --version", "npm --version"])
    expect(warnings.join()).toMatch(/check #3/)
  })
  it("ignores unknown fields and rejects tabs", () => {
    expect(parseChecks("future: 1\nchecks:\n  - id: a\n    command: x\n    surprise: yes\n").file.checks).toHaveLength(1)
    expect(() => parseYamlLite("a:\n\tb: 1")).toThrow(/tabs/)
  })
})

describe("import graph and affected selection", () => {
  it("reads static, aliased and python imports", async () => {
    const root = makeRepo(REPO)
    const snap = await snapshotTree(root)
    const g = await buildImportGraph(root, snap.blobs)
    expect(g.edges.get("src/app.ts")).toEqual(new Set(["src/lib.ts"]))
    expect(g.edges.get("tests/app.spec.ts")).toEqual(new Set(["src/app.ts"]))
    expect(closure(g, ["tests/app.spec.ts"])).toEqual(new Set(["tests/app.spec.ts", "src/app.ts", "src/lib.ts", "src/util.ts"]))
    expect(dependents(g, ["src/util.ts"]).has("tests/app.spec.ts")).toBe(true)
    expect(dependents(g, ["src/util.ts"]).has("tests/other.spec.ts")).toBe(false)
    expect(g.opaque.has("src/dyn.ts")).toBe(true)
    expect(g.edges.get("py/pkg/api.py")).toEqual(new Set(["py/pkg/core.py"]))
    expect(g.edges.get("py/tests/test_api.py")?.has("py/pkg/api.py")).toBe(false) // `pkg` lives under py/, not the root: unresolved is fine, never a false edge
    expect(jsSpecifiers("import a from 'x'; export * from './y'; const z = require('q'); import('w')").specs.sort()).toEqual(["./y", "q", "w", "x"])
    expect(pySpecifiers("import os, sys\nfrom a.b import c, d as e\n")).toEqual(expect.arrayContaining(["os", "sys", "a.b", "a.b.c", "a.b.d"]))
  })
  it("picks the test files a diff can affect", async () => {
    const root = makeRepo(REPO)
    const snap = await snapshotTree(root)
    const g = await buildImportGraph(root, snap.blobs)
    const check = { covers: ["tests/**/*.spec.ts"], inputs: ["src/**", "tests/**"] }
    expect(scopeTests(check, snap, g, ["src/util.ts"])).toMatchObject({ files: ["tests/app.spec.ts"] })
    expect(scopeTests(check, snap, g, ["src/other.ts"]).files).toEqual(["tests/other.spec.ts"])
    expect(scopeTests(check, snap, g, ["tests/other.spec.ts"]).files).toEqual(["tests/other.spec.ts"])
    expect(scopeTests(check, snap, g, ["src/dyn.ts"]).files).toEqual(["tests/dyn.spec.ts"]) // opaque: its folder's tests... the importing test is found by the graph
    expect(scopeTests(check, snap, g, ["README.md"])).toMatchObject({ none: true })
    expect(scopeTests(check, snap, g, ["src/unused.ts"]).none).toBe(true)
    expect(scopeTests(check, snap, g, ["src/gone.ts"]).files).toBeNull() // deleted source: whole suite
    expect(scopeTests(check, snap, g, ["src/util.ts", "tests/fixtures.json"]).files).toBeNull() // a non-source input change: everything
    expect(scopeTests(check, snap, g, null).files).toBeNull()
  })
  it("sees committed, dirty and untracked changes since a base", async () => {
    const root = makeRepo(REPO)
    const base = sh(root, "rev-parse", "HEAD").trim()
    put(root, "src/util.ts", "export const u = 2\n")
    sh(root, "commit", "-qam", "u")
    put(root, "src/other.ts", "export const o = 2\n")
    put(root, "src/fresh.ts", "1\n")
    const d = realFingerprintDeps()
    expect(await changedFiles(root, await snapshotTree(root), d, base)).toEqual(["src/fresh.ts", "src/other.ts", "src/util.ts"])
  })
  it("maps tests to sources", () => {
    expect(sourceOfTest("src/__tests__/foo.test.ts")).toContain("src/foo.ts")
    expect(sourceOfTest("pkg/test_foo.py")).toContain("pkg/foo.py")
    expect(isTestFile("a/b.spec.tsx")).toBe(true)
    expect(isTestFile("a/b.ts")).toBe(false)
  })
})

describe("import graph: what must not be skipped", () => {
  const check = { covers: ["tests/**/*.spec.ts"], inputs: ["src/**", "tests/**", "*.ts"] }
  const REAL = {
    // a normal Next/Vite tsconfig: the alias key and the include glob together used to break the comment stripper
    "tsconfig.json": '{\n  "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["src/*"] } },\n  "include": ["**/*.ts"],\n}\n',
    "src/lib/x.ts": "export const x = 1\n",
    "src/app.ts": 'import { x } from "@/lib/x"\nexport const a = x\n',
    "tests/app.spec.ts": 'import { a } from "../src/app"\n',
    "tests/two.spec.ts": 'import { y } from "../src/two"\n',
    "src/two.ts": "export const y = 1\n",
    "vitest.config.ts": "export default {}\n",
    "setup.ts": "export {}\n",
  }
  it("resolves aliases in a tsconfig that has both an alias key and an include glob", async () => {
    const root = makeRepo(REAL)
    const snap = await snapshotTree(root)
    const g = await buildImportGraph(root, snap.blobs)
    expect(g.edges.get("src/app.ts")).toEqual(new Set(["src/lib/x.ts"]))
    expect(g.unresolved.size).toBe(0)
    expect(scopeTests(check, snap, g, ["src/lib/x.ts"]).files).toEqual(["tests/app.spec.ts"])
  })
  it("an import it cannot place widens the answer instead of dropping the target", async () => {
    const root = makeRepo({ ...REAL, "src/app.ts": 'import { x } from "@/missing/lib/x"\nexport const a = 1\n' })
    const snap = await snapshotTree(root)
    const g = await buildImportGraph(root, snap.blobs)
    expect(g.unresolved.has("src/app.ts")).toBe(true)
    expect(closure(g, ["src/app.ts"]).has("src/lib/x.ts")).toBe(true) // widened to the whole source root
    expect(scopeTests(check, snap, g, ["src/lib/x.ts"]).files).toBeNull() // never "no test imports it"
  })
  it("a change to runner config or setup code that no test imports runs everything", async () => {
    const root = makeRepo(REAL)
    const snap = await snapshotTree(root)
    const g = await buildImportGraph(root, snap.blobs)
    for (const file of ["vitest.config.ts", "setup.ts"]) expect(scopeTests(check, snap, g, [file]).files, file).toBeNull()
  })
  it("sees jest.mock, require.resolve and new URL targets, and treats import.meta.glob as dynamic", () => {
    const text = "jest.mock('./a'); const p = require.resolve('./b'); const u = new URL('./c.json', import.meta.url); const m = import.meta.glob('./pages/*.ts')"
    const { specs, dynamic } = jsSpecifiers(text)
    expect(specs.sort()).toEqual(["./a", "./b", "./c.json"])
    expect(dynamic).toBe(true)
  })
})

