import { trpc } from "../../../lib/trpc"

/**
 * Where a project's folder sits on the server's shared drive («workspaces/app»), or null when it does not (a folder
 * on this Mac, a phone, a project the drive does not serve). With a drive path the dock edits files through the file
 * manager (autosave, conflicts); without one the read-only viewer stays.
 */
export function useProjectDrive(projectPath: string | null): string | null {
  const query = trpc.fileManager.projectRoot.useQuery(
    { absolutePath: projectPath ?? "" },
    { enabled: Boolean(projectPath), staleTime: 5 * 60_000, retry: false, refetchOnWindowFocus: false },
  )
  return query.data?.path ?? null
}

/** The drive path of `absolutePath` inside the project (null when it lies outside it or has no drive path). */
export function driveFileOf(drive: string | null, projectPath: string | null, absolutePath: string | null): string | null {
  if (!drive || !projectPath || !absolutePath || !absolutePath.startsWith(`${projectPath}/`)) return null
  return `${drive}/${absolutePath.slice(projectPath.length + 1)}`
}
