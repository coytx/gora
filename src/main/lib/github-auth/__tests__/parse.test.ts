import { describe, expect, it } from "vitest"
import {
  classifyLoginFailure,
  parseDeviceOutput,
  parseScopesHeader,
  redactTokens,
  repoCloneUrl,
  splitHttpResponse,
} from "../../../../shared/github-auth"
import { parseRepoList } from "../repos"

describe("parseDeviceOutput", () => {
  const OUTPUT =
    "\n! Failed to copy one-time code to clipboard\n  No clipboard utilities available.\n" +
    "! First copy your one-time code: F671-F302\nOpen this URL to continue in your web browser: https://github.com/login/device\n"

  it("reads the code and the URL from what gh prints without a terminal", () => {
    expect(parseDeviceOutput(OUTPUT)).toEqual({ code: "F671-F302", url: "https://github.com/login/device" })
  })

  it("strips colour codes and tolerates a lower-case code", () => {
    expect(parseDeviceOutput("\u001b[33m!\u001b[0m First copy your one-time code: \u001b[1mab12-cd34\u001b[0m\n")).toEqual({
      code: "AB12-CD34",
      url: "https://github.com/login/device",
    })
  })

  it("is null until the code line has arrived (partial chunks)", () => {
    expect(parseDeviceOutput("! First copy your one-time")).toBeNull()
    expect(parseDeviceOutput("! First copy your one-time code: F671-F")).toBeNull()
    expect(parseDeviceOutput("")).toBeNull()
  })
})

describe("helpers", () => {
  it("never lets a token through", () => {
    const token = "gho_" + "a".repeat(36)
    expect(redactTokens(`oops ${token} and github_pat_${"B".repeat(30)}`)).toBe("oops [token] and [token]")
  })

  it("names why a login ended", () => {
    expect(classifyLoginFailure("authentication timed out")).toBe("expired")
    expect(classifyLoginFailure("the device code has expired")).toBe("expired")
    expect(classifyLoginFailure("access_denied")).toBe("denied")
    expect(classifyLoginFailure("something else")).toBe("failed")
  })

  it("reads scopes and status from `gh api -i`", () => {
    const out = "HTTP/2.0 200 OK\r\nX-Oauth-Scopes: repo, read:org, workflow\r\nContent-Type: application/json\r\n\r\n{\"login\":\"octo\"}"
    const split = splitHttpResponse(out)
    expect(split.status).toBe(200)
    expect(parseScopesHeader(split.headers)).toEqual(["repo", "read:org", "workflow"])
    expect(JSON.parse(split.body)).toEqual({ login: "octo" })
    expect(parseScopesHeader("HTTP/2.0 200 OK\n")).toEqual([])
  })

  it("builds the clone address and cleans the repo list", () => {
    expect(repoCloneUrl("octo/hello-world")).toBe("https://github.com/octo/hello-world.git")
    const list = parseRepoList(JSON.stringify([
      { nameWithOwner: "octo/a", isPrivate: true, updatedAt: "2026-12-01T00:00:00Z", description: "A" },
      { nameWithOwner: "bad name", isPrivate: false },
      { nameWithOwner: "octo/b", isPrivate: false, updatedAt: 5, description: "" },
      null,
    ]))
    expect(list).toEqual([
      { nameWithOwner: "octo/a", isPrivate: true, updatedAt: "2026-12-01T00:00:00Z", description: "A" },
      { nameWithOwner: "octo/b", isPrivate: false, updatedAt: null, description: null },
    ])
    expect(parseRepoList("not json")).toEqual([])
  })
})
