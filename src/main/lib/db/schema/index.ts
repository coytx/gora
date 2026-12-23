import {
  type AnySQLiteColumn,
  blob,
  index,
  sqliteTable,
  text,
  integer,
  real,
  check,
  primaryKey,
  uniqueIndex,
} from "drizzle-orm/sqlite-core"
import { relations, sql } from "drizzle-orm"
import { createId } from "../utils"
import { workspaceObjects } from "./legacy"

// ============ PROJECTS ============
export const projects = sqliteTable("projects", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => createId()),
  name: text("name").notNull(),
  path: text("path").notNull().unique(),
  createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(
    () => new Date(),
  ),
  updatedAt: integer("updated_at", { mode: "timestamp" }).$defaultFn(
    () => new Date(),
  ),
  // Git remote info (extracted from local .git)
  gitRemoteUrl: text("git_remote_url"),
  gitProvider: text("git_provider"), // "github" | "gitlab" | "bitbucket" | null
  gitOwner: text("git_owner"),
  gitRepo: text("git_repo"),
  // Custom project icon (absolute path to local image file; legacy, see iconAssetId)
  iconPath: text("icon_path"),
  /** Portable icon identity (migration 0041, server-runtime S15): `assets.id`. */
  iconAssetId: text("icon_asset_id"),
  /** "normal" | "private" (migration 0061): a private project is hidden from other agents, lists and non-owner devices. */
  visibility: text("visibility").notNull().default("normal"),
  /** Who besides the owner opens the project (migration 0071): "owner" (only me, the default) | "all" (every member). */
  access: text("access").notNull().default("owner"),
})

/**
 * Per-private-project read grants (migration 0061): the other projects the agents of `privateProjectId` may
 * see. Default none. Only the owner edits them.
 */
export const projectAccessGrants = sqliteTable(
  "project_access_grants",
  {
    privateProjectId: text("private_project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    grantedProjectId: text("granted_project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
  },
  (table) => [primaryKey({ columns: [table.privateProjectId, table.grantedProjectId] })],
)

export const projectsRelations = relations(projects, ({ many }) => ({
  chats: many(chats),
}))

// ============ CHATS ============
export const chats = sqliteTable("chats", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => createId()),
  name: text("name"),
  projectId: text("project_id")
    .notNull()
    .references(() => projects.id, { onDelete: "cascade" }),
  createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(
    () => new Date(),
  ),
  updatedAt: integer("updated_at", { mode: "timestamp" }).$defaultFn(
    () => new Date(),
  ),
  archivedAt: integer("archived_at", { mode: "timestamp" }),
  deletedAt: integer("deleted_at", { mode: "timestamp" }),
  /**
   * Chat kind — split:
   * - "hub": Life assistant main chat (Dashboard → Chat). Never listed as a workspace.
   * - "workspace": coding/project workspace (default).
   * - "project": the project's orchestrator chat (one active per project).
   */
  kind: text("kind").notNull().default("workspace"),
  documentSpaceId: text("document_space_id"),
  /** Direct chats with a system agent (`kind = "agent"`) and task chats run as an agent: the `gora_agents` row. No foreign key, an archived agent keeps its chats. */
  agentId: text("agent_id"),
  /** Task chats: the project chat (orchestrator) that created this workspace. */
  parentChatId: text("parent_chat_id").references(
    (): AnySQLiteColumn => chats.id,
    { onDelete: "set null" },
  ),
  // Worktree fields (for git isolation per chat)
  worktreePath: text("worktree_path"),
  branch: text("branch"),
  baseBranch: text("base_branch"),
  // PR tracking fields
  prUrl: text("pr_url"),
  prNumber: integer("pr_number"),
}, (table) => [
  index("chats_worktree_path_idx").on(table.worktreePath),
  index("chats_kind_idx").on(table.kind),
  index("chats_project_id_idx").on(table.projectId),
  index("chats_parent_chat_id_idx").on(table.parentChatId),
  uniqueIndex("chats_one_active_project_chat_idx")
    .on(table.projectId)
    .where(sql`${table.kind} = 'project' AND ${table.archivedAt} IS NULL`),
])

export const chatsRelations = relations(chats, ({ one, many }) => ({
  project: one(projects, {
    fields: [chats.projectId],
    references: [projects.id],
  }),
  subChats: many(subChats),
}))

// ============ SUB-CHATS ============
export const subChats = sqliteTable("sub_chats", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => createId()),
  name: text("name"),
  chatId: text("chat_id")
    .notNull()
    .references(() => chats.id, { onDelete: "cascade" }),
  sessionId: text("session_id"), // Claude SDK session ID for resume
  streamId: text("stream_id"), // Track in-progress streams
  mode: text("mode").notNull().default("agent"), // "plan" | "agent"
  messages: text("messages").notNull().default("[]"), // JSON array
  messageRevision: integer("message_revision").notNull().default(0),
  // Optional working folder for this sub-chat (relative or absolute inside
  // the workspace). Null = workspace root.
  workingDir: text("working_dir"),
  // Persisted engine selection so main can run turns headlessly (project
  // orchestrator tasks). Null = infer from message metadata as before.
  provider: text("provider"),
  model: text("model"),
  createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(
    () => new Date(),
  ),
  updatedAt: integer("updated_at", { mode: "timestamp" }).$defaultFn(
    () => new Date(),
  ),
}, (table) => [
  index("sub_chats_chat_id_created_idx").on(table.chatId, table.createdAt),
  // the last activity of a chat without reading its messages
  index("sub_chats_chat_id_updated_idx").on(table.chatId, table.updatedAt),
])

export const subChatsRelations = relations(subChats, ({ one }) => ({
  chat: one(chats, {
    fields: [subChats.chatId],
    references: [chats.id],
  }),
}))

// ============ CUSTOM ACP AGENTS ============
/**
 * User-defined Agent Client Protocol agents (Gemini CLI, Goose, any `acp`
 * command). Provider id in chats/tasks is `acp:<id>`.
 */
export const agentProviders = sqliteTable("agent_providers", {
  id: text("id").primaryKey(),
  label: text("label").notNull(),
  command: text("command").notNull(),
  /** JSON string array of arguments that start the agent in ACP mode. */
  args: text("args").notNull().default("[]"),
  /** safeStorage-encrypted JSON object of extra env vars (base64), or null. */
  envEncrypted: text("env_encrypted"),
  /** Names of the env vars (never values), for display. */
  envKeys: text("env_keys").notNull().default("[]"),
  /** Optional model id passed via ACP session/set_model. */
  model: text("model"),
  template: text("template"),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
}, (table) => [
  check("agent_providers_args_json_check", sql`json_valid(${table.args})`),
  check("agent_providers_env_keys_json_check", sql`json_valid(${table.envKeys})`),
])

// ============ PROJECT ORCHESTRATOR ============
export const PROJECT_TASK_STATUSES = [
  "queued",
  "running",
  "needs_input",
  "stalled",
  "done",
  "failed",
  "cancelled",
] as const

export type ProjectTaskStatus = (typeof PROJECT_TASK_STATUSES)[number]

export const projectTasks = sqliteTable(
  "project_tasks",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => createId()),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    orchestratorChatId: text("orchestrator_chat_id")
      .notNull()
      .references(() => chats.id, { onDelete: "cascade" }),
    taskChatId: text("task_chat_id")
      .notNull()
      .references(() => chats.id, { onDelete: "cascade" }),
    taskSubChatId: text("task_sub_chat_id").references(() => subChats.id, {
      onDelete: "set null",
    }),
    title: text("title").notNull(),
    /** Structured brief (objective, context, files, constraints, ...) as JSON. */
    brief: text("brief").notNull().default("{}"),
    /** Paths the task expects to touch, JSON string array. */
    scopePaths: text("scope_paths").notNull().default("[]"),
    provider: text("provider").notNull(),
    model: text("model"),
    /** The system agent (`gora_agents.id`) the task runs as; null = a plain model. */
    agentId: text("agent_id"),
    /** Reasoning level the orchestrator chose (shared/task-effort.ts); null = the default. */
    effort: text("effort"),
    /** Tasks this one waits for, JSON `[{ taskId, implicit? }]`: it starts when they are done (implicit = ordered by overlapping scope paths). */
    dependsOn: text("depends_on").notNull().default("[]"),
    mode: text("mode").notNull().default("agent"),
    status: text("status").notNull().default("queued"),
    /** Structured report (status, summary, files, tests, next steps) as JSON. */
    report: text("report"),
    lastError: text("last_error"),
    createdBySubChatId: text("created_by_sub_chat_id"),
    idempotencyKey: text("idempotency_key").notNull(),
    revision: integer("revision").notNull().default(1),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
    startedAt: integer("started_at", { mode: "timestamp" }),
    finishedAt: integer("finished_at", { mode: "timestamp" }),
    lastActivityAt: integer("last_activity_at", { mode: "timestamp" }),
  },
  (table) => [
    check(
      "project_tasks_status_check",
      sql`${table.status} IN ('queued', 'running', 'needs_input', 'stalled', 'done', 'failed', 'cancelled')`,
    ),
    check("project_tasks_mode_check", sql`${table.mode} IN ('plan', 'agent')`),
    check("project_tasks_brief_json_check", sql`json_valid(${table.brief})`),
    check(
      "project_tasks_scope_json_check",
      sql`json_valid(${table.scopePaths})`,
    ),
    check(
      "project_tasks_report_json_check",
      sql`${table.report} IS NULL OR json_valid(${table.report})`,
    ),
    uniqueIndex("project_tasks_idempotency_idx").on(
      table.orchestratorChatId,
      table.idempotencyKey,
    ),
    uniqueIndex("project_tasks_task_chat_idx").on(table.taskChatId),
    index("project_tasks_orchestrator_status_idx").on(
      table.orchestratorChatId,
      table.status,
      table.createdAt,
    ),
  ],
)

// ============ QUESTION BROKER ============
// Questions task agents ask (AskUserQuestion, ACP permission questions, children, reports), routed to the project's
// main agent first and to the owner when they are the owner's. Times are milliseconds since the epoch.
export const TASK_QUESTION_STATES = ["open", "answered", "escalated", "cancelled", "orphaned"] as const
export type TaskQuestionState = (typeof TASK_QUESTION_STATES)[number]

export const taskQuestions = sqliteTable(
  "task_questions",
  {
    id: text("id").primaryKey().$defaultFn(() => createId()),
    /** The task that asked; null for a question the project's main agent asked the owner itself (source main_ask, migration 0072). */
    taskId: text("task_id").references(() => projectTasks.id, { onDelete: "cascade" }),
    projectId: text("project_id").notNull(),
    orchestratorChatId: text("orchestrator_chat_id").notNull().references(() => chats.id, { onDelete: "cascade" }),
    subChatId: text("sub_chat_id"),
    runId: text("run_id"),
    rootRunId: text("root_run_id"),
    toolUseId: text("tool_use_id"),
    /** ask_user | acp_permission | report | child | api_agent | main_ask */
    source: text("source").notNull(),
    /** The questions as the agent asked them (OwnerQuestion[] JSON). */
    questionsJson: text("questions_json").notNull().default("[]"),
    /** normal | high (question-risk.ts) and the reasons code found. */
    risk: text("risk").notNull().default("normal"),
    riskReasons: text("risk_reasons"),
    defaultAnswer: text("default_answer"),
    /** open | answered | escalated | cancelled | orphaned */
    state: text("state").notNull().default("open"),
    /** main | owner: who is asked now. */
    routedTo: text("routed_to").notNull().default("main"),
    answerJson: text("answer_json"),
    /** main | owner | timeout */
    answeredBy: text("answered_by"),
    rationale: text("rationale"),
    /** What the main agent asked the owner (ask_owner): question, why it blocks, options. */
    ownerQuestionJson: text("owner_question_json"),
    createdAt: integer("created_at").notNull(),
    mainDeadlineAt: integer("main_deadline_at"),
    escalatedAt: integer("escalated_at"),
    answeredAt: integer("answered_at"),
  },
  (table) => [
    check("task_questions_state_check", sql`${table.state} IN ('open', 'answered', 'escalated', 'cancelled', 'orphaned')`),
    index("task_questions_orchestrator_state_idx").on(table.orchestratorChatId, table.state),
    index("task_questions_task_idx").on(table.taskId, table.createdAt),
    index("task_questions_tool_use_idx").on(table.toolUseId),
  ],
)

/** What the project's main agent has not been told yet (task updates, questions, supervisor notes): survives a restart. */
export const orchestratorInbox = sqliteTable(
  "orchestrator_inbox",
  {
    id: text("id").primaryKey().$defaultFn(() => createId()),
    orchestratorChatId: text("orchestrator_chat_id").notNull().references(() => chats.id, { onDelete: "cascade" }),
    /** task_update | question | supervisor | stalled */
    kind: text("kind").notNull(),
    taskId: text("task_id"),
    questionId: text("question_id"),
    text: text("text").notNull(),
    /** 1: needs the main agent's turn; 0: a one-line fact told with its next turn. */
    decision: integer("decision").notNull().default(1),
    /** One undelivered row per key (supervisor notes about the same thing coalesce). */
    dedupeKey: text("dedupe_key"),
    createdAt: integer("created_at").notNull(),
    deliveredAt: integer("delivered_at"),
  },
  (table) => [index("orchestrator_inbox_pending_idx").on(table.orchestratorChatId, table.deliveredAt)],
)

/** Messages sent to a running task (redirect / after its turn) that its next turn has not received yet. */
export const taskPendingMessages = sqliteTable(
  "task_pending_messages",
  {
    id: text("id").primaryKey().$defaultFn(() => createId()),
    taskId: text("task_id").notNull().references(() => projectTasks.id, { onDelete: "cascade" }),
    /** interrupt | after_turn */
    delivery: text("delivery").notNull(),
    text: text("text").notNull(),
    originJson: text("origin_json"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [index("task_pending_messages_task_idx").on(table.taskId, table.createdAt)],
)

// ============ WORKSPACE INTELLIGENCE ============
// Workspace-intelligence and autonomy tables
// are written through raw SQL with Date.now()/getTime() values, so their
// timestamp columns are milliseconds ("timestamp_ms"). Every other table uses
// Drizzle "timestamp" (seconds).
// workspace_objects is retired: the table still exists in every profile
// database (empty) but nothing reads or writes it since the object service,
// the workspace boards and the memory capture went. Drop it in a later migration.
export const workspaceSuggestions = sqliteTable(
  "workspace_suggestions",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => createId()),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => chats.id, { onDelete: "cascade" }),
    type: text("type").notNull(),
    status: text("status").notNull().default("pending"),
    title: text("title").notNull(),
    body: text("body").notNull().default(""),
    data: text("data").notNull().default("{}"),
    /** FK to the retired workspace_objects table (kept in the DB). */
    targetObjectId: text("target_object_id").references(() => workspaceObjects.id, { onDelete: "set null" }),
    sourceSubChatId: text("source_sub_chat_id")
      .notNull()
      .references(() => subChats.id, { onDelete: "cascade" }),
    sourceTurnId: text("source_turn_id").notNull(),
    sourceToolResultId: text("source_tool_result_id"),
    /** Added nullable by 0027 (ALTER TABLE); its triggers reject NULL/blank on write. */
    idempotencyKey: text("idempotency_key"),
    sourceExcerpt: text("source_excerpt").notNull(),
    confidence: real("confidence").notNull(),
    revision: integer("revision").notNull().default(1),
    resolvedAt: integer("resolved_at", { mode: "timestamp_ms" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    check(
      "workspace_suggestions_source_excerpt_check",
      sql`length(trim(${table.sourceExcerpt})) > 0`,
    ),
    index("workspace_suggestions_workspace_type_idx").on(
      table.workspaceId,
      table.type,
    ),
    index("workspace_suggestions_workspace_status_idx").on(
      table.workspaceId,
      table.status,
    ),
    index("workspace_suggestions_source_sub_chat_idx").on(
      table.sourceSubChatId,
    ),
    index("workspace_suggestions_target_object_idx").on(table.targetObjectId),
    uniqueIndex("workspace_suggestions_idempotency_idx").on(
      table.workspaceId,
      table.idempotencyKey,
    ),
  ],
)

export const workspaceExtractionJobs = sqliteTable(
  "workspace_extraction_jobs",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => createId()),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => chats.id, { onDelete: "cascade" }),
    sourceSubChatId: text("source_sub_chat_id")
      .notNull()
      .references(() => subChats.id, { onDelete: "cascade" }),
    sourceTurnId: text("source_turn_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull().default("queued"),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    engine: text("engine").notNull().default("claude"),
    userText: text("user_text").notNull().default(""),
    assistantText: text("assistant_text").notNull().default(""),
    toolResults: text("tool_results").notNull().default("[]"),
    turnCompletedAt: integer("turn_completed_at", { mode: "timestamp_ms" }),
    startedAt: integer("started_at", { mode: "timestamp_ms" }),
    completedAt: integer("completed_at", { mode: "timestamp_ms" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    uniqueIndex("workspace_extraction_jobs_idempotency_idx").on(
      table.workspaceId,
      table.idempotencyKey,
    ),
    index("workspace_extraction_jobs_workspace_status_idx").on(
      table.workspaceId,
      table.status,
    ),
    index("workspace_extraction_jobs_source_sub_chat_idx").on(
      table.sourceSubChatId,
    ),
    index("workspace_extraction_jobs_status_created_idx").on(
      table.status,
      table.createdAt,
    ),
  ],
)

export const workspaceActivity = sqliteTable(
  "workspace_activity",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => createId()),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => chats.id, { onDelete: "cascade" }),
    action: text("action").notNull(),
    actor: text("actor").notNull().default("user"),
    /** FK to the retired workspace_objects table (kept in the DB). */
    objectId: text("object_id").references(() => workspaceObjects.id, { onDelete: "set null" }),
    suggestionId: text("suggestion_id").references(
      () => workspaceSuggestions.id,
      { onDelete: "set null" },
    ),
    sourceSubChatId: text("source_sub_chat_id").references(
      () => subChats.id,
      { onDelete: "set null" },
    ),
    sourceTurnId: text("source_turn_id"),
    sourceToolResultId: text("source_tool_result_id"),
    objectRevision: integer("object_revision"),
    detail: text("detail").notNull().default("{}"),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    index("workspace_activity_workspace_action_idx").on(
      table.workspaceId,
      table.action,
    ),
    index("workspace_activity_workspace_created_at_idx").on(
      table.workspaceId,
      table.createdAt,
    ),
    index("workspace_activity_source_sub_chat_idx").on(table.sourceSubChatId),
    index("workspace_activity_object_idx").on(table.objectId),
    index("workspace_activity_suggestion_idx").on(table.suggestionId),
  ],
)

export const workspaceRuntimeEvents = sqliteTable(
  "workspace_runtime_events",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => createId()),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => chats.id, { onDelete: "cascade" }),
    subChatId: text("sub_chat_id").references(() => subChats.id, {
      onDelete: "set null",
    }),
    streamKind: text("stream_kind").notNull(),
    streamId: text("stream_id").notNull(),
    eventType: text("event_type").notNull(),
    sequence: integer("sequence").notNull().default(0),
    idempotencyKey: text("idempotency_key").notNull(),
    payload: text("payload").notNull().default("{}"),
    occurredAt: integer("occurred_at", { mode: "timestamp_ms" }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    check(
      "workspace_runtime_events_stream_kind_check",
      sql`${table.streamKind} IN ('turn', 'run', 'cloud')`,
    ),
    uniqueIndex("workspace_runtime_events_idempotency_idx").on(
      table.workspaceId,
      table.idempotencyKey,
    ),
    uniqueIndex("workspace_runtime_events_stream_sequence_idx").on(
      table.workspaceId,
      table.streamKind,
      table.streamId,
      table.sequence,
    ),
    index("workspace_runtime_events_workspace_occurred_idx").on(
      table.workspaceId,
      table.occurredAt,
    ),
    index("workspace_runtime_events_sub_chat_idx").on(table.subChatId),
    index("workspace_runtime_events_stream_event_idx").on(
      table.streamKind,
      table.eventType,
      table.createdAt,
    ),
  ],
)

// ============ DROPPED AT STARTUP ============
// autonomous_* (0028/0029), workspace_boards / workspace_board_* /
// workspace_legacy_board_imports (0022), workspace_memory_* (0030) and
// claude_code_credentials (0004) have no code left: src/main/lib/db/legacy-tables.ts
// drops each once it is empty and unreferenced, so they have no definition here.
// workspace_objects stays in ./legacy while live tables still reference it.

export const workspaceSuggestionsRelations = relations(
  workspaceSuggestions,
  ({ one, many }) => ({
    workspace: one(chats, {
      fields: [workspaceSuggestions.workspaceId],
      references: [chats.id],
    }),
    sourceSubChat: one(subChats, {
      fields: [workspaceSuggestions.sourceSubChatId],
      references: [subChats.id],
    }),
    activity: many(workspaceActivity),
  }),
)

export const workspaceExtractionJobsRelations = relations(
  workspaceExtractionJobs,
  ({ one }) => ({
    workspace: one(chats, {
      fields: [workspaceExtractionJobs.workspaceId],
      references: [chats.id],
    }),
    sourceSubChat: one(subChats, {
      fields: [workspaceExtractionJobs.sourceSubChatId],
      references: [subChats.id],
    }),
  }),
)

export const workspaceActivityRelations = relations(
  workspaceActivity,
  ({ one }) => ({
    workspace: one(chats, {
      fields: [workspaceActivity.workspaceId],
      references: [chats.id],
    }),
    suggestion: one(workspaceSuggestions, {
      fields: [workspaceActivity.suggestionId],
      references: [workspaceSuggestions.id],
    }),
    sourceSubChat: one(subChats, {
      fields: [workspaceActivity.sourceSubChatId],
      references: [subChats.id],
    }),
  }),
)

// ============ ANTHROPIC ACCOUNTS (Multi-account support) ============
// Stores multiple Anthropic OAuth accounts for quick switching
export const anthropicAccounts = sqliteTable("anthropic_accounts", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => createId()),
  email: text("email"), // User's email from OAuth (if available)
  displayName: text("display_name"), // User-editable label
  oauthToken: text("oauth_token").notNull(), // Encrypted with safeStorage
  connectedAt: integer("connected_at", { mode: "timestamp" }).$defaultFn(
    () => new Date(),
  ),
  lastUsedAt: integer("last_used_at", { mode: "timestamp" }),
  desktopUserId: text("desktop_user_id"), // Reference to upstream user
})

// Tracks which Anthropic account is currently active
export const anthropicSettings = sqliteTable("anthropic_settings", {
  id: text("id").primaryKey().default("singleton"), // Single row
  activeAccountId: text("active_account_id"), // References anthropicAccounts.id
  updatedAt: integer("updated_at", { mode: "timestamp" }).$defaultFn(
    () => new Date(),
  ),
})

/** The active execution profile owns coding-subagent defaults (no credentials). */
export const agentExecutionPreferences = sqliteTable("agent_execution_preferences", {
  id: text("id").primaryKey(),
  providerId: text("provider_id").notNull(),
  modelId: text("model_id"),
  revision: integer("revision").notNull(),
  updatedAt: integer("updated_at").notNull(),
}, table => [
  check("agent_execution_preferences_id_check", sql`${table.id} = 'subagent-default'`),
  check("agent_execution_preferences_revision_check", sql`${table.revision} > 0`),
])

// ============ NOTES (retired) ============
// notes / note_folders / note_templates (+ notes_fts) are described in
// ./legacy: they still exist in every profile database but are no longer read
// or written since migration 0053 copied them into the diary space «Заметки»
// (content_spaces 'notes-default').

// ============ DIARY ============
export const contentSpaces = sqliteTable("content_spaces", {
  deletedAt: integer("deleted_at", {mode:"timestamp"}),
  id: text("id").primaryKey().$defaultFn(() => createId()),
  name: text("name").notNull(), description: text("description").notNull().default(""),
  instructions: text("instructions").notNull().default(""),
  // Identity of the space: an icon id of Gora's set and a colour (null = the default Box / no tint), the sidebar order,
  // and the defaults its chats start with (a system agent, an engine and a model).
  icon: text("icon"),
  color: text("color"),
  position: integer("position").notNull().default(0),
  defaultAgentId: text("default_agent_id"),
  defaultProvider: text("default_provider"),
  defaultModel: text("default_model"),
  createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
})
export const diaryAiOperations = sqliteTable("diary_ai_operations", {
  id: text("id").primaryKey(), requestHash: text("request_hash").notNull(),
  result: text("result").notNull(), createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
})
export const diaryHistory = sqliteTable("diary_history", {
  id: text("id").primaryKey().$defaultFn(() => createId()), entryId: text("entry_id").notNull(),
  revision: integer("revision").notNull(), snapshot: text("snapshot").notNull(),
  actor: text("actor").notNull().default("user"),
  createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
}, table => [index("diary_history_entry_idx").on(table.entryId, table.revision)])
export const diaryFolders = sqliteTable("diary_folders", {
  deletedAt: integer("deleted_at", {mode:"timestamp"}),
  revision: integer("revision").notNull().default(0),
  spaceId: text("space_id").notNull().default("diary-default"),
  id: text("id")
    .primaryKey()
    .$defaultFn(() => createId()),
  name: text("name").notNull(),
  icon: text("icon"),
  parentId: text("parent_id").references((): AnySQLiteColumn => diaryFolders.id, {
    onDelete: "set null",
  }),
  position: integer("position").notNull().default(0),
  hiddenFromList: integer("hidden_from_list").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(
    () => new Date(),
  ),
  updatedAt: integer("updated_at", { mode: "timestamp" }).$defaultFn(
    () => new Date(),
  ),
})

export const diaryEntries = sqliteTable("diary_entries", {
  spaceId: text("space_id").notNull().default("diary-default"),
  contentMarkdown: text("content_markdown"),
  contentFormat: text("content_format"),
  revision: integer("revision").notNull().default(0),
  deletedAt: integer("deleted_at", { mode: "timestamp" }),
  id: text("id")
    .primaryKey()
    .$defaultFn(() => createId()),
  title: text("title").notNull(),
  content: text("content").notNull().default(""),
  contentHtml: text("content_html"),
  folderId: text("folder_id").references(() => diaryFolders.id, {
    onDelete: "set null",
  }),
  isPinned: integer("is_pinned").notNull().default(0),
  isFavorite: integer("is_favorite").notNull().default(0),
  mood: integer("mood"),
  moodEnergy: integer("mood_energy"),
  moodStress: integer("mood_stress"),
  attachments: text("attachments").notNull().default("[]"), // JSON array
  aiCanEdit: integer("ai_can_edit").notNull().default(1),
  createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(
    () => new Date(),
  ),
  updatedAt: integer("updated_at", { mode: "timestamp" }).$defaultFn(
    () => new Date(),
  ),
}, (table) => [
  index("diary_entries_created_at_idx").on(table.createdAt),
])

export const diaryFoldersRelations = relations(diaryFolders, ({ one, many }) => ({
  parent: one(diaryFolders, {
    fields: [diaryFolders.parentId],
    references: [diaryFolders.id],
    relationName: "folder_children",
  }),
  children: many(diaryFolders, {
    relationName: "folder_children",
  }),
  entries: many(diaryEntries),
}))

export const diaryEntriesRelations = relations(diaryEntries, ({ one }) => ({
  folder: one(diaryFolders, {
    fields: [diaryEntries.folderId],
    references: [diaryFolders.id],
  }),
}))

// ============ CALENDAR ============
export const calendarEvents = sqliteTable(
  "calendar_events",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => createId()),
    title: text("title").notNull(),
    description: text("description"),
    startAt: integer("start_at", { mode: "timestamp" }).notNull(),
    endAt: integer("end_at", { mode: "timestamp" }),
    allDay: integer("all_day").notNull().default(0),
    recurrence: text("recurrence"),
    color: text("color"),
    completed: integer("completed").notNull().default(0),
    /** Notify this many minutes before `startAt` (null = no alert). */
    alertMinutes: integer("alert_minutes"),
    createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(
      () => new Date(),
    ),
    updatedAt: integer("updated_at", { mode: "timestamp" }).$defaultFn(
      () => new Date(),
    ),
  },
  (table) => [index("calendar_events_start_at_idx").on(table.startAt)],
)

// ============ REMINDERS ============
/** Owner reminders: due time (+ optional RRULE recurrence), synced through the server profile. */
export const reminders = sqliteTable(
  "reminders",
  {
    id: text("id").primaryKey().$defaultFn(() => createId()),
    title: text("title").notNull(),
    notes: text("notes"),
    dueAt: integer("due_at", { mode: "timestamp_ms" }).notNull(),
    /** IANA zone the recurrence is computed in (e.g. Europe/Moscow). */
    timeZone: text("time_zone"),
    /** RFC 5545 RRULE (FREQ=DAILY|WEEKLY|MONTHLY|YEARLY;INTERVAL;BYDAY;COUNT;UNTIL); null = once. */
    rrule: text("rrule"),
    status: text("status").notNull().default("open"),
    completedAt: integer("completed_at", { mode: "timestamp_ms" }),
    snoozedUntil: integer("snoozed_until", { mode: "timestamp_ms" }),
    /** Occurrences already completed for a recurring reminder (COUNT bookkeeping). */
    occurrence: integer("occurrence").notNull().default(0),
    personId: text("person_id"),
    projectId: text("project_id"),
    chatId: text("chat_id"),
    source: text("source").notNull().default("user"),
    /** Payment reminders the finance module manages for a liability (replaced when the next payment moves). */
    liabilityId: text("liability_id"),
    /** Scheduled task: at each due time the server runs this prompt as a Hub turn (reminders/agent-runs). */
    agentPrompt: text("agent_prompt"),
    /** Due time of the occurrence whose Hub turn already started (never started twice). */
    agentRunDueAt: integer("agent_run_due_at", { mode: "timestamp_ms" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  },
  (table) => [
    index("reminders_due_at_idx").on(table.dueAt),
    index("reminders_status_idx").on(table.status),
  ],
)

/** What a phone reported after executing a `device_action` tool call. */
export const deviceActionReports = sqliteTable(
  "device_action_reports",
  {
    id: text("id").primaryKey().$defaultFn(() => createId()),
    runId: text("run_id").notNull(),
    toolCallId: text("tool_call_id").notNull(),
    ok: integer("ok", { mode: "boolean" }).notNull(),
    detail: text("detail"),
    deviceId: text("device_id"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  },
  (table) => [uniqueIndex("device_action_reports_call_idx").on(table.runId, table.toolCallId)],
)

// ============ HABITS ============
export const habits = sqliteTable("habits", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => createId()),
  name: text("name").notNull(),
  type: text("type").notNull().default("good"),
  frequency: text("frequency").notNull().default("daily"),
  goalDays: integer("goal_days"),
  color: text("color"),
  targetPerPeriod: integer("target_per_period").notNull().default(1),
  startedAt: integer("started_at", { mode: "timestamp" }).$defaultFn(
    () => new Date(),
  ),
  isActive: integer("is_active").notNull().default(1),
  schedule: text("schedule").notNull().default("[0,1,2,3,4,5,6]"), // JSON weekdays 0=Sun
  reminderTime: text("reminder_time"), // HH:mm local
  sortOrder: integer("sort_order").notNull().default(0),
  /** Archived habits are also inactive (is_active = 0); unarchive restores both. */
  archivedAt: integer("archived_at", { mode: "timestamp" }),
  createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(
    () => new Date(),
  ),
  updatedAt: integer("updated_at", { mode: "timestamp" }).$defaultFn(
    () => new Date(),
  ),
})

export const habitLogs = sqliteTable(
  "habit_logs",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => createId()),
    habitId: text("habit_id")
      .notNull()
      .references(() => habits.id, { onDelete: "cascade" }),
    date: text("date").notNull(), // YYYY-MM-DD
    value: integer("value").notNull().default(1),
    createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(
      () => new Date(),
    ),
  },
  (table) => [
    uniqueIndex("habit_logs_habit_id_date_idx").on(table.habitId, table.date),
    index("habit_logs_habit_id_idx").on(table.habitId),
  ],
)

export const habitRelapses = sqliteTable(
  "habit_relapses",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => createId()),
    habitId: text("habit_id")
      .notNull()
      .references(() => habits.id, { onDelete: "cascade" }),
    note: text("note"),
    trigger: text("trigger"),
    createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(
      () => new Date(),
    ),
  },
  (table) => [index("habit_relapses_habit_id_idx").on(table.habitId)],
)

export const habitComments = sqliteTable(
  "habit_comments",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => createId()),
    habitId: text("habit_id")
      .notNull()
      .references(() => habits.id, { onDelete: "cascade" }),
    body: text("body").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(
      () => new Date(),
    ),
  },
  (table) => [index("habit_comments_habit_id_idx").on(table.habitId)],
)

export const habitsRelations = relations(habits, ({ many }) => ({
  logs: many(habitLogs),
  relapses: many(habitRelapses),
  comments: many(habitComments),
}))

export const habitLogsRelations = relations(habitLogs, ({ one }) => ({
  habit: one(habits, {
    fields: [habitLogs.habitId],
    references: [habits.id],
  }),
}))

export const habitRelapsesRelations = relations(habitRelapses, ({ one }) => ({
  habit: one(habits, {
    fields: [habitRelapses.habitId],
    references: [habits.id],
  }),
}))

export const habitCommentsRelations = relations(habitComments, ({ one }) => ({
  habit: one(habits, {
    fields: [habitComments.habitId],
    references: [habits.id],
  }),
}))

// ============ GOALS ============
export const goals = sqliteTable("goals", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => createId()),
  title: text("title").notNull(),
  description: text("description"),
  targetValue: integer("target_value"),
  currentValue: integer("current_value").notNull().default(0),
  unit: text("unit"),
  deadline: integer("deadline", { mode: "timestamp" }),
  status: text("status").notNull().default("active"), // active|paused|done|cancelled
  color: text("color"),
  emoji: text("emoji"),
  category: text("category"),
  /** value (current/target) | manual (manualProgress %) | steps (milestones + linked tasks) */
  progressMode: text("progress_mode").notNull().default("value"),
  manualProgress: integer("manual_progress"),
  sortOrder: integer("sort_order").notNull().default(0),
  completedAt: integer("completed_at", { mode: "timestamp" }),
  /** Soft delete (undo); hidden everywhere while set. */
  deletedAt: integer("deleted_at", { mode: "timestamp" }),
  createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(
    () => new Date(),
  ),
  updatedAt: integer("updated_at", { mode: "timestamp" }).$defaultFn(
    () => new Date(),
  ),
})

export const goalMilestones = sqliteTable(
  "goal_milestones",
  {
    id: text("id").primaryKey().$defaultFn(() => createId()),
    goalId: text("goal_id").notNull().references(() => goals.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    done: integer("done").notNull().default(0),
    doneAt: integer("done_at", { mode: "timestamp" }),
    dueDate: integer("due_date", { mode: "timestamp" }),
    position: integer("position").notNull().default(0),
    createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
  },
  (table) => [index("goal_milestones_goal_idx").on(table.goalId, table.position)],
)

/** A goal's linked habit / board task / reminder (kind + target id). */
export const goalLinks = sqliteTable(
  "goal_links",
  {
    id: text("id").primaryKey().$defaultFn(() => createId()),
    goalId: text("goal_id").notNull().references(() => goals.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    targetId: text("target_id").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
  },
  (table) => [uniqueIndex("goal_links_unique_idx").on(table.goalId, table.kind, table.targetId)],
)

/** Goal history: notes and changes (created|status|progress|milestone|note). */
export const goalEvents = sqliteTable(
  "goal_events",
  {
    id: text("id").primaryKey().$defaultFn(() => createId()),
    goalId: text("goal_id").notNull().references(() => goals.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    body: text("body"),
    value: integer("value"),
    createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
  },
  (table) => [index("goal_events_goal_idx").on(table.goalId, table.createdAt)],
)

// ============ FINANCE ============
export const financeAccounts = sqliteTable("finance_accounts", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => createId()),
  name: text("name").notNull(),
  currency: text("currency").notNull().default("USD"),
  balance: integer("balance").notNull().default(0), // cents
  sortOrder: integer("sort_order").notNull().default(0),
  archivedAt: integer("archived_at", { mode: "timestamp" }),
  deletedAt: integer("deleted_at", { mode: "timestamp" }),
  createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(
    () => new Date(),
  ),
  updatedAt: integer("updated_at", { mode: "timestamp" }).$defaultFn(
    () => new Date(),
  ),
})

export const financeTransactions = sqliteTable(
  "finance_transactions",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => createId()),
    accountId: text("account_id").references(() => financeAccounts.id, {
      onDelete: "set null",
    }),
    /** A credit-card purchase: the card (a credit_card liability) it was paid with; exclusive with accountId. */
    liabilityId: text("liability_id").references((): AnySQLiteColumn => financeLiabilities.id, { onDelete: "set null" }),
    type: text("type").notNull(), // income | expense | transfer
    amount: integer("amount").notNull(), // cents, positive
    category: text("category"),
    note: text("note"),
    date: integer("date", { mode: "timestamp" }).notNull(),
    deletedAt: integer("deleted_at", { mode: "timestamp" }),
    createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(
      () => new Date(),
    ),
    updatedAt: integer("updated_at", { mode: "timestamp" }).$defaultFn(
      () => new Date(),
    ),
  },
  (table) => [
    index("finance_transactions_date_idx").on(table.date),
    index("finance_transactions_liability_idx").on(table.liabilityId, table.date),
  ],
)

export const financeAccountsRelations = relations(
  financeAccounts,
  ({ many }) => ({
    transactions: many(financeTransactions),
  }),
)

export const financeTransactionsRelations = relations(
  financeTransactions,
  ({ one }) => ({
    account: one(financeAccounts, {
      fields: [financeTransactions.accountId],
      references: [financeAccounts.id],
    }),
  }),
)

/**
 * Debts, credit cards and loans. Money in minor units; calendar dates as
 * "YYYY-MM-DD" in the owner's zone. Math: src/shared/finance-liabilities.ts.
 */
export const financeLiabilities = sqliteTable(
  "finance_liabilities",
  {
    id: text("id").primaryKey().$defaultFn(() => createId()),
    kind: text("kind").notNull(), // debt | credit_card | loan
    name: text("name").notNull(),
    currency: text("currency").notNull().default("RUB"),
    direction: text("direction"), // debt: i_owe | owed_to_me
    personId: text("person_id").references(() => people.id, { onDelete: "set null" }),
    counterparty: text("counterparty"),
    note: text("note"),
    amount: integer("amount"), // debt: original amount; loan: principal
    openingBalance: integer("opening_balance").notNull().default(0),
    openingDate: text("opening_date").notNull(),
    dueDate: text("due_date"),
    creditLimit: integer("credit_limit"),
    graceDays: integer("grace_days"),
    statementDay: integer("statement_day"),
    paymentDueDay: integer("payment_due_day"),
    minPaymentPercent: real("min_payment_percent"),
    annualRate: real("annual_rate"),
    termMonths: integer("term_months"),
    startDate: text("start_date"),
    paymentType: text("payment_type"), // annuity | differentiated
    monthlyPayment: integer("monthly_payment"),
    /** JSON array of days before a payment to remind, e.g. [3,1]; [] = off. */
    remindDays: text("remind_days").notNull().default("[3,1]"),
    remindTime: text("remind_time").notNull().default("10:00"),
    timeZone: text("time_zone"),
    closedAt: integer("closed_at", { mode: "timestamp_ms" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  },
  (table) => [index("finance_liabilities_kind_idx").on(table.kind)],
)

export const financeLiabilityPayments = sqliteTable(
  "finance_liability_payments",
  {
    id: text("id").primaryKey().$defaultFn(() => createId()),
    liabilityId: text("liability_id").notNull().references(() => financeLiabilities.id, { onDelete: "cascade" }),
    date: text("date").notNull(),
    amount: integer("amount").notNull(),
    note: text("note"),
    transactionId: text("transaction_id").references(() => financeTransactions.id, { onDelete: "set null" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  },
  (table) => [index("finance_liability_payments_liability_idx").on(table.liabilityId, table.date)],
)

// ============ BOARDS ============
export const boards = sqliteTable("boards", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => createId()),
  title: text("title").notNull(),
  description: text("description"),
  position: integer("position").notNull().default(0),
  kind: text("kind").notNull().default("local"),
  remoteOrigin: text("remote_origin"),
  remoteBoardId: text("remote_board_id"),
  syncStatus: text("sync_status").notNull().default("local"),
  lastSyncedAt: integer("last_synced_at", { mode: "timestamp" }),
  revision: integer("revision").notNull().default(1),
  remoteUpdatedAt: integer("remote_updated_at", { mode: "timestamp" }),
  deletedAt: integer("deleted_at", { mode: "timestamp" }),
  dirty: integer("dirty").notNull().default(0),
  // 0051: local-only presentation metadata (never synced to a remote CRM).
  color: text("color"),
  archivedAt: integer("archived_at", { mode: "timestamp" }),
  createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(
    () => new Date(),
  ),
  updatedAt: integer("updated_at", { mode: "timestamp" }).$defaultFn(
    () => new Date(),
  ),
})

export const boardColumns = sqliteTable("board_columns", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => createId()),
  boardId: text("board_id")
    .notNull()
    .references(() => boards.id, { onDelete: "cascade" }),
  remoteId: text("remote_id"),
  title: text("title").notNull(),
  position: integer("position").notNull().default(0),
  revision: integer("revision").notNull().default(1),
  remoteUpdatedAt: integer("remote_updated_at", { mode: "timestamp" }),
  deletedAt: integer("deleted_at", { mode: "timestamp" }),
  dirty: integer("dirty").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(
    () => new Date(),
  ),
  updatedAt: integer("updated_at", { mode: "timestamp" }).$defaultFn(
    () => new Date(),
  ),
}, (table) => [
  index("board_columns_board_position_idx").on(table.boardId, table.position),
  uniqueIndex("board_columns_board_remote_id_idx")
    .on(table.boardId, table.remoteId)
    .where(sql`${table.remoteId} IS NOT NULL`),
])

export const boardMembers = sqliteTable(
  "board_members",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => createId()),
    boardId: text("board_id")
      .notNull()
      .references(() => boards.id, { onDelete: "cascade" }),
    memberKey: text("member_key").notNull(),
    displayName: text("display_name").notNull(),
    isMe: integer("is_me").notNull().default(0),
    role: text("role").notNull().default("member"),
    archived: integer("archived").notNull().default(0),
    remoteUpdatedAt: integer("remote_updated_at", { mode: "timestamp" }),
    /** A board participant may be linked to a Gora member (migration 0071); free text stays. */
    memberId: text("member_id"),
  },
  (table) => [
    uniqueIndex("board_members_board_identity_idx").on(
      table.boardId,
      table.memberKey,
    ),
    index("board_members_board_archived_idx").on(table.boardId, table.archived),
  ],
)

export const boardTasks = sqliteTable(
  "board_tasks",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => createId()),
    boardId: text("board_id")
      .notNull()
      .references(() => boards.id, { onDelete: "cascade" }),
    remoteId: text("remote_id"),
    columnId: text("column_id")
      .notNull()
      .references(() => boardColumns.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    description: text("description"),
    position: integer("position").notNull().default(0),
    dueDate: integer("due_date", { mode: "timestamp" }),
    completed: integer("completed").notNull().default(0),
    revision: integer("revision").notNull().default(1),
    remoteUpdatedAt: integer("remote_updated_at", { mode: "timestamp" }),
    deletedAt: integer("deleted_at", { mode: "timestamp" }),
    dirty: integer("dirty").notNull().default(0),
    assigneeId: text("assignee_id").references(() => boardMembers.id, {
      onDelete: "set null",
    }),
    participantIds: text("participant_ids").notNull().default("[]"),
    conflict: integer("conflict").notNull().default(0),
    createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(
      () => new Date(),
    ),
    updatedAt: integer("updated_at", { mode: "timestamp" }).$defaultFn(
      () => new Date(),
    ),
  },
  (table) => [
    index("board_tasks_board_id_idx").on(table.boardId),
    uniqueIndex("board_tasks_board_remote_id_idx")
      .on(table.boardId, table.remoteId)
      .where(sql`${table.remoteId} IS NOT NULL`),
    index("board_tasks_column_id_idx").on(table.columnId),
    index("board_tasks_assignee_id_idx").on(table.assigneeId),
    index("board_tasks_board_deleted_idx").on(table.boardId, table.deletedAt),
    index("board_tasks_due_date_idx").on(table.dueDate),
  ],
)

/**
 * A card's checklist (migration 0073). Local to this device: remote boards do
 * not sync it. Soft-deleted rows (deletedAt) back the undo toast.
 */
export const boardSubtasks = sqliteTable(
  "board_subtasks",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => createId()),
    taskId: text("task_id")
      .notNull()
      .references(() => boardTasks.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    done: integer("done").notNull().default(0),
    position: integer("position").notNull().default(0),
    deletedAt: integer("deleted_at", { mode: "timestamp" }),
    createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(
      () => new Date(),
    ),
    updatedAt: integer("updated_at", { mode: "timestamp" }).$defaultFn(
      () => new Date(),
    ),
  },
  (table) => [
    index("board_subtasks_task_position_idx").on(table.taskId, table.position),
  ],
)

export const boardsRelations = relations(boards, ({ many }) => ({
  columns: many(boardColumns),
  members: many(boardMembers),
  tasks: many(boardTasks),
}))

export const boardColumnsRelations = relations(boardColumns, ({ one, many }) => ({
  board: one(boards, {
    fields: [boardColumns.boardId],
    references: [boards.id],
  }),
  tasks: many(boardTasks),
}))

export const boardMembersRelations = relations(boardMembers, ({ one, many }) => ({
  board: one(boards, {
    fields: [boardMembers.boardId],
    references: [boards.id],
  }),
  assignedTasks: many(boardTasks),
}))

export const boardTasksRelations = relations(boardTasks, ({ one }) => ({
  board: one(boards, {
    fields: [boardTasks.boardId],
    references: [boards.id],
  }),
  column: one(boardColumns, {
    fields: [boardTasks.columnId],
    references: [boardColumns.id],
  }),
  assignee: one(boardMembers, {
    fields: [boardTasks.assigneeId],
    references: [boardMembers.id],
  }),
}))

export const boardSyncOutbox = sqliteTable(
  "board_sync_outbox",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => createId()),
    boardId: text("board_id")
      .notNull()
      .references(() => boards.id, { onDelete: "cascade" }),
    taskId: text("task_id").references(() => boardTasks.id, {
      onDelete: "set null",
    }),
    columnId: text("column_id").references(() => boardColumns.id, {
      onDelete: "set null",
    }),
    entityType: text("entity_type").notNull(),
    entityId: text("entity_id").notNull(),
    operation: text("operation").notNull(),
    payload: text("payload").notNull().default("{}"),
    baseRevision: integer("base_revision").notNull(),
    status: text("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    nextAttemptAt: integer("next_attempt_at", { mode: "timestamp" }),
    enqueueOrder: integer("enqueue_order"),
    createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(
      () => new Date(),
    ),
  },
  (table) => [
    index("board_sync_outbox_board_status_idx").on(table.boardId, table.status),
    index("board_sync_outbox_retry_idx").on(table.status, table.nextAttemptAt),
    uniqueIndex("board_sync_outbox_board_enqueue_order_idx")
      .on(table.boardId, table.enqueueOrder)
      .where(sql`${table.enqueueOrder} IS NOT NULL`),
    index("board_sync_outbox_task_id_idx").on(table.taskId),
    index("board_sync_outbox_column_id_idx").on(table.columnId),
  ],
)

export const boardSyncConflicts = sqliteTable(
  "board_sync_conflicts",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => createId()),
    boardId: text("board_id")
      .notNull()
      .references(() => boards.id, { onDelete: "cascade" }),
    taskId: text("task_id").references(() => boardTasks.id, {
      onDelete: "set null",
    }),
    columnId: text("column_id").references(() => boardColumns.id, {
      onDelete: "set null",
    }),
    entityType: text("entity_type").notNull(),
    entityId: text("entity_id").notNull(),
    localVersion: text("local_version").notNull(),
    serverVersion: text("server_version").notNull(),
    detectedAt: integer("detected_at", { mode: "timestamp" }).$defaultFn(
      () => new Date(),
    ),
    resolvedAt: integer("resolved_at", { mode: "timestamp" }),
  },
  (table) => [
    index("board_sync_conflicts_board_resolved_idx").on(
      table.boardId,
      table.resolvedAt,
    ),
    index("board_sync_conflicts_task_id_idx").on(table.taskId),
    index("board_sync_conflicts_column_id_idx").on(table.columnId),
  ],
)

export const boardSyncOutboxRelations = relations(boardSyncOutbox, ({ one }) => ({
  board: one(boards, {
    fields: [boardSyncOutbox.boardId],
    references: [boards.id],
  }),
  task: one(boardTasks, {
    fields: [boardSyncOutbox.taskId],
    references: [boardTasks.id],
  }),
  column: one(boardColumns, {
    fields: [boardSyncOutbox.columnId],
    references: [boardColumns.id],
  }),
}))

export const boardSyncConflictsRelations = relations(
  boardSyncConflicts,
  ({ one }) => ({
    board: one(boards, {
      fields: [boardSyncConflicts.boardId],
      references: [boards.id],
    }),
    task: one(boardTasks, {
      fields: [boardSyncConflicts.taskId],
      references: [boardTasks.id],
    }),
    column: one(boardColumns, {
      fields: [boardSyncConflicts.columnId],
      references: [boardColumns.id],
    }),
  }),
)

// ============ CHAT MODES (Life Hub personas) ============
export const chatModes = sqliteTable("chat_modes", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => createId()),
  name: text("name").notNull(),
  systemPrompt: text("system_prompt").notNull().default(""),
  sortOrder: integer("sort_order").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(
    () => new Date(),
  ),
  updatedAt: integer("updated_at", { mode: "timestamp" }).$defaultFn(
    () => new Date(),
  ),
})

// ============ SYSTEM AGENTS ============
/**
 * Gora's own agents (system = seeded built-ins, user = made by the owner): a role with a prompt, skills,
 * its own engine/model/effort and tools. They have a direct chat and can be given project tasks.
 * Not the same as `chat_modes` (Hub personalities) or the agent definition files of Claude/Codex.
 */
export const goraAgents = sqliteTable(
  "gora_agents",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => createId()),
    /** kebab-case handle: the mention `@[sysagent:<slug>]`, the `agent` argument of project_tasks, the Task `subagent_type`. */
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    /** Purpose and when to use it; shown to the main agent. */
    description: text("description").notNull().default(""),
    icon: text("icon"),
    color: text("color"),
    systemPrompt: text("system_prompt").notNull().default(""),
    /** JSON string array: skill names from the shared skills folder. */
    skills: text("skills").notNull().default("[]"),
    specialization: text("specialization"),
    /** Same vocabulary as project_tasks.provider/model/effort; null = the default engine. */
    engine: text("engine"),
    model: text("model"),
    effort: text("effort"),
    /** JSON `{ toolsets?: string[], readonly?: boolean }`. */
    tools: text("tools").notNull().default("{}"),
    /** "system" (seeded) | "user". */
    kind: text("kind").notNull().default("user"),
    /** Stable key of a seeded agent: reseeding upserts by it and keeps the owner's edits. */
    builtinKey: text("builtin_key"),
    sortOrder: integer("sort_order").notNull().default(0),
    archivedAt: integer("archived_at", { mode: "timestamp" }),
    revision: integer("revision").notNull().default(1),
    createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
    updatedAt: integer("updated_at", { mode: "timestamp" }).$defaultFn(() => new Date()),
  },
  (table) => [
    uniqueIndex("gora_agents_slug_idx").on(table.slug),
    uniqueIndex("gora_agents_builtin_key_idx").on(table.builtinKey),
    index("gora_agents_sort_idx").on(table.sortOrder),
  ],
)

export type GoraAgent = typeof goraAgents.$inferSelect
export type NewGoraAgent = typeof goraAgents.$inferInsert

// ============ MEMORY GRAPH ============
/** kind: fact|person|project|concept|memory|note|task|entity|source */
export const memoryNodes = sqliteTable(
  "memory_nodes",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => createId()),
    modeId: text("mode_id").references(() => chatModes.id, {
      onDelete: "set null",
    }),
    kind: text("kind").notNull().default("fact"),
    title: text("title").notNull(),
    content: text("content").notNull().default(""),
    summary: text("summary"),
    tags: text("tags").notNull().default("[]"), // JSON array string
    meta: text("meta").notNull().default("{}"), // JSON object string
    importance: integer("importance").notNull().default(0), // 0-5
    createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(
      () => new Date(),
    ),
    updatedAt: integer("updated_at", { mode: "timestamp" }).$defaultFn(
      () => new Date(),
    ),
  },
  (table) => [
    index("memory_nodes_mode_id_idx").on(table.modeId),
    index("memory_nodes_kind_idx").on(table.kind),
    index("memory_nodes_updated_at_idx").on(table.updatedAt),
  ],
)

/**
 * relation: related|depends_on|part_of|contradicts|supports|mentions|
 * derived_from|same_as|parent_of|child_of
 */
export const memoryEdges = sqliteTable(
  "memory_edges",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => createId()),
    fromNodeId: text("from_node_id")
      .notNull()
      .references(() => memoryNodes.id, { onDelete: "cascade" }),
    toNodeId: text("to_node_id")
      .notNull()
      .references(() => memoryNodes.id, { onDelete: "cascade" }),
    relation: text("relation").notNull().default("related"),
    weight: integer("weight"),
    note: text("note"),
    createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(
      () => new Date(),
    ),
  },
  (table) => [
    index("memory_edges_from_node_id_idx").on(table.fromNodeId),
    index("memory_edges_to_node_id_idx").on(table.toNodeId),
  ],
)

// ============ AGENT EXPERIENCES (evo-memory) ============
/** outcome: success|fail|partial */
export const agentExperiences = sqliteTable(
  "agent_experiences",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => createId()),
    task: text("task").notNull(),
    contextSummary: text("context_summary").notNull().default(""),
    strategy: text("strategy").notNull().default(""), // strategy / lesson
    outcome: text("outcome").notNull().default("partial"),
    tags: text("tags").notNull().default("[]"), // JSON array string
    modeId: text("mode_id").references(() => chatModes.id, {
      onDelete: "set null",
    }),
    sourceChatId: text("source_chat_id").references(() => chats.id, {
      onDelete: "set null",
    }),
    createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(
      () => new Date(),
    ),
  },
  (table) => [
    index("agent_experiences_mode_id_idx").on(table.modeId),
    index("agent_experiences_outcome_idx").on(table.outcome),
  ],
)

// ============ PEOPLE (Life CRM) ============
export const people = sqliteTable(
  "people",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => createId()),
    name: text("name").notNull(),
    relationship: text("relationship").notNull().default("other"), // self|romantic|ex|family|friend|work|other
    email: text("email"),
    phone: text("phone"),
    notes: text("notes").notNull().default(""),
    /** Structured dossier JSON — see shared/person-profile.ts */
    profile: text("profile").notNull().default("{}"),
    tags: text("tags").notNull().default("[]"), // JSON array string
    importance: integer("importance").notNull().default(1), // 1-3
    memoryNodeId: text("memory_node_id").references(() => memoryNodes.id, {
      onDelete: "set null",
    }),
    lastContactAt: integer("last_contact_at", { mode: "timestamp" }),
    nextFollowUpAt: integer("next_follow_up_at", { mode: "timestamp" }),
    /** Profile photo: an asset (kind person-photo) owned by this person. */
    photoAssetId: text("photo_asset_id"),
    createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(
      () => new Date(),
    ),
    updatedAt: integer("updated_at", { mode: "timestamp" }).$defaultFn(
      () => new Date(),
    ),
  },
  (table) => [
    index("people_next_follow_up_at_idx").on(table.nextFollowUpAt),
    index("people_memory_node_id_idx").on(table.memoryNodeId),
  ],
)

/**
 * First-class person↔person edges.
 * relation: parent|child|sibling|partner|ex|friend|colleague|relative|acquaintance|other
 */
export const personLinks = sqliteTable(
  "person_links",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => createId()),
    fromPersonId: text("from_person_id")
      .notNull()
      .references(() => people.id, { onDelete: "cascade" }),
    toPersonId: text("to_person_id")
      .notNull()
      .references(() => people.id, { onDelete: "cascade" }),
    relation: text("relation").notNull().default("other"),
    note: text("note"),
    memoryEdgeId: text("memory_edge_id").references(() => memoryEdges.id, {
      onDelete: "set null",
    }),
    createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(
      () => new Date(),
    ),
    updatedAt: integer("updated_at", { mode: "timestamp" }).$defaultFn(
      () => new Date(),
    ),
  },
  (table) => [
    index("person_links_from_person_id_idx").on(table.fromPersonId),
    index("person_links_to_person_id_idx").on(table.toPersonId),
    uniqueIndex("person_links_unique_edge_idx").on(
      table.fromPersonId,
      table.toPersonId,
      table.relation,
    ),
  ],
)

/**
 * A person linked to something that is not a person: a project, a chat, a
 * document (space page) or a file on the drive. `targetId` is the project /
 * chat / diary entry id, or the drive path (`library/…`) for files.
 */
export const personEntityLinks = sqliteTable(
  "person_entity_links",
  {
    id: text("id").primaryKey().$defaultFn(() => createId()),
    personId: text("person_id").notNull().references(() => people.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(), // project|chat|document|file
    targetId: text("target_id").notNull(),
    note: text("note"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  },
  (table) => [
    index("person_entity_links_person_idx").on(table.personId),
    uniqueIndex("person_entity_links_unique_idx").on(table.personId, table.kind, table.targetId),
  ],
)

export const personInteractions = sqliteTable(
  "person_interactions",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => createId()),
    personId: text("person_id")
      .notNull()
      .references(() => people.id, { onDelete: "cascade" }),
    type: text("type").notNull().default("note"), // call|meet|message|note
    summary: text("summary").notNull().default(""),
    happenedAt: integer("happened_at", { mode: "timestamp" }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(
      () => new Date(),
    ),
  },
  (table) => [index("person_interactions_person_id_idx").on(table.personId)],
)

/** type: note|fact|task|link|media|memory_ref */
export const personBoardItems = sqliteTable(
  "person_board_items",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => createId()),
    personId: text("person_id")
      .notNull()
      .references(() => people.id, { onDelete: "cascade" }),
    type: text("type").notNull().default("note"),
    title: text("title").notNull().default(""),
    body: text("body").notNull().default(""),
    memoryNodeId: text("memory_node_id").references(() => memoryNodes.id, {
      onDelete: "set null",
    }),
    posX: integer("pos_x").notNull().default(0),
    posY: integer("pos_y").notNull().default(0),
    sortOrder: integer("sort_order").notNull().default(0),
    color: text("color"),
    pinned: integer("pinned").notNull().default(0),
    createdAt: integer("created_at", { mode: "timestamp" }).$defaultFn(
      () => new Date(),
    ),
    updatedAt: integer("updated_at", { mode: "timestamp" }).$defaultFn(
      () => new Date(),
    ),
  },
  (table) => [
    index("person_board_items_person_id_idx").on(table.personId),
    index("person_board_items_memory_node_id_idx").on(table.memoryNodeId),
  ],
)

export const chatModesRelations = relations(chatModes, ({ many }) => ({
  memoryNodes: many(memoryNodes),
  experiences: many(agentExperiences),
}))

export const memoryNodesRelations = relations(memoryNodes, ({ one, many }) => ({
  mode: one(chatModes, {
    fields: [memoryNodes.modeId],
    references: [chatModes.id],
  }),
  edgesFrom: many(memoryEdges, { relationName: "edge_from" }),
  edgesTo: many(memoryEdges, { relationName: "edge_to" }),
}))

export const memoryEdgesRelations = relations(memoryEdges, ({ one }) => ({
  fromNode: one(memoryNodes, {
    fields: [memoryEdges.fromNodeId],
    references: [memoryNodes.id],
    relationName: "edge_from",
  }),
  toNode: one(memoryNodes, {
    fields: [memoryEdges.toNodeId],
    references: [memoryNodes.id],
    relationName: "edge_to",
  }),
}))

export const agentExperiencesRelations = relations(
  agentExperiences,
  ({ one }) => ({
    mode: one(chatModes, {
      fields: [agentExperiences.modeId],
      references: [chatModes.id],
    }),
    sourceChat: one(chats, {
      fields: [agentExperiences.sourceChatId],
      references: [chats.id],
    }),
  }),
)

export const peopleRelations = relations(people, ({ one, many }) => ({
  interactions: many(personInteractions),
  boardItems: many(personBoardItems),
  linksFrom: many(personLinks, { relationName: "link_from" }),
  linksTo: many(personLinks, { relationName: "link_to" }),
  memoryNode: one(memoryNodes, {
    fields: [people.memoryNodeId],
    references: [memoryNodes.id],
  }),
}))

export const personLinksRelations = relations(personLinks, ({ one }) => ({
  fromPerson: one(people, {
    fields: [personLinks.fromPersonId],
    references: [people.id],
    relationName: "link_from",
  }),
  toPerson: one(people, {
    fields: [personLinks.toPersonId],
    references: [people.id],
    relationName: "link_to",
  }),
  memoryEdge: one(memoryEdges, {
    fields: [personLinks.memoryEdgeId],
    references: [memoryEdges.id],
  }),
}))

export const personInteractionsRelations = relations(
  personInteractions,
  ({ one }) => ({
    person: one(people, {
      fields: [personInteractions.personId],
      references: [people.id],
    }),
  }),
)

export const personBoardItemsRelations = relations(
  personBoardItems,
  ({ one }) => ({
    person: one(people, {
      fields: [personBoardItems.personId],
      references: [people.id],
    }),
    memoryNode: one(memoryNodes, {
      fields: [personBoardItems.memoryNodeId],
      references: [memoryNodes.id],
    }),
  }),
)

// ============ TYPE EXPORTS ============
export type Project = typeof projects.$inferSelect
export type NewProject = typeof projects.$inferInsert
export type Chat = typeof chats.$inferSelect
export type NewChat = typeof chats.$inferInsert
export type SubChat = typeof subChats.$inferSelect
export type NewSubChat = typeof subChats.$inferInsert
export type WorkspaceSuggestionRow = typeof workspaceSuggestions.$inferSelect
export type NewWorkspaceSuggestionRow = typeof workspaceSuggestions.$inferInsert
export type WorkspaceExtractionJob =
  typeof workspaceExtractionJobs.$inferSelect
export type NewWorkspaceExtractionJob =
  typeof workspaceExtractionJobs.$inferInsert
export type WorkspaceActivity = typeof workspaceActivity.$inferSelect
export type NewWorkspaceActivity = typeof workspaceActivity.$inferInsert
export type AnthropicAccount = typeof anthropicAccounts.$inferSelect
export type NewAnthropicAccount = typeof anthropicAccounts.$inferInsert
export type AnthropicSettings = typeof anthropicSettings.$inferSelect
export type DiaryFolder = typeof diaryFolders.$inferSelect
export type NewDiaryFolder = typeof diaryFolders.$inferInsert
export type DiaryEntry = typeof diaryEntries.$inferSelect
export type NewDiaryEntry = typeof diaryEntries.$inferInsert
export type PersonEntityLink = typeof personEntityLinks.$inferSelect
export type Reminder = typeof reminders.$inferSelect
export type NewReminder = typeof reminders.$inferInsert
export type CalendarEvent = typeof calendarEvents.$inferSelect
export type NewCalendarEvent = typeof calendarEvents.$inferInsert
export type Habit = typeof habits.$inferSelect
export type NewHabit = typeof habits.$inferInsert
export type HabitLog = typeof habitLogs.$inferSelect
export type NewHabitLog = typeof habitLogs.$inferInsert
export type HabitRelapse = typeof habitRelapses.$inferSelect
export type NewHabitRelapse = typeof habitRelapses.$inferInsert
export type HabitComment = typeof habitComments.$inferSelect
export type NewHabitComment = typeof habitComments.$inferInsert
export type Goal = typeof goals.$inferSelect
export type NewGoal = typeof goals.$inferInsert
export type FinanceAccount = typeof financeAccounts.$inferSelect
export type NewFinanceAccount = typeof financeAccounts.$inferInsert
export type FinanceLiability = typeof financeLiabilities.$inferSelect
export type FinanceLiabilityPayment = typeof financeLiabilityPayments.$inferSelect
export type FinanceTransaction = typeof financeTransactions.$inferSelect
export type NewFinanceTransaction = typeof financeTransactions.$inferInsert
export type Board = typeof boards.$inferSelect
export type NewBoard = typeof boards.$inferInsert
export type BoardColumn = typeof boardColumns.$inferSelect
export type NewBoardColumn = typeof boardColumns.$inferInsert
export type BoardMember = typeof boardMembers.$inferSelect
export type NewBoardMember = typeof boardMembers.$inferInsert
export type BoardTask = typeof boardTasks.$inferSelect
export type NewBoardTask = typeof boardTasks.$inferInsert
export type BoardSyncOutboxItem = typeof boardSyncOutbox.$inferSelect
export type NewBoardSyncOutboxItem = typeof boardSyncOutbox.$inferInsert
export type BoardSyncConflict = typeof boardSyncConflicts.$inferSelect
export type NewBoardSyncConflict = typeof boardSyncConflicts.$inferInsert
export type ChatMode = typeof chatModes.$inferSelect
export type NewChatMode = typeof chatModes.$inferInsert
export type MemoryNode = typeof memoryNodes.$inferSelect
export type NewMemoryNode = typeof memoryNodes.$inferInsert
export type MemoryEdge = typeof memoryEdges.$inferSelect
export type NewMemoryEdge = typeof memoryEdges.$inferInsert
export type AgentExperience = typeof agentExperiences.$inferSelect
export type NewAgentExperience = typeof agentExperiences.$inferInsert
export type Person = typeof people.$inferSelect
export type NewPerson = typeof people.$inferInsert
export type PersonLink = typeof personLinks.$inferSelect
export type NewPersonLink = typeof personLinks.$inferInsert
export type PersonInteraction = typeof personInteractions.$inferSelect
export type NewPersonInteraction = typeof personInteractions.$inferInsert
export type PersonBoardItem = typeof personBoardItems.$inferSelect
export type NewPersonBoardItem = typeof personBoardItems.$inferInsert

// Personal library metadata stays additive: existing diary source and history are untouched.
export const spaceEntryMetadata = sqliteTable("space_entry_metadata", {
  entryId: text("entry_id").primaryKey(),
  parentEntryId: text("parent_entry_id"),
  lastOpenedAt: integer("last_opened_at", { mode: "timestamp_ms" }),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
})
export const spaceComments = sqliteTable("space_comments", {
  id: text("id").primaryKey().$defaultFn(() => createId()),
  entryId: text("entry_id").notNull(),
  body: text("body").notNull(),
  quote: text("quote"),
  fromOffset: integer("from_offset"),
  toOffset: integer("to_offset"),
  revision: integer("revision").notNull(),
  resolved: integer("resolved", { mode: "boolean" }).notNull().default(false),
  deletedAt: integer("deleted_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
})
export const spaceSources = sqliteTable("space_sources", {
  id: text("id").primaryKey().$defaultFn(() => createId()),
  spaceId: text("space_id").notNull(),
  name: text("name").notNull(),
  kind: text("kind").notNull(),
  mimeType: text("mime_type").notNull().default("application/octet-stream"),
  size: integer("size").notNull().default(0),
  url: text("url"),
  localPath: text("local_path"),
  /** Portable file identity (migration 0041, server-runtime S15): `assets.id`. */
  assetId: text("asset_id"),
  contentText: text("content_text"),
  extractionStatus: text("extraction_status").notNull(),
  deletedAt: integer("deleted_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
}, table => [index("space_sources_space_idx").on(table.spaceId)])

/**
 * Managed files addressed by id instead of a Mac path (migration 0041,
 * server-runtime S15; src/main/lib/assets). Bytes live at
 * `${paths.data}/assets/<relative_path>`; `external_path` marks a backfilled
 * reference to a file outside the profile that was deliberately not copied.
 */
export const assets = sqliteTable("assets", {
  id: text("id").primaryKey(),
  kind: text("kind").notNull(),
  ownerType: text("owner_type"),
  ownerId: text("owner_id"),
  name: text("name").notNull(),
  mime: text("mime").notNull().default("application/octet-stream"),
  size: integer("size").notNull().default(0),
  sha256: text("sha256"),
  relativePath: text("relative_path"),
  externalPath: text("external_path"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  deletedAt: integer("deleted_at", { mode: "timestamp_ms" }),
}, table => [index("assets_owner_idx").on(table.ownerType, table.ownerId)])

/** Original values of every reference the one-time asset backfill rewrote. */
export const assetBackfillLog = sqliteTable("asset_backfill_log", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  assetId: text("asset_id"),
  sourceTable: text("source_table").notNull(),
  sourceId: text("source_id").notNull(),
  sourceField: text("source_field").notNull(),
  originalValue: text("original_value").notNull(),
  outcome: text("outcome").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
})

/**
 * Single-row lease naming the runtime that owns this profile (migration 0037,
 * src/main/runtime/lease.ts). `epoch` grows on every acquisition and is the
 * authority epoch later stamped on durable runs.
 */
export const runtimeLease = sqliteTable("runtime_lease", {
  id: integer("id").primaryKey(),
  ownerInstanceId: text("owner_instance_id").notNull(),
  ownerKind: text("owner_kind").notNull(),
  hostname: text("hostname").notNull(),
  pid: integer("pid").notNull(),
  epoch: integer("epoch").notNull(),
  acquiredAt: integer("acquired_at").notNull(),
  heartbeatAt: integer("heartbeat_at").notNull(),
}, table => [check("runtime_lease_single_row", sql`${table.id} = 1`)])

/**
 * Per-device API credentials of the headless server (migration 0038,
 * src/server/auth.ts). Only `sha256(token)` is stored; the token itself is
 * shown once in the bootstrap response. A revoked row stays for the audit
 * trail and its token is refused immediately.
 */
export const apiDevices = sqliteTable("api_devices", {
  id: text("id").primaryKey(),
  label: text("label").notNull(),
  platform: text("platform").notNull(),
  tokenHash: text("token_hash").notNull(),
  createdAt: integer("created_at").notNull(),
  lastSeenAt: integer("last_seen_at"),
  revokedAt: integer("revoked_at"),
  /** Role preset (src/shared/device-roles.ts): owner | projects | viewer | custom. Migration 0057; existing devices stay owners. */
  role: text("role").notNull().default("owner"),
  /** JSON DevicePermissions of a `custom` role; null for the presets. */
  permissions: text("permissions"),
  /** The person this device belongs to (migration 0071). `role` above is this device's restriction of the member's role. */
  memberId: text("member_id"),
}, table => [uniqueIndex("api_devices_token_hash_idx").on(table.tokenHash), index("api_devices_member_idx").on(table.memberId)])

/**
 * People who work on this server (migration 0070, src/server/members.ts). The owner is a member too. The role
 * belongs to the person; a device can only narrow it (`api_devices.role`). Timestamps are epoch ms like api_devices.
 */
export const members = sqliteTable("members", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  role: text("role").notNull().default("member"), // owner | member | observer
  status: text("status").notNull().default("active"), // invited | active | disabled
  kind: text("kind").notNull().default("staff"), // staff | guest (guests: a later stage, not licensed)
  avatar: text("avatar"),
  /** Members run no terminal unless the owner ticks this. */
  terminalEnabled: integer("terminal_enabled").notNull().default(0),
  /** Reserved for a custom set of rights (hidden under "Advanced"); null today. */
  permissions: text("permissions"),
  /** Where the name came from: migration | profile | user | invite. Only `migration` may be replaced by profile.json. */
  nameSource: text("name_source").notNull().default("user"),
  tourDoneAt: integer("tour_done_at"),
  createdAt: integer("created_at").notNull(),
  createdBy: text("created_by"),
  disabledAt: integer("disabled_at"),
}, table => [index("members_status_idx").on(table.status)])

/**
 * Invitations (migration 0071). Only `sha256(code)` is stored; the code is 256 random bits and is shown once.
 * Joining exchanges it for the ordinary short pairing code; the link itself carries no role.
 */
export const invites = sqliteTable("invites", {
  id: text("id").primaryKey(),
  codeHash: text("code_hash").notNull(),
  memberId: text("member_id").notNull().references(() => members.id, { onDelete: "cascade" }),
  expiresAt: integer("expires_at").notNull(),
  /** Devices this member may pair through this invite. */
  deviceLimit: integer("device_limit").notNull().default(2),
  createdBy: text("created_by"),
  /** pending | exchanged (code swapped for a pairing code) | used (a device joined) | revoked */
  status: text("status").notNull().default("pending"),
  createdAt: integer("created_at").notNull(),
  usedAt: integer("used_at"),
}, table => [uniqueIndex("invites_code_hash_idx").on(table.codeHash), index("invites_member_idx").on(table.memberId)])

/**
 * Who changed which device's access (migration 0057, src/server/auth.ts):
 * role changes, renames, «disconnect now», revocations of devices and tokens.
 * `actor_device_id` is the device that made the change (null: the server
 * itself, e.g. the operator CLI); `detail` is JSON (old/new role, label).
 */
export const deviceAuditLog = sqliteTable("device_audit_log", {
  id: text("id").primaryKey(),
  at: integer("at").notNull(),
  actorDeviceId: text("actor_device_id"),
  action: text("action").notNull(),
  targetKind: text("target_kind").notNull(),
  targetId: text("target_id").notNull(),
  detail: text("detail"),
}, table => [index("device_audit_log_at_idx").on(table.at)])

/**
 * Durable, server-owned agent runs (migration 0039, src/main/lib/runs/).
 * One row per accepted user turn, keyed by the stable client message id and a
 * hash of the request so a retried submission returns the same run instead of
 * executing twice. `sub_chats.stream_id` holds the active run id while the run
 * is accepted/running; `sub_chats.messages` stays the authoritative transcript.
 *
 * status: accepted | running | completed | failed | cancelled | interrupted | uncertain
 * target: workspace | hub | document | project-task | subagent
 * provider: claude-code | codex | cursor | kimi | opencode | qwen | custom:<id> | openai-compatible
 */
export const runs = sqliteTable("runs", {
  id: text("id").primaryKey(),
  clientMessageId: text("client_message_id").notNull(),
  requestHash: text("request_hash").notNull(),
  subChatId: text("sub_chat_id")
    .notNull()
    .references(() => subChats.id, { onDelete: "cascade" }),
  chatId: text("chat_id").notNull(),
  target: text("target").notNull(),
  provider: text("provider").notNull(),
  status: text("status").notNull(),
  /** runtime_lease.epoch at acceptance (0 when the runtime holds no lease). */
  ownerEpoch: integer("owner_epoch").notNull(),
  lastSeq: integer("last_seq").notNull().default(0),
  /** Host-specific provider session; informational, never reused across runtimes. */
  providerSessionId: text("provider_session_id"),
  errorText: text("error_text"),
  uncertainty: text("uncertainty"),
  /** JSON `{ runtimeKind, input }`: engine input minus image bytes. */
  inputJson: text("input_json").notNull(),
  acceptedAt: integer("accepted_at").notNull(),
  startedAt: integer("started_at"),
  finishedAt: integer("finished_at"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
  /**
   * Lineage (migration 0040): the run that spawned this one — a subagent turn
   * started by a parent chat turn's Task tool. Null for top-level turns.
   */
  parentRunId: text("parent_run_id"),
  /** Concrete provider model id for an aliased request, e.g. `opus` → `claude-opus-5-5` (migration 0044). */
  resolvedModel: text("resolved_model"),
}, table => [
  uniqueIndex("runs_sub_chat_client_msg_uq").on(table.subChatId, table.clientMessageId),
  index("runs_sub_chat_created_idx").on(table.subChatId, table.createdAt),
  index("runs_status_idx").on(table.status),
  index("runs_chat_id_updated_idx").on(table.chatId, table.updatedAt),
  index("runs_parent_run_idx").on(table.parentRunId),
])

/**
 * Ordered stream events of a run (`seq` starts at 1 and only grows). `type` is
 * the UIMessageChunk type (consecutive text/reasoning deltas are coalesced by
 * the run sink) or "finish", which is always the last event of a run.
 */
export const runEvents = sqliteTable("run_events", {
  runId: text("run_id")
    .notNull()
    .references(() => runs.id, { onDelete: "cascade" }),
  seq: integer("seq").notNull(),
  type: text("type").notNull(),
  payload: text("payload").notNull(),
  createdAt: integer("created_at").notNull(),
}, table => [primaryKey({ columns: [table.runId, table.seq] })])

// Ciphertext-only personal vault metadata (0043); key material lives on the trusted client.
export * from "./vault"
// Tables with no code left (retired notes, workspace boards/memory, hub_runtime's raw shape).
export * from "./legacy"

// ============ CONNECTED SERVERS ============
/** Owner-registered servers agents may operate (migration 0045, src/main/lib/servers). Secrets live in server_secrets, never here. */
export const servers = sqliteTable("servers", {
  id: text("id").primaryKey().$defaultFn(() => createId()),
  name: text("name").notNull(), // unique, human label (e.g. "gora-host", "bt-1")
  host: text("host"), // null while a VM is provisioning
  sshPort: integer("ssh_port").notNull().default(22),
  username: text("username").notNull(),
  authKind: text("auth_kind").notNull().default("key"), // "key" only in v1
  publicKey: text("public_key"), // OpenSSH one-liner; shown to the owner, safe to display
  keyFingerprint: text("key_fingerprint"), // SHA256:… of publicKey
  hostKeys: text("host_keys"), // known_hosts lines; null = not pinned yet
  hostKeyFingerprints: text("host_key_fingerprints"), // JSON string[] for the UI
  viaServerId: text("via_server_id").references((): AnySQLiteColumn => servers.id, { onDelete: "set null" }), // jump host
  hasDesktop: integer("has_desktop", { mode: "boolean" }).notNull().default(false),
  desktopKind: text("desktop_kind"), // "vnc" | "rdp"(reserved) | null
  desktopPort: integer("desktop_port"), // VNC port on desktopHost's loopback
  desktopHost: text("desktop_host"), // null = the server itself; "via" = the via server's loopback (libvirt console)
  origin: text("origin").notNull().default("manual"), // "manual" | "vm"
  vmName: text("vm_name"), // libvirt domain name for origin="vm"
  status: text("status").notNull().default("unknown"), // see ServerStatus
  statusDetail: text("status_detail"),
  lastCheckedAt: integer("last_checked_at"),
  createdBy: text("created_by").notNull().default("owner"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
}, t => [uniqueIndex("servers_name_idx").on(t.name)])

/** Ciphertext only (runtime.secrets). Read by the SSH pool and the VNC bridge, never by a procedure. */
export const serverSecrets = sqliteTable("server_secrets", {
  serverId: text("server_id").notNull().references(() => servers.id, { onDelete: "cascade" }),
  kind: text("kind").notNull(), // "ssh-private-key" | "vnc-password"
  ciphertext: blob("ciphertext", { mode: "buffer" }).notNull(),
  backend: text("backend").notNull(), // SecretBackend, to detect "encrypted on another runtime"
  createdAt: integer("created_at").notNull(),
}, t => [primaryKey({ columns: [t.serverId, t.kind] })])

/**
 * Owner-managed secrets (API keys, tokens). Ciphertext only (runtime.secrets); no procedure
 * returns a value or the fingerprint. Read by src/main/lib/secrets/resolve.ts alone.
 */
export const secrets = sqliteTable("secrets", {
  id: text("id").primaryKey().$defaultFn(() => createId()),
  scope: text("scope").notNull(), // "project" | "global"
  projectId: text("project_id").references(() => projects.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  ciphertext: blob("ciphertext", { mode: "buffer" }).notNull(),
  backend: text("backend").notNull(), // SecretBackend, to detect "encrypted on another runtime"
  /** HMAC-SHA256(pepper, value), hex: finds the same value again without storing it. */
  fingerprint: text("fingerprint").notNull(),
  last4: text("last4").notNull(),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
  lastUsedAt: integer("last_used_at"),
}, t => [
  uniqueIndex("secrets_global_name_idx").on(t.name).where(sql`${t.scope} = 'global'`),
  uniqueIndex("secrets_project_name_idx").on(t.projectId, t.name).where(sql`${t.scope} = 'project'`),
  index("secrets_fingerprint_idx").on(t.fingerprint),
  check("secrets_scope_check", sql`(${t.scope} = 'global' AND ${t.projectId} IS NULL) OR (${t.scope} = 'project' AND ${t.projectId} IS NOT NULL)`),
])

/** Who used which secret, never the value. Pruned to the newest 500 rows per secret. */
export const secretUsage = sqliteTable("secret_usage", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  secretId: text("secret_id").notNull().references(() => secrets.id, { onDelete: "cascade" }),
  at: integer("at").notNull(),
  action: text("action").notNull(), // captured | replaced | write_env | preview_env | ssh_exec | denied
  chatId: text("chat_id"),
  tool: text("tool"),
}, t => [index("secret_usage_secret_at_idx").on(t.secretId, t.at)])

/** Vault metadata. `pepper` is the HMAC key for secrets.fingerprint, encrypted through runtime.secrets. */
export const secretMeta = sqliteTable("secret_meta", {
  key: text("key").primaryKey(),
  ciphertext: blob("ciphertext", { mode: "buffer" }).notNull(),
  backend: text("backend").notNull(),
})

/** Per-project allowlist: agents in a project reach only these servers. */
export const projectServers = sqliteTable("project_servers", {
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  serverId: text("server_id").notNull().references(() => servers.id, { onDelete: "cascade" }),
  attachedAt: integer("attached_at").notNull(),
}, t => [primaryKey({ columns: [t.projectId, t.serverId] }), index("project_servers_server_idx").on(t.serverId)])

// ============ RUNTIME-CREATED TABLES (migration 0054) ============
// These were created on first use by their modules (CREATE TABLE IF NOT
// EXISTS); migration 0054 creates them with the same DDL, so existing
// databases keep their tables and rows. Timestamps are Unix milliseconds.

/** The owner's voice settings; one row with id 'default' (src/main/lib/voice/settings.ts). */
export const voiceSettings = sqliteTable("voice_settings", {
  id: text("id").primaryKey(),
  settings: text("settings").notNull(), // JSON (VoiceSettings)
  updatedAt: integer("updated_at").notNull(),
})

/** User voice clones for «Свой голос» (src/main/lib/voice/clones.ts); the reference WAV lives on disk. */
export const voiceClones = sqliteTable("voice_clones", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  gender: text("gender").notNull(), // "male" | "female"
  pitchHz: real("pitch_hz"),
  durationSec: real("duration_sec"),
  consent: integer("consent").notNull().default(0),
  createdAt: integer("created_at").notNull(),
})

/** Custom ASR vocabulary terms (src/main/lib/voice/vocabulary.ts). */
export const voiceVocabulary = sqliteTable("voice_vocabulary", {
  id: text("id").primaryKey(),
  term: text("term").notNull(),
  aliases: text("aliases").notNull().default("[]"), // JSON string[]
  createdAt: integer("created_at").notNull(),
})

/** Agent (automation) tokens of the headless server (src/server/agent-tokens.ts); hashes only. */
export const apiAgentTokens = sqliteTable("api_agent_tokens", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  scopes: text("scopes").notNull(), // JSON AgentScope[]
  /** Set when the token was issued inside a project (migration 0061): a private project's token stays in it. */
  projectId: text("project_id"),
  tokenHash: text("token_hash").notNull().unique(),
  createdBy: text("created_by").notNull(),
  createdAt: integer("created_at").notNull(),
  expiresAt: integer("expires_at"),
  lastSeenAt: integer("last_seen_at"),
  revokedAt: integer("revoked_at"),
})

/** A phone's lock-screen assistant credential (src/server/locked-assistant-tokens.ts); hashes only. */
export const apiLockedAssistantTokens = sqliteTable("api_locked_assistant_tokens", {
  id: text("id").primaryKey(),
  deviceId: text("device_id").notNull(),
  subChatId: text("sub_chat_id").notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  createdAt: integer("created_at").notNull(),
  lastSeenAt: integer("last_seen_at"),
  revokedAt: integer("revoked_at"),
})

/** The file manager's starred items («Помеченные»), by drive path `<rootId>/<relative>` (src/server/file-manager/marks.ts). */
export const fileStars = sqliteTable("file_stars", {
  path: text("path").primaryKey(),
  createdAt: integer("created_at").notNull(),
})

/** The file manager's recently opened files («Недавние»), newest kept; Unix milliseconds. */
export const fileRecents = sqliteTable(
  "file_recents",
  {
    path: text("path").primaryKey(),
    openedAt: integer("opened_at").notNull(),
  },
  (table) => [index("file_recents_opened_at_idx").on(table.openedAt)],
)

/**
 * «Автоматизации» (migration 0062): agent tasks started on a schedule or on an
 * event (src/main/lib/automations). `trigger` and `triggerState` are JSON.
 */
export const automations = sqliteTable(
  "automations",
  {
    id: text("id").primaryKey().$defaultFn(() => createId()),
    name: text("name").notNull(),
    prompt: text("prompt").notNull(),
    /** "hub" | "project". */
    targetKind: text("target_kind").notNull().default("hub"),
    projectId: text("project_id").references(() => projects.id, { onDelete: "cascade" }),
    /** Project target: "new" (a chat per run) | "single" (one chat keeps every run). */
    chatMode: text("chat_mode").notNull().default("new"),
    /** The chat of a "single" automation, once its first run made it. */
    chatId: text("chat_id"),
    /** null = the engine from Settings → Модели. */
    provider: text("provider"),
    model: text("model"),
    effort: text("effort"),
    /** "schedule" | "commit" | "preview_error" | "file" | "webhook" (also inside `trigger`; a column for the scheduler's query). */
    triggerKind: text("trigger_kind").notNull(),
    /** The AutomationTrigger as JSON. */
    trigger: text("trigger").notNull(),
    /** What an event trigger saw last (commit, file names, preview error), as JSON. */
    triggerState: text("trigger_state"),
    timeZone: text("time_zone").notNull().default("UTC"),
    notifyDesktop: integer("notify_desktop", { mode: "boolean" }).notNull().default(true),
    notifyMobile: integer("notify_mobile", { mode: "boolean" }).notNull().default(true),
    /** "active" | "paused". */
    status: text("status").notNull().default("active"),
    nextRunAt: integer("next_run_at", { mode: "timestamp_ms" }),
    lastRunAt: integer("last_run_at", { mode: "timestamp_ms" }),
    lastStatus: text("last_status"),
    /** SHA-256 of the webhook token; the token itself is shown once and never stored. */
    webhookTokenHash: text("webhook_token_hash"),
    webhookTokenHint: text("webhook_token_hint"),
    /** The owner confirmed this automation for a protected project (shared/automations/types.ts). */
    protectedOk: integer("protected_ok", { mode: "boolean" }).notNull().default(false),
    /** Safety cap: at most this many scheduled or event runs in 24 hours; past it the automation pauses itself. */
    maxRunsPerDay: integer("max_runs_per_day").notNull().default(24),
    /** Why it paused itself ("daily-cap:<n>"); null when the owner paused it or it is active. */
    pausedReason: text("paused_reason"),
    templateId: text("template_id"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  },
  (table) => [
    index("automations_due_idx").on(table.status, table.nextRunAt),
    index("automations_project_idx").on(table.projectId),
    uniqueIndex("automations_webhook_idx").on(table.webhookTokenHash),
  ],
)

/** One run of an automation: when, why, where (chat) and how it ended. */
export const automationRuns = sqliteTable(
  "automation_runs",
  {
    id: text("id").primaryKey().$defaultFn(() => createId()),
    automationId: text("automation_id").notNull().references(() => automations.id, { onDelete: "cascade" }),
    /** "schedule" | "catchup" | "event" | "manual". */
    reason: text("reason").notNull(),
    /** "running" | "done" | "failed" | "cancelled". */
    status: text("status").notNull().default("running"),
    startedAt: integer("started_at", { mode: "timestamp_ms" }).notNull(),
    finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
    chatId: text("chat_id"),
    subChatId: text("sub_chat_id"),
    projectId: text("project_id"),
    /** The durable run (runs.id) the turn runs as. */
    runId: text("run_id"),
    provider: text("provider"),
    model: text("model"),
    /** One line: the start of the answer, or why it failed. */
    result: text("result"),
    /** The owner is told about it when it finishes (copied from the automation at start). */
    notifyDesktop: integer("notify_desktop", { mode: "boolean" }).notNull().default(false),
  },
  (table) => [
    index("automation_runs_automation_idx").on(table.automationId, table.startedAt),
    index("automation_runs_status_idx").on(table.status),
  ],
)

export type Automation = typeof automations.$inferSelect
export type AutomationRun = typeof automationRuns.$inferSelect

/**
 * «Студия» (migration 0063): one row per image or video the owner asked a provider for (src/main/lib/studio).
 * The JSON columns hold what the contract (shared/studio.ts) calls params, inputs, error and outputs.
 * `externalRefJson` is the provider job reference that lets a restart resume polling; it never holds a key.
 */
export const studioGenerations = sqliteTable(
  "studio_generations",
  {
    id: text("id").primaryKey().$defaultFn(() => createId()),
    /** "image" | "video" | "audio" | "transcript". */
    kind: text("kind").notNull(),
    /** "openrouter" | "fal" | "replicate" | "openai" | "local-server" | "local-mac". */
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    modelLabel: text("model_label").notNull(),
    prompt: text("prompt").notNull(),
    paramsJson: text("params_json").notNull(),
    inputAssetIdsJson: text("input_asset_ids_json").notNull().default("[]"),
    /** "queued" | "running" | "done" | "failed" | "canceled". */
    status: text("status").notNull().default("queued"),
    errorJson: text("error_json"),
    progress: real("progress"),
    outputsJson: text("outputs_json").notNull().default("[]"),
    costUsd: real("cost_usd"),
    costEstimated: integer("cost_estimated", { mode: "boolean" }).notNull().default(false),
    externalRefJson: text("external_ref_json"),
    /** StudioSource as JSON: null = the owner in Студия; {kind:"agent",chatId,subChatId,label} = an agent's tool call. */
    sourceJson: text("source_json"),
    /** StudioTranscript as JSON (migration 0065 or later): set for a finished transcript. */
    transcriptJson: text("transcript_json"),
    favorite: integer("favorite", { mode: "boolean" }).notNull().default(false),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
    startedAt: integer("started_at", { mode: "timestamp_ms" }),
    finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
  },
  (table) => [index("studio_generations_created_idx").on(table.createdAt)],
)

export type StudioGenerationRow = typeof studioGenerations.$inferSelect

/**
 * Telegram bot gateway (src/main/lib/telegram, migration 0069). Server-local rows like `api_agent_tokens`: never synced.
 * The bot token is a plugin secret, the long-poll offset and the pairing code hash live in `hub_runtime`.
 */
export const telegramUsers = sqliteTable("telegram_users", {
  userId: text("user_id").primaryKey(),
  displayName: text("display_name").notNull(),
  username: text("username"),
  role: text("role").notNull(), // owner | member | viewer
  pairedAt: integer("paired_at").notNull(),
  lastSeenAt: integer("last_seen_at"),
  revokedAt: integer("revoked_at"),
  /** The member this account belongs to (migration 0071). */
  memberId: text("member_id"),
})

export const telegramChats = sqliteTable("telegram_chats", {
  chatKey: text("chat_key").primaryKey(), // chatId or chatId:topicId
  chatId: text("chat_id").notNull(),
  topicId: text("topic_id"),
  title: text("title").notNull().default(""),
  kind: text("kind").notNull(), // private | group | supergroup
  allowed: integer("allowed").notNull().default(0),
  mode: text("mode").notNull().default("mention"), // mention | all
  createdAt: integer("created_at").notNull(),
})

export const telegramBindings = sqliteTable("telegram_bindings", {
  chatKey: text("chat_key").primaryKey(),
  kind: text("kind").notNull(), // hub | project | agent
  targetId: text("target_id").notNull(),
  subChatId: text("sub_chat_id"),
  projectId: text("project_id"),
  updatedBy: text("updated_by").notNull(),
  updatedAt: integer("updated_at").notNull(),
})

export const telegramAudit = sqliteTable(
  "telegram_audit",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    ts: integer("ts").notNull(),
    userId: text("user_id"),
    chatKey: text("chat_key"),
    action: text("action").notNull(),
    target: text("target"),
    ok: integer("ok").notNull().default(1),
  },
  (table) => [index("telegram_audit_ts_idx").on(table.ts)],
)

/** Group messages the bot received (text only, migration 0070): what «read the last messages» reads. Kept 72 h, capped per chat. */
export const telegramMessages = sqliteTable(
  "telegram_messages",
  {
    chatId: text("chat_id").notNull(),
    messageId: integer("message_id").notNull(),
    chatKey: text("chat_key").notNull(), // chatId or chatId:topicId
    ts: integer("ts").notNull(),
    userId: text("user_id").notNull(),
    name: text("name").notNull(),
    text: text("text").notNull(),
    replyToId: integer("reply_to_id"),
    replyName: text("reply_name"),
  },
  (table) => [primaryKey({ columns: [table.chatId, table.messageId] }), index("telegram_messages_chat_ts_idx").on(table.chatKey, table.ts)],
)
