import type { IpcRenderer } from "electron"
import type { MacExecutorBridge, ExecutorLocalState } from "../shared/executor-protocol/local-api"

/** Expose this object as window.macExecutor in the trusted preload only. Raw
 * channel names, Electron event objects and command/grant internals stay private. */
export function createMacExecutorPreloadBridge(ipc: Pick<IpcRenderer, "invoke" | "on" | "removeListener">): MacExecutorBridge {
  return {
    getState: () => ipc.invoke("executor:get-state"),
    decide: input => ipc.invoke("executor:access-decision", input),
    stop: id => ipc.invoke("executor:stop", id),
    stopService: id => ipc.invoke("executor:stop-service", id),
    dismissService: id => ipc.invoke("executor:dismiss-service", id),
    setEnabled: enabled => ipc.invoke("executor:set-enabled", enabled),
    restoreAccess: () => ipc.invoke("executor:restore"),
    pair: () => ipc.invoke("executor:pair"),
    unpair: () => ipc.invoke("executor:unpair"),
    openPermission: permission => ipc.invoke("executor:open-permission", permission),
    checkPermissions: () => ipc.invoke("executor:check-permissions"),
    finishPermission: () => ipc.invoke("executor:finish-permission"),
    acknowledgeStoppedWork: (grantId, workId) => ipc.invoke("executor:acknowledge-stopped-work", { grantId, workId }),
    runHandoff: id => ipc.invoke("executor:run-handoff", id),
    finishHandoff: id => ipc.invoke("executor:finish-handoff", id),
    onOpenSettings: callback => { const listener = () => callback(); ipc.on("executor:open-settings", listener); return () => { ipc.removeListener("executor:open-settings", listener) } },
    onState: callback => { const listener = (_event: unknown, state: ExecutorLocalState) => callback(state); ipc.on("executor:state", listener); return () => { ipc.removeListener("executor:state", listener) } },
  }
}
