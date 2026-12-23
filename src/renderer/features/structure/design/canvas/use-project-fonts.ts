import { trpc } from "../../../../lib/trpc"
import { probeFailed, useRefetchOnRev, useStructurePollOptions } from "../../structure-poll"

/** The project's downloaded fonts: megabytes of `@font-face`, fetched again only when the probe says they changed. */
export function useProjectFonts(projectId: string, enabled = true) {
  const probe = trpc.designFigma.fontCss.useQuery({ projectId, revOnly: true }, { enabled, ...useStructurePollOptions(30_000) })
  const query = trpc.designFigma.fontCss.useQuery({ projectId }, { enabled, retry: false, staleTime: probeFailed(probe) ? 30_000 : 600_000 })
  useRefetchOnRev(`fontCss:${projectId}`, probe.data, query.refetch)
  return query
}
