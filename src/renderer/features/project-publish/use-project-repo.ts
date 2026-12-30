/**
 * The repository of a project for the rows that name it. The folder itself is asked: an agent may have added the address, and
 * the project's own record would still say «Не опубликован». Until it answers (and for a member, who may not ask) the record is shown.
 */
import type { ProjectRepoState } from "../../../shared/project-publish"
import { trpc } from "../../lib/trpc"

export interface KnownRepo { fullName: string | null; service: string | null; webUrl: string | null }

export function useProjectRepo(projectId: string, record: KnownRepo, isOwner: boolean): KnownRepo {
  const query = trpc.projectPublish.state.useQuery({ projectId }, { enabled: isOwner, retry: false, staleTime: 10_000 })
  const state = query.data as ProjectRepoState | undefined
  if (!state) return record
  return state.remote ? { fullName: state.remote.fullName || state.remote.host || null, service: state.remote.service, webUrl: state.remote.webUrl } : { fullName: null, service: null, webUrl: null }
}
