/**
 * The code lock of the private projects (4 to 6 digits). `usePrivateLock` reads the lock state from the runtime and keeps
 * it alive while the owner works; `usePrivateGate` is what a screen uses to ask for the code before it shows or opens
 * something private. The runtime enforces the lock (a locked device gets no private project at all); this file only asks.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react"
import { Lock } from "../../icons/gora"
import { Button } from "../../components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../../components/ui/dialog"
import { Input } from "../../components/ui/input"
import { trpc } from "../../lib/trpc"
import { useT } from "../../lib/i18n"

export const PIN_PATTERN = /^\d{4,6}$/
/** Activity pings that keep the unlock alive are sent at most this often. */
const TOUCH_EVERY_MS = 60_000

export interface PrivateLockState {
  loaded: boolean
  /** A code exists. */
  configured: boolean
  /** The code must be entered before private projects show. */
  locked: boolean
  /** Private projects may be shown: a code exists and was entered. */
  access: boolean
  /** The runtime holds private projects (a locked device is told that much, so the section can show). */
  hasPrivate: boolean
  retryAfterSec: number
}

/** The lock state, with the idle clock: the unlock is kept alive by activity and the screen drops it when it runs out. */
export function usePrivateLock(): PrivateLockState {
  const utils = trpc.useUtils()
  const status = trpc.projects.privateLockStatus.useQuery(undefined, { staleTime: 10_000, retry: false })
  const touch = trpc.projects.privateLockTouch.useMutation()
  const data = status.data
  const unlockedUntil = data?.unlockedUntil ?? null
  const lastTouch = useRef(0)

  // The unlock ran out: ask again, so the screen locks itself
  useEffect(() => {
    if (!unlockedUntil) return
    const timer = window.setTimeout(() => { void utils.invalidate() }, Math.max(1_000, unlockedUntil - Date.now() + 500))
    return () => window.clearTimeout(timer)
  }, [unlockedUntil, utils])

  // The owner is working: the 15 idle minutes start over
  const unlocked = Boolean(unlockedUntil)
  const { mutate: sendTouch } = touch
  useEffect(() => {
    if (!unlocked) return
    const onActivity = () => {
      const now = Date.now()
      if (now - lastTouch.current < TOUCH_EVERY_MS) return
      lastTouch.current = now
      sendTouch(undefined, { onSuccess: (result) => { utils.projects.privateLockStatus.setData(undefined, (old) => old && { ...old, unlockedUntil: result.unlockedUntil, locked: result.unlockedUntil === null }) } })
    }
    window.addEventListener("pointerdown", onActivity, { passive: true })
    window.addEventListener("keydown", onActivity)
    return () => { window.removeEventListener("pointerdown", onActivity); window.removeEventListener("keydown", onActivity) }
  }, [unlocked, sendTouch, utils])

  return useMemo(() => ({
    loaded: data !== undefined,
    configured: data?.configured ?? false,
    locked: data?.locked ?? false,
    access: Boolean(data?.configured && !data.locked),
    hasPrivate: data?.hasPrivate ?? false,
    retryAfterSec: data?.retryAfterSec ?? 0,
  }), [data])
}

type DialogMode = "unlock" | "setup" | "change"

const digits = (value: string) => value.replace(/\D/g, "").slice(0, 6)
const waitText = (t: ReturnType<typeof useT>, seconds: number) => seconds >= 90 ? t("macDock.privateLock.waitMinutes", { count: Math.ceil(seconds / 60) }) : t("macDock.privateLock.waitSeconds", { count: Math.max(1, seconds) })

/** The dialog: unlock (one field), setup (the code twice) or change (current code, then the new one twice). */
export function PrivateLockDialog({ mode, open, onOpenChange, onDone }: { mode: DialogMode; open: boolean; onOpenChange: (open: boolean) => void; onDone?: () => void }) {
  const t = useT()
  const utils = trpc.useUtils()
  const unlock = trpc.projects.privateLockUnlock.useMutation()
  const setup = trpc.projects.privateLockSetup.useMutation()
  const change = trpc.projects.privateLockChange.useMutation()
  const [current, setCurrent] = useState("")
  const [pin, setPin] = useState("")
  const [again, setAgain] = useState("")
  const [error, setError] = useState<string | null>(null)
  const busy = unlock.isPending || setup.isPending || change.isPending
  const first = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!open) return
    setCurrent(""); setPin(""); setAgain(""); setError(null)
    const timer = window.setTimeout(() => first.current?.focus(), 30)
    return () => window.clearTimeout(timer)
  }, [open, mode])

  const refusal = (result: { reason?: string; attemptsLeft?: number; retryAfterSec?: number }) => {
    if (result.reason === "locked-out" || (result.retryAfterSec ?? 0) > 0) return t("macDock.privateLock.lockedOut", { time: waitText(t, result.retryAfterSec ?? 0) })
    if (result.reason === "exists") return t("macDock.privateLock.exists")
    return t("macDock.privateLock.wrong")
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (busy) return
    setError(null)
    try {
      if (mode === "unlock") {
        if (!PIN_PATTERN.test(pin)) return setError(t("macDock.privateLock.invalid"))
        const result = await unlock.mutateAsync({ pin })
        if (!result.ok) { setPin(""); return setError(refusal(result)) }
      } else {
        if (mode === "change" && !PIN_PATTERN.test(current)) return setError(t("macDock.privateLock.invalid"))
        if (!PIN_PATTERN.test(pin)) return setError(t("macDock.privateLock.invalid"))
        if (pin !== again) return setError(t("macDock.privateLock.mismatch"))
        const result = mode === "setup" ? await setup.mutateAsync({ pin }) : await change.mutateAsync({ current, next: pin })
        if (!result.ok) { if (mode === "change") setCurrent(""); return setError(refusal(result)) }
      }
      // Only what opening a project needs. The rest reloads behind it: a slow query (the engines' model list) held the dialog for 20 s
      await Promise.all([utils.projects.privateLockStatus.invalidate(), utils.projects.list.invalidate()])
      onOpenChange(false)
      onDone?.()
      void utils.invalidate()
    } catch {
      setError(t("macDock.privateLock.failed"))
    }
  }

  const field = (id: string, label: string, value: string, set: (value: string) => void, ref?: React.Ref<HTMLInputElement>) => (
    <label className="flex flex-col gap-1 text-meta text-muted-foreground" htmlFor={id}>
      {label}
      <Input
        id={id} ref={ref} type="password" inputMode="numeric" autoComplete="off" maxLength={6} value={value}
        onChange={(event) => set(digits(event.target.value))}
        className="h-9 text-center text-lead tracking-[0.5em]"
      />
    </label>
  )
  const title = mode === "unlock" ? t("macDock.privateLock.unlockTitle") : mode === "setup" ? t("macDock.privateLock.setupTitle") : t("macDock.privateLock.changeTitle")
  const hint = mode === "unlock" ? t("macDock.privateLock.unlockHint") : mode === "setup" ? t("macDock.privateLock.setupHint") : t("macDock.privateLock.changeHint")
  const action = mode === "unlock" ? t("macDock.privateLock.unlock") : mode === "setup" ? t("macDock.privateLock.create") : t("common.save")

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xs gap-3">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><Lock className="h-4 w-4" />{title}</DialogTitle>
          <DialogDescription>{hint}</DialogDescription>
        </DialogHeader>
        <form onSubmit={(event) => void submit(event)} className="flex flex-col gap-2.5">
          {mode === "change" && field("private-pin-current", t("macDock.privateLock.current"), current, setCurrent, first)}
          {field("private-pin", mode === "change" ? t("macDock.privateLock.next") : t("macDock.privateLock.code"), pin, setPin, mode === "change" ? undefined : first)}
          {mode !== "unlock" && field("private-pin-again", t("macDock.privateLock.again"), again, setAgain)}
          {error && <p role="alert" className="text-meta text-negative">{error}</p>}
          <div className="flex justify-end gap-2 pt-1">
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>{t("common.cancel")}</Button>
            <Button type="submit" disabled={busy}>{action}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export interface PrivateGate {
  lock: PrivateLockState
  /** Runs `then` now when the private projects are open; otherwise asks for the code (or asks to create one) first. */
  request: (then?: () => void) => void
  /** Render once in the screen. */
  dialog: ReactNode
}

export function usePrivateGate(): PrivateGate {
  const lock = usePrivateLock()
  const [mode, setMode] = useState<DialogMode | null>(null)
  const after = useRef<(() => void) | undefined>(undefined)
  const request = useCallback((then?: () => void) => {
    if (lock.access) { then?.(); return }
    after.current = then
    setMode(lock.configured ? "unlock" : "setup")
  }, [lock.access, lock.configured])
  const lastMode = useRef<DialogMode>("unlock")
  if (mode) lastMode.current = mode
  const dialog = <PrivateLockDialog mode={lastMode.current} open={mode !== null} onOpenChange={(open) => { if (!open) setMode(null) }} onDone={() => { const run = after.current; after.current = undefined; run?.() }} />
  return { lock, request, dialog }
}
