/**
 * «GitHub» in Настройки → Интеграции: who is signed in, sign in, sign out. The login lives on the server, where git, `gh` and every agent use it.
 * The same sign-in opens where it is needed (`GithubSignIn` in the publish window and in «Из GitHub»). Owner-only on the server.
 */
import { Button } from "../../components/ui/button"
import { GITHUB_APPLICATIONS_URL } from "../../../shared/github-auth"
import { useT } from "../../lib/i18n"
import { SettingsCaption, SettingsGroup, SettingsRow, SettingsSection, SettingsStatus } from "../settings/settings-layout"
import { GithubSignIn } from "./github-sign-in"
import { GITHUB_ERROR_KEYS, useGithubSignIn } from "./use-github-sign-in"

export function GithubCard() {
  const t = useT()
  const signIn = useGithubSignIn()
  const { view } = signIn
  return (
    <SettingsSection id="github" title={t("githubAuth.title")} description={t("githubAuth.description")} data-github-card data-github-phase={view?.phase}>
      <SettingsGroup aria-label={t("githubAuth.title")}>
        {view?.phase === "signedIn" ? (
          <SettingsRow label={t("githubAuth.signedInAs", { login: view.login ?? "" })} data-github-login>
            <Button size="sm" variant="ghost" disabled={signIn.busy} onClick={signIn.signOut} data-github-sign-out>{t("githubAuth.signOut")}</Button>
          </SettingsRow>
        ) : (
          <SettingsRow><GithubSignIn signIn={signIn} /></SettingsRow>
        )}
        {view?.phase === "signedIn" && view.error && (
          <SettingsRow data-github-error={view.error}>
            <SettingsStatus tone="error" role="alert">{t(GITHUB_ERROR_KEYS[view.error])}</SettingsStatus>
          </SettingsRow>
        )}
      </SettingsGroup>
      {view?.phase === "signedIn" && (
        <SettingsCaption>
          {t("githubAuth.signOutHint")}{" "}
          <a href={GITHUB_APPLICATIONS_URL} target="_blank" rel="noopener noreferrer" className="underline">{t("githubAuth.revoke")}</a>.
        </SettingsCaption>
      )}
    </SettingsSection>
  )
}
