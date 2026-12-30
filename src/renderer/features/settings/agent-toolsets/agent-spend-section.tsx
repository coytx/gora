"use client"

import { useEffect, useId, useState } from "react"
import { useT } from "../../../lib/i18n"
import { formatUsd } from "../../studio/studio-model"
import { SettingsGroup, SettingsRow, SettingsSection } from "../settings-layout"
import { MONEY_MAX, capReached, parseUsd, usdFieldText, type MoneyField } from "./agent-toolsets-model"
import { useAgentToolsets } from "./use-agent-toolsets"
import "./agent-toolsets.css"

/** Провайдеры и лимиты → «Расходы агентов»: what paid pictures, video and sound may cost. Models themselves have no money limit in Gora. */
export function AgentSpendSection() {
  const t = useT()
  const { overview, save } = useAgentToolsets()
  const data = overview.data
  if (!data) return null
  const spentText = `${data.agentMonthIncludesEstimates && data.agentMonthUsd > 0 ? "≈ " : ""}${formatUsd(data.agentMonthUsd)}`
  const reached = capReached(data.agentMonthUsd, data.guard.monthlyCapUsd)
  return (
    <SettingsSection id="agent-spend" title={t("settings.agentTools.spend.title")} description={t("settings.agentTools.spend.description")}>
      <SettingsGroup data-agent-spend>
        <MoneyRow
          field="approveAboveUsd"
          label={t("settings.agentTools.spend.approveAbove")}
          description={t("settings.agentTools.spend.approveAboveHint")}
          value={data.guard.approveAboveUsd}
          onSave={(value) => void save({ guard: { ...data.guard, approveAboveUsd: value } })}
        />
        <MoneyRow
          field="monthlyCapUsd"
          label={t("settings.agentTools.spend.monthlyCap")}
          description={t("settings.agentTools.spend.monthlyCapHint")}
          value={data.guard.monthlyCapUsd}
          onSave={(value) => void save({ guard: { ...data.guard, monthlyCapUsd: value } })}
        />
        <SettingsRow
          label={t("settings.agentTools.spend.spent")}
          description={reached ? <span className="agent-tools-error" data-agent-spent-reached>{t("settings.agentTools.spend.capReached")}</span> : undefined}
        >
          <span className="agent-tools-spent" data-agent-spent data-reached={reached || undefined}>
            {data.guard.monthlyCapUsd > 0 ? t("settings.agentTools.spend.spentOf", { spent: spentText, cap: formatUsd(data.guard.monthlyCapUsd) }) : spentText}
          </span>
        </SettingsRow>
      </SettingsGroup>
    </SettingsSection>
  )
}

/** A sum in dollars: saved when the field is left or Enter is pressed; a wrong value stays in the field with the reason. */
function MoneyRow({ field, label, description, value, onSave }: { field: MoneyField; label: string; description: string; value: number; onSave: (value: number) => void }) {
  const t = useT()
  const id = useId()
  const errorId = useId()
  const [text, setText] = useState(() => usdFieldText(value))
  const [invalid, setInvalid] = useState(false)
  // The saved value changed (the server's answer, a rollback): the field follows unless the owner is fixing a wrong one.
  useEffect(() => { setText(usdFieldText(value)); setInvalid(false) }, [value])

  const commit = () => {
    const parsed = parseUsd(text, MONEY_MAX[field])
    if (parsed === null) { setInvalid(true); return }
    setInvalid(false)
    setText(usdFieldText(parsed))
    if (parsed !== value) onSave(parsed)
  }

  return (
    <SettingsRow
      label={label}
      htmlFor={id}
      description={invalid
        ? <span id={errorId} className="agent-tools-error" role="alert" data-agent-tools-money-error={field}>{t("settings.agentTools.spend.invalid", { max: formatUsd(MONEY_MAX[field]) })}</span>
        : description}
    >
      <span className="agent-tools-money" data-invalid={invalid || undefined}>
        <span aria-hidden="true">$</span>
        <input
          id={id}
          inputMode="decimal"
          autoComplete="off"
          value={text}
          aria-invalid={invalid || undefined}
          aria-describedby={invalid ? errorId : undefined}
          onChange={(event) => { setText(event.target.value); if (invalid) setInvalid(false) }}
          onBlur={commit}
          onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); commit() } }}
          data-agent-tools-money={field}
        />
      </span>
    </SettingsRow>
  )
}
