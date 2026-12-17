import type { GithubRepo } from "../../../shared/github-auth"

/** `gh repo list --json nameWithOwner,isPrivate,updatedAt,description` → clean entries (bad rows are dropped). */
export function parseRepoList(json: string): GithubRepo[] {
  let data: unknown
  try {
    data = JSON.parse(json)
  } catch {
    return []
  }
  if (!Array.isArray(data)) return []
  const out: GithubRepo[] = []
  for (const row of data) {
    if (!row || typeof row !== "object") continue
    const item = row as Record<string, unknown>
    const name = item.nameWithOwner
    if (typeof name !== "string" || !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(name)) continue
    out.push({
      nameWithOwner: name,
      isPrivate: item.isPrivate === true,
      updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : null,
      description: typeof item.description === "string" && item.description ? item.description.slice(0, 300) : null,
    })
  }
  return out
}
