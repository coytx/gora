/**
 * The automatic VDS setup (and its removal) as plain functions over a `VdsSession`. No electron, no ssh2 here:
 * the connection, the secret store and the egress settings come in through `VdsSetupDeps`, so the tests run the
 * whole sequence against a scripted session.
 *
 * Order matters and is the lockout guard: the private key is stored (and read back) BEFORE its public half goes to
 * the VDS; password login is switched off only after that key logged in on a FRESH connection; and the password
 * is used for the first connection only: it is never stored and the job keeps no reference to it afterwards.
 */
import { VdsError, vdsProxyUrl, type VdsErrorCode, type VdsSetupInput, type VdsStepId } from "../../../../shared/vds-setup"
import type { VdsConnector, VdsKeyPair, VdsSession } from "./ssh"
import {
  authorizeKeyScript, detectScript, disablePasswordScript, firewallScript, parseFacts, proxyScript,
  removeFirewallScript, removeProxyScript, type FirewallScriptInput,
} from "./scripts"

export interface VdsRecord {
  host: string
  port: number
  user: string
  proxyPort: number
  osName: string
  egressIp: string
  hostKeyFingerprint: string
  ready: boolean
  updatedAt: number
}

export interface VdsSecrets {
  /** OpenSSH private key Gora logs in to the VDS with. */
  privateKey: string
  publicKey: string
  proxyUsername: string
  proxyPassword: string
}

export interface VdsStore {
  load(): Promise<{ record: VdsRecord; secrets: VdsSecrets } | null>
  /** Must have read the secrets back before it resolves; a store that cannot keep them throws. */
  save(record: VdsRecord, secrets: VdsSecrets): Promise<void>
  clear(): Promise<void>
}

export interface VdsEgressControl {
  /** Sets `socks5h://host:port` and the proxy login (encrypted), leaves the toggle as it is. */
  apply(url: string, username: string, password: string): Promise<void>
  check(): Promise<{ ip: string } | { error: string }>
  setEnabled(enabled: boolean): Promise<void>
  /** Clears the proxy address and login. */
  clear(): Promise<void>
}

export interface VdsReporter {
  begin(step: VdsStepId): void
  done(step: VdsStepId, info?: string): void
  fail(step: VdsStepId, error: VdsError): void
}

export interface VdsSetupDeps {
  connect: VdsConnector
  store: VdsStore
  egress: VdsEgressControl
  generateKeyPair(): VdsKeyPair
  generateProxyCredentials(): { username: string; password: string }
  randomPort(): number
  /** The public IPv4 of this machine when the VDS could not tell (IPv6 client); null when unknown. */
  detectEgressIp(): Promise<string | null>
  sleep(ms: number): Promise<void>
  now(): number
}

const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/

/** Runs a script on the VDS: stdin goes to a 0600 temp file (nothing in a process list), the script's own stdin is empty. */
const RUNNER = String.raw`f=$(mktemp) && cat > "$f" && bash "$f" < /dev/null; rc=$?; rm -f "$f"; exit $rc`

export async function runScript(session: VdsSession, script: string, timeoutMs = 1_800_000) {
  return session.exec(RUNNER, { stdin: script, timeoutMs })
}

function tail(result: { stdout: string; stderr: string }): string {
  return (result.stderr.trim() || result.stdout.trim()).slice(-400)
}

function scrubber(secrets: Array<string | undefined>) {
  const list = secrets.filter((value): value is string => !!value && value.length >= 4)
  return (text: string) => list.reduce((acc, secret) => acc.split(secret).join("***"), text)
}

async function stepOf<T>(report: VdsReporter, id: VdsStepId, run: () => Promise<{ value: T; info?: string }>): Promise<T> {
  report.begin(id)
  try {
    const { value, info } = await run()
    report.done(id, info)
    return value
  } catch (error) {
    const wrapped = error instanceof VdsError ? error : new VdsError("INTERNAL", error instanceof Error ? error.message.slice(0, 200) : "")
    report.fail(id, wrapped)
    throw wrapped
  }
}

export interface VdsSetupResult { ip: string; host: string; proxyPort: number }

export async function runVdsSetup(deps: VdsSetupDeps, rawInput: VdsSetupInput, report: VdsReporter): Promise<VdsSetupResult> {
  // The password lives in this closure only; it is dropped in `finally`.
  let input: VdsSetupInput | null = { ...rawInput }
  const scrub = scrubber([input.password, input.privateKey])
  const sessions: VdsSession[] = []
  try {
    const known = await deps.store.load()
    if (known && (known.record.host !== input.host || known.record.port !== input.port || known.record.user !== input.user)) {
      throw new VdsError("OTHER_VDS", known.record.host)
    }
    let secrets = known?.secrets ?? null
    let record = known?.record ?? null

    // 1. connect: key first when we already hold one for this VDS, then what the owner typed.
    const { session, facts, osName } = await stepOf(report, "connect", async () => {
      let opened: VdsSession | null = null
      let keyError: VdsError | null = null
      if (secrets && record) {
        try {
          opened = await deps.connect({ host: input!.host, port: input!.port, username: input!.user, privateKey: secrets.privateKey, pinnedFingerprint: record.hostKeyFingerprint })
        } catch (error) {
          keyError = error instanceof VdsError ? error : new VdsError("UNREACHABLE")
          if (keyError.code === "UNREACHABLE") throw keyError
        }
      }
      if (!opened) {
        const typedKey = input!.privateKey?.trim()
        if (typedKey) opened = await deps.connect({ host: input!.host, port: input!.port, username: input!.user, privateKey: typedKey })
        else if (input!.password) opened = await deps.connect({ host: input!.host, port: input!.port, username: input!.user, password: input!.password })
        else throw keyError ?? new VdsError("NO_AUTH")
      }
      sessions.push(opened)
      const detected = await runScript(opened, detectScript(), 60_000)
      if (detected.code !== 0) throw new VdsError("UNREACHABLE", scrub(tail(detected)))
      const facts = parseFacts(detected.stdout)
      if (facts.uid !== "0") throw new VdsError("NOT_ROOT", facts.uid ?? "")
      const family = `${facts.os_id ?? ""} ${facts.os_like ?? ""}`.toLowerCase()
      if (!facts.apt || !/\b(debian|ubuntu)\b/.test(family)) throw new VdsError("OS_UNSUPPORTED", facts.os_name || facts.os_id || "unknown")
      return { value: { session: opened, facts, osName: facts.os_name || facts.os_id || "" }, info: facts.os_name || facts.os_id }
    })
    // the address the VDS sees us from is the one the proxy must accept
    let egressIp = IPV4.test(facts.ssh_client ?? "") ? facts.ssh_client! : null
    if (!egressIp) egressIp = await deps.detectEgressIp()
    if (!egressIp || !IPV4.test(egressIp)) throw new VdsError("NO_EGRESS_IP")
    const hostKey = session.hostKeyFingerprint

    // Identity first: both halves are stored (and read back) before anything is installed on the VDS.
    if (!secrets) {
      const key = deps.generateKeyPair()
      const proxy = deps.generateProxyCredentials()
      secrets = { privateKey: key.privateKey, publicKey: key.publicKey, proxyUsername: proxy.username, proxyPassword: proxy.password }
    }
    let proxyPort = record?.proxyPort ?? deps.randomPort()
    const persist = async (ready: boolean) => {
      record = { host: input!.host, port: input!.port, user: input!.user, proxyPort, osName, egressIp: egressIp!, hostKeyFingerprint: hostKey, ready, updatedAt: deps.now() }
      try { await deps.store.save(record, secrets!) } catch (error) { throw error instanceof VdsError ? error : new VdsError("STORE_FAILED") }
    }
    await persist(false)

    // 2. proxy
    await stepOf(report, "proxy", async () => {
      for (let attempt = 0; ; attempt++) {
        const result = await runScript(session, proxyScript({ user: secrets!.proxyUsername, password: secrets!.proxyPassword, port: proxyPort, egressIp: egressIp! }))
        if (result.code === 0) return { value: undefined, info: `${parseFacts(result.stdout).server ?? "socks5"} :${proxyPort}` }
        if (result.code === 20 && attempt < 3) { proxyPort = deps.randomPort(); await persist(false); continue }
        throw new VdsError(result.code === 20 ? "PORT_BUSY" : "PROXY_FAILED", scrub(tail(result)))
      }
    })

    // 3. firewall + unattended upgrades
    await stepOf(report, "firewall", async () => {
      const args: FirewallScriptInput = { sshPort: input!.port, proxyPort, egressIp: egressIp! }
      const result = await runScript(session, firewallScript(args))
      if (result.code !== 0) throw new VdsError("FIREWALL_FAILED", scrub(tail(result)))
      return { value: undefined, info: egressIp! }
    })

    // 4. key, verified on a fresh connection, and only then password login off
    await stepOf(report, "key", async () => {
      const installed = await runScript(session, authorizeKeyScript(secrets!.publicKey), 60_000)
      if (installed.code !== 0) throw new VdsError("KEY_INSTALL_FAILED", scrub(tail(installed)))
      await assertKeyLogin(deps, input!, secrets!, hostKey)
      const disabled = await runScript(session, disablePasswordScript(), 120_000)
      if (disabled.code !== 0) throw new VdsError("SSHD_FAILED", scrub(tail(disabled)))
      return { value: undefined }
    })

    // 5. verify: key still works after the reload, the password is refused, the proxy answers
    const ip = await stepOf(report, "verify", async () => {
      await assertKeyLogin(deps, input!, secrets!, hostKey)
      if (input!.password) {
        try {
          const probe = await deps.connect({ host: input!.host, port: input!.port, username: input!.user, password: input!.password })
          probe.close()
          throw new VdsError("PASSWORD_STILL_ON")
        } catch (error) {
          if (error instanceof VdsError && error.code === "PASSWORD_STILL_ON") throw error
          if (error instanceof VdsError && error.code === "UNREACHABLE") throw error
          // AUTH_FAILED (or any other refusal) is exactly what we want
        }
      }
      await deps.egress.apply(vdsProxyUrl(input!.host, proxyPort), secrets!.proxyUsername, secrets!.proxyPassword)
      let last = ""
      for (let attempt = 0; attempt < 6; attempt++) {
        const result = await deps.egress.check()
        if ("ip" in result) { await deps.egress.setEnabled(true); return { value: result.ip, info: result.ip } }
        last = result.error
        await deps.sleep(2_000)
      }
      throw new VdsError("CHECK_FAILED", scrub(last))
    })

    await stepOf(report, "done", async () => {
      await persist(true)
      return { value: undefined }
    })
    return { ip, host: input.host, proxyPort }
  } finally {
    for (const session of sessions) session.close()
    input = null
  }
}

async function assertKeyLogin(deps: VdsSetupDeps, input: VdsSetupInput, secrets: VdsSecrets, hostKey: string): Promise<void> {
  let fresh: VdsSession
  try {
    fresh = await deps.connect({ host: input.host, port: input.port, username: input.user, privateKey: secrets.privateKey, pinnedFingerprint: hostKey })
  } catch (error) {
    throw new VdsError("KEY_LOGIN_FAILED", error instanceof VdsError ? error.code : "")
  }
  try {
    const result = await fresh.exec("echo gora-key-ok", { timeoutMs: 20_000 })
    if (result.code !== 0 || !result.stdout.includes("gora-key-ok")) throw new VdsError("KEY_LOGIN_FAILED")
  } finally {
    fresh.close()
  }
}

export interface VdsRemoveOptions {
  /** Do not touch the VDS: only forget everything stored here (the VDS is gone or unreachable). */
  forget: boolean
}

/**
 * «Отключить и удалить с VDS»: the toggle goes off first (nothing may route into a dying proxy), then the proxy,
 * its user, its config and the firewall rule are removed from the VDS. SSH stays as it is and the access key stays
 * stored: password login is off, the key is the only way back in. `forget` wipes it all locally instead.
 */
export async function runVdsRemove(deps: VdsSetupDeps, options: VdsRemoveOptions, report: VdsReporter): Promise<void> {
  const known = await deps.store.load()
  if (!known) throw new VdsError("NOT_CONFIGURED")
  const { record, secrets } = known
  let session: VdsSession | null = null
  try {
    await stepOf(report, "connect", async () => {
      await deps.egress.setEnabled(false).catch(() => undefined)
      if (options.forget) return { value: undefined, info: "" }
      session = await deps.connect({ host: record.host, port: record.port, username: record.user, privateKey: secrets.privateKey, pinnedFingerprint: record.hostKeyFingerprint })
      return { value: undefined, info: record.host }
    })
    await stepOf(report, "proxy", async () => {
      if (!session) return { value: undefined }
      const result = await runScript(session, removeProxyScript({ user: secrets.proxyUsername, port: record.proxyPort }))
      if (result.code !== 0) throw new VdsError("REMOVE_FAILED", scrubber([secrets.proxyPassword])(tail(result)))
      return { value: undefined }
    })
    await stepOf(report, "firewall", async () => {
      if (!session) return { value: undefined }
      const result = await runScript(session, removeFirewallScript({ port: record.proxyPort }), 120_000)
      if (result.code !== 0) throw new VdsError("REMOVE_FAILED", tail(result))
      return { value: undefined }
    })
    await stepOf(report, "local", async () => {
      await deps.egress.clear()
      if (options.forget) await deps.store.clear()
      else await deps.store.save({ ...record, ready: false, updatedAt: deps.now() }, secrets)
      return { value: undefined }
    })
  } finally {
    (session as VdsSession | null)?.close()
  }
}

export type { VdsErrorCode }
