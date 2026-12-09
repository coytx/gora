import { describe, expect, it } from "vitest"
import { isAdhocReport, macAppFromExecPath, parseCodesignField, parseDesignatedRequirement, runningSigningKind, verifyMacBundle, type Exec } from "../mac-verify"

const dv = (id: string, team: string, adhoc = false) => `Executable=/x\nIdentifier=${id}\nFormat=app bundle\n${adhoc ? "Signature=adhoc\n" : "Authority=Gora Local Signing\n"}TeamIdentifier=${team}\n`
const dr = (req: string) => `# designated => ${req}\ndesignated => ${req}\n`

function fakeExec(apps: Record<string, { id: string; team: string; req: string; verifyFails?: boolean; adhoc?: boolean }>): Exec {
  return async (_file, args) => {
    const app = args[args.length - 1]!
    const a = apps[app]
    if (!a) throw new Error("no such app")
    if (args.includes("--verify")) { if (a.verifyFails) throw new Error("a sealed resource is missing or invalid\nextra"); return { stdout: "", stderr: "" } }
    if (args.includes("-r-")) return { stdout: "", stderr: dr(a.req) }
    return { stdout: "", stderr: dv(a.id, a.team, a.adhoc) }
  }
}

const REQ = 'identifier "home.gora.app" and certificate root = H"59d6"'

describe("macOS bundle checks", () => {
  it("parses codesign output", () => {
    expect(parseDesignatedRequirement(dr(REQ))).toBe(REQ)
    expect(parseCodesignField(dv("home.gora.app", "not set"), "TeamIdentifier")).toBe("")
    expect(parseCodesignField(dv("home.gora.app", "ABCDE12345"), "TeamIdentifier")).toBe("ABCDE12345")
    expect(macAppFromExecPath("/Applications/Gora.app/Contents/MacOS/Gora")).toBe("/Applications/Gora.app")
    expect(macAppFromExecPath("/usr/local/bin/node")).toBeNull()
  })
  it("accepts a bundle with the same identity", async () => {
    const exec = fakeExec({ "/run.app": { id: "home.gora.app", team: "not set", req: REQ }, "/new.app": { id: "home.gora.app", team: "not set", req: REQ } })
    expect(await verifyMacBundle(exec, "/run.app", "/new.app")).toEqual({ ok: true })
  })
  it("refuses a broken seal, another identifier, another team, another requirement", async () => {
    const run = { id: "home.gora.app", team: "not set", req: REQ }
    expect(await verifyMacBundle(fakeExec({ "/run.app": run, "/new.app": { ...run, verifyFails: true } }), "/run.app", "/new.app")).toMatchObject({ ok: false, reason: expect.stringContaining("verify failed") })
    expect(await verifyMacBundle(fakeExec({ "/run.app": run, "/new.app": { ...run, id: "evil.app" } }), "/run.app", "/new.app")).toMatchObject({ ok: false, reason: expect.stringContaining("identifier") })
    expect(await verifyMacBundle(fakeExec({ "/run.app": run, "/new.app": { ...run, team: "ABCDE12345" } }), "/run.app", "/new.app")).toMatchObject({ ok: false, reason: expect.stringContaining("Team ID") })
    expect(await verifyMacBundle(fakeExec({ "/run.app": run, "/new.app": { ...run, req: 'identifier "home.gora.app" and certificate root = H"other"' } }), "/run.app", "/new.app")).toMatchObject({ ok: false, reason: expect.stringContaining("designated requirement") })
  })
  describe("ad-hoc signed running app (public GitHub builds)", () => {
    const adhoc = (n: number, over: object = {}) => ({ id: "home.gora.app", team: "not set", req: `cdhash H"${String(n).repeat(40)}"`, adhoc: true, ...over })
    it("accepts an ad-hoc bundle with the same identifier although the cdhash differs", async () => {
      expect(await verifyMacBundle(fakeExec({ "/run.app": adhoc(1), "/new.app": adhoc(2) }), "/run.app", "/new.app")).toEqual({ ok: true })
    })
    it("refuses another identifier, a Team ID, a bundle that is not ad-hoc and a broken seal", async () => {
      expect(await verifyMacBundle(fakeExec({ "/run.app": adhoc(1), "/new.app": adhoc(2, { id: "evil.app" }) }), "/run.app", "/new.app")).toMatchObject({ ok: false, reason: expect.stringContaining("identifier") })
      expect(await verifyMacBundle(fakeExec({ "/run.app": adhoc(1), "/new.app": adhoc(2, { team: "ABCDE12345" }) }), "/run.app", "/new.app")).toMatchObject({ ok: false, reason: expect.stringContaining("Team ID") })
      expect(await verifyMacBundle(fakeExec({ "/run.app": adhoc(1), "/new.app": { id: "home.gora.app", team: "not set", req: REQ } }), "/run.app", "/new.app")).toMatchObject({ ok: false, reason: expect.stringContaining("not") })
      expect(await verifyMacBundle(fakeExec({ "/run.app": adhoc(1), "/new.app": adhoc(2, { verifyFails: true }) }), "/run.app", "/new.app")).toMatchObject({ ok: false, reason: expect.stringContaining("verify failed") })
    })
  })
  describe("running app with a signing identity never moves to an ad-hoc build (identity-signed guard)", () => {
    const signed = { id: "home.gora.app", team: "not set", req: REQ }
    it("refuses an ad-hoc candidate for a Developer-ID or local-identity app", async () => {
      const cand = { id: "home.gora.app", team: "not set", req: 'cdhash H"abc"', adhoc: true }
      expect(await verifyMacBundle(fakeExec({ "/run.app": signed, "/new.app": cand }), "/run.app", "/new.app")).toMatchObject({ ok: false, reason: expect.stringContaining("ad-hoc") })
      expect(await verifyMacBundle(fakeExec({ "/run.app": { ...signed, team: "ABCDE12345" }, "/new.app": cand }), "/run.app", "/new.app")).toMatchObject({ ok: false })
    })
    it("keeps the full check: same requirement passes, another one fails", async () => {
      expect(await verifyMacBundle(fakeExec({ "/run.app": signed, "/new.app": signed }), "/run.app", "/new.app")).toEqual({ ok: true })
      expect(await verifyMacBundle(fakeExec({ "/run.app": signed, "/new.app": { ...signed, req: 'identifier "home.gora.app" and certificate leaf = H"other"' } }), "/run.app", "/new.app")).toMatchObject({ ok: false, reason: expect.stringContaining("designated requirement") })
    })
  })
  it("tells ad-hoc from signed apps", async () => {
    expect(isAdhocReport("Identifier=x\nSignature=adhoc\n")).toBe(true)
    expect(isAdhocReport("Identifier=x\nSignature size=9000\n")).toBe(false)
    const exec = fakeExec({ "/a.app": { id: "home.gora.app", team: "not set", req: 'cdhash H"1"', adhoc: true }, "/b.app": { id: "home.gora.app", team: "not set", req: REQ } })
    expect(await runningSigningKind(exec, "/a.app")).toBe("adhoc")
    expect(await runningSigningKind(exec, "/b.app")).toBe("identity")
    expect(await runningSigningKind(exec, "/missing.app")).toBeNull()
  })
  it("a refusal about the bundle is definitive; a codesign that could not run is not", async () => {
    const run = { id: "home.gora.app", team: "not set", req: REQ }
    expect(await verifyMacBundle(fakeExec({ "/run.app": run, "/new.app": { ...run, id: "evil.app" } }), "/run.app", "/new.app")).toMatchObject({ ok: false, definitive: true })
    const broken: Exec = async () => { throw Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }) }
    expect(await verifyMacBundle(broken, "/run.app", "/new.app")).toMatchObject({ ok: false, definitive: false })
  })
})
