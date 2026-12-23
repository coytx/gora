import { trpc } from "../../lib/trpc"
import { STRUCTURE_POLL, useProbedOptions, useRefetchOnRev, useStructurePollOptions } from "./structure-poll"

/** `design.get` of a project: a cheap probe is polled, the answer itself is fetched when the probe says it changed. */
export function useDesignSnapshot(projectId: string, enabled = true) {
  const probe = trpc.design.get.useQuery({ projectId, revOnly: true }, { enabled, ...useStructurePollOptions(STRUCTURE_POLL.get) })
  const query = trpc.design.get.useQuery({ projectId }, { enabled, ...useProbedOptions(probe, STRUCTURE_POLL.get) })
  useRefetchOnRev(`design.get:${projectId}`, probe.data, query.refetch)
  return query
}
