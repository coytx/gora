import { TRPCError } from "@trpc/server"
import type { ExecutorLocalState } from "../../../../shared/executor-protocol/local-api"
import type { ExecutorEndpoint } from "../../../../server/mac-executor/endpoint"
import type { SharedIndex } from "../../../../server/finder/shared-files-native"
import type { FileManager } from "../../../../server/file-manager/core"
import type { PrivateFinderService } from "../../finder/private-volume"
import type { GoraDriveService } from "../../../bootstrap/gora-drive"
import { tm } from "../../i18n"

let executorEndpoint: ExecutorEndpoint | undefined
let sharedFiles: SharedIndex | undefined
let privateFinder: PrivateFinderService | null = null

/** Composition roots install services only after their authenticated runtime
 * has started. Importing the router never opens a DB, volume or key store. */
export function setServerExecutorEndpoint(endpoint: ExecutorEndpoint | undefined): void { executorEndpoint = endpoint }
export function getServerExecutorEndpoint(): ExecutorEndpoint | undefined { return executorEndpoint }
export function setSharedFileIndex(index: SharedIndex | undefined): void { sharedFiles = index }
export function getSharedFileIndex(): SharedIndex {
  if (!sharedFiles) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Shared files are not configured for this runtime" })
  return sharedFiles
}
export function setPrivateFinder(service: PrivateFinderService | null): void { privateFinder = service }
export function getPrivateFinder(): PrivateFinderService | null { return privateFinder }
let goraDrive: GoraDriveService | null = null
export function setGoraDrive(service: GoraDriveService | null): void { goraDrive = service }
export function getGoraDrive(): GoraDriveService | null { return goraDrive }

let localExecutorStatus: (() => ExecutorLocalState) | undefined
export function setLocalExecutorStatus(getter: (() => ExecutorLocalState) | undefined): void { localExecutorStatus = getter }
export function getLocalExecutorStatus(): ExecutorLocalState | undefined { return localExecutorStatus?.() }

let fileManager: FileManager | undefined
export function setFileManager(manager: FileManager | undefined): void { fileManager = manager }
export function getFileManager(): FileManager {
  if (!fileManager) throw new TRPCError({ code: "PRECONDITION_FAILED", message: tm("srvConnection.runtimeServices.filesOnServer") })
  return fileManager
}
