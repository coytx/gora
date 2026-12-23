import { useMemo } from "react"
import { trpc } from "../../../../lib/trpc"
import { emptyLinks, indexLinks } from "../../../../../shared/design-links"
import { STRUCTURE_POLL, useProbedOptions, useRefetchOnRev, useStructurePollOptions } from "../../structure-poll"

/**
 * The links layer of a project (screen → request → table), with the index the view and the panel read it through. The view and the
 * detail panel both call this: they share one query, so the layer is fetched once.
 */
export function useDesignLinks(projectId: string | null) {
  // the query input must be a string even when disabled
  const enabled = projectId !== null
  const probe = trpc.design.links.useQuery({ projectId: projectId ?? "", revOnly: true }, { enabled, ...useStructurePollOptions(STRUCTURE_POLL.get) })
  const query = trpc.design.links.useQuery({ projectId: projectId ?? "" }, { enabled, ...useProbedOptions(probe, STRUCTURE_POLL.get) })
  useRefetchOnRev(`design.links:${projectId}`, probe.data, query.refetch)
  const wire = useMemo(() => query.data ?? emptyLinks(), [query.data])
  const index = useMemo(() => indexLinks(wire), [wire])
  return { wire, index, isLoading: query.isLoading, isError: query.isError, loaded: query.data !== undefined }
}
