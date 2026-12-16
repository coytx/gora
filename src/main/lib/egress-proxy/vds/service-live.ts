/** The process-wide VDS setup service: real SSH, the profile's stores, the live egress-proxy manager. */
import { Agent, fetch as undiciFetch } from "undici"
import * as kv from "../../db/kv"
import { getProviderCredentialService } from "../../provider-credentials"
import { getEgressProxy } from "../service"
import { parseIpAnswer } from "../manager"
import { VdsError } from "../../../../shared/vds-setup"
import { connectSsh, generateProxyCredentials, generateVdsKeyPair, randomProxyPort } from "./ssh"
import type { VdsRecord, VdsSecrets, VdsSetupDeps, VdsStore } from "./setup"
import { VdsSetupService } from "./service"

const KV_KEY = "vds_setup"

function loadRecord(): VdsRecord | null {
  try {
    const stored = kv.getJson<Partial<VdsRecord>>(KV_KEY)
    if (!stored || typeof stored.host !== "string" || !stored.host) return null
    return {
      host: stored.host, port: stored.port ?? 22, user: stored.user ?? "root", proxyPort: stored.proxyPort ?? 0, osName: stored.osName ?? "",
      egressIp: stored.egressIp ?? "", hostKeyFingerprint: stored.hostKeyFingerprint ?? "", ready: !!stored.ready, updatedAt: stored.updatedAt ?? 0,
    }
  } catch {
    return null
  }
}

const store: VdsStore = {
  async load() {
    const record = loadRecord()
    const secrets = (await getProviderCredentialService().getSecrets()).vdsAccess
    return record && secrets ? { record, secrets } : null
  },
  async save(record, secrets: VdsSecrets) {
    const credentials = getProviderCredentialService()
    if (!credentials.encryptionAvailable) throw new VdsError("NO_ENCRYPTION")
    await credentials.setVdsAccess(secrets)
    const back = (await credentials.getSecrets()).vdsAccess
    if (!back || back.privateKey !== secrets.privateKey || back.proxyPassword !== secrets.proxyPassword) throw new VdsError("STORE_FAILED")
    kv.setJson(KV_KEY, record)
  },
  async clear() {
    await getProviderCredentialService().setVdsAccess(null)
    kv.remove(KV_KEY)
  },
}

/** This machine's public IPv4, asked directly (a fresh agent, not the global dispatcher that may already be the proxy). */
async function detectEgressIp(): Promise<string | null> {
  const agent = new Agent()
  try {
    const response = await undiciFetch("https://api.ipify.org", { dispatcher: agent, signal: AbortSignal.timeout(8_000) })
    return parseIpAnswer(await response.text())
  } catch {
    return null
  } finally {
    void agent.close().catch(() => undefined)
  }
}

function runDeps(): VdsSetupDeps {
  const egress = getEgressProxy()
  return {
    connect: connectSsh,
    store,
    egress: {
      apply: (url, username, password) => egress.configure({ url, username, password }),
      check: () => egress.check(),
      setEnabled: (enabled) => egress.setEnabled(enabled),
      clear: () => egress.configure({ url: "" }),
    },
    generateKeyPair: generateVdsKeyPair,
    generateProxyCredentials,
    randomPort: randomProxyPort,
    detectEgressIp,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: Date.now,
  }
}

let service: VdsSetupService | null = null

export function getVdsSetup(): VdsSetupService {
  if (!service) {
    service = new VdsSetupService({ runDeps, loadRecord, encryptionAvailable: () => getProviderCredentialService().encryptionAvailable })
  }
  return service
}
