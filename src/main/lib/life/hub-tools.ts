/**
 * The hub tool registry: every tool the personal assistant gets, as one
 * definition (name, description, zod input shape, handler). The Claude MCP
 * server and the ACP tool map are generated from it (mcp-server.ts), so the
 * two engines can never drift in names, schemas or descriptions. Handlers
 * validate their own input: ACP's ToolProxy calls execute without parsing.
 */
import type { z } from "zod"
import { getSqlite } from "../db"
import { MODULES, MODULE_IDS, type ModuleId } from "../../../shared/modules"
import { moduleOn } from "../modules/config"
import { createLanguageLessonToolHandler, ENGLISH_LESSON_TOOL_NAME, LANGUAGE_LESSON_TOOL_DESCRIPTION, LANGUAGE_LESSON_TOOL_NAME, languageLessonToolShape } from "../voice/english-lesson"
import { runWorkspaceAgentTool, toWorkspaceToolContent, WORKSPACE_TOOL_DESCRIPTION, WORKSPACE_TOOL_NAME, workspaceToolShape, type WorkspaceAgentToolContext } from "../workspace-agent-tool"
import { isDocumentChat } from "./document-chat"
import { createDocumentToolHandler, createHubDocumentToolHandler, DOCUMENT_TOOL_DESCRIPTION, documentToolShape } from "./document-tools"
import {
  createDeviceActionToolHandler, createRemindersToolHandler, createWeatherToolHandler,
  DEVICE_ACTION_TOOL_DESCRIPTION, DEVICE_ACTION_TOOL_NAME, deviceActionToolShape,
  REMINDERS_TOOL_DESCRIPTION, REMINDERS_TOOL_NAME, remindersToolShape,
  WEATHER_TOOL_DESCRIPTION, WEATHER_TOOL_NAME, weatherToolShape,
} from "./hub-device-tools"
import { createLiabilitiesToolHandler, LIABILITIES_TOOL_DESCRIPTION, LIABILITIES_TOOL_NAME, liabilitiesToolShape } from "./hub-finance-tool"
import { createDocumentGoraToolHandler, createHubGoraToolHandler, DOCUMENT_GORA_TOOL_DESCRIPTION, hubGoraToolDescription, HUB_GORA_TOOL_NAME, hubGoraToolShape } from "./hub-gora-tool"
import { createHubProjectToolHandler, HUB_PROJECT_TOOL_DESCRIPTION, HUB_PROJECT_TOOL_NAME, hubProjectToolShape } from "./hub-project-tools"
import { createSkillsToolHandler, SKILLS_TOOL_DESCRIPTION, SKILLS_TOOL_NAME, skillsToolShape } from "./hub-skills-tool"
import { runScreenshotTool, SCREENSHOT_DESCRIPTION, SCREENSHOT_TOOL_NAME, screenshotToolShape } from "../chat-files/screenshot-tool"
import { ARTIFACT_LIST_DESCRIPTION, ARTIFACT_PUBLISH_DESCRIPTION, artifactListShape, artifactPublishShape, runArtifactListTool, runArtifactPublishTool } from "../artifacts/tool"
import { ARTIFACT_LIST_TOOL_NAME, ARTIFACT_TOOL_NAME } from "../../../shared/artifacts"
import { PRESENTATION_DESCRIPTION, presentationToolShape, runPresentationTool } from "../presentations/tool"
import { PRESENTATION_TOOL_NAME } from "../../../shared/presentations/schema"
import { runSendFileTool, SEND_FILE_TOOL_NAME, sendFileDescription, sendFileToolShape } from "../chat-files/send-file-tool"
import { OFFICE_TOOL_DESCRIPTION, OFFICE_TOOL_NAME, officeToolShape, runOfficeTool } from "../office"
import { getChatFiles } from "../chat-files"
import { agentToolSpecs } from "../agent-toolsets"
import { isLockedTurn, lockedHubTools } from "./locked-turn"
import { LIFE_TOOLS } from "./mcp-handlers"

export type HubToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean }
export interface HubToolExtra {
  toolCallId?: string
  signal?: AbortSignal
}
export type HubToolHandler = (args: unknown, extra?: HubToolExtra) => Promise<HubToolResult>

export interface HubToolDefinition {
  name: string
  description: string
  shape: z.ZodRawShape
  handler: HubToolHandler
}

/** The life tools a space chat shares with the Home chat: memory and recall, and the owner's people. */
const DOCUMENT_CHAT_LIFE_TOOLS = new Set(["memory_graph", "evo_memory", "people"])

const HUB_DOCUMENTS_DESCRIPTION = `${DOCUMENT_TOOL_DESCRIPTION} In the main chat, specify spaceId explicitly when creating/moving documents; read_context is unavailable.`

/** Tool names owned by modules that are off right now. */
export function offModuleToolNames(isOn: (id: ModuleId) => boolean = moduleOn): Set<string> {
  return new Set(MODULE_IDS.filter((id) => !isOn(id)).flatMap((id) => MODULES[id].hubTools))
}

/**
 * The tools of one turn: the document tool alone in a document chat, the
 * lock-screen allowlist on a locked phone, the full hub set otherwise.
 */
export function hubToolDefinitions(context: WorkspaceAgentToolContext): HubToolDefinition[] {
  if (isDocumentChat(context.sourceChatId)) {
    if (!context.documentContext) throw new Error("Missing document request context")
    const documents = createDocumentToolHandler(context.sourceChatId, context.documentContext)
    const tools: HubToolDefinition[] = [
      { name: "documents", description: DOCUMENT_TOOL_DESCRIPTION, shape: documentToolShape, handler: (args) => documents(args as Record<string, unknown>) },
      // A space chat is an assistant too: memory and recall, the owner's people, the calendar and reminders, skills and files.
      ...LIFE_TOOLS.filter((tool) => DOCUMENT_CHAT_LIFE_TOOLS.has(tool.name)).map((tool) => ({ name: tool.name, description: tool.description, shape: tool.shape, handler: tool.handler })),
      { name: HUB_GORA_TOOL_NAME, description: DOCUMENT_GORA_TOOL_DESCRIPTION, shape: hubGoraToolShape, handler: createDocumentGoraToolHandler(context.sourceChatId) },
      { name: SKILLS_TOOL_NAME, description: SKILLS_TOOL_DESCRIPTION, shape: skillsToolShape, handler: createSkillsToolHandler(context) },
    ]
    let scratch: string | null = null
    try { scratch = getChatFiles().ensureScratchDir(context.sourceChatId) } catch { scratch = null }
    const fileTarget = { chatId: context.sourceChatId }
    tools.push({ name: ARTIFACT_TOOL_NAME, description: ARTIFACT_PUBLISH_DESCRIPTION, shape: artifactPublishShape, handler: async (args) => {
      const result = await runArtifactPublishTool(args, fileTarget)
      return { content: [{ type: "text", text: JSON.stringify(result) }], ...(result.ok === false ? { isError: true as const } : {}) }
    } })
    tools.push({ name: ARTIFACT_LIST_TOOL_NAME, description: ARTIFACT_LIST_DESCRIPTION, shape: artifactListShape, handler: async () => {
      const result = runArtifactListTool(fileTarget)
      return { content: [{ type: "text", text: JSON.stringify(result) }], ...(result.ok === false ? { isError: true as const } : {}) }
    } })
    tools.push({ name: PRESENTATION_TOOL_NAME, description: PRESENTATION_DESCRIPTION, shape: presentationToolShape, handler: async (args) => {
      const result = await runPresentationTool(args, fileTarget)
      return { content: [{ type: "text", text: JSON.stringify(result) }], ...(result.ok === false ? { isError: true as const } : {}) }
    } })
    tools.push({ name: SEND_FILE_TOOL_NAME, description: sendFileDescription(scratch), shape: sendFileToolShape, handler: async (args) => {
      const result = await runSendFileTool(args, fileTarget)
      return { content: [{ type: "text", text: JSON.stringify(result) }], ...(result.ok === false ? { isError: true as const } : {}) }
    } })
    tools.push({ name: OFFICE_TOOL_NAME, description: OFFICE_TOOL_DESCRIPTION, shape: officeToolShape, handler: async (args) => {
      const result = await runOfficeTool(args, fileTarget)
      return { content: [{ type: "text", text: JSON.stringify(result) }], ...(result.ok === false ? { isError: true as const } : {}) }
    } })
    const off = offModuleToolNames()
    return off.size ? tools.filter((tool) => !off.has(tool.name)) : tools
  }
  // Locked phone: only the lock-screen allowlist exists in this turn.
  if (isLockedTurn(context.deviceContext)) {
    return Object.entries(lockedHubTools(context)).map(([name, tool]) => ({
      name, description: tool.description, shape: tool.shape,
      handler: (args, extra) => (tool.handler as (args: unknown, extra?: HubToolExtra) => Promise<HubToolResult>)(args, extra),
    }))
  }
  const hubDocuments = createHubDocumentToolHandler(context.sourceChatId, context.requestId)
  const lesson = createLanguageLessonToolHandler(context, getSqlite)
  const tools: HubToolDefinition[] = [
    { name: "documents", description: HUB_DOCUMENTS_DESCRIPTION, shape: documentToolShape, handler: (args) => hubDocuments(args as Record<string, unknown>) },
    { name: HUB_GORA_TOOL_NAME, description: hubGoraToolDescription(), shape: hubGoraToolShape, handler: createHubGoraToolHandler(context.sourceChatId) },
    { name: HUB_PROJECT_TOOL_NAME, description: HUB_PROJECT_TOOL_DESCRIPTION, shape: hubProjectToolShape, handler: createHubProjectToolHandler(context.sourceChatId, undefined, context.subChatId ?? null) },
    { name: SKILLS_TOOL_NAME, description: SKILLS_TOOL_DESCRIPTION, shape: skillsToolShape, handler: createSkillsToolHandler(context) },
    ...LIFE_TOOLS.map((tool) => ({ name: tool.name, description: tool.description, shape: tool.shape, handler: tool.handler })),
    { name: WEATHER_TOOL_NAME, description: WEATHER_TOOL_DESCRIPTION, shape: weatherToolShape, handler: createWeatherToolHandler(context.deviceContext) },
    { name: REMINDERS_TOOL_NAME, description: REMINDERS_TOOL_DESCRIPTION, shape: remindersToolShape, handler: createRemindersToolHandler(context) },
    { name: LIABILITIES_TOOL_NAME, description: LIABILITIES_TOOL_DESCRIPTION, shape: liabilitiesToolShape, handler: createLiabilitiesToolHandler(context) },
    { name: LANGUAGE_LESSON_TOOL_NAME, description: LANGUAGE_LESSON_TOOL_DESCRIPTION, shape: languageLessonToolShape, handler: (args) => lesson(args as Record<string, unknown>) },
    // The English-only name older lesson transcripts call.
    { name: ENGLISH_LESSON_TOOL_NAME, description: "Same as language_lesson (old name).", shape: languageLessonToolShape, handler: (args) => lesson(args as Record<string, unknown>) },
  ]
  // Files and screenshots for the owner: the scratch folder is the Home chat's only file root.
  const fileTarget = { chatId: context.sourceChatId }
  let scratch: string | null = null
  try { scratch = getChatFiles().ensureScratchDir(context.sourceChatId) } catch { scratch = null }
  const asHubResult = (result: Record<string, unknown>): HubToolResult => ({
    content: [{ type: "text", text: JSON.stringify(result) }],
    ...(result.ok === false ? { isError: true as const } : {}),
  })
  tools.push(
    { name: SEND_FILE_TOOL_NAME, description: sendFileDescription(scratch), shape: sendFileToolShape, handler: async (args) => asHubResult(await runSendFileTool(args, fileTarget)) },
    { name: SCREENSHOT_TOOL_NAME, description: SCREENSHOT_DESCRIPTION, shape: screenshotToolShape, handler: async (args) => asHubResult(await runScreenshotTool(args, fileTarget)) },
    { name: ARTIFACT_TOOL_NAME, description: ARTIFACT_PUBLISH_DESCRIPTION, shape: artifactPublishShape, handler: async (args) => asHubResult(await runArtifactPublishTool(args, fileTarget)) },
    { name: ARTIFACT_LIST_TOOL_NAME, description: ARTIFACT_LIST_DESCRIPTION, shape: artifactListShape, handler: async () => asHubResult(runArtifactListTool(fileTarget)) },
    { name: PRESENTATION_TOOL_NAME, description: PRESENTATION_DESCRIPTION, shape: presentationToolShape, handler: async (args) => asHubResult(await runPresentationTool(args, fileTarget)) },
    { name: OFFICE_TOOL_NAME, description: OFFICE_TOOL_DESCRIPTION, shape: officeToolShape, handler: async (args) => asHubResult(await runOfficeTool(args, fileTarget)) },
  )
  // Студия generation and media processing, when the owner turned them on for the main chat (their files go to the scratch folder).
  for (const spec of agentToolSpecs({ chatId: context.sourceChatId, subChatId: context.subChatId ?? null, hub: true, projectPath: null })) {
    tools.push({ name: spec.name, description: spec.description, shape: spec.shape, handler: async (args, extra) => asHubResult(await spec.run(args, extra?.signal)) })
  }
  // Phone turns only: the phone executes the action it sees in the stream.
  if (context.deviceContext) {
    tools.push({ name: DEVICE_ACTION_TOOL_NAME, description: DEVICE_ACTION_TOOL_DESCRIPTION, shape: deviceActionToolShape, handler: createDeviceActionToolHandler(context) })
  }
  tools.push({
    name: WORKSPACE_TOOL_NAME, description: WORKSPACE_TOOL_DESCRIPTION, shape: workspaceToolShape,
    handler: async (args) => toWorkspaceToolContent(await runWorkspaceAgentTool(args as Parameters<typeof runWorkspaceAgentTool>[0], context)),
  })
  // A module the owner turned off disappears for the agent; evaluated on every turn, not once.
  const off = offModuleToolNames()
  return off.size ? tools.filter((tool) => !off.has(tool.name)) : tools
}
