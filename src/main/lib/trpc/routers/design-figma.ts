/**
 * `designFigma.*`: Figma import for the canvas. Owner only, all of it: the token (write-only), the plugin's inbox, a file by link, the
 * import itself (a background job with progress), the fidelity report and the project's downloaded fonts. The token never leaves
 * the vault: the screen sees "set" and four characters; the job reads it, builds the client and discards it.
 */
import { TRPCError } from "@trpc/server"
import { randomBytes } from "node:crypto"
import { z } from "zod"
import { parseFigmaUrl } from "../../../../shared/design-canvas/figma-source"
import { readReport, readThumb } from "../../design/figma-fidelity"
import { fontsStamp, projectFontsShared, type FontFetchEnv } from "../../design/figma-fonts"
import { clearCachedExport, importFromInbox, importFromRest, inboxOutline, listInbox, type ImportProgress, type ImportSummary, type PipelineInput } from "../../design/figma-import-run"
import { FigmaRestClient, FigmaRestError } from "../../design/figma-rest"
import { createTokenStore, FIGMA_TOKEN_RE } from "../../design/figma-token"
import { publicProcedure, router } from "../index"
import { ownerProcedure, projectId, projectOf } from "./design-shared"

const stamp = z.string().regex(/^\d{8}-\d{6}(?:-\d{1,3})?$/)
const nodeId = z.string().regex(/^[0-9A-Za-z:;_~-]{1,120}$/)
const options = z.object({ fonts: z.boolean().default(true), fidelity: z.boolean().default(true) }).strict()

export interface ImportJob { id: string; projectId: string; state: "running" | "done" | "failed"; progress: ImportProgress; summary?: ImportSummary; error?: string; startedAt: number }
const jobs = new Map<string, ImportJob>()
const running = new Set<string>()

/** The job of a project that is still known: the last ten minutes of finished jobs are kept so a screen that reopens finds its result. */
function prune(): void {
  const now = Date.now()
  for (const [id, j] of jobs) if (j.state !== "running" && now - j.startedAt > 3_600_000) jobs.delete(id)
}

/** What the screen is told when Figma or the token fails: a short code, never the token and never a URL. */
export function errorText(e: unknown): string {
  if (e instanceof FigmaRestError) {
    return { auth: "The Figma token was refused: paste a new one in Settings", forbidden: "This token has no access to the file", notfound: "The file was not found in Figma", ratelimit: "Figma is limiting requests: try again in a minute", toolarge: "The file is too large to read in one piece", network: "Figma is not reachable from the server", other: e.message }[e.code]
  }
  return e instanceof Error ? e.message.slice(0, 300) : "failed"
}

export interface FigmaDeps { fetchImpl?: typeof fetch; baseUrl?: string; sleep?: (ms: number) => Promise<void>; tokenStore?: ReturnType<typeof createTokenStore>; fontEnv?: FontFetchEnv; measure?: PipelineInput["measure"] }

export function createDesignFigmaRouter(deps: FigmaDeps = {}) {
  const store = deps.tokenStore ?? createTokenStore()
  const client = (onProgress?: (p: { phase: string; done: number; total: number }) => void): FigmaRestClient => {
    const token = store.read()
    if (!token) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Paste a Figma personal access token in Settings, Integrations" })
    return new FigmaRestClient({ token, fetchImpl: deps.fetchImpl, baseUrl: deps.baseUrl, sleep: deps.sleep, onProgress: onProgress ? (p) => onProgress(p) : undefined })
  }
  const guard = async <T>(fn: () => Promise<T>): Promise<T> => {
    try { return await fn() } catch (e) {
      if (e instanceof TRPCError) throw e
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: errorText(e) })
    }
  }

  return router({
    tokenStatus: ownerProcedure.query(() => store.status()),
    /** Checks the token with Figma first: a wrong one is not stored. */
    tokenSet: ownerProcedure.input(z.object({ token: z.string().min(10).max(300) }).strict()).mutation(({ input }) => guard(async () => {
      const t = input.token.trim()
      if (!FIGMA_TOKEN_RE.test(t)) throw new TRPCError({ code: "BAD_REQUEST", message: "This does not look like a Figma personal access token" })
      // The candidate is checked with Figma before anything is stored: a wrong one never replaces a working token.
      await new FigmaRestClient({ token: t, fetchImpl: deps.fetchImpl, baseUrl: deps.baseUrl, sleep: deps.sleep, maxRetries: 1 }).me()
      await store.set(t)
      return store.status()
    })),
    tokenClear: ownerProcedure.mutation(async () => { await store.clear(); return store.status() }),

    inboxList: ownerProcedure.input(z.object({ projectId }).strict()).query(({ ctx, input }) => guard(() => listInbox(projectOf(ctx, input.projectId).path))),
    inboxOutline: ownerProcedure.input(z.object({ projectId, stamp }).strict()).query(({ ctx, input }) => guard(() => inboxOutline(projectOf(ctx, input.projectId).path, input.stamp))),
    linkOutline: ownerProcedure.input(z.object({ projectId, url: z.string().min(10).max(500) }).strict()).query(({ ctx, input }) => guard(async () => {
      projectOf(ctx, input.projectId)
      const ref = parseFigmaUrl(input.url)
      if (!ref) throw new TRPCError({ code: "BAD_REQUEST", message: "This is not a link to a Figma file" })
      return { fileKey: ref.fileKey, nodeId: ref.nodeId, outline: await client().outline(ref.fileKey) }
    })),

    importStart: ownerProcedure
      .input(z.object({
        projectId,
        source: z.discriminatedUnion("kind", [z.object({ kind: z.literal("inbox"), stamp }).strict(), z.object({ kind: z.literal("link"), url: z.string().min(10).max(500) }).strict()]),
        frames: z.array(nodeId).max(2000).optional(),
        options: options.default({}),
      }).strict())
      .mutation(({ ctx, input }) => guard(async () => {
        const root = projectOf(ctx, input.projectId).path
        if (running.has(input.projectId)) throw new TRPCError({ code: "CONFLICT", message: "An import is already running in this project" })
        let rest: { fileKey: string; nodeIds: string[] } | null = null
        if (input.source.kind === "link") {
          const ref = parseFigmaUrl(input.source.url)
          if (!ref) throw new TRPCError({ code: "BAD_REQUEST", message: "This is not a link to a Figma file" })
          rest = { fileKey: ref.fileKey, nodeIds: input.frames?.length ? input.frames : ref.nodeId ? [ref.nodeId] : [] }
          client() // fails now, not in the background, when there is no token
        }
        prune()
        const job: ImportJob = { id: randomBytes(8).toString("hex"), projectId: input.projectId, state: "running", progress: { phase: "read", done: 0, total: 1 }, startedAt: Date.now() }
        jobs.set(job.id, job)
        running.add(input.projectId)
        const onProgress = (p: ImportProgress) => { job.progress = p }
        void (async () => {
          try {
            const extra = { progress: onProgress, fontEnv: deps.fontEnv, measure: deps.measure }
            job.summary = rest
              ? await importFromRest(root, client((p) => onProgress({ phase: "fetch", done: p.done, total: p.total })), rest, input.options, extra)
              : await importFromInbox(root, (input.source as { stamp: string }).stamp, input.frames, input.options, extra)
            job.state = "done"
          } catch (e) {
            job.state = "failed"
            job.error = errorText(e)
          } finally { running.delete(input.projectId); clearCachedExport() }
        })()
        return { jobId: job.id }
      })),
    importProgress: ownerProcedure.input(z.object({ projectId, jobId: z.string().regex(/^[0-9a-f]{16}$/) }).strict()).query(({ ctx, input }) => {
      projectOf(ctx, input.projectId)
      const j = jobs.get(input.jobId)
      if (!j || j.projectId !== input.projectId) throw new TRPCError({ code: "NOT_FOUND", message: "No such import" })
      return { state: j.state, progress: j.progress, summary: j.summary ?? null, error: j.error ?? null }
    }),

    /** The report of the last import with its small pictures inline (up to 24 frames, three pictures each). */
    report: ownerProcedure.input(z.object({ projectId }).strict()).query(({ ctx, input }) => guard(async () => {
      const root = projectOf(ctx, input.projectId).path
      const report = await readReport(root)
      if (!report) return null
      const pictures: Record<string, { gora: string | null; figma: string | null; diff: string | null }> = {}
      for (const f of report.frames) if (f.thumbs) pictures[f.id] = { gora: await readThumb(root, f.thumbs.gora), figma: await readThumb(root, f.thumbs.figma), diff: await readThumb(root, f.thumbs.diff) }
      return { report, pictures }
    })),
    /** The `@font-face` text of the project's downloaded fonts and their family names (the editor draws with them). */
    fontCss: publicProcedure.input(z.object({ projectId, revOnly: z.boolean().optional() }).strict()).query(({ ctx, input }) => guard(async () => {
      const root = projectOf(ctx, input.projectId).path
      // `revOnly`: whether the fonts changed, without the megabytes of the sheet
      if (input.revOnly) return { rev: await fontsStamp(root) } as unknown as { css: string; families: string[] }
      return projectFontsShared(root)
    })),
  })
}

export const designFigmaRouter = createDesignFigmaRouter()
