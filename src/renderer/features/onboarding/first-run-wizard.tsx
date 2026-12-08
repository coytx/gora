import { useCallback, useEffect, useRef, useState } from "react"
import { Checkbox } from "../../components/ui/checkbox"
import { useT } from "../../lib/i18n"
import { formatGb } from "../../lib/format-gb"
import {
  WIZARD_STEPS,
  checkName,
  effectiveStep,
  stepAfter,
  stepBefore,
  NAME_MAX,
  type Audience,
  type LocalCheckResult,
  type OnboardingState,
  type Placement,
  type RuntimeKind,
  type WizardStep,
} from "../../../shared/onboarding"
import { onboarding as defaultController, type OnboardingController } from "./onboarding-store"
import { WizardShell, useShellMeta } from "./wizard-shell"
import { CheckRow, Choices, Field, H1, More, Plain, Primary, Sub, TextInput, Under, Wait, type RowState } from "./wizard-ui"
import { FirstRunPlan, PeopleVisual, WhereDiagram } from "./wizard-visuals"
import { WizardLanguage } from "./wizard-language"
import { ServerStep, findServerInstaller } from "./server-step"
import type { StepDirection } from "../../lib/gora-motion"

interface WizardProps { state: OnboardingState; runtime: RuntimeKind; controller?: OnboardingController; /** Test seam: whether the server installer is part of this build. */ serverAvailable?: boolean }

/** Screens 1 to 4 and the local check. Screen 5 (AI) and the tour offer are drawn by the app around the real interface. */
export function FirstRunWizard({ state, runtime, controller = defaultController, serverAvailable = findServerInstaller() !== null }: WizardProps) {
  const step = effectiveStep(state, runtime)
  const back = stepBefore(step, state, runtime)
  const go = (next: WizardStep, patch: Parameters<OnboardingController["update"]>[0] = {}) => controller.update({ ...patch, step: next })
  const [userName, setUserName] = useState("")
  const [userLoaded, setUserLoaded] = useState(false)
  useEffect(() => {
    let live = true
    void (async () => {
      try { const user = await window.desktopApi?.getUser(); if (live && user?.name) setUserName(user.name) } catch { /* no desktop API: the field starts empty */ } finally { if (live) setUserLoaded(true) }
    })()
    return () => { live = false }
  }, [])
  const order = WIZARD_STEPS.indexOf(step)
  const previous = useRef(order)
  const direction = useRef<StepDirection>(1)
  if (previous.current !== order) {
    direction.current = order > previous.current ? 1 : -1
    previous.current = order
  }
  const toWhere = () => void go("where")
  return (
    <WizardShell stepKey={step === "server" ? `server:${state.placement ?? ""}` : step} direction={direction.current}>
      {step === "name" && <NameScreen state={state} name={userName} loaded={userLoaded} onName={setUserName} onNext={(patch) => go(stepAfter("name", state, runtime), patch)} onExisting={(patch) => go("server", { ...patch, placement: "existing" })} />}
      {step === "mode" && <ModeScreen state={state} name={userName} onBack={back ? () => void go(back) : undefined} onNext={(audience) => go(stepAfter("mode", state, runtime), { audience })} />}
      {step === "where" && <WhereScreen state={state} serverAvailable={serverAvailable} onBack={back ? () => void go(back) : undefined} onNext={(placement) => go(placement === "local" ? "check" : "server", { placement })} />}
      {step === "server" && state.placement && state.placement !== "local" && (
        <ServerStep
          placement={state.placement}
          audience={state.audience ?? "solo"}
          onInstalled={() => void go("ai")}
          onSwitchToLocal={() => void go("where", { placement: "local" })}
          onBack={state.placement === "existing" ? () => void go("name", { placement: null }) : toWhere}
        />
      )}
      {step === "check" && <CheckScreen controller={controller} onBack={toWhere} onNext={() => void go("ai")} />}
    </WizardShell>
  )
}

function NameScreen({ state, name, loaded, onName, onNext, onExisting }: { state: OnboardingState; name: string; loaded: boolean; onName: (name: string) => void; onNext: (patch: { stats: boolean }) => void; onExisting: (patch: { stats: boolean }) => void }) {
  const t = useT()
  const [stats, setStats] = useState(state.stats)
  const [error, setError] = useState<"empty" | "too-long" | "save" | null>(null)
  const [busy, setBusy] = useState(false)
  const [terms, setTerms] = useState(false)
  useShellMeta({ id: "name", path: "main", step: 0, p: 0.5, say: t("onboarding.name.say"), artKey: "first-run" }, { art: () => <FirstRunPlan /> })
  const save = useCallback(async (then: (patch: { stats: boolean }) => void) => {
    const checked = checkName(name)
    if (!checked.ok) { setError(checked.reason); return }
    setBusy(true)
    try {
      const api = window.desktopApi
      if (api) {
        const updated = await api.updateUser({ name: checked.name })
        if (!updated) throw new Error("not saved")
      }
      then({ stats })
    } catch { setError("save") } finally { setBusy(false) }
  }, [name, stats])
  const message = error === "empty" ? t("onboarding.name.empty") : error === "too-long" ? t("onboarding.name.tooLong") : error === "save" ? t("onboarding.name.saveFailed") : null
  return (
    <form onSubmit={(event) => { event.preventDefault(); void save(onNext) }}>
      <WizardLanguage />
      <H1>{t("onboarding.name.title")}</H1>
      <Sub>{t("onboarding.name.sub")}</Sub>
      <Field label={t("onboarding.name.ask")} hint={t("onboarding.name.hint")} error={message}>
        <TextInput autoFocus aria-invalid={!!message} placeholder={t("onboarding.name.placeholder")} value={name} maxLength={NAME_MAX + 20} disabled={!loaded} autoComplete="off" onChange={(event) => { onName(event.target.value); setError(null) }} />
      </Field>
      <Primary type="submit" disabled={busy || !loaded}>{t("onboarding.continue")}</Primary>
      <Under>
        {t("onboarding.name.termsBefore")} <Plain aria-expanded={terms} onClick={() => setTerms(!terms)}>{t("onboarding.name.termsLink")}</Plain>.
      </Under>
      {terms && <Under className="mt-1.5" data-terms-note>{t("onboarding.name.termsNote")}</Under>}
      <Under className="mt-[22px]">{t("onboarding.name.joinAsk")} <Plain data-wizard-join onClick={() => void save(onExisting)}>{t("onboarding.name.join")}</Plain></Under>
      <More title={t("onboarding.name.statsMore")}>
        <label className="flex cursor-pointer items-start gap-2">
          <Checkbox checked={stats} onCheckedChange={(value) => setStats(value === true)} className="mt-0.5" />
          <span><span className="text-foreground">{t("onboarding.name.stats")}</span><br />{t("onboarding.name.statsHint")}</span>
        </label>
      </More>
    </form>
  )
}

function ModeScreen({ state, name, onBack, onNext }: { state: OnboardingState; name: string; onBack?: () => void; onNext: (audience: Audience) => void }) {
  const t = useT()
  const [value, setValue] = useState<Audience>(state.audience ?? "solo")
  const who = name.trim()
  useShellMeta(
    { id: "mode", path: "main", step: 0, p: 1, say: who ? t("onboarding.mode.sayNamed", { name: who }) : t("onboarding.mode.say"), artKey: `people:${value}`, back: Boolean(onBack) },
    { art: () => <PeopleVisual team={value === "team"} />, onBack },
  )
  return (
    <div>
      <H1>{t("onboarding.mode.title")}</H1>
      <Sub>{t("onboarding.mode.sub")}</Sub>
      <Choices<Audience>
        label={t("onboarding.mode.title")}
        value={value}
        onChange={setValue}
        options={[
          { value: "solo", title: t("onboarding.mode.solo"), desc: t("onboarding.mode.soloHint") },
          { value: "team", title: t("onboarding.mode.team"), desc: t("onboarding.mode.teamHint") },
        ]}
      />
      <Primary onClick={() => onNext(value)}>{t("onboarding.continue")}</Primary>
    </div>
  )
}

function WhereScreen({ state, serverAvailable, onBack, onNext }: { state: OnboardingState; serverAvailable: boolean; onBack?: () => void; onNext: (placement: Placement) => void }) {
  const t = useT()
  const team = state.audience === "team"
  const initial: Placement = state.placement === "local" || state.placement === "rent" ? state.placement : team ? "rent" : "local"
  const [picked, setPicked] = useState<"local" | "rent">(serverAvailable ? initial === "rent" ? "rent" : "local" : "local")
  const value = serverAvailable ? picked : "local"
  const say = !serverAvailable ? t("onboarding.where.sayNoBuild") : value === "local" ? t("onboarding.where.sayLocal") : t("onboarding.where.sayRent")
  useShellMeta(
    { id: "where", path: value === "local" ? "local" : "main", step: 1, p: 1, say, artKey: `where:${value}:${team}`, back: Boolean(onBack) },
    { art: () => <WhereDiagram where={value} team={team} />, onBack },
  )
  return (
    <div>
      <H1>{t("onboarding.where.title")}</H1>
      <Sub>{t("onboarding.where.sub")}</Sub>
      <Choices<"local" | "rent">
        label={t("onboarding.where.title")}
        value={value}
        onChange={setPicked}
        options={[
          { value: "local", title: t("onboarding.where.local"), desc: t("onboarding.where.localHint"), muted: t("onboarding.where.localMuted"), tag: !team ? t("onboarding.where.tagStart") : undefined },
          serverAvailable
            ? { value: "rent", title: t("onboarding.where.rent"), desc: t("onboarding.where.rentHint"), muted: t("onboarding.where.rentMuted"), tag: team ? t("onboarding.where.tagTeam") : undefined }
            : { value: "rent", title: t("onboarding.where.rent"), desc: t("onboarding.where.rentMuted"), tag: t("onboarding.where.tagSoon"), disabled: true },
        ]}
      />
      <Primary onClick={() => onNext(value)}>{t("onboarding.continue")}</Primary>
      <Under>{value === "local" ? (team ? t("onboarding.where.underLocalTeam") : t("onboarding.where.underLocalSolo")) : t("onboarding.where.underRent")}</Under>
      {serverAvailable && <Under className="mt-1.5">{t("onboarding.where.ownAsk")} <Plain data-wizard-own onClick={() => onNext("own")}>{t("onboarding.where.own")}</Plain></Under>}
    </div>
  )
}

type CheckItem = LocalCheckResult["items"][number]

function itemVerdict(t: ReturnType<typeof useT>, item: CheckItem, detailed = false): { verdict: string; state: RowState } {
  const detail = item.detail ?? ""
  const state: RowState = item.status === "ok" ? "ok" : item.status === "warn" ? "warn" : "bad"
  switch (item.id) {
    case "disk":
      if (item.detail === null) return { verdict: t("onboarding.check.diskUnknown"), state: "warn" }
      return { verdict: t(item.status === "ok" ? "onboarding.check.diskOk" : item.status === "warn" ? "onboarding.check.diskWarn" : "onboarding.check.diskFail", { gb: formatGb(t, detail) }), state }
    // Versions are for the «Что проверено» details only; the row itself says «работает».
    case "git": return { verdict: item.status === "ok" ? t(detailed && detail ? "onboarding.check.gitOkDetail" : "onboarding.check.gitOk", { version: detail }) : t("onboarding.check.gitWarn"), state }
    case "tools": return { verdict: item.status === "ok" ? t(detailed && detail ? "onboarding.check.toolsOkDetail" : "onboarding.check.toolsOk", { version: detail }) : t("onboarding.check.toolsFail"), state }
  }
}

function CheckScreen({ controller, onBack, onNext }: { controller: OnboardingController; onBack: () => void; onNext: () => void }) {
  const t = useT()
  const [result, setResult] = useState<LocalCheckResult | null>(null)
  const [phase, setPhase] = useState<"running" | "done" | "failed">("running")
  const run = useCallback(() => {
    setPhase("running")
    void controller.localCheck().then((value) => { setResult(value); setPhase(value ? "done" : "failed") })
  }, [controller])
  useEffect(run, [run])
  useShellMeta(
    { id: "check", path: "local", step: 2, p: phase === "running" ? 0.5 : 1, stepName: phase === "running" ? "check" : undefined, say: t("onboarding.check.say"), artKey: "where:local", back: true, backLabel: t("onboarding.check.otherPlace") },
    { art: () => <WhereDiagram where="local" team={false} />, onBack },
  )
  const worst = result?.status ?? "ok"
  const title = phase === "running" ? t("onboarding.check.title") : phase === "failed" || worst === "ok" ? t("onboarding.check.doneTitle") : worst === "warn" ? t("onboarding.check.warnTitle") : t("onboarding.check.failTitle")
  const sub = phase === "running" ? t("onboarding.check.sub") : phase === "failed" ? t("onboarding.check.failed") : worst === "ok" ? t("onboarding.check.doneSub") : worst === "warn" ? t("onboarding.check.warnSub") : t("onboarding.check.failSub")
  const labels = { disk: t("onboarding.check.disk"), git: t("onboarding.check.git"), tools: t("onboarding.check.tools") } as const
  const showRows = phase === "running" || (phase === "done" && worst !== "ok")
  return (
    <div>
      <H1 icon={phase === "running" ? undefined : worst === "ok" || phase === "failed" ? "check" : "alert"} tone={phase === "done" && worst === "fail" ? "bad" : phase === "done" && worst === "warn" ? "warn" : undefined}>{title}</H1>
      <Sub>{sub}</Sub>
      {showRows && (
        <div className="mb-[18px] border-t border-hairline" aria-live="polite">
          {phase === "running"
            ? (["disk", "git", "tools"] as const).map((id, index) => <CheckRow key={id} wide index={index} label={labels[id]} state="wait" />)
            : result?.items.map((item, index) => { const row = itemVerdict(t, item); return <CheckRow key={item.id} wide index={index} label={labels[item.id]} verdict={row.verdict} state={row.state} /> })}
        </div>
      )}
      {phase === "running" && <Wait>{t("onboarding.check.running")}</Wait>}
      {phase !== "running" && (
        <>
          <Primary onClick={onNext}>{t("onboarding.continue")}</Primary>
          <Under>{t("onboarding.check.later")}{worst !== "ok" || phase === "failed" ? <> <Plain data-recheck onClick={run}>{t("onboarding.check.rerun")}</Plain></> : null}</Under>
          {phase === "done" && worst === "ok" && (
            <More title={t("onboarding.check.moreTitle")}>
              {result?.items.map((item) => <p key={item.id}><b className="font-medium text-foreground">{labels[item.id]}</b> · {itemVerdict(t, item, true).verdict}</p>)}
            </More>
          )}
        </>
      )}
    </div>
  )
}
