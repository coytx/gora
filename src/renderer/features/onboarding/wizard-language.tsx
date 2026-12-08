import { useLayoutEffect } from "react"
import { useAtom } from "jotai"
import { localePreferenceAtom, useLocale, useT, type LocalePreference } from "../../lib/i18n"
import { appStore } from "../../lib/jotai-store"
import { Select, SelectContent, SelectItem, SelectTrigger } from "../../components/ui/select"
import { LOCALES, LOCALE_META, isLocale, type Locale } from "../../../shared/i18n"

const STORAGE_KEY = "gora:locale"

/** The languages the first screen offers: every released one, plus the one already active even if unreleased. */
export const wizardLocales = (active: Locale): Locale[] => LOCALES.filter((l) => LOCALE_META[l].released || l === active)

/**
 * The first screen of the wizard starts with the language. A person who never chose one gets the language of the
 * system (resolved by `localeFromTag`: the 12 supported ones, otherwise the default); picking another switches the
 * whole interface at once, and the choice is the same one Settings -> Appearance shows.
 */
export function WizardLanguage() {
  const t = useT()
  const locale = useLocale()
  const [, setPreference] = useAtom(localePreferenceAtom, { store: appStore })
  // A layout effect, so the switch from the stored default (ru) to the system language lands before the first paint.
  // setPreference writes the key, so the wizard shown again later finds a stored choice and leaves it alone.
  useLayoutEffect(() => {
    // Nothing stored yet = first launch: follow the system language until the person picks one.
    let stored: string | null = "unknown"
    try { stored = window.localStorage.getItem(STORAGE_KEY) } catch { /* storage blocked: keep the default */ }
    if (stored === null) setPreference("system")
  }, [setPreference])
  return (
    <div className="mb-5 flex justify-end" data-wizard-language>
      <div className="inline-flex items-center gap-2 text-[13px] text-muted-foreground">
        <svg aria-hidden="true" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="9" /><path d="M3 12h18" /><path d="M12 3c2.5 2.7 3.8 5.7 3.8 9S14.5 18.3 12 21c-2.5-2.7-3.8-5.7-3.8-9S9.5 5.7 12 3z" /></svg>
        <Select value={locale} onValueChange={(value) => { if (isLocale(value)) setPreference(value as LocalePreference) }}>
          <SelectTrigger aria-label={t("settingsGeneral.appearanceTab.language")} className="h-8 w-auto min-w-[8.5rem] px-2" data-wizard-language-trigger>
            <span className="text-[13px]">{LOCALE_META[locale].native}</span>
          </SelectTrigger>
          <SelectContent>
            {wizardLocales(locale).map((l) => <SelectItem key={l} value={l}>{LOCALE_META[l].native}</SelectItem>)}
          </SelectContent>
        </Select>
      </div>
    </div>
  )
}
