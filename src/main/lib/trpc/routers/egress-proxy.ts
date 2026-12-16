import { TRPCError } from "@trpc/server"
import { z } from "zod"
import { publicProcedure, router } from "../index"
import { EgressProxyError } from "../../egress-proxy/manager"
import { getEgressProxy } from "../../egress-proxy/service"
import { getVdsSetup } from "../../egress-proxy/vds/service-live"
import { VdsError } from "../../../../shared/vds-setup"

/**
 * Settings → Сервер → Прокси / VDS. Owner-only like the secrets vault: an agent token never reads or switches
 * the route of the server's traffic. The password is write-only; errors are bare codes the UI translates.
 */
const ownerProcedure = publicProcedure.use(({ ctx, next }) => {
  if (ctx.identity.kind === "agent") throw new TRPCError({ code: "FORBIDDEN", message: "The proxy settings are owner-only" })
  return next()
})

function fail(error: unknown): never {
  if (error instanceof TRPCError) throw error
  if (error instanceof VdsError) throw new TRPCError({ code: "BAD_REQUEST", message: error.code })
  if (error instanceof EgressProxyError) throw new TRPCError({ code: "BAD_REQUEST", message: error.code })
  throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Proxy operation failed" })
}

export const egressProxyRouter = router({
  status: ownerProcedure.query(async () => {
    try { return await getEgressProxy().status() } catch (error) { return fail(error) }
  }),

  /** The URL (credentials typed into it move to the encrypted store), the exceptions and the login. `password: ""` clears it. */
  save: ownerProcedure
    .input(z.object({
      url: z.string().max(500).optional(),
      username: z.string().max(200).optional(),
      password: z.string().max(500).optional(),
      extraNoProxy: z.string().max(1000).optional(),
    }))
    .mutation(async ({ input }) => {
      try { await getEgressProxy().configure(input); return await getEgressProxy().status() } catch (error) { return fail(error) }
    }),

  /** «Весь исходящий трафик через VDS». New runs pick it up at once; running ones keep their route. */
  setEnabled: ownerProcedure
    .input(z.object({ enabled: z.boolean() }))
    .mutation(async ({ input }) => {
      try { await getEgressProxy().setEnabled(input.enabled); return await getEgressProxy().status() } catch (error) { return fail(error) }
    }),

  /** Asks an IP echo service through the proxy. */
  check: ownerProcedure.mutation(async () => {
    try {
      const result = await getEgressProxy().check()
      return { ...result, status: await getEgressProxy().status() }
    } catch (error) { return fail(error) }
  }),

  /** «Настроить VDS автоматически»: the running or last job and what is configured. No secrets in it. */
  vdsStatus: ownerProcedure.query(() => {
    try { return getVdsSetup().status() } catch (error) { return fail(error) }
  }),

  /** Starts the setup in the background. The password is used for the first connection only and is never stored. */
  vdsSetup: ownerProcedure
    .input(z.object({
      host: z.string().max(253),
      port: z.number().int().min(1).max(65535).optional(),
      user: z.string().max(32).optional(),
      password: z.string().max(1000).optional(),
      privateKey: z.string().max(20_000).optional(),
    }))
    .mutation(({ input }) => {
      try { return getVdsSetup().start(input) } catch (error) { return fail(error) }
    }),

  /** «Отключить и удалить с VDS»; `forget` only wipes what Gora stored (the VDS is gone). */
  vdsRemove: ownerProcedure
    .input(z.object({ forget: z.boolean().optional() }))
    .mutation(({ input }) => {
      try { return getVdsSetup().remove({ forget: input.forget === true }) } catch (error) { return fail(error) }
    }),

  /** Hides a finished job's steps. */
  vdsDismiss: ownerProcedure.mutation(() => {
    getVdsSetup().dismiss()
    return getVdsSetup().status()
  }),
})
