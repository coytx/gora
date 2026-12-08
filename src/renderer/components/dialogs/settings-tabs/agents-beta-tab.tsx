import { SettingsSection } from "../../../features/settings/settings-layout"
import { useEffect, useState } from "react"
import { Button } from "../../ui/button"
import { useT } from "../../../lib/i18n"
import { UpdatesAdminSection } from "./updates-admin-section"
import { openBugReport } from "../../../features/bug-report/bug-report-state"
import { SetupAgainSection } from "../../../features/onboarding/onboarding-settings"

// Hook to detect narrow screen
function useIsNarrowScreen(): boolean {
  const [isNarrow, setIsNarrow] = useState(false)

  useEffect(() => {
    const checkWidth = () => {
      setIsNarrow(window.innerWidth <= 768)
    }

    checkWidth()
    window.addEventListener("resize", checkWidth)
    return () => window.removeEventListener("resize", checkWidth)
  }, [])

  return isNarrow
}

export function AgentsBetaTab({ embedded = false }: { embedded?: boolean } = {}) {
  const t = useT()
  const isNarrowScreen = useIsNarrowScreen()
  const [currentVersion, setCurrentVersion] = useState<string | null>(null)

  // Get current version on mount
  useEffect(() => {
    window.desktopApi?.getVersion().then(setCurrentVersion)
  }, [])

  return (
    <div className={embedded ? "settings-form space-y-6" : "settings-form mx-auto w-full max-w-[848px] p-6 space-y-6"}>
      {/* Header - hidden on narrow screens since it's in the navigation bar */}
      {!embedded && !isNarrowScreen && (
        <div className="flex flex-col space-y-2 text-center sm:text-left">
          <h3 className="text-caption font-semibold text-foreground">{t("settingsGeneral.betaTab.title")}</h3>
          <p className="text-meta text-muted-foreground">
            {t("settingsGeneral.betaTab.description")}
          </p>
        </div>
      )}

      {/* Version Section */}
      <SettingsSection title={t("settingsGeneral.betaTab.version")}>
        <div className="settings-form-section divide-y divide-border">
          <div className="settings-row">
            <span className="text-caption font-medium text-foreground">
              {currentVersion ? t("settingsGeneral.betaTab.installed", { version: currentVersion }) : t("settingsGeneral.betaTab.version")}
            </span>
          </div>
        </div>
      </SettingsSection>

      <SettingsSection title={t("uiMisc.bugReport.sectionTitle")}>
        <div className="settings-form-section divide-y divide-border">
          <div className="settings-row flex flex-col items-start justify-between gap-3 py-4 sm:flex-row sm:items-center">
            <span className="text-meta text-muted-foreground">{t("uiMisc.bugReport.sectionHint")}</span>
            <Button variant="outline" size="sm" className="shrink-0" onClick={() => openBugReport()}>{t("uiMisc.bugReport.action")}</Button>
          </div>
        </div>
      </SettingsSection>

      <UpdatesAdminSection />

      <SetupAgainSection />

      {/* Diagnostics: the performance log of this Mac's app (src/main/lib/perf) */}
      {typeof window !== "undefined" && window.goraPerf && (
        <SettingsSection title={t("settingsGeneral.diagnostics.title")}>
          <div className="settings-form-section divide-y divide-border">
            <div className="settings-row flex flex-col items-start justify-between gap-3 py-4 sm:flex-row sm:items-center">
              <div className="flex flex-col space-y-1">
                <span className="text-caption font-medium text-foreground">
                  {t("settingsGeneral.diagnostics.perfLog")}
                </span>
                <span className="text-meta text-muted-foreground">
                  {t("settingsGeneral.diagnostics.perfLogDescription")}
                </span>
              </div>
              <Button variant="outline" size="sm" className="shrink-0" onClick={() => window.goraPerf?.revealLog()}>
                {t("settingsGeneral.diagnostics.showInFinder")}
              </Button>
            </div>
          </div>
        </SettingsSection>
      )}
    </div>
  )
}
