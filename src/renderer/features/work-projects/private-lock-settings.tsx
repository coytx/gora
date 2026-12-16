/**
 * «Код приватных проектов» in the project settings: change the code (needs the current one) or, when it is forgotten, reset it.
 * A reset is only possible here, on the owner's own device, and says what it does before it does it.
 */
import { useState } from "react"
import { toast } from "sonner"
import { Lock } from "../../icons/gora"
import { Button } from "../../components/ui/button"
import { confirmDialog } from "../../components/ui/confirm-dialog"
import { trpc } from "../../lib/trpc"
import { useT } from "../../lib/i18n"
import { isElectronApp } from "../mobile-shell/viewport"
import { PrivateLockDialog } from "./private-lock"

export function PrivateLockSettings() {
  const t = useT()
  const utils = trpc.useUtils()
  const status = trpc.projects.privateLockStatus.useQuery(undefined, { staleTime: 10_000, retry: false })
  const reset = trpc.projects.privateLockReset.useMutation()
  const [changing, setChanging] = useState(false)
  if (!status.data?.owner || !status.data.configured) return null

  const forgot = async () => {
    const ok = await confirmDialog({
      title: t("macDock.privateLock.resetTitle"),
      description: t("macDock.privateLock.resetBody"),
      confirmText: t("macDock.privateLock.reset"),
    })
    if (!ok) return
    try {
      await reset.mutateAsync({ confirm: true })
      await utils.invalidate()
      toast.success(t("macDock.privateLock.resetDone"))
    } catch {
      toast.error(t("macDock.privateLock.failed"))
    }
  }

  return (
    <div className="mb-3 flex items-center gap-2 text-caption text-muted-foreground" data-private-lock-settings="">
      <Lock className="h-4 w-4 shrink-0" />
      <span className="min-w-0 flex-1 truncate">{t("macDock.privateLock.settingsLabel")}</span>
      <Button type="button" variant="ghost" size="sm" onClick={() => setChanging(true)}>{t("macDock.privateLock.change")}</Button>
      {/* The server only resets from the local desktop window; phone and web clients never get the button */}
      {isElectronApp() && <Button type="button" variant="ghost" size="sm" disabled={reset.isPending} onClick={() => void forgot()}>{t("macDock.privateLock.forgot")}</Button>}
      <PrivateLockDialog mode="change" open={changing} onOpenChange={setChanging} />
    </div>
  )
}
