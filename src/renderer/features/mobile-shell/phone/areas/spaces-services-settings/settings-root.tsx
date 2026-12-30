import { useMemo, useState, type ComponentType } from "react"
import { useAtomValue } from "jotai"
import {
  AppearanceIcon, Bug, ChevronLeft, ChevronRight, Code, Cpu, DevicePhone, HardDrive, Info, Key, LayoutGrid, Laptop, Link2, Microphone, Plug, PreferencesIcon,
  ProjectsIcon, Search, Server, Settings2, Smartphone, SkillsIcon, Telegram, Trash2, Users, X,
} from "../../../../../icons/gora"
import { useT } from "../../../../../lib/i18n"
import { devToolsUnlockedAtom } from "../../../../../lib/atoms"
import { SETTINGS_GROUPS, SETTINGS_SECTIONS, searchSettings, type SettingsSection } from "../../../../settings/settings-model"
import { phoneNav } from "../../phone-nav"
import { usePendingDevices } from "./use-pending-devices"
import "./phone-services.css"

type Icon = ComponentType<{ size?: number | string; className?: string }>

const ICONS: Record<string, Icon> = {
  "general:general": Settings2, "general:modules": LayoutGrid, "general:appearance": AppearanceIcon,
  "ai:providers": Plug, "ai:models": Cpu, "ai:local-models": HardDrive, "ai:phone-emulator": Smartphone, "ai:behavior": PreferencesIcon, "ai:mac": Laptop, "ai:voice": Microphone,
  "tools:extensions": SkillsIcon, "tools:secrets": Key, "tools:integrations": Link2, "tools:projects": ProjectsIcon,
  "server:connection": Server, "server:storage": Trash2, "server:api": Code, "server:team": Users, "server:devices": DevicePhone, "server:telegram": Telegram,
  "about:version": Info, "about:diagnostics": Bug,
}

/** A phone has no keyboard: the shortcuts page is not offered. */
const HIDDEN_ON_PHONE = new Set(["general:keyboard"])

export function phoneSettingsSections(showDebug: boolean, sections: readonly SettingsSection[] = SETTINGS_SECTIONS): SettingsSection[] {
  return sections.filter((s) => !HIDDEN_ON_PHONE.has(s.id) && (!s.debug || showDebug))
}

/** The route params a page is opened with (the section screen reads them back). */
export function openSettingsPage(target: { group: string; section: string; anchor?: string }) {
  phoneNav.openScreen("settings-section", { group: target.group, section: target.section, ...(target.anchor ? { anchor: target.anchor } : {}) })
}

/** Настройки on a phone (mockup 12): ‹, title, search, a list of pages; each page is a screen of its own (one history step). */
export function PhoneSettingsRoot() {
  const t = useT()
  const unlocked = useAtomValue(devToolsUnlockedAtom)
  const showDebug = import.meta.env.DEV || unlocked
  const [query, setQuery] = useState("")
  const pending = usePendingDevices()
  const sections = useMemo(() => phoneSettingsSections(showDebug), [showDebug])
  const results = useMemo(() => (query.trim() ? searchSettings(query, { showDebug }).filter((r) => !HIDDEN_ON_PHONE.has(r.group + ":" + r.section)) : []), [query, showDebug])
  const groupLabel = (id: string) => SETTINGS_GROUPS.find((g) => g.id === id)?.label ?? ""
  return (
    <div className="gora-phone-tab gora-st" data-testid="settings-root">
      <header className="gora-phone-head gora-st-head">
        <button type="button" className="gora-sv-icon" aria-label={t("phoneServices.settings.back")} onClick={() => phoneNav.close()}><ChevronLeft size={24} /></button>
        <h1>{t("phoneServices.settings.title")}</h1>
      </header>
      <label className="gora-st-search">
        <Search size={18} aria-hidden="true" />
        <input type="search" enterKeyHint="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t("phoneServices.settings.search")} aria-label={t("phoneServices.settings.search")} />
        {query && <button type="button" aria-label={t("phoneServices.spaces.searchClose")} onClick={() => setQuery("")}><X size={16} /></button>}
      </label>
      {query.trim() ? (
        <div className="gora-st-list" role="list">
          {results.length === 0 && <p className="gora-st-empty">{t("phoneServices.settings.noResults")}</p>}
          {results.map((r) => {
            const Icon = ICONS[r.group + ":" + r.section] ?? Settings2
            return (
              <button key={r.id} type="button" role="listitem" className="gora-st-row" onClick={() => openSettingsPage(r)}>
                <Icon size={22} />
                <span className="gora-st-copy"><b>{r.label}</b><small>{r.trail}</small></span>
                <ChevronRight size={18} className="gora-sv-chev" />
              </button>
            )
          })}
        </div>
      ) : (
        <div className="gora-st-list" role="list">
          {sections.map((s) => {
            const Icon = ICONS[s.id] ?? Settings2
            const devices = s.id === "server:devices"
            return (
              <button key={s.id} type="button" role="listitem" className="gora-st-row" data-section={s.id} onClick={() => openSettingsPage(s)}>
                <Icon size={22} />
                <span className="gora-st-copy">
                  <b>{s.label}</b>
                  <small className={devices && pending.requests > 0 ? "is-warn" : undefined}>
                    {devices && pending.requests > 0 ? t("phoneServices.services.request", { count: pending.requests }) : s.description || groupLabel(s.caption)}
                  </small>
                </span>
                <ChevronRight size={18} className="gora-sv-chev" />
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}
