import { describe, expect, it } from "vitest"
import { filterRepos, type GithubRepo } from "../../../shared/github-auth"

const repo = (nameWithOwner: string, description: string | null = null): GithubRepo => ({ nameWithOwner, isPrivate: true, updatedAt: null, description })

describe("«Из GitHub» search", () => {
  const repos = [repo("octo/gora", "AI workspace"), repo("acme/site", "Landing page"), repo("octo/dotfiles")]
  it("matches every word against the name and the description", () => {
    expect(filterRepos(repos, "octo").map((r) => r.nameWithOwner)).toEqual(["octo/gora", "octo/dotfiles"])
    expect(filterRepos(repos, "octo workspace").map((r) => r.nameWithOwner)).toEqual(["octo/gora"])
    expect(filterRepos(repos, "  ")).toHaveLength(3)
    expect(filterRepos(repos, "nope")).toEqual([])
  })
})
