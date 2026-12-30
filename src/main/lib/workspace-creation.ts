import { resolveProjectBaseBranch } from "./project-workspace/base-branch"
import { resolveRepoRoot } from "./project-branches/repo-root"
import { constants as fsConstants } from "node:fs"
import { access, stat } from "node:fs/promises"
import { and, eq, isNull } from "drizzle-orm"
import { z } from "zod"
import { trackWorkspaceCreated } from "./analytics"
import { getRuntime } from "../runtime"
import { chats, getDatabase, getSqlite, projects, subChats } from "./db"
import {
  createWorktreeForChat,
  sanitizeProjectName,
} from "./git"
import type { WorktreeSetupResult } from "./git/worktree-config"
import { createWorkspaceActivityService } from "./workspace-intelligence/activity"
import type { WorkspaceActivityService } from "./workspace-intelligence/activity"
import type { WorkspaceActivityActor } from "./workspace-intelligence/types"
import {
  isChatProviderId,
  CANONICAL_DEFAULT_PROVIDER,
  type ChatProviderId,
} from "../../shared/provider-policy"
import { getOpenAICompatibleProvider } from "./openai-compatible/config"
import { isCustomAcpProviderId } from "../../shared/custom-acp"
import { isOpenAICompatibleProviderId } from "../../shared/openai-compatible"
import { agentOriginSchema } from "../../shared/agent-origin"
import { assertProviderAvailable } from "./provider-availability"
import { transcripts, transcriptsSync } from "./transcripts/store"

export const WORKSPACE_CHANGED_CHANNEL = "workspace:changed"
export const CHAT_KIND_WORKSPACE = "workspace"

export type WorkspaceChangedPayload = {
  action: "created"
  workspaceId: string
  projectId: string
  at: number
}

export type WorktreeSetupFailurePayload = {
  kind: "create-failed" | "setup-failed" | "git-missing"
  message: string
  projectId: string
}

const initialMessagePartSchema = z.union([
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({
    type: z.literal("data-image"),
    data: z.object({
      url: z.string(),
      mediaType: z.string().optional(),
      filename: z.string().optional(),
      base64Data: z.string().optional(),
    }),
  }),
  z.object({
    type: z.literal("data-file"),
    data: z.object({
      assetId: z.string(),
      filename: z.string().optional(),
      mediaType: z.string().optional(),
      size: z.number().optional(),
    }),
  }),
  z.object({
    type: z.literal("file-content"),
    filePath: z.string(),
    content: z.string(),
  }),
])

export const workspaceCreateInputSchema = z.object({
  projectId: z.string(),
  name: z.string().optional(),
  provider: z.string().refine(isChatProviderId, "Invalid chat provider").transform(value => value as ChatProviderId).optional(),
  model: z.string().optional(),
  initialMessage: z.string().optional(),
  /** The first message is an agent's (a task brief), not the owner's: stored as `metadata.origin`. */
  initialMessageOrigin: agentOriginSchema.optional(),
  initialMessageParts: z.array(initialMessagePartSchema).optional(),
  baseBranch: z.string().optional(),
  /** A task of the project's orchestrator: with no explicit base it starts from the project's live branch (setting, else the root's checked-out branch). */
  liveBase: z.boolean().optional(),
  branchType: z.enum(["local", "remote"]).optional(),
  /** Name for the new worktree branch instead of a generated one (a task's chosen branch). */
  branchName: z.string().min(1).max(200).optional(),
  useWorktree: z.boolean().default(true),
  mode: z.enum(["plan", "agent"]).default("agent"),
  parentChatId: z.string().nullable().optional(),
})

export type WorkspaceCreateInput = z.infer<typeof workspaceCreateInputSchema>

export class WorkspaceCreationBlockedError extends Error {
  constructor(
    readonly code:
      | "project_not_found"
      | "invalid_project_path"
      | "folder_permission_denied"
      | "workspace_archived"
      | "idempotency_conflict",
    message: string,
  ) {
    super(message)
    this.name = "WorkspaceCreationBlockedError"
  }
}

type WorkspaceCreationContext = {
  actor?: WorkspaceActivityActor
  sourceChatId?: string
  engine?: "claude" | "codex" | "acp" | "renderer"
  workspaceId?: string
  requestingWindowId?: number | null
}

type WorkspaceCreationDependencies = {
  database?: ReturnType<typeof getDatabase>
  sqlite?: ReturnType<typeof getSqlite>
  createWorktree?: typeof createWorktreeForChat
  validateProjectPath?: (projectPath: string) => Promise<void>
  notifyWorktreeFailure?: (
    windowId: number | null,
    payload: WorktreeSetupFailurePayload,
  ) => void
  recordActivity?: WorkspaceActivityService["record"]
  broadcastChanged?: (payload: WorkspaceChangedPayload) => void
  validateProvider?: (provider: ChatProviderId) => Promise<unknown>
}

const inFlightWorkspaceCreations = new Map<string, Promise<unknown>>()

export async function validateWorkspaceProjectPath(
  projectPath: string,
): Promise<void> {
  let info: Awaited<ReturnType<typeof stat>>
  try {
    info = await stat(projectPath)
  } catch {
    throw new WorkspaceCreationBlockedError(
      "invalid_project_path",
      `The registered project folder does not exist: ${projectPath}`,
    )
  }
  if (!info.isDirectory()) {
    throw new WorkspaceCreationBlockedError(
      "invalid_project_path",
      `The registered project path is not a folder: ${projectPath}`,
    )
  }
  try {
    await access(projectPath, fsConstants.R_OK | fsConstants.W_OK)
  } catch {
    throw new WorkspaceCreationBlockedError(
      "folder_permission_denied",
      `Gora cannot read and write the registered project folder: ${projectPath}`,
    )
  }
}

export function broadcastWorkspaceChanged(
  payload: WorkspaceChangedPayload,
): void {
  getRuntime().events.publish(WORKSPACE_CHANGED_CHANNEL, payload)
}

function sendWorktreeSetupFailure(
  windowId: number | null,
  payload: WorktreeSetupFailurePayload,
): void {
  // The sink targets the requesting window and falls back to every window.
  getRuntime().events.publish("worktree:setup-failed", payload, { windowId })
}

/**
 * Canonical top-level workspace creation domain operation.
 * Both chats.create and in-process agent tools must use this function.
 */
export async function createWorkspaceChat(
  input: WorkspaceCreateInput,
  context: WorkspaceCreationContext = {},
  dependencies: WorkspaceCreationDependencies = {},
) {
  const workspaceId = context.workspaceId
  if (!workspaceId) {
    return createWorkspaceChatInternal(input, context, dependencies)
  }

  // A deterministic retry must not observe the row while the first call is
  // still resolving its worktree path and post-commit notifications.
  while (true) {
    const pending = inFlightWorkspaceCreations.get(workspaceId)
    if (!pending) break
    try {
      await pending
    } catch {
      // Re-run the canonical checks: the failed attempt may have committed
      // the workspace before a later side effect failed.
    }
  }

  const operation = createWorkspaceChatInternal(input, context, dependencies)
  inFlightWorkspaceCreations.set(workspaceId, operation)
  try {
    return await operation
  } finally {
    if (inFlightWorkspaceCreations.get(workspaceId) === operation) {
      inFlightWorkspaceCreations.delete(workspaceId)
    }
  }
}

async function createWorkspaceChatInternal(
  input: WorkspaceCreateInput,
  context: WorkspaceCreationContext,
  dependencies: WorkspaceCreationDependencies,
) {
  const db = dependencies.database ?? getDatabase()
  const sqlite = dependencies.sqlite ?? getSqlite()
  const validateProjectPath =
    dependencies.validateProjectPath ?? validateWorkspaceProjectPath
  const createWorktree =
    dependencies.createWorktree ?? createWorktreeForChat
  const notifyWorktreeFailure =
    dependencies.notifyWorktreeFailure ?? sendWorktreeSetupFailure
  const recordActivity =
    dependencies.recordActivity ??
    createWorkspaceActivityService(sqlite).record
  const broadcastChanged =
    dependencies.broadcastChanged ?? broadcastWorkspaceChanged
  const validateProvider =
    dependencies.validateProvider ?? (async (provider: ChatProviderId) => {
      if (isOpenAICompatibleProviderId(provider)) return getOpenAICompatibleProvider(provider)
      // An ACP agent (Antigravity, Grok, the owner's own): its own availability gate.
      if (isCustomAcpProviderId(provider)) return (await import("./engines/acp/definitions")).assertAcpEngineAvailable(provider)
      return assertProviderAvailable(provider)
    })
  const requestingWindowId = context.requestingWindowId ?? null

  const project = db
    .select()
    .from(projects)
    .where(eq(projects.id, input.projectId))
    .get()
  if (!project) {
    throw new WorkspaceCreationBlockedError(
      "project_not_found",
      "Select an existing registered Gora project before creating a chat.",
    )
  }
  await validateProjectPath(project.path)
  const submittedProvider = resolveWorkspaceProvider(input)
  if (submittedProvider) {
    await validateProvider(submittedProvider)
  }

  if (context.workspaceId) {
    const existing = db
      .select()
      .from(chats)
      .where(eq(chats.id, context.workspaceId))
      .get()
    if (existing) {
      if (
        existing.kind !== CHAT_KIND_WORKSPACE ||
        existing.projectId !== project.id ||
        (input.name && existing.name !== input.name)
      ) {
        throw new WorkspaceCreationBlockedError(
          "idempotency_conflict",
          "That chat creation key was already used for different chat details.",
        )
      }
      if (existing.archivedAt) {
        throw new WorkspaceCreationBlockedError(
          "workspace_archived",
          "An archived chat already uses this creation key. Restore it or retry with a new idempotencyKey.",
        )
      }
      const existingSubChats = await transcripts().rowsOfChat(existing.id, "created")
      const visible = db
        .select({ id: chats.id })
        .from(chats)
        .where(
          and(
            eq(chats.id, existing.id),
            eq(chats.kind, CHAT_KIND_WORKSPACE),
            isNull(chats.archivedAt),
          ),
        )
        .get()
      if (!visible) {
        throw new Error(
          "Existing chat is not visible in the active chat list",
        )
      }
      broadcastChanged({
        action: "created",
        workspaceId: existing.id,
        projectId: project.id,
        at: Date.now(),
      })
      return {
        ...existing,
        worktreePath: existing.worktreePath || project.path,
        subChats: existingSubChats,
        created: false,
        verifiedVisible: true,
      }
    }
  }

  let chat!: typeof chats.$inferSelect
  let subChat!: typeof subChats.$inferSelect
  db.transaction((tx) => {
    chat = tx
      .insert(chats)
      .values({
        ...(context.workspaceId ? { id: context.workspaceId } : {}),
        name: input.name,
        projectId: project.id,
        kind: CHAT_KIND_WORKSPACE,
        parentChatId: input.parentChatId ?? null,
      })
      .returning()
      .get()
    subChat = transcriptsSync().create({
      chatId: chat.id,
      mode: input.mode,
      provider: submittedProvider,
      model: input.model ?? null,
      messages: buildInitialMessages(input, submittedProvider),
    }, tx)
  })

  let worktreeResult: {
    worktreePath?: string
    branch?: string
    baseBranch?: string
  } = {}

  if (input.useWorktree) {
    // A project whose repository is a sub-folder has no git at its own path: the worktree comes from the real root.
    const repoRoot = resolveRepoRoot(project.path)
    // No explicit base: the project's base-branch setting, else the branch checked out in its root, else the default
    const chosenBase = input.baseBranch
      ? null
      : await resolveProjectBaseBranch(project.id, repoRoot, { checkedOut: input.liveBase === true }).catch(() => null)
    const result = await createWorktree(
      repoRoot,
      sanitizeProjectName(project.name),
      chat.id,
      input.baseBranch ?? chosenBase?.branch,
      input.baseBranch ? input.branchType : chosenBase ? "local" : input.branchType,
      {
        ...(input.branchName ? { branchName: input.branchName } : {}),
        onSetupComplete: (setupResult: WorktreeSetupResult) => {
          if (setupResult.success) return
          notifyWorktreeFailure(requestingWindowId, {
            kind: "setup-failed",
            message:
              setupResult.errors[0] ||
              "Worktree setup failed. Check your setup commands.",
            projectId: project.id,
          })
        },
      },
    )
    if (result.success && result.worktreePath) {
      db.update(chats)
        .set({
          worktreePath: result.worktreePath,
          branch: result.branch,
          baseBranch: result.baseBranch,
        })
        .where(eq(chats.id, chat.id))
        .run()
      worktreeResult = {
        worktreePath: result.worktreePath,
        branch: result.branch,
        baseBranch: result.baseBranch,
      }
    } else {
      notifyWorktreeFailure(requestingWindowId, {
        kind: result.code === "git-not-found" ? "git-missing" : "create-failed",
        message: result.error || "Worktree creation failed.",
        projectId: project.id,
      })
      db.update(chats)
        .set({ worktreePath: project.path })
        .where(eq(chats.id, chat.id))
        .run()
      worktreeResult = { worktreePath: project.path }
    }
  } else {
    db.update(chats)
      .set({ worktreePath: project.path })
      .where(eq(chats.id, chat.id))
      .run()
    worktreeResult = { worktreePath: project.path }
  }

  const visible = db
    .select({ id: chats.id })
    .from(chats)
    .where(
      and(
        eq(chats.id, chat.id),
        eq(chats.kind, CHAT_KIND_WORKSPACE),
        isNull(chats.archivedAt),
      ),
    )
    .get()
  if (!visible) {
    throw new Error("Workspace insert completed but list visibility verification failed")
  }

  try {
    recordActivity({
      workspaceId: chat.id,
      action: "workspace.created",
      actor: context.actor ?? "user",
      detail: {
        projectId: project.id,
        path: worktreeResult.worktreePath || project.path,
        useWorktree: input.useWorktree,
        engine: context.engine ?? "renderer",
        ...(context.sourceChatId ? { sourceChatId: context.sourceChatId } : {}),
      },
    })
  } catch (error) {
    console.error("[workspace.create] failed to record activity", error)
  }
  try {
    trackWorkspaceCreated({
      id: chat.id,
      projectId: project.id,
      useWorktree: input.useWorktree,
    })
  } catch (error) {
    console.error("[workspace.create] failed to record analytics", error)
  }

  const payload: WorkspaceChangedPayload = {
    action: "created",
    workspaceId: chat.id,
    projectId: project.id,
    at: Date.now(),
  }
  broadcastChanged(payload)
  console.info("[workspace.create] verified", {
    workspaceId: chat.id,
    projectId: project.id,
    actor: context.actor ?? "user",
    visible: true,
  })

  return {
    ...chat,
    worktreePath: worktreeResult.worktreePath || project.path,
    branch: worktreeResult.branch,
    baseBranch: worktreeResult.baseBranch,
    subChats: [subChat],
    created: true,
    verifiedVisible: true,
  }
}

function resolveWorkspaceProvider(
  input: WorkspaceCreateInput,
): ChatProviderId | null {
  if (input.provider) return input.provider
  const model = input.model?.trim().toLowerCase()
  if (model === "cursor" || model === "opencode" || model === "qwen") {
    return model
  }
  if (model?.includes("codex") || model?.startsWith("gpt-")) return "codex"
  if (input.initialMessage || input.initialMessageParts?.length) {
    return CANONICAL_DEFAULT_PROVIDER
  }
  return null
}

function buildInitialMessages(
  input: WorkspaceCreateInput,
  provider: ChatProviderId | null,
): string {
  const metadata =
    input.model || provider || input.initialMessageOrigin
      ? {
          ...(input.model ? { model: input.model } : {}),
          ...(provider ? { provider } : {}),
          ...(input.initialMessageOrigin ? { origin: input.initialMessageOrigin } : {}),
        }
      : undefined
  if (input.initialMessageParts?.length) {
    return JSON.stringify([
      {
        id: `msg-${Date.now()}`,
        role: "user",
        parts: input.initialMessageParts,
        ...(metadata ? { metadata } : {}),
      },
    ])
  }
  if (input.initialMessage) {
    return JSON.stringify([
      {
        id: `msg-${Date.now()}`,
        role: "user",
        parts: [{ type: "text", text: input.initialMessage }],
        ...(metadata ? { metadata } : {}),
      },
    ])
  }
  return "[]"
}
