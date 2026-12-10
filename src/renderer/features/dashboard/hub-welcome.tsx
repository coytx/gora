"use client"

import { useState } from "react"
import {
  Bot,
  Brain,
  FilePlus,
  ListTodo,
  Sun,
  Users,
} from "../../icons/gora"
import { SnakeAnim } from "../../components/ui/snake"
import { useT } from "../../lib/i18n"
import "./hub-welcome.css"

/** Four quiet starters; the rest wait behind «Ещё» (nothing is removed). */
export const PRIMARY_SUGGESTIONS = [
  { Icon: Sun, id: "myDay" },
  { Icon: ListTodo, id: "helpTask" },
  { Icon: Brain, id: "remember" },
  { Icon: FilePlus, id: "newEntry" },
] as const

export const MORE_SUGGESTIONS = [
  { Icon: Users, id: "dossier" },
  { Icon: Bot, id: "askPersona" },
] as const

/**
 * Empty-state for Hub chat — shows life-agent capabilities, not coding tips.
 */
export function HubWelcome({
  onSuggestion,
}: {
  onSuggestion: (prompt: string) => void
}) {
  const t = useT()
  const [expanded, setExpanded] = useState(false)
  const shown = expanded ? [...PRIMARY_SUGGESTIONS, ...MORE_SUGGESTIONS] : PRIMARY_SUGGESTIONS
  return (
    <section className="hub-welcome" aria-labelledby="hub-welcome-title">
      <div className="hub-welcome-brand" aria-hidden="true"><SnakeAnim kind="idle" size={48} scale={2} /></div>
      <h1 id="hub-welcome-title">Gora</h1>
      <p className="hub-welcome-description">
        {t("hub.welcome.description")}
      </p>

      <div className="hub-welcome-suggestions" role="group" aria-label={t("hub.welcome.startGroup")}>
        {shown.map(({ Icon, id }) => (
          <button
            key={id}
            type="button"
            onClick={() => onSuggestion(t(`hub.welcome.${id}.prompt`))}
            className="hub-welcome-suggestion"
          >
            <Icon aria-hidden="true" strokeWidth={1.5} />
            <span>{t(`hub.welcome.${id}.label`)}</span>
          </button>
        ))}
        {!expanded && (
          <button
            type="button"
            onClick={() => setExpanded(true)}
            aria-expanded={false}
            className="hub-welcome-suggestion hub-welcome-more"
          >
            <span>{t("hub.welcome.more")}</span>
          </button>
        )}
      </div>
    </section>
  )
}
