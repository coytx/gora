/**
 * Signing in to GitHub, in place: a button, then the code with one action that copies it and opens GitHub. Works from any device (GitHub's
 * device flow, `gh auth login --web` on the server). Shows nothing once signed in: the place that asked for the sign-in goes on by itself.
 */
import { useState } from "react"
import { Check, Copy, ExternalLink, Loader2, X } from "../../icons/gora"
import { Button } from "../../components/ui/button"
import { IconAction } from "../../components/ui/icon-action"
import { GITHUB_DEVICE_URL } from "../../../shared/github-auth"
import { useT } from "../../lib/i18n"
import { GITHUB_ERROR_KEYS, type GithubSignInState } from "./use-github-sign-in"

export function GithubSignIn({ signIn, reason, disabled = false }: { signIn: GithubSignInState; reason?: string; disabled?: boolean }) {
  const t = useT()
  const { view } = signIn
  const [copied, setCopied] = useState(false)
  if (!view && signIn.unavailable) return <p role="status" className="text-meta text-muted-foreground">{t("githubAuth.ownerOnly")}</p>
  if (!view) return <p role="status" className="flex items-center gap-2 text-meta text-muted-foreground"><Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />{t("settingsAgents.shared.loading")}</p>
  if (view.phase === "signedIn") return null

  const copy = async (code: string) => {
    try {
      await navigator.clipboard.writeText(code)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      // The clipboard can be unavailable; the code stays on screen.
    }
  }

  if (view.phase === "waiting" && view.code) {
    const code = view.code
    return (
      <div className="flex flex-col gap-3" data-github-waiting>
        <div className="flex items-center gap-2">
          <code aria-label={t("githubAuth.codeLabel")} className="select-text rounded-[10px] bg-foreground/[.07] px-3 py-1.5 font-mono text-lead tracking-widest text-foreground" data-github-code>{code}</code>
          <IconAction label={copied ? t("common.copied") : t("githubAuth.copyCode")} onClick={() => void copy(code)}>{copied ? <Check /> : <Copy />}</IconAction>
        </div>
        <p className="text-meta text-muted-foreground">{t("githubAuth.waitingHint")}</p>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" asChild>
            <a href={view.url ?? GITHUB_DEVICE_URL} target="_blank" rel="noopener noreferrer" className="gap-2" onClick={() => void copy(code)} data-github-open><ExternalLink aria-hidden="true" className="h-4 w-4" />{t("githubAuth.openDevice")}</a>
          </Button>
          <IconAction label={t("githubAuth.cancel")} disabled={signIn.busy} onClick={signIn.cancel}><X /></IconAction>
          <p role="status" className="flex items-center gap-2 text-meta text-muted-foreground"><Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />{t("githubAuth.waiting")}</p>
        </div>
      </div>
    )
  }
  return (
    <div className="flex flex-col items-start gap-3" data-github-need-login>
      {reason && <p className="text-body text-ink-secondary">{reason}</p>}
      {view.error && <p role="alert" className="text-meta text-negative" data-github-error={view.error}>{t(GITHUB_ERROR_KEYS[view.error])}</p>}
      <Button size="sm" disabled={disabled || signIn.busy || !view.available} onClick={signIn.start} data-github-sign-in>
        {signIn.starting && <Loader2 aria-hidden="true" className="mr-2 h-4 w-4 animate-spin" />}
        {signIn.starting ? t("githubAuth.starting") : t("githubAuth.signIn")}
      </Button>
    </div>
  )
}
