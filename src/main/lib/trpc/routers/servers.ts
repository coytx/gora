import { TRPCError } from "@trpc/server"
import { observable } from "@trpc/server/observable"
import { z } from "zod"
import { publicProcedure, router } from "../index"
import { getRuntime } from "../../../runtime"
import { getServersService, ServerRegistryError } from "../../servers"
import {
  SERVERS_CHANGED_CHANNEL,
  type ServerRecord,
  type ServersBackend,
  type ServersChangedPayload,
} from "../../servers/types"

/**
 * Connected servers (owner-only). Agent tokens never manage servers, and no
 * procedure returns private keys: responses are ServerRecord
 * (explicit column list, public half only) built by the registry.
 */
const ownerProcedure = publicProcedure.use(({ ctx, next }) => {
  if (ctx.identity.kind === "agent")
    throw new TRPCError({ code: "FORBIDDEN", message: "Server management is owner-only" })
  return next()
})

const svc = () => getServersService()

function fail(error: unknown): never {
  if (error instanceof TRPCError) throw error
  if (error instanceof ServerRegistryError) {
    const code = error.code === "not-found" ? "NOT_FOUND" : error.code === "conflict" ? "CONFLICT" : "BAD_REQUEST"
    throw new TRPCError({ code, message: error.message })
  }
  // Generic message: never echo underlying errors that might carry key material.
  throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: error instanceof Error ? error.message.slice(0, 200) : "Server operation failed" })
}

function guard<T>(fn: () => T): T {
  try { return fn() } catch (e) { return fail(e) }
}
async function guardAsync<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn() } catch (e) { return fail(e) }
}

function backend(): ServersBackend {
  const b = svc().backend()
  if (!b) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "The SSH layer is not available on this runtime" })
  return b
}

const idInput = z.object({ id: z.string().min(1) })
const hostSchema = z.string().trim().min(1).max(253)
const base = {
  host: hostSchema.nullable().optional(),
  sshPort: z.number().int().min(1).max(65535).optional(),
  username: z.string().trim().min(1).max(64).optional(),
  viaServerId: z.string().nullable().optional(),
}
/** Pasted private keys are write-only inputs. */
const privateKeySchema = z.string().min(1).max(20_000)

export const serversRouter = router({
  list: ownerProcedure.query((): ServerRecord[] => guard(() => svc().registry.listServers())),

  get: ownerProcedure.input(idInput).query(({ input }): ServerRecord => guard(() => svc().registry.requireServer(input.id))),

  create: ownerProcedure
    .input(z.object({
      ...base,
      name: z.string().trim().min(1).max(64),
      username: z.string().trim().min(1).max(64),
      privateKey: privateKeySchema.optional(),
    }))
    .mutation(({ input }) => guardAsync(async () => {
      const { privateKey, ...fields } = input
      const key = privateKey ? await backend().validatePrivateKey(privateKey) : null
      const created = svc().registry.createServer({ ...fields, createdBy: "owner" })
      try {
        if (privateKey && key) svc().registry.storePrivateKey(created.id, { privateKey, ...key })
      } catch (e) {
        svc().registry.removeServer(created.id)
        throw e
      }
      return svc().registry.requireServer(created.id)
    })),

  update: ownerProcedure
    .input(z.object({
      id: z.string().min(1),
      ...base,
      name: z.string().trim().min(1).max(64).optional(),
      privateKey: privateKeySchema.optional(),
    }))
    .mutation(({ input }) => guardAsync(async () => {
      const { id, privateKey, ...fields } = input
      const key = privateKey ? await backend().validatePrivateKey(privateKey) : null
      svc().registry.updateServer(id, fields)
      if (privateKey && key) svc().registry.storePrivateKey(id, { privateKey, ...key })
      return svc().registry.requireServer(id)
    })),

  remove: ownerProcedure.input(idInput).mutation(({ input }) =>
    guardAsync(async () => {
      await svc().backend()?.pool.close(input.id).catch(() => {})
      svc().registry.removeServer(input.id)
      return { ok: true as const }
    })),

  /** Generates an ed25519 pair; the private half goes straight into runtime.secrets. Returns the public half only. */
  generateKey: ownerProcedure.input(idInput).mutation(({ input }) =>
    guardAsync(async () => {
      const server = svc().registry.requireServer(input.id)
      const key = await backend().generateKeyPair(server.name)
      svc().registry.storePrivateKey(server.id, key)
      return { publicKey: key.publicKey, keyFingerprint: key.keyFingerprint }
    })),

  /** Scans (does not pin) the host keys so the owner can confirm the fingerprints. */
  scanHostKey: ownerProcedure.input(idInput).mutation(({ input }) =>
    guardAsync(async () => {
      const server = svc().registry.requireServer(input.id)
      const { fingerprints } = await backend().scanHostKeys(server)
      return { fingerprints }
    })),

  /** Pins only if a fresh scan still matches the fingerprints the owner confirmed. */
  pinHostKey: ownerProcedure
    .input(z.object({ id: z.string().min(1), fingerprints: z.array(z.string().min(1).max(200)).min(1).max(8) }))
    .mutation(({ input }) =>
      guardAsync(async () => {
        const server = svc().registry.requireServer(input.id)
        const b = backend()
        const scan = await b.scanHostKeys(server)
        const confirmed = new Set(input.fingerprints)
        if (!scan.fingerprints.length || scan.fingerprints.some((f: string) => !confirmed.has(f)))
          throw new TRPCError({ code: "CONFLICT", message: "Host key changed since it was shown; scan again and re-confirm" })
        await b.writeKnownHosts(server.id, scan.lines)
        return svc().registry.pinHostKeys(server.id, scan.lines, scan.fingerprints)
      })),

  test: ownerProcedure.input(idInput).mutation(({ input }) =>
    guardAsync(async () => {
      const server = svc().registry.requireServer(input.id)
      const b = backend()
      if (!server.hostKeys) {
        const detail = "Host key is not pinned yet; confirm the fingerprints first"
        svc().registry.setServerStatus(server.id, "host-key-unpinned", detail)
        let fingerprints: string[] = []
        try { fingerprints = (await b.scanHostKeys(server)).fingerprints } catch { /* reported as no fingerprints */ }
        return { ok: false as const, status: "host-key-unpinned" as const, detail, fingerprints }
      }
      const result = await b.pool.test(server.id)
      if (result.ok) svc().registry.setServerStatus(server.id, "reachable", null)
      else svc().registry.setServerStatus(server.id, result.status, result.detail)
      return result
    })),

  attach: ownerProcedure
    .input(z.object({ projectId: z.string().min(1), serverId: z.string().min(1) }))
    .mutation(({ input }) => guard(() => { svc().registry.attachServer(input.projectId, input.serverId); return { ok: true as const } })),

  detach: ownerProcedure
    .input(z.object({ projectId: z.string().min(1), serverId: z.string().min(1) }))
    .mutation(({ input }) => guard(() => { svc().registry.detachServer(input.projectId, input.serverId); return { ok: true as const } })),

  /** Projects whose agents may use this server; none = private, no agent sees it. */
  projectsForServer: ownerProcedure.input(idInput).query(({ input }): string[] =>
    guard(() => { svc().registry.requireServer(input.id); return svc().registry.projectIdsForServer(input.id) })),

  listForProject: ownerProcedure
    .input(z.object({ projectId: z.string().min(1) }))
    .query(({ input }): ServerRecord[] => guard(() => svc().registry.attachedServers(input.projectId))),

  onChanged: ownerProcedure.subscription(() =>
    observable<ServersChangedPayload>((emit) =>
      getRuntime().events.subscribe((event) => {
        if (event.channel === SERVERS_CHANGED_CHANNEL) emit.next(event.payload as ServersChangedPayload)
      }),
    ),
  ),
})
