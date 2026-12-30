import { useAtom } from "jotai"
import { useRef } from "react"
import { devToolsUnlockedAtom } from "../../lib/atoms"
import { useT } from "../../lib/i18n"
import { SETTINGS_GROUPS, SETTINGS_SECTIONS, type SettingsSection } from "./settings-model"
import { settingsRouteAtom } from "./settings-state"
import "./settings.css"

/** One level: group captions (not clickable) over the pages. */
export function SettingsGroupNavigation({ onNavigate }: { onNavigate?: () => void }) {
  const t = useT()
  const [route, setRoute] = useAtom(settingsRouteAtom)
  const [unlocked, setUnlocked] = useAtom(devToolsUnlockedAtom)
  const showDebug = import.meta.env.DEV || unlocked
  const unlockClicks = useRef({ count: 0, time: 0 })
  const navigate = (page: SettingsSection) => {
    if (page.id === "about:version" && !unlocked) {
      const now = Date.now()
      const count = now - unlockClicks.current.time < 2000 ? unlockClicks.current.count + 1 : 1
      unlockClicks.current = { count, time: now }
      if (count >= 5) { setUnlocked(true); window.desktopApi?.unlockDevTools(); unlockClicks.current.count = 0 }
    }
    if (route.group !== page.group || route.section !== page.section || route.anchor) setRoute({ group: page.group, section: page.section })
    onNavigate?.()
  }
  return <nav className="settings-group-navigation" aria-label={t("settings.sidebar.navLabel")}>
    {SETTINGS_GROUPS.map(group => {
      const pages = SETTINGS_SECTIONS.filter(page => page.caption === group.id && (!page.debug || showDebug))
      return <div key={group.id} className="settings-nav-group" role="group" aria-label={group.label}>
        <div className="settings-nav-caption" aria-hidden="true">{group.label}</div>
        {pages.map(page => <button key={page.id} type="button" aria-current={route.group === page.group && route.section === page.section ? "page" : undefined} onClick={() => navigate(page)}>{page.label}</button>)}
      </div>
    })}
  </nav>
}

export function SettingsSidebar() {
  const t = useT()
  return <aside className="settings-sidebar" data-sidebar-content>
    <h1>{t("common.settings")}</h1>
    <SettingsGroupNavigation />
  </aside>
}
