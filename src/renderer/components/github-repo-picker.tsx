/**
 * «Из GitHub» in «Новый проект»: the owner's repositories (and their organisations') with search; one click clones
 * the repository through the same `projects.createNew {git}` path as «Из Git». Needs the GitHub sign-in of Settings.
 */
import { useMemo, useState } from "react"
import { Loader2, Lock, RefreshCw } from "../icons/gora"
import { IconAction } from "./ui/icon-action"
import { Input } from "./ui/input"
import { filterRepos, type GithubAuthView, type GithubRepo } from "../../shared/github-auth"
import { useT, formatDate } from "../lib/i18n"
import { trpc } from "../lib/trpc"

export function GithubRepoPicker({ active, disabled, onClone }: { active: boolean; disabled: boolean; onClone: (repo: GithubRepo) => void }) {
  const t = useT()
  const [query, setQuery] = useState("")
  const status = trpc.githubAuth.status.useQuery(undefined, { enabled: active, retry: false })
  const signedIn = (status.data as GithubAuthView | undefined)?.phase === "signedIn"
  const repos = trpc.githubAuth.repos.useQuery(undefined, { enabled: active && signedIn, retry: false })
  const list = useMemo(() => filterRepos((repos.data as GithubRepo[] | undefined) ?? [], query), [repos.data, query])

  if (status.isLoading) return <p role="status" className="flex items-center gap-2 text-meta text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />{t("githubAuth.repos.loading")}</p>
  if (!signedIn) return <p role="status" className="text-body text-muted-foreground" data-github-need-login>{t("githubAuth.repos.needLogin")}</p>
  return (
    <div className="space-y-2" data-github-repos>
      <div className="flex items-center gap-2">
        <Input value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t("githubAuth.repos.search")} aria-label={t("githubAuth.repos.search")} spellCheck={false} autoFocus disabled={disabled} />
        <IconAction label={t("githubAuth.repos.refresh")} disabled={disabled || repos.isFetching} onClick={() => void repos.refetch()}><RefreshCw className={repos.isFetching ? "animate-spin" : undefined} /></IconAction>
      </div>
      {repos.isLoading && <p role="status" className="flex items-center gap-2 text-meta text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />{t("githubAuth.repos.loading")}</p>}
      {repos.error && <p role="alert" className="text-meta text-negative">{t("githubAuth.repos.loadFailed")}</p>}
      {repos.data && list.length === 0 && <p className="text-meta text-muted-foreground">{t((repos.data as GithubRepo[]).length ? "githubAuth.repos.noMatch" : "githubAuth.repos.empty")}</p>}
      {list.length > 0 && (
        <ul className="max-h-72 space-y-0.5 overflow-auto" aria-label={t("githubAuth.repos.tab")}>
          {list.map((repo) => (
            <li key={repo.nameWithOwner}>
              <button type="button" disabled={disabled} onClick={() => onClone(repo)} aria-label={t("githubAuth.repos.cloneOne", { name: repo.nameWithOwner })}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-muted/60 disabled:opacity-50" data-github-repo={repo.nameWithOwner}>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-body">{repo.nameWithOwner}</span>
                  {repo.description && <span className="block truncate text-meta text-muted-foreground">{repo.description}</span>}
                </span>
                {repo.isPrivate && <Lock className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-label={t("githubAuth.repos.private")} />}
                {repo.updatedAt && <span className="shrink-0 text-meta text-muted-foreground">{formatDate(Date.parse(repo.updatedAt), { day: "numeric", month: "short" })}</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
