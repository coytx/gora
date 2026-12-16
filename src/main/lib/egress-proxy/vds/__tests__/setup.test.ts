import { spawnSync } from "node:child_process"
import { describe, expect, it } from "vitest"
import { VdsError, type VdsSetupInput } from "../../../../../shared/vds-setup"
import type { VdsConnectOptions, VdsSession } from "../ssh"
import { authorizeKeyScript, detectScript, disablePasswordScript, firewallScript, proxyScript, removeFirewallScript, removeProxyScript, scriptName } from "../scripts"
import { runVdsRemove, runVdsSetup, type VdsRecord, type VdsReporter, type VdsSecrets, type VdsSetupDeps } from "../setup"
import { VdsSetupService } from "../service"

const PASSWORD = "hunter2-vds-password"
const EGRESS = "198.51.100.7"

interface FakeOptions {
  osId?: string
  uid?: string
  sshClient?: string
  failScript?: Record<string, number>
  /** Key logins are refused (a broken authorized_keys, PermitRootLogin no ...). */
  refuseKeyLogin?: boolean
  /** sshd ignores the drop-in: the script reports success but password login stays on. */
  ignoreDropIn?: boolean
  /** Debian 13: no dante-server in the archive. */
  noDante?: boolean
}

/** A scripted VDS: sshd with a password and a list of authorized keys, answering the setup's scripts. */
function fakeVds(options: FakeOptions = {}) {
  const state = { passwordAuth: true, authorized: new Set<string>(), hostKey: "aa11", proxyInstalled: true, scripts: [] as string[] }
  const events: string[] = []
  const stdins: string[] = []
  const commands: string[] = []
  const connect = async (o: VdsConnectOptions): Promise<VdsSession> => {
    if (o.pinnedFingerprint && o.pinnedFingerprint !== state.hostKey) throw new VdsError("HOSTKEY_CHANGED")
    if (o.privateKey) {
      const pub = o.privateKey.replace("PRIVATE", "PUBLIC")
      events.push("connect:key")
      if (options.refuseKeyLogin || !state.authorized.has(pub)) throw new VdsError("AUTH_FAILED")
    } else {
      events.push("connect:password")
      if (!state.passwordAuth || o.password !== PASSWORD) throw new VdsError("AUTH_FAILED")
    }
    return {
      hostKeyFingerprint: state.hostKey,
      close: () => undefined,
      exec: async (command, execOptions) => {
        commands.push(command)
        if (!execOptions?.stdin) return { code: 0, stdout: command.includes("gora-key-ok") ? "gora-key-ok\n" : "", stderr: "" }
        stdins.push(execOptions.stdin)
        const name = scriptName(execOptions.stdin)
        events.push(name)
        state.scripts.push(name)
        const fail = options.failScript?.[name]
        if (fail) return { code: fail, stdout: "", stderr: `${name} failed` }
        if (name === "detect") {
          return { code: 0, stderr: "", stdout: `uid=${options.uid ?? "0"}\nhome=/root\nos_id=${options.osId ?? "debian"}\nos_like=\nos_version=12\nos_name=Debian GNU/Linux 12 (bookworm)\nssh_client=${options.sshClient ?? EGRESS}\napt=/usr/bin/apt-get\n` }
        }
        if (name === "proxy") return { code: 0, stdout: `listening=1\nserver=${options.noDante ? "microsocks" : "dante"}\n`, stderr: "" }
        if (name === "authorize-key") state.authorized.add(/KEY='(.*)'/.exec(execOptions.stdin)![1]!)
        if (name === "disable-password" && !options.ignoreDropIn) state.passwordAuth = false
        if (name === "remove-proxy") state.proxyInstalled = false
        return { code: 0, stdout: "", stderr: "" }
      },
    }
  }
  return { state, events, stdins, commands, connect }
}

function harness(vds: ReturnType<typeof fakeVds>, over: { saveFails?: boolean; checkResults?: Array<{ ip: string } | { error: string }>; detectIp?: string | null } = {}) {
  let record: VdsRecord | null = null
  let secrets: VdsSecrets | null = null
  const calls: string[] = []
  let keyCounter = 0
  const checks = [...(over.checkResults ?? [{ ip: "203.0.113.10" }])]
  const deps: VdsSetupDeps = {
    connect: vds.connect,
    store: {
      load: async () => (record && secrets ? { record, secrets } : null),
      save: async (r, s) => { if (over.saveFails) throw new VdsError("STORE_FAILED"); calls.push(`save:${r.ready ? "ready" : "pending"}`); record = r; secrets = s },
      clear: async () => { calls.push("store.clear"); record = null; secrets = null },
    },
    egress: {
      apply: async (url) => { calls.push(`egress.apply:${url}`) },
      check: async () => { calls.push("egress.check"); return checks.length > 1 ? checks.shift()! : checks[0]! },
      setEnabled: async (on) => { calls.push(`egress.enabled:${on}`) },
      clear: async () => { calls.push("egress.clear") },
    },
    generateKeyPair: () => { keyCounter += 1; return { privateKey: `PRIVATE-KEY-${keyCounter}`, publicKey: `PUBLIC-KEY-${keyCounter}` } },
    generateProxyCredentials: () => ({ username: "gabc", password: "ProxyPassW0rd" }),
    randomPort: (() => { let n = 40_000; return () => ++n })(),
    detectEgressIp: async () => (over.detectIp === undefined ? null : over.detectIp),
    sleep: async () => undefined,
    now: () => 1_000,
  }
  const log: string[] = []
  const report: VdsReporter = {
    begin: (id) => log.push(`begin:${id}`),
    done: (id, info) => log.push(`done:${id}${info ? `:${info}` : ""}`),
    fail: (id, error) => log.push(`fail:${id}:${error.code}`),
  }
  return { deps, report, log, calls, get record() { return record }, get secrets() { return secrets } }
}

const input: VdsSetupInput = { host: "203.0.113.10", port: 22, user: "root", password: PASSWORD }

describe("runVdsSetup", () => {
  it("runs the steps in order, uses the password once and never stores it", async () => {
    const vds = fakeVds()
    const h = harness(vds)
    const result = await runVdsSetup(h.deps, input, h.report)
    expect(result).toMatchObject({ ip: "203.0.113.10", host: "203.0.113.10" })
    expect(vds.events).toEqual([
      "connect:password", "detect", "proxy", "firewall", "authorize-key",
      "connect:key", "disable-password", "connect:key", "connect:password",
    ])
    expect(h.log.filter((l) => l.startsWith("begin:"))).toEqual(["begin:connect", "begin:proxy", "begin:firewall", "begin:key", "begin:verify", "begin:done"])
    expect(h.calls.filter((c) => c.startsWith("egress."))).toEqual([expect.stringMatching(/^egress\.apply:socks5h:\/\/203\.0\.113\.10:\d+$/), "egress.check", "egress.enabled:true"])
    expect(h.record?.ready).toBe(true)
    expect(vds.state.passwordAuth).toBe(false)
    // the password is nowhere: not in the secrets, the record, the reporter, the remote commands
    const everything = JSON.stringify([h.record, h.secrets, h.log, h.calls, vds.commands])
    expect(everything).not.toContain(PASSWORD)
    // and it never travelled inside a script either
    expect(vds.stdins.join("\n")).not.toContain(PASSWORD)
  })

  it("accepts the proxy from the address the VDS sees us at and only that one", async () => {
    const vds = fakeVds({ sshClient: "192.0.2.55" })
    const h = harness(vds)
    await runVdsSetup(h.deps, input, h.report)
    const proxy = vds.stdins.find((s) => scriptName(s) === "proxy")!
    const firewall = vds.stdins.find((s) => scriptName(s) === "firewall")!
    expect(proxy).toContain("EGRESS='192.0.2.55'")
    expect(firewall).toContain("EGRESS='192.0.2.55'")
    expect(h.record?.egressIp).toBe("192.0.2.55")
  })

  it("never disables password login before the key logged in on a fresh connection (lockout guard)", async () => {
    const vds = fakeVds({ refuseKeyLogin: true })
    const h = harness(vds)
    await expect(runVdsSetup(h.deps, input, h.report)).rejects.toMatchObject({ code: "KEY_LOGIN_FAILED" })
    expect(vds.events).not.toContain("disable-password")
    expect(vds.state.passwordAuth).toBe(true)
    expect(h.log).toContain("fail:key:KEY_LOGIN_FAILED")
    expect(h.calls.some((c) => c.startsWith("egress.enabled"))).toBe(false)
  })

  it("does not touch sshd when the key could not be installed", async () => {
    const vds = fakeVds({ failScript: { "authorize-key": 1 } })
    const h = harness(vds)
    await expect(runVdsSetup(h.deps, input, h.report)).rejects.toMatchObject({ code: "KEY_INSTALL_FAILED" })
    expect(vds.events).not.toContain("disable-password")
    expect(vds.state.passwordAuth).toBe(true)
  })

  it("stores the key before anything is installed, and installs nothing when it cannot be stored", async () => {
    const vds = fakeVds()
    const h = harness(vds, { saveFails: true })
    await expect(runVdsSetup(h.deps, input, h.report)).rejects.toMatchObject({ code: "STORE_FAILED" })
    expect(vds.events).toEqual(["connect:password", "detect"])

    const ok = fakeVds()
    const h2 = harness(ok)
    await runVdsSetup(h2.deps, input, h2.report)
    expect(h2.calls[0]).toBe("save:pending")
    expect(ok.events.indexOf("proxy")).toBeGreaterThan(-1)
  })

  it("refuses other systems and non-root users before changing anything", async () => {
    const centos = fakeVds({ osId: "centos" })
    const h = harness(centos)
    await expect(runVdsSetup(h.deps, input, h.report)).rejects.toMatchObject({ code: "OS_UNSUPPORTED", detail: expect.any(String) })
    expect(centos.events).toEqual(["connect:password", "detect"])
    expect(h.calls).toEqual([])

    const user = fakeVds({ uid: "1000" })
    const h2 = harness(user)
    await expect(runVdsSetup(h2.deps, input, h2.report)).rejects.toMatchObject({ code: "NOT_ROOT" })
    expect(user.events).toEqual(["connect:password", "detect"])
  })

  it("accepts Ubuntu", async () => {
    const vds = fakeVds({ osId: "ubuntu" })
    const h = harness(vds)
    await expect(runVdsSetup(h.deps, input, h.report)).resolves.toBeTruthy()
  })

  it("falls back to an IP echo when the VDS saw an IPv6 client, and fails clearly without one", async () => {
    const v6 = fakeVds({ sshClient: "2001:db8::1" })
    const h = harness(v6, { detectIp: "198.51.100.9" })
    await runVdsSetup(h.deps, input, h.report)
    expect(h.record?.egressIp).toBe("198.51.100.9")

    const none = fakeVds({ sshClient: "2001:db8::1" })
    const h2 = harness(none, { detectIp: null })
    await expect(runVdsSetup(h2.deps, input, h2.report)).rejects.toMatchObject({ code: "NO_EGRESS_IP" })
    expect(none.events).toEqual(["connect:password", "detect"])
  })

  it("is idempotent: a second run reuses the key, the login and the port, and needs no password", async () => {
    const vds = fakeVds()
    const h = harness(vds)
    await runVdsSetup(h.deps, input, h.report)
    const first = { key: h.secrets!.privateKey, port: h.record!.proxyPort, user: h.secrets!.proxyUsername, pass: h.secrets!.proxyPassword }
    vds.events.length = 0
    await runVdsSetup(h.deps, { host: input.host, port: 22, user: "root" }, h.report)
    expect(h.secrets!.privateKey).toBe(first.key)
    expect(h.secrets!.proxyPassword).toBe(first.pass)
    expect(h.record!.proxyPort).toBe(first.port)
    expect(vds.events[0]).toBe("connect:key")
    expect(vds.events).toContain("proxy")
    expect(vds.state.authorized.size).toBe(1)
    expect(h.record!.ready).toBe(true)
  })

  it("resumes after a failed step: same key, same login, same port", async () => {
    const failing = fakeVds({ failScript: { proxy: 1 } })
    const h = harness(failing)
    await expect(runVdsSetup(h.deps, input, h.report)).rejects.toMatchObject({ code: "PROXY_FAILED" })
    const key = h.secrets!.privateKey
    const port = h.record!.proxyPort
    // the same store, a healthy VDS
    const healthy = fakeVds()
    const h2 = { ...h, deps: { ...h.deps, connect: healthy.connect } }
    await runVdsSetup(h2.deps, input, h.report)
    expect(h.secrets!.privateKey).toBe(key)
    expect(h.record!.proxyPort).toBe(port)
    expect(h.record!.ready).toBe(true)
  })

  it("retries a busy proxy port with another one", async () => {
    const vds = fakeVds()
    let first = true
    const base = vds.connect
    vds.connect = async (o) => {
      const session = await base(o)
      return { ...session, exec: async (c, e) => {
        if (e?.stdin && scriptName(e.stdin) === "proxy" && first) { first = false; return { code: 20, stdout: "PORT_BUSY", stderr: "" } }
        return session.exec(c, e)
      } }
    }
    const h = harness(vds)
    await runVdsSetup(h.deps, input, h.report)
    expect(h.record!.proxyPort).toBe(40_002)
  })

  it("refuses to replace another VDS while one is configured", async () => {
    const vds = fakeVds()
    const h = harness(vds)
    await runVdsSetup(h.deps, input, h.report)
    await expect(runVdsSetup(h.deps, { ...input, host: "203.0.113.99" }, h.report)).rejects.toMatchObject({ code: "OTHER_VDS" })
  })

  it("reports a failed proxy check and does not switch the toggle on", async () => {
    const vds = fakeVds()
    const h = harness(vds, { checkResults: [{ error: "connection refused" }] })
    await expect(runVdsSetup(h.deps, input, h.report)).rejects.toMatchObject({ code: "CHECK_FAILED" })
    expect(h.calls).not.toContain("egress.enabled:true")
  })

  it("fails when the VDS still accepts the password", async () => {
    const vds = fakeVds({ ignoreDropIn: true })
    const h = harness(vds)
    await expect(runVdsSetup(h.deps, input, h.report)).rejects.toMatchObject({ code: "PASSWORD_STILL_ON" })
    expect(h.calls).not.toContain("egress.enabled:true")
  })

  it("uses a pasted private key instead of a password", async () => {
    const vds = fakeVds()
    vds.state.authorized.add("PUBLIC-OWNER")
    const h = harness(vds)
    await runVdsSetup(h.deps, { host: input.host, port: 22, user: "root", privateKey: "PRIVATE-OWNER" }, h.report)
    expect(vds.events[0]).toBe("connect:key")
    expect(h.record!.ready).toBe(true)
  })
})

describe("microsocks path (distro without dante-server)", () => {
  it("reports the server the VDS chose and runs the same steps and guards", async () => {
    const vds = fakeVds({ noDante: true, osId: "debian" })
    const h = harness(vds)
    await runVdsSetup(h.deps, input, h.report)
    expect(h.log.find((l) => l.startsWith("done:proxy"))).toMatch(/^done:proxy:microsocks :\d+$/)
    expect(vds.events).toEqual(["connect:password", "detect", "proxy", "firewall", "authorize-key", "connect:key", "disable-password", "connect:key", "connect:password"])
    expect(vds.state.passwordAuth).toBe(false)
    expect(h.record!.ready).toBe(true)
  })

  it("still never disables password login when the key does not work", async () => {
    const vds = fakeVds({ noDante: true, refuseKeyLogin: true })
    const h = harness(vds)
    await expect(runVdsSetup(h.deps, input, h.report)).rejects.toMatchObject({ code: "KEY_LOGIN_FAILED" })
    expect(vds.state.passwordAuth).toBe(true)
  })

  it("the script picks dante when the archive has it and microsocks otherwise", () => {
    const script = proxyScript({ user: "gabc", password: "pw", port: 41_000, egressIp: EGRESS })
    expect(script).toContain("apt-cache policy dante-server")
    expect(script).toContain('[ "$CAND" = "(none)" ]')
    expect(script).toContain("CHOICE=microsocks")
    expect(script).toContain("install microsocks")
    expect(script).toContain("install dante-server")
  })

  it("runs microsocks as a systemd service of a dedicated nologin user, with the credentials in a 0600 env file", () => {
    const script = proxyScript({ user: "gabc", password: "pw", port: 41_000, egressIp: EGRESS })
    expect(script).toContain("-i 0.0.0.0 -p \\${PORT} -u \\${SOCKS_USER} -P \\${SOCKS_PASS}")
    expect(script).toContain("useradd -r -M -s /usr/sbin/nologin \"$SVC\"")
    expect(script).toContain("User=$SVC")
    expect(script).toContain("EnvironmentFile=/etc/gora-microsocks.env")
    expect(script).toContain("chmod 600 /etc/gora-microsocks.env")
    // the password is not in the unit, only in the env file
    expect(script.split("[Service]")[1]!.split("[Install]")[0]).not.toContain("$P")
    expect(script).toContain("systemctl enable gora-microsocks")
  })

  it("keeps the same port-ownership rule and removal for both servers", () => {
    const script = proxyScript({ user: "gabc", password: "pw", port: 41_000, egressIp: EGRESS })
    expect(script).toContain("^PORT=$PORT")
    const remove = removeProxyScript({ user: "gabc", port: 41_000 })
    expect(remove).toContain("disable --now gora-microsocks")
    expect(remove).toContain("purge microsocks")
    expect(remove).toContain("purge dante-server")
    expect(remove).toContain("userdel gora-socks")
    // the firewall is the same script whichever server runs
    expect(firewallScript({ sshPort: 22, proxyPort: 41_000, egressIp: EGRESS })).toContain('ufw allow from "$EGRESS" to any port "$PORT" proto tcp')
  })
})

describe("scripts", () => {
  it("send nothing secret on the command line and never touch the home directory's mode", () => {
    const vds = fakeVds()
    const h = harness(vds)
    return runVdsSetup(h.deps, input, h.report).then(() => {
      for (const command of vds.commands) expect(command).not.toMatch(/ProxyPassW0rd|PRIVATE|PUBLIC/)
      for (const script of vds.stdins) expect(script).not.toMatch(/chmod[^\n]*(\/root|\$HOME"?\s|\/etc"?\s|\/home)/)
    })
  })

  it("are valid bash and name themselves", () => {
    const scripts = [
      detectScript(), proxyScript({ user: "gabc", password: "pw", port: 41_000, egressIp: EGRESS }), firewallScript({ sshPort: 22, proxyPort: 41_000, egressIp: EGRESS }),
      authorizeKeyScript("ssh-ed25519 AAAA gora-vds"), disablePasswordScript(), removeProxyScript({ user: "gabc", port: 41_000 }), removeFirewallScript({ port: 41_000 }),
    ]
    expect(scripts.map(scriptName)).toEqual(["detect", "proxy", "firewall", "authorize-key", "disable-password", "remove-proxy", "remove-firewall"])
    for (const script of scripts) {
      const result = spawnSync("bash", ["-n"], { input: script, encoding: "utf8" })
      expect(result.stderr).toBe("")
      expect(result.status).toBe(0)
    }
  })

  it("opens ssh and the proxy port to one address before the firewall is enabled", () => {
    const script = firewallScript({ sshPort: 2222, proxyPort: 40_001, egressIp: EGRESS })
    expect(script.indexOf('ufw allow "$p/tcp"')).toBeGreaterThan(-1)
    expect(script.indexOf('ufw allow "$p/tcp"')).toBeLessThan(script.indexOf("ufw --force enable"))
    expect(script).toContain("ufw allow from \"$EGRESS\" to any port \"$PORT\" proto tcp")
    expect(script).toContain("unattended-upgrades")
    expect(script).toContain("SSH_NOT_ALLOWED")
    // earlier proxy rules (another port or client address) are removed by their comment, `ALLOW IN` or not
    expect(script).toContain("gora-vds-proxy")
    expect(script).toContain('($3=="IN") ? $4 : $3')
  })

  it("tests the sshd config before reloading it and checks the effective value", () => {
    const script = disablePasswordScript()
    expect(script).toContain("/etc/ssh/sshd_config.d/00-gora-keys-only.conf")
    expect(script.indexOf("sshd -t")).toBeLessThan(script.indexOf("reload"))
    expect(script).toContain("PasswordAuthentication no")
    expect(script).toContain("sshd -T")
  })

  it("installs the key with 700/600 on ~/.ssh and authorized_keys only", () => {
    const script = authorizeKeyScript("ssh-ed25519 AAAA gora-vds")
    expect(script).toContain('chmod 700 "$HOME/.ssh"')
    expect(script).toContain('chmod 600 "$F"')
    expect(script.match(/chmod/g)).toHaveLength(2)
  })

  it("quotes values and puts the proxy on the generated port, bound to the one client", () => {
    const script = proxyScript({ user: "gabc", password: "pw", port: 41_000, egressIp: EGRESS })
    expect(script).toContain("PORT='41000'")
    expect(script).toContain("dante-server")
    expect(script).toContain("socksmethod: username")
    expect(script).toContain("from: $EGRESS/32")
    expect(removeProxyScript({ user: "gabc", port: 41_000 })).toContain("purge dante-server")
    // port ownership is read from the config Gora wrote, not from `ss -p` (hidden without ptrace rights)
    expect(script).toContain("managed by Gora")
    expect(script).not.toContain("ss -H -ltnp")
  })
})

describe("runVdsRemove", () => {
  it("turns the toggle off first, removes the proxy and keeps the access key", async () => {
    const vds = fakeVds()
    const h = harness(vds)
    await runVdsSetup(h.deps, input, h.report)
    h.calls.length = 0
    vds.events.length = 0
    await runVdsRemove(h.deps, { forget: false }, h.report)
    expect(h.calls[0]).toBe("egress.enabled:false")
    expect(vds.events).toEqual(["connect:key", "remove-proxy", "remove-firewall"])
    expect(h.calls).toContain("egress.clear")
    expect(h.secrets).not.toBeNull()
    expect(h.record!.ready).toBe(false)
    expect(vds.state.proxyInstalled).toBe(false)
  })

  it("forgets locally without contacting the VDS", async () => {
    const vds = fakeVds()
    const h = harness(vds)
    await runVdsSetup(h.deps, input, h.report)
    vds.events.length = 0
    await runVdsRemove(h.deps, { forget: true }, h.report)
    expect(vds.events).toEqual([])
    expect(h.record).toBeNull()
    expect(h.secrets).toBeNull()
  })

  it("says so when nothing is configured", async () => {
    const h = harness(fakeVds())
    await expect(runVdsRemove(h.deps, { forget: false }, h.report)).rejects.toMatchObject({ code: "NOT_CONFIGURED" })
  })
})

describe("VdsSetupService", () => {
  function service(vds = fakeVds()) {
    const h = harness(vds)
    const svc = new VdsSetupService({ runDeps: () => h.deps, loadRecord: () => h.record, encryptionAvailable: () => true, now: () => 5 })
    return { svc, h, vds }
  }

  it("validates the input before touching anything", () => {
    const { svc, vds } = service()
    expect(() => svc.start({ host: "not a host!" })).toThrowError(expect.objectContaining({ code: "BAD_HOST" }))
    expect(() => svc.start({ host: "203.0.113.10", port: 70_000, password: "x" })).toThrowError(expect.objectContaining({ code: "BAD_PORT" }))
    expect(() => svc.start({ host: "203.0.113.10", user: "ro ot", password: "x" })).toThrowError(expect.objectContaining({ code: "BAD_USER" }))
    expect(() => svc.start({ host: "203.0.113.10" })).toThrowError(expect.objectContaining({ code: "NO_AUTH" }))
    expect(() => svc.start({ host: "203.0.113.10", privateKey: "nonsense" })).toThrowError(expect.objectContaining({ code: "BAD_KEY" }))
    expect(vds.events).toEqual([])
  })

  it("refuses without storage encryption", () => {
    const h = harness(fakeVds())
    const svc = new VdsSetupService({ runDeps: () => h.deps, loadRecord: () => null, encryptionAvailable: () => false })
    expect(() => svc.start({ host: "203.0.113.10", password: "x" })).toThrowError(expect.objectContaining({ code: "NO_ENCRYPTION" }))
  })

  it("shows live steps, finishes, and refuses a second job while one runs", async () => {
    const { svc } = service()
    const started = svc.start({ host: "203.0.113.10", password: PASSWORD })
    expect(started.job?.running).toBe(true)
    expect(started.job?.steps.map((s) => s.id)).toEqual(["connect", "proxy", "firewall", "key", "verify", "done"])
    expect(() => svc.start({ host: "203.0.113.10", password: PASSWORD })).toThrowError(expect.objectContaining({ code: "BUSY" }))
    await svc.idle()
    const end = svc.status()
    expect(end.job?.running).toBe(false)
    expect(end.job?.error).toBeNull()
    expect(end.job?.steps.every((s) => s.status === "done")).toBe(true)
    expect(JSON.stringify(end)).not.toContain(PASSWORD)
    svc.dismiss()
    expect(svc.status().job).toBeNull()
  })

  it("marks the failed step and keeps the error for the retry", async () => {
    const { svc } = service(fakeVds({ failScript: { firewall: 23 } }))
    svc.start({ host: "203.0.113.10", password: PASSWORD })
    await svc.idle()
    const job = svc.status().job!
    expect(job.error).toMatchObject({ step: "firewall", code: "FIREWALL_FAILED" })
    expect(job.steps.map((s) => s.status)).toEqual(["done", "done", "error", "pending", "pending", "pending"])
  })
})
