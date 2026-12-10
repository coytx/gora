/**
 * The window of the first-run wizard and of the server installer inside it: two columns.
 *
 * Left: the logo, the named step bar («Шаг 2 из 5 · Место»), one question, one primary button, «← Назад» at the bottom.
 * Right: a picture that helps with the question (where Gora lives, a sample email) and a one-line remark from the
 * helper; while Gora installs, the right column becomes the live log. Under 860 px the right column goes away (the log
 * moves under the form during an installation).
 *
 * The shell is mounted once by the wizard and stays; every screen (its own or the installer's) tells it what to show
 * around it with `useShellMeta` (step, picture, remark, back) and `useShellLog`, so the step bar, the picture and the
 * remark change smoothly instead of the whole window being rebuilt.
 */
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MutableRefObject, type ReactNode } from "react"
import { motion, useReducedMotion } from "motion/react"
import { SnakeTile } from "../../components/ui/snake"
import { cn } from "../../lib/utils"
import { useT } from "../../lib/i18n"
import { GORA_DURATION, StepTransition, transitionOf, type StepDirection } from "../../lib/gora-motion"
import { WIcon } from "./wizard-icons"
import { Character } from "./wizard-character"
import { PATH_STEPS, type PathId, type StepNameKey } from "./wizard-steps"

/** The page «Помощь» opens in the browser: common questions and the way to write to support. */
export const HELP_TIPS = ["back", "mail", "password", "closed", "log"] as const

const FADE = "linear-gradient(to bottom, #000 calc(100% - 28px), transparent)"

const useIsoLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect

/** What a screen tells the shell. Everything here is a primitive: a change of any of them updates the shell. */
export interface ShellMeta {
  /** The screen's own id: the stage scrolls back to the top when it changes. */
  id: string
  path: PathId
  /** Index in the path's segments, and how much of that segment is filled (0 to 1). */
  step: number
  p: number
  /** A name for the step other than its own in the path (the local check shows «Проверка» while it runs, «Готово» after). */
  stepName?: StepNameKey
  /** The helper's one-line remark. */
  say?: string
  /** Changes whenever the picture must be redrawn (the picture itself comes from `handlers.art`). */
  artKey?: string
  /** A «← Назад» exists; `backQuiet` draws it as plain text without the arrow (the installer's «Остановить установку»). */
  back?: boolean
  backLabel?: string
  backQuiet?: boolean
  /** The right column is the live log of an installation. */
  log?: boolean
}

export interface ShellHandlers {
  art?: () => ReactNode
  onBack?: () => void
}

type Published = ShellMeta & { handlers: MutableRefObject<ShellHandlers> }

interface ShellApi {
  publish: (meta: ShellMeta, handlers: MutableRefObject<ShellHandlers>) => void
  setLog: (node: ReactNode | null) => void
}

const ShellContext = createContext<ShellApi | null>(null)

/** True inside the wizard shell; the installer in the Settings dialog has none and draws its own single column. */
export function useHasShell(): boolean {
  return useContext(ShellContext) !== null
}

/** A screen publishes its place in the flow. Without a shell (the Settings dialog) this does nothing. */
export function useShellMeta(meta: ShellMeta, handlers: ShellHandlers = {}): void {
  const api = useContext(ShellContext)
  const ref = useRef<ShellHandlers>(handlers)
  ref.current = handlers
  useIsoLayoutEffect(() => {
    api?.publish(meta, ref)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `meta` is a fresh object each render; its fields are the dependencies
  }, [api, meta.id, meta.path, meta.step, meta.p, meta.stepName, meta.say, meta.artKey, meta.back, meta.backLabel, meta.backQuiet, meta.log])
}

/** The live log node shown in the right column while `meta.log` is set. */
export function useShellLog(node: ReactNode | null): void {
  const api = useContext(ShellContext)
  useIsoLayoutEffect(() => { api?.setLog(node) }, [api, node])
}

/** Fill of each segment as of the last render, so a rebuilt bar starts where the old one stopped instead of at zero. */
let lastFills: number[] = []

export function StepBar({ path, index, p = 1, name }: { path: PathId; index: number; p?: number; name?: StepNameKey }) {
  const t = useT()
  const reduced = useReducedMotion() === true
  const names = PATH_STEPS[path]
  const fills = names.map((_, i) => (i < index ? 1 : i === index ? p : 0))
  useEffect(() => { lastFills = fills })
  const shown = name ?? names[index]!
  const label = t("onboarding.progress", { n: index + 1, total: names.length })
  return (
    <div className="max-w-[452px]" data-step-bar data-step={index + 1} data-total={names.length}>
      <div className="flex h-[21px] items-baseline gap-[7px] text-sm text-muted-foreground" role="img" aria-label={`${label} · ${t(`onboarding.steps.${shown}`)}`}>
        <motion.span key={`${path}:${index}:${shown}`} className="inline-flex gap-[7px]" initial={reduced ? false : { opacity: 0, y: 5 }} animate={{ opacity: 1, y: 0 }} transition={transitionOf(GORA_DURATION.base)}>
          <b className="font-semibold text-foreground">{label}</b>
          <span>·</span>
          <span>{t(`onboarding.steps.${shown}`)}</span>
        </motion.span>
      </div>
      <div className="mt-[9px] flex gap-[5px]" aria-hidden>
        {fills.map((fill, i) => (
          <i key={i} className="relative block h-[3px] flex-1 overflow-hidden rounded-sm bg-hairline-strong">
            <motion.i
              className="absolute inset-0 origin-left rounded-sm bg-primary dark:bg-[#8aa3ff]"
              initial={{ scaleX: reduced ? fill : lastFills[i] ?? 0 }}
              animate={{ scaleX: fill }}
              transition={reduced ? { duration: 0 } : { duration: 0.5, ease: [0.16, 1, 0.3, 1] }}
            />
          </i>
        ))}
      </div>
    </div>
  )
}

const EMPTY: Published = { id: "", path: "main", step: 0, p: 0, handlers: { current: {} } }

export interface WizardShellProps {
  /** The screen shown now (the shell animates the change); it publishes its meta itself. */
  stepKey: string
  direction?: StepDirection
  children: ReactNode
}

export function WizardShell({ stepKey, direction = 1, children }: WizardShellProps) {
  const t = useT()
  const reduced = useReducedMotion() === true
  const [meta, setMeta] = useState<Published>(EMPTY)
  const [log, setLogNode] = useState<ReactNode | null>(null)
  const stage = useRef<HTMLDivElement>(null)
  const publish = useCallback<ShellApi["publish"]>((next, handlers) => setMeta({ ...next, handlers }), [])
  const api = useMemo<ShellApi>(() => ({ publish, setLog: setLogNode }), [publish])
  useEffect(() => { const element = stage.current; if (element) element.scrollTop = 0 }, [meta.id])
  // More below the fold: say so with a fade, because the scrollbar is hidden (a cut-off button must never look like the end).
  const [more, setMore] = useState(false)
  useEffect(() => {
    const element = stage.current
    if (!element) return
    const measure = () => setMore(element.scrollHeight - element.clientHeight - element.scrollTop > 6)
    measure()
    element.addEventListener("scroll", measure, { passive: true })
    window.addEventListener("resize", measure)
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure)
    observer?.observe(element)
    if (element.firstElementChild) observer?.observe(element.firstElementChild)
    return () => { element.removeEventListener("scroll", measure); window.removeEventListener("resize", measure); observer?.disconnect() }
  }, [stepKey, meta.id])
  // In-app help: no help site exists yet, so the answers to the usual questions live right here.
  const [helpOpen, setHelpOpen] = useState(false)
  const openHelp = useCallback(() => setHelpOpen((open) => !open), [])
  useEffect(() => {
    if (!helpOpen) return
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setHelpOpen(false) }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [helpOpen])

  const art = meta.log ? null : meta.handlers.current.art?.()
  const logMode = Boolean(meta.log)
  return (
    <ShellContext.Provider value={api}>
      <div
        className={cn("grid h-screen w-screen grid-cols-2 bg-background text-foreground max-[860px]:grid-cols-1", logMode && "max-[860px]:grid-rows-[auto_minmax(160px,1fr)]")}
        data-onboarding-wizard
        data-gora-motion
        data-shell-log={logMode ? "true" : undefined}
      >
        <div className="fixed left-0 right-0 top-0 z-10 h-9" style={{ WebkitAppRegion: "drag" } as CSSProperties} />
        <section className={cn("relative flex min-h-0 min-w-0 flex-col px-12 pb-5 pt-[34px] max-[1090px]:px-9", logMode && "max-[860px]:max-h-[calc(100vh-160px)]")}>
          <div className="flex h-6 items-center justify-between">
            <div className="flex items-center gap-[9px] text-[15px] font-[650] tracking-[-0.01em]">
              <SnakeTile size={32} className="-my-1" />
              Gora
            </div>
            <button type="button" data-wizard-help onClick={openHelp} style={{ WebkitAppRegion: "no-drag" } as CSSProperties} className="-mr-2 inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[13.5px] text-muted-foreground transition-colors hover:bg-primary/5 hover:text-foreground">
              <WIcon name="help" className="h-4 w-4" />
              {t("onboarding.help")}
            </button>
          </div>
          {helpOpen && (
            <div data-wizard-help-panel role="dialog" aria-label={t("onboarding.help")} style={{ WebkitAppRegion: "no-drag" } as CSSProperties} className="absolute left-12 top-[66px] z-30 w-[calc(100%-6rem)] max-w-[452px] max-[1090px]:left-9 max-[1090px]:w-[calc(100%-4.5rem)] rounded-xl border border-border bg-background p-4 shadow-lg">
              <div className="flex items-start justify-between gap-3">
                <div className="text-[14px] font-semibold">{t("onboarding.helpPanel.title")}</div>
                <button type="button" data-wizard-help-close aria-label={t("onboarding.helpPanel.close")} onClick={() => setHelpOpen(false)} className="-mr-1 -mt-1 rounded-md px-1.5 text-muted-foreground hover:bg-primary/5 hover:text-foreground">×</button>
              </div>
              <dl className="mt-2 flex flex-col gap-2.5">
                {HELP_TIPS.map((tip) => (
                  <div key={tip}>
                    <dt className="text-[13.5px] font-semibold">{t(`onboarding.helpPanel.${tip}.q`)}</dt>
                    <dd className="text-[13px] text-muted-foreground">{t(`onboarding.helpPanel.${tip}.a`)}</dd>
                  </div>
                ))}
              </dl>
            </div>
          )}
          <div className={cn("mt-[30px] [@media(max-height:760px)]:mt-[22px]", logMode && "max-[860px]:mt-5")}><StepBar path={meta.path} index={meta.step} p={meta.p} name={meta.stepName} /></div>
          <div ref={stage} className={cn("-mx-3 mt-0 min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-3 pb-0.5 pt-[38px] [scrollbar-width:none] [@media(max-height:760px)]:pt-7", logMode && "max-[860px]:pt-5")} data-wizard-stage data-more={more ? "true" : undefined} style={more ? { maskImage: FADE, WebkitMaskImage: FADE } : undefined}>
            <div className="w-full max-w-[452px] select-text pb-2.5">
              <StepTransition stepKey={stepKey} direction={direction}>{children}</StepTransition>
            </div>
          </div>
          <div className="flex h-9 flex-none items-center gap-4">
            <motion.button
              type="button"
              data-wizard-back
              aria-hidden={!meta.back}
              tabIndex={meta.back ? 0 : -1}
              onClick={() => meta.handlers.current.onBack?.()}
              initial={false}
              animate={{ opacity: meta.back ? 1 : 0, x: meta.back || reduced ? 0 : -6 }}
              transition={transitionOf(GORA_DURATION.base)}
              className={cn("-ml-1.5 inline-flex items-center gap-1.5 rounded-lg py-1.5 pl-1.5 pr-2.5 text-sm font-medium text-ink-secondary transition-colors hover:bg-primary/5 hover:text-foreground", !meta.back && "pointer-events-none", meta.backQuiet && "-ml-2.5 pl-2.5 font-normal text-muted-foreground")}
            >
              {!meta.backQuiet && <WIcon name="back" className="h-[18px] w-[18px]" />}
              {meta.backLabel ?? t("onboarding.back")}
            </motion.button>
          </div>
        </section>
        <aside
          className={cn("relative min-w-0 overflow-hidden border-l border-[#e4e4e7] bg-[#fafafa] dark:border-[#33373d] dark:bg-[#1b1d20] max-[860px]:hidden", logMode && "max-[860px]:block max-[860px]:border-l-0 max-[860px]:border-t")}
          data-wizard-aside={logMode ? "log" : "art"}
        >
          <motion.div
            className={cn("absolute inset-0 flex flex-col px-14 pb-11 pt-[26px] max-[1090px]:px-8", logMode && "pointer-events-none")}
            initial={false}
            animate={{ opacity: logMode ? 0 : 1, scale: logMode && !reduced ? 0.97 : 1 }}
            transition={transitionOf(GORA_DURATION.slow)}
            aria-hidden={logMode}
          >
            <div className="flex min-h-0 flex-1 flex-col items-center justify-center">
              <motion.div key={meta.artKey ?? "none"} className="w-full max-w-[440px]" initial={reduced ? false : { opacity: 0, y: 14 }} animate={{ opacity: 1, y: 0 }} transition={{ ...transitionOf(0.36), delay: 0.06 }} data-wizard-art>
                {art}
              </motion.div>
            </div>
            <div className="mx-auto w-full max-w-[440px]"><Character /></div>
            <div className="mx-auto min-h-[88px] w-full max-w-[440px] border-t border-hairline-strong pt-4 text-[16.5px] leading-[1.45] text-pretty" data-wizard-say>
              {meta.say && <motion.p key={meta.say} initial={reduced ? false : { opacity: 0, y: 5 }} animate={{ opacity: 1, y: 0 }} transition={transitionOf(GORA_DURATION.slow)}>{meta.say}</motion.p>}
            </div>
          </motion.div>
          <motion.div
            className={cn("absolute inset-0", !logMode && "pointer-events-none")}
            initial={false}
            animate={{ opacity: logMode ? 1 : 0, y: logMode || reduced ? 0 : 18 }}
            transition={transitionOf(GORA_DURATION.slow)}
            aria-hidden={!logMode}
          >
            {log}
          </motion.div>
        </aside>
      </div>
    </ShellContext.Provider>
  )
}
