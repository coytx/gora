import { describe, expect, it } from "vitest"
import { BUG_TEMPLATE, DEFAULT_ISSUES_URL, MAX_URL_LENGTH, PLATFORM_OPTIONS, areaOf, buildIssue, isReportReady, osLabel, platformOf, scrubReportText, type BugEnvironment } from "../bug-report"

const env: BugEnvironment = { appVersion: "0.0.115", os: "macOS", arch: "arm64", serverVersion: "0.0.115", surface: "desktop", language: "ru", platform: "desktop-mac-arm" }
const input = { title: "Chat freezes", whatHappened: "It hangs on send", steps: "1. open\n2. send", env }

describe("scrubReportText", () => {
  it("removes user names from home paths", () => {
    expect(scrubReportText("at /Users/rog/code/a.ts:3 and /home/alice/x and C:\\Users\\Bob\\y")).toBe("at /Users/~/code/a.ts:3 and /home/~/x and C:\\Users\\~\\y")
  })
  it("removes IPv4, IPv6, e-mails and key-shaped strings", () => {
    const out = scrubReportText("connect 157.173.27.115:443 fe80:0:0:0:1:2:3:4 me@example.com sk-ant-" + "a".repeat(30) + " ghp_" + "b".repeat(36))
    expect(out).not.toMatch(/157\.173|fe80|example\.com|sk-ant-a|ghp_b/)
    expect(out).toContain("[ip]:443")
    expect(out).toContain("[email]")
  })
  it("removes bearer tokens and token= parameters", () => {
    const out = scrubReportText("Authorization: Bearer abcdef123456789 GET /x?token=abcd1234efgh&a=1")
    expect(out).not.toContain("abcdef123456789")
    expect(out).not.toContain("abcd1234efgh")
    expect(out).toContain("a=1")
  })
})

describe("platform", () => {
  it("maps system and arch to the dropdown", () => {
    expect(platformOf("macOS", "arm64", "desktop")).toBe("desktop-mac-arm")
    expect(platformOf("macOS", "x64", "desktop")).toBe("desktop-mac-intel")
    expect(platformOf("Windows", "x64", "desktop")).toBe("windows")
    expect(platformOf("Linux", "x64", "desktop")).toBe("linux")
    expect(platformOf("macOS", "unknown", "web")).toBe("web")
    expect(platformOf("Android", "unknown", "phone", true)).toBe("android")
    expect(areaOf("web")).toBe("web")
    expect(areaOf("windows")).toBe("desktop")
  })
  it("names the OS from a Node id or a user agent", () => {
    expect(osLabel("darwin")).toBe("macOS")
    expect(osLabel("win32")).toBe("Windows")
    expect(osLabel("", "Mozilla/5.0 (Linux; Android 14)")).toBe("Android")
    expect(osLabel("", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)")).toBe("macOS")
  })
})

describe("buildIssue", () => {
  it("opens the bug_report form of the repository with the fields prefilled", () => {
    const { url, fields, truncated } = buildIssue(input)
    const parsed = new URL(url)
    expect(url.startsWith(DEFAULT_ISSUES_URL + "?")).toBe(true)
    expect(parsed.searchParams.get("template")).toBe(BUG_TEMPLATE)
    expect(parsed.searchParams.get("title")).toBe("Chat freezes")
    expect(parsed.searchParams.get("platform")).toBe(PLATFORM_OPTIONS["desktop-mac-arm"])
    expect(parsed.searchParams.get("version")).toBe("0.0.115")
    expect(parsed.searchParams.get("steps")).toBe("1. open\n2. send")
    expect(parsed.searchParams.get("environment")).toContain("OS: macOS (arm64)")
    expect(parsed.searchParams.get("logs")).toBeNull()
    expect(fields.logs).toBe("")
    expect(truncated).toBe(false)
    expect(url).not.toContain("+")
  })
  it("uses a configured issues URL", () => {
    expect(buildIssue(input, "https://example.org/o/r/issues/new").url.startsWith("https://example.org/o/r/issues/new?")).toBe(true)
  })
  it("attaches the scrubbed error text only when given", () => {
    const { url, fields } = buildIssue({ ...input, errorText: "Error: x\n at /Users/rog/a.ts:1" })
    expect(fields.logs).toBe("Error: x\n at /Users/~/a.ts:1")
    expect(new URL(url).searchParams.get("logs")).toBe(fields.logs)
  })
  it("keeps the URL within the limit, cutting the error text first, and says so", () => {
    const { url, fields, truncated } = buildIssue({ ...input, errorText: "Ошибка стека ".repeat(5000), steps: "шаг ".repeat(3000) })
    expect(url.length).toBeLessThanOrEqual(MAX_URL_LENGTH)
    expect(truncated).toBe(true)
    expect(fields.logs.length).toBeLessThan(fields.steps.length + 6000)
    expect(new URL(url).searchParams.get("title")).toBe("Chat freezes")
    expect(new URL(url).searchParams.get("environment")).toContain("Gora: 0.0.115")
  })
  it("replaces key-shaped strings in typed text", () => {
    const { fields } = buildIssue({ ...input, whatHappened: "my key sk-ant-" + "z".repeat(30) })
    expect(fields.actual).toBe("my key [Anthropic key]")
  })
  it("needs a title and a description", () => {
    expect(isReportReady({ title: "ab", whatHappened: "something" })).toBe(false)
    expect(isReportReady({ title: "abc", whatHappened: "something" })).toBe(true)
  })
})
