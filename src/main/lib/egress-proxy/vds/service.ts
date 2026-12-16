/**
 * The server-side job behind «Настроить VDS автоматически». One job at a time, kept in memory (the page polls
 * `status`); what must survive a restart is the stored access (record in the profile's key/value store, key and proxy
 * login in the encrypted provider store), so a failed or interrupted run is simply started again and continues.
 */
import {
  VDS_REMOVE_STEPS, VDS_SETUP_STEPS, VdsError, isValidVdsUser, normalizeVdsHost,
  type VdsConfiguredView, type VdsJobKind, type VdsJobView, type VdsSetupInput, type VdsStatusView, type VdsStepId,
} from "../../../../shared/vds-setup"
import { runVdsRemove, runVdsSetup, type VdsRecord, type VdsReporter, type VdsSetupDeps } from "./setup"

export interface VdsServiceDeps {
  /** The run dependencies (SSH, store, egress, randomness), built fresh per job so tests inject fakes. */
  runDeps(): VdsSetupDeps
  /** The stored record, synchronous (the status poll must stay cheap). */
  loadRecord(): VdsRecord | null
  encryptionAvailable(): boolean
  now?(): number
}

interface JobState extends VdsJobView {}

export class VdsSetupService {
  private job: JobState | null = null
  private running: Promise<void> | null = null
  private readonly now: () => number

  constructor(private readonly deps: VdsServiceDeps) {
    this.now = deps.now ?? Date.now
  }

  status(): VdsStatusView {
    const record = this.deps.loadRecord()
    const configured: VdsConfiguredView | null = record
      ? { host: record.host, port: record.port, user: record.user, proxyPort: record.proxyPort, osName: record.osName, egressIp: record.egressIp, hostKeyFingerprint: record.hostKeyFingerprint, ready: record.ready, updatedAt: record.updatedAt }
      : null
    return { job: this.job ? structuredClone(this.job) : null, configured, encryptionAvailable: this.deps.encryptionAvailable() }
  }

  /** Resolves when the running job ends (tests; the router does not wait). */
  idle(): Promise<void> {
    return this.running ?? Promise.resolve()
  }

  dismiss(): void {
    if (this.job && !this.job.running) this.job = null
  }

  /** Validates, then runs the setup in the background. Throws a `VdsError` for input problems, nothing is touched then. */
  start(raw: { host: string; port?: number; user?: string; password?: string; privateKey?: string }): VdsStatusView {
    if (this.job?.running) throw new VdsError("BUSY")
    const host = normalizeVdsHost(raw.host)
    if (!host) throw new VdsError("BAD_HOST")
    const port = raw.port ?? 22
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new VdsError("BAD_PORT")
    const user = (raw.user ?? "root").trim() || "root"
    if (!isValidVdsUser(user)) throw new VdsError("BAD_USER")
    const privateKey = raw.privateKey?.trim() || undefined
    if (privateKey && !/PRIVATE KEY/.test(privateKey)) throw new VdsError("BAD_KEY")
    const record = this.deps.loadRecord()
    const hasStoredKey = !!record && record.host === host && record.port === port && record.user === user
    if (!raw.password && !privateKey && !hasStoredKey) throw new VdsError("NO_AUTH")
    if (!this.deps.encryptionAvailable()) throw new VdsError("NO_ENCRYPTION")
    const input: VdsSetupInput = { host, port, user, ...(raw.password ? { password: raw.password } : {}), ...(privateKey ? { privateKey } : {}) }
    this.launch("setup", host, (deps, report) => runVdsSetup(deps, input, report).then(() => undefined))
    return this.status()
  }

  remove(options: { forget: boolean }): VdsStatusView {
    if (this.job?.running) throw new VdsError("BUSY")
    const record = this.deps.loadRecord()
    if (!record) throw new VdsError("NOT_CONFIGURED")
    this.launch("remove", record.host, (deps, report) => runVdsRemove(deps, options, report))
    return this.status()
  }

  private launch(kind: VdsJobKind, host: string, run: (deps: VdsSetupDeps, report: VdsReporter) => Promise<void>): void {
    const ids: readonly VdsStepId[] = kind === "setup" ? VDS_SETUP_STEPS : VDS_REMOVE_STEPS
    const job: JobState = { kind, running: true, host, steps: ids.map((id) => ({ id, status: "pending", info: "" })), error: null, startedAt: this.now(), finishedAt: null }
    this.job = job
    const find = (id: VdsStepId) => job.steps.find((step) => step.id === id)
    const report: VdsReporter = {
      begin: (id) => { const step = find(id); if (step) step.status = "running" },
      done: (id, info) => { const step = find(id); if (step) { step.status = "done"; step.info = info ?? "" } },
      fail: (id, error) => {
        const step = find(id)
        if (step) step.status = "error"
        job.error = { step: id, code: error.code, detail: error.detail }
      },
    }
    this.running = (async () => {
      try {
        await run(this.deps.runDeps(), report)
      } catch (error) {
        if (!job.error) {
          const wrapped = error instanceof VdsError ? error : new VdsError("INTERNAL")
          const failed = job.steps.find((step) => step.status === "running") ?? job.steps.find((step) => step.status === "pending") ?? job.steps[0]!
          failed.status = "error"
          job.error = { step: failed.id, code: wrapped.code, detail: wrapped.detail }
        }
      } finally {
        job.running = false
        job.finishedAt = this.now()
      }
    })()
  }
}
