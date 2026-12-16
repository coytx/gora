/**
 * The real SSH client of the VDS setup (ssh2). Everything else in `./setup.ts` talks to the `VdsSession` interface,
 * so the tests drive the whole setup with a scripted session.
 */
import { randomInt } from "node:crypto"
import { Client, utils, type ConnectConfig } from "ssh2"
import { VdsError } from "../../../../shared/vds-setup"

export interface VdsExecResult { code: number; stdout: string; stderr: string }

export interface VdsSession {
  exec(command: string, options?: { stdin?: string; timeoutMs?: number }): Promise<VdsExecResult>
  close(): void
  /** SHA-256 of the server's host key, hex. */
  readonly hostKeyFingerprint: string
}

export interface VdsConnectOptions {
  host: string
  port: number
  username: string
  /** Exactly one of the two authenticates; a key never falls back to a password. */
  password?: string
  privateKey?: string
  /** A host key the VDS must still present (the one seen when the key was installed). */
  pinnedFingerprint?: string
  timeoutMs?: number
}

export type VdsConnector = (options: VdsConnectOptions) => Promise<VdsSession>

const MAX_OUTPUT = 1_000_000

function classify(error: unknown, mismatch: boolean): VdsError {
  if (mismatch) return new VdsError("HOSTKEY_CHANGED")
  const err = error as { message?: string; level?: string; code?: string }
  const message = String(err?.message ?? error)
  if (/encrypted private key|passphrase/i.test(message)) return new VdsError("KEY_ENCRYPTED")
  if (/cannot parse privatekey|unsupported key format|invalid privatekey/i.test(message)) return new VdsError("BAD_KEY")
  if (err?.level === "client-authentication" || /all configured authentication methods failed/i.test(message)) return new VdsError("AUTH_FAILED")
  return new VdsError("UNREACHABLE", `${err?.code ? `${err.code}: ` : ""}${message}`.slice(0, 200))
}

export const connectSsh: VdsConnector = (options) => new Promise<VdsSession>((resolve, reject) => {
  const client = new Client()
  let fingerprint = ""
  let mismatch = false
  let settled = false
  const fail = (error: unknown) => {
    if (settled) return
    settled = true
    try { client.end() } catch { /* already closed */ }
    reject(error instanceof VdsError ? error : classify(error, mismatch))
  }
  client.on("ready", () => {
    if (settled) return
    settled = true
    resolve({
      hostKeyFingerprint: fingerprint,
      close: () => { try { client.end() } catch { /* already closed */ } },
      exec: (command, execOptions) => new Promise<VdsExecResult>((done, failExec) => {
        client.exec(command, (error, stream) => {
          if (error) { failExec(new VdsError("UNREACHABLE", error.message.slice(0, 200))); return }
          let stdout = ""
          let stderr = ""
          const timer = setTimeout(() => { stream.destroy(); failExec(new VdsError("UNREACHABLE", "The command timed out")) }, execOptions?.timeoutMs ?? 600_000)
          stream.on("data", (chunk: Buffer) => { if (stdout.length < MAX_OUTPUT) stdout += chunk.toString("utf8") })
          stream.stderr.on("data", (chunk: Buffer) => { if (stderr.length < MAX_OUTPUT) stderr += chunk.toString("utf8") })
          stream.on("close", (code: number | null) => { clearTimeout(timer); done({ code: code ?? 255, stdout, stderr }) })
          stream.end(execOptions?.stdin ?? "")
        })
      }),
    })
  })
  client.on("error", fail)
  client.on("close", () => fail(new VdsError("UNREACHABLE", "The connection closed")))
  const config = {
    host: options.host,
    port: options.port,
    username: options.username,
    readyTimeout: options.timeoutMs ?? 20_000,
    keepaliveInterval: 10_000,
    hostHash: "sha256",
    hostVerifier: (hash: string) => {
      fingerprint = hash
      if (options.pinnedFingerprint && options.pinnedFingerprint !== hash) { mismatch = true; return false }
      return true
    },
    ...(options.privateKey
      ? { privateKey: options.privateKey, authHandler: ["publickey"] }
      : { password: options.password ?? "", authHandler: ["password"], tryKeyboard: false }),
  } as ConnectConfig
  try { client.connect(config) } catch (error) { fail(error) }
})

export interface VdsKeyPair { privateKey: string; publicKey: string }

/** A fresh ed25519 key in OpenSSH format. */
export function generateVdsKeyPair(): VdsKeyPair {
  const pair = utils.generateKeyPairSync("ed25519", { comment: "gora-vds" })
  return { privateKey: pair.private.trim() + "\n", publicKey: pair.public.trim() }
}

const BASE62 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"
const LOWER = "abcdefghijklmnopqrstuvwxyz0123456789"
function randomText(length: number, alphabet: string): string {
  return Array.from({ length }, () => alphabet[randomInt(alphabet.length)]).join("")
}

/** A long random proxy login (a system user name on the VDS: lowercase letters and digits) and password. */
export function generateProxyCredentials(): { username: string; password: string } {
  return { username: `g${randomText(11, LOWER)}`, password: randomText(40, BASE62) }
}

/** A random high port (the proxy is firewalled to one IP, the number is not a secret). */
export function randomProxyPort(): number {
  return randomInt(30_000, 60_000)
}
