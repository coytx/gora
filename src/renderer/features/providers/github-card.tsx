/**
 * «GitHub»: sign in the official way (GitHub's device flow, like `gh auth login --web`). Gora shows a code, the owner
 * approves it on github.com/login/device from any device, and git and gh then just work for Gora and every agent on
 * the server. Filled card, rows, icons for the small actions (settings layout). Owner-only on the server.
 */
import { useState } from "react"
import { toast } from "sonner"
import { Check, Copy, ExternalLink, Loader2, X } from "../../icons/gora"
import { Button } from "../../components/ui/button"
import { IconAction } from "../../components/ui/icon-action"
import { GITHUB_APPLICATIONS_URL, GITHUB_DEVICE_URL, type GithubAuthErrorCode, type GithubAuthView } from "../../../shared/github-auth"
import { useT } from "../../lib/i18n"
import { trpc } from "../../lib/trpc"
import { SettingsCaption, SettingsGroup, SettingsRow, SettingsSection, SettingsStatus } from "../settings/settings-layout"

const ERROR_KEYS: Record<GithubAuthErrorCode, string> = {
  notInstalled: "githubAuth.error.notInstalled",
  noCode: "githubAuth.error.noCode",
  expired: "githubAuth.error.expired",
  denied: "githubAuth.error.denied",
  failed: "githubAuth.error.failed",
}

export function GithubCard() {
  const t = useT()
  const utils = trpc.useUtils()
  const query = trpc.githubAuth.status.useQuery(undefined, {
    refetchInterval: (state: { state: { data: GithubAuthView | undefined } }) => (state.state.data?.phase === "waiting" ? 2000 : false),
  })
  const store = (view: GithubAuthView) => utils.githubAuth.status.setData(undefined, view)
  const start = trpc.githubAuth.start.useMutation({ onSuccess: store, onError: () => toast.error(t("githubAuth.startFailed")) })
  const cancel = trpc.githubAuth.cancel.useMutation({ onSuccess: store })
  const logout = trpc.githubAuth.logout.useMutation({ onSuccess: store })
  const [copied, setCopied] = useState(false)
  const view = query.data as GithubAuthView | undefined

  const copy = async (code: string) => {
    try {
      await navigator.clipboard.writeText(code)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      // The clipboard can be unavailable; the code stays on screen.
    }
  }

  if (!view) {
    return (
      <SettingsSection title={t("githubAuth.title")} data-github-card>
        <SettingsStatus tone="busy" className="px-2 py-1">{t("settingsAgents.shared.loading")}</SettingsStatus>
      </SettingsSection>
    )
  }

  const busy = start.isPending || cancel.isPending || logout.isPending
  return (
    <SettingsSection title={t("githubAuth.title")} description={t("githubAuth.description")} data-github-card data-github-phase={view.phase}>
      <SettingsGroup aria-label={t("githubAuth.title")}>
        {view.phase === "signedOut" && (
          <SettingsRow>
            <Button size="sm" disabled={busy || !view.available} onClick={() => start.mutate()} data-github-sign-in>
              {start.isPending && <Loader2 aria-hidden="true" className="mr-2 h-4 w-4 animate-spin" />}
              {start.isPending ? t("githubAuth.starting") : t("githubAuth.signIn")}
            </Button>
          </SettingsRow>
        )}
        {view.phase === "waiting" && view.code && (
          <>
            <SettingsRow label={t("githubAuth.codeLabel")} description={t("githubAuth.waitingHint")}>
              <code className="rounded-sm bg-background px-3 py-1.5 font-mono text-lead tracking-widest shadow-[0_0_0_0.5px_rgba(0,0,0,0.15)] dark:shadow-[0_0_0_0.5px_rgba(255,255,255,0.15)]" data-github-code>{view.code}</code>
              <IconAction label={copied ? t("common.copied") : t("githubAuth.copyCode")} onClick={() => void copy(view.code!)}>{copied ? <Check /> : <Copy />}</IconAction>
            </SettingsRow>
            <SettingsRow>
              <Button size="sm" variant="secondary" asChild>
                <a href={view.url ?? GITHUB_DEVICE_URL} target="_blank" rel="noopener noreferrer" className="gap-2" data-github-open><ExternalLink className="h-4 w-4" />{t("githubAuth.openDevice")}</a>
              </Button>
              <SettingsStatus tone="busy">{t("githubAuth.waiting")}</SettingsStatus>
              <IconAction label={t("githubAuth.cancel")} danger disabled={cancel.isPending} onClick={() => cancel.mutate()}><X /></IconAction>
            </SettingsRow>
          </>
        )}
        {view.phase === "signedIn" && (
          <SettingsRow label={t("githubAuth.signedInAs", { login: view.login ?? "" })} description={view.scopes.length ? t("githubAuth.scopes", { scopes: view.scopes.join(", ") }) : undefined} data-github-login>
            <SettingsStatus tone="ok">{t("githubAuth.title")}</SettingsStatus>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => logout.mutate()} data-github-sign-out>{t("githubAuth.signOut")}</Button>
          </SettingsRow>
        )}
        {view.error && view.phase !== "waiting" && (
          <SettingsRow data-github-error={view.error}>
            <SettingsStatus tone="error" role="alert">{t(ERROR_KEYS[view.error])}</SettingsStatus>
          </SettingsRow>
        )}
      </SettingsGroup>
      {view.phase === "signedIn" && (
        <SettingsCaption>
          {t("githubAuth.signOutHint")}{" "}
          <a href={GITHUB_APPLICATIONS_URL} target="_blank" rel="noopener noreferrer" className="underline">{t("githubAuth.revoke")}</a>
        </SettingsCaption>
      )}
    </SettingsSection>
  )
}
