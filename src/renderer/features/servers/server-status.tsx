import { trpc } from "../../lib/trpc"
import { translate, useT } from "../../lib/i18n"
import type { Translate } from "../../../shared/i18n"
import type { ServerStatus } from "../../../main/lib/servers/types"

const STATUS_KEYS: Record<ServerStatus, string> = {
  unknown: "settings.servers.status.unknown",
  reachable: "settings.servers.status.reachable",
  unreachable: "settings.servers.status.unreachable",
  "auth-failed": "settings.servers.status.authFailed",
  "host-key-changed": "settings.servers.status.hostKeyChanged",
  "host-key-unpinned": "settings.servers.status.hostKeyUnpinned",
  "secret-unavailable": "settings.servers.status.secretUnavailable",
}

/** The label of a status in the current language; an unknown status shows as is. */
export function serverStatusLabel(status: ServerStatus, t: Translate = translate): string {
  const key = STATUS_KEYS[status]
  return key ? t(key) : status
}

const DOT: Record<ServerStatus, string> = {
  unknown: "bg-muted-foreground/40",
  reachable: "bg-green-500",
  unreachable: "bg-red-500",
  "auth-failed": "bg-red-500",
  "host-key-changed": "bg-red-500",
  "host-key-unpinned": "bg-yellow-500",
  "secret-unavailable": "bg-yellow-500",
}

export function StatusDot({ status }: { status: ServerStatus }) {
  const t = useT()
  return <span className={`w-2 h-2 rounded-full shrink-0 ${DOT[status] ?? DOT.unknown}`} title={serverStatusLabel(status, t)} />
}

export function ServerStatusBadge({ status, detail }: { status: ServerStatus; detail?: string | null }) {
  const t = useT()
  return (
    <span className="inline-flex items-center gap-2 text-meta text-muted-foreground" title={detail ?? undefined}>
      <StatusDot status={status} />
      {serverStatusLabel(status, t)}
    </span>
  )
}

/** One subscription that keeps every servers.* query fresh. Mount once per pane. */
export function useServersLive() {
  const utils = trpc.useUtils()
  trpc.servers.onChanged.useSubscription(undefined, {
    onData: () => {
      void utils.servers.list.invalidate()
      void utils.servers.get.invalidate()
      void utils.servers.listForProject.invalidate()
      void utils.servers.projectsForServer.invalidate()
    },
  })
}
