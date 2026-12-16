import { getGlobalDispatcher, setGlobalDispatcher } from "undici"
import * as kv from "../db/kv"
import { getProviderCredentialService } from "../provider-credentials"
import { getRunRegistry } from "../runs/registry"
import { resetShellEnvironmentCache } from "../git/shell-env"
import { EgressProxyManager, EMPTY_EGRESS_PROXY, type StoredEgressProxy } from "./manager"

const KV_KEY = "egress_proxy"

let manager: EgressProxyManager | null = null

function load(): StoredEgressProxy {
  try {
    const stored = kv.getJson<Partial<StoredEgressProxy>>(KV_KEY)
    return { ...EMPTY_EGRESS_PROXY, ...(stored ?? {}) }
  } catch {
    return { ...EMPTY_EGRESS_PROXY }
  }
}

/** The process-wide manager: settings in the profile's key/value store, credentials in the encrypted provider store. */
export function getEgressProxy(): EgressProxyManager {
  if (!manager) {
    manager = new EgressProxyManager({
      load,
      save: (value) => kv.setJson(KV_KEY, value),
      credentials: async () => {
        const stored = (await getProviderCredentialService().getSecrets()).egressProxy
        return { username: stored?.username ?? "", password: stored?.password ?? "" }
      },
      setCredentials: (value) => getProviderCredentialService().setEgressProxyAuth(value),
      encryptionAvailable: () => getProviderCredentialService().encryptionAvailable,
      listActiveRuns: () => {
        try {
          return getRunRegistry().listActive().map((run) => ({ id: run.id, provider: run.provider, startedAt: run.startedAt ?? run.acceptedAt }))
        } catch {
          return []
        }
      },
      getGlobalDispatcher,
      setGlobalDispatcher,
      onEnvChanged: resetShellEnvironmentCache,
    })
  }
  return manager
}

/** Called once where the profile lives (server and desktop main), after the profile database is open. */
export async function initEgressProxy(): Promise<void> {
  try {
    await getEgressProxy().init()
  } catch (error) {
    console.warn("[egress-proxy] could not apply the saved settings:", error instanceof Error ? error.message : error)
  }
}
