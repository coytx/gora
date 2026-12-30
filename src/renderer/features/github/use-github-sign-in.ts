/** The GitHub sign-in shared by every place that shows it: the card in «Интеграции», the publish window, «Из GitHub». One status for all of them. */
import { toast } from "sonner"
import type { GithubAuthErrorCode, GithubAuthView } from "../../../shared/github-auth"
import { useT } from "../../lib/i18n"
import { trpc } from "../../lib/trpc"

export const GITHUB_ERROR_KEYS: Record<GithubAuthErrorCode, string> = {
  notInstalled: "githubAuth.error.notInstalled",
  noCode: "githubAuth.error.noCode",
  expired: "githubAuth.error.expired",
  denied: "githubAuth.error.denied",
  failed: "githubAuth.error.failed",
  revoked: "githubAuth.error.revoked",
  offline: "githubAuth.error.offline",
}

/** How often to look again: while the owner types the code (their browser is in front, so in the background too), and while the server asks GitHub. */
export function githubStatusInterval(view: GithubAuthView | undefined): number | false {
  if (view?.phase === "waiting") return 2000
  return view?.checking ? 1500 : false
}

export function useGithubSignIn(enabled = true) {
  const t = useT()
  const utils = trpc.useUtils()
  const query = trpc.githubAuth.status.useQuery(undefined, {
    enabled, retry: false,
    refetchInterval: (state: { state: { data: GithubAuthView | undefined } }) => githubStatusInterval(state.state.data),
    refetchIntervalInBackground: true,
  })
  const store = (view: GithubAuthView) => {
    utils.githubAuth.status.setData(undefined, view)
    if (view.phase !== "waiting") { void utils.githubAuth.owners.invalidate(); void utils.githubAuth.repos.invalidate() }
  }
  const start = trpc.githubAuth.start.useMutation({ onSuccess: store, onError: () => toast.error(t("githubAuth.startFailed")) })
  const cancel = trpc.githubAuth.cancel.useMutation({ onSuccess: store })
  const logout = trpc.githubAuth.logout.useMutation({ onSuccess: store })
  return {
    view: query.data as GithubAuthView | undefined,
    /** The server refused to say (not the owner) or did not answer. */
    unavailable: query.isError,
    starting: start.isPending,
    busy: start.isPending || cancel.isPending || logout.isPending,
    start: () => start.mutate(),
    cancel: () => cancel.mutate(),
    signOut: () => logout.mutate(),
  }
}

export type GithubSignInState = ReturnType<typeof useGithubSignIn>
