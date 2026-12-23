import { useMemo } from "react"
import { trpc } from "../../../lib/trpc"
import { driftCounts, emptyDesignScan, isEmptyScan } from "../../../../shared/design-scan"
import { STRUCTURE_POLL, useStructurePollOptions } from "../structure-poll"

/** The last code scan of a project against its design; the empty scan until one exists. */
export function useDesignScan(projectId: string | null) {
  // the query input must be a string even when disabled
  const query = trpc.design.scan.useQuery({ projectId: projectId ?? "" }, { enabled: projectId !== null, ...useStructurePollOptions(STRUCTURE_POLL.get) })
  const scan = useMemo(() => query.data ?? emptyDesignScan(), [query.data])
  const counts = useMemo(() => driftCounts(scan), [scan])
  return { scan, isLoading: query.isLoading, isError: query.isError, empty: isEmptyScan(scan), drift: scan.drift, driftCounts: counts }
}
