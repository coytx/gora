/**
 * Composer mentions, read on the server before a prompt reaches any engine. The transcript keeps the owner's
 * text with its tokens (so the chips show); what the model gets is made here:
 * - `@[sysagent:<slug>]`: a system agent. The token becomes `@Name`, and a directive says what the owner wants
 *   (in a project chat: delegate to that agent; in the Home chat: the same through project_manager; off: say so).
 * - `@[agent:x]`, `@[skill:x]`, `@[tool:x]`, files and folders: Claude reads these itself (parseMentions); every
 *   other engine got the raw tokens before. They become plain text and hints here.
 * - `@[quote:…]` and `@[diff:…]`: text the owner selected, carried as base64. No engine decodes it; it becomes a quoted block.
 */
import { eq } from "drizzle-orm"
import { SYSAGENT_MENTION_TYPE } from "../../shared/gora-agents"
import { getRuntime } from "../runtime"
import { getDatabase, subChats } from "./db"
import { expandPastedMentions } from "./pasted-mentions"
import { delegationModeForChat } from "./gora-agents/delegation"
import { agentMentionDirective } from "./gora-agents/prompt"
import { findAgentRow, toView } from "./gora-agents/store"

const SYSAGENT_RE = new RegExp(`@\\[${SYSAGENT_MENTION_TYPE}:([a-z][a-z0-9-]{1,39})\\]`, "g")

/** The system agents' slugs a prompt mentions, in order, without repeats. */
export function systemAgentMentions(prompt: string): string[] {
  const slugs: string[] = []
  for (const match of prompt.matchAll(SYSAGENT_RE)) if (!slugs.includes(match[1]!)) slugs.push(match[1]!)
  return slugs
}

/** Mentions of the other kinds, as plain text for an engine that does not read them (Claude does). */
export function neutralizeEngineMentions(prompt: string): string {
  const skills: string[] = []
  const agents: string[] = []
  const tools: string[] = []
  const text = prompt
    .replace(/@\[skill:([^\]]+)\]/g, (_all, name: string) => { skills.push(name); return "" })
    .replace(/@\[agent:([^\]]+)\]/g, (_all, name: string) => { agents.push(name); return "" })
    .replace(/@\[tool:([^\]]+)\]/g, (_all, name: string) => { if (/^[a-zA-Z0-9_-]+$/.test(name)) tools.push(name); return "" })
    .replace(/@\[file:local:([^\]]+)\]/g, "$1")
    .replace(/@\[file:external:([^\]]+)\]/g, "$1")
    .replace(/@\[folder:local:([^\]]+)\]/g, "$1")
    .replace(/@\[folder:external:([^\]]+)\]/g, "$1")
    .trim()
  // i18n-ignore: hints for the model
  const hints = [
    skills.length ? `Use the skill${skills.length > 1 ? "s" : ""}: ${skills.join(", ")}.` : "",
    agents.length ? `Use the subagent type${agents.length > 1 ? "s" : ""} ${agents.join(", ")} for this request (Task tool, subagent_type).` : "",
    ...tools.map((name) => (name.startsWith("mcp__") ? `Use the ${name} tool for this request.` : `Use tools from the ${name} MCP server for this request.`)),
  ].filter(Boolean)
  return hints.length ? `${hints.join(" ")}\n\n${text}` : text
}

export interface MentionContext {
  /** "claude" reads agent, skill, tool, file and folder mentions itself. */
  adapterId: string
  chatId: string
  chatKind: string
  /** The sub-chat the turn runs in (an over-long pasted text is copied into its own folder). */
  subChatId?: string
}

/** Pasted-text and chat-history chips become the text they stand for (pasted-mentions.ts); a failure leaves the token. */
function withPastedText(prompt: string, context: MentionContext): string {
  if (!prompt.includes("@[pasted:") && !prompt.includes("@[chatHistory:")) return prompt
  try {
    const ownSubChatIds = getDatabase().select({ id: subChats.id }).from(subChats).where(eq(subChats.chatId, context.chatId)).all().map((row) => row.id)
    return expandPastedMentions(prompt, { sessionsRoot: getRuntime().host.paths.claudeSessions, ownSubChatIds, subChatId: context.subChatId })
  } catch {
    return prompt
  }
}

// The preview has no ":" or brackets (the composer strips them); a diff path may have both (app/[id]/page.tsx).
const SELECTION_RE = /@\[(?:quote|diff:(.+?):(\d+)):[^:\[\]]*:([A-Za-z0-9+/=]*)\] ?/g

/** Selections the owner added to the message, decoded into quoted blocks. */
function expandSelectionMentions(prompt: string): string {
  return prompt.replace(SELECTION_RE, (_all, path: string | undefined, line: string | undefined, encoded: string) => {
    const quoted = Buffer.from(encoded, "base64").toString("utf-8").split("\n").map((part) => `> ${part}`).join("\n")
    // i18n-ignore: a label inside the model prompt
    const label = path ? `Selected in the diff of ${path}${Number(line) > 0 ? `, line ${line}` : ""}` : "Quoted by the owner from the conversation"
    return `[${label}]\n${quoted}\n\n`
  })
}

/** The prompt the model gets. Unchanged when there is nothing to read. */
export function prepareMentionedPrompt(rawPrompt: string, context: MentionContext): string {
  // Decoded last: what is inside a selection is quoted text, never a mention of its own.
  return expandSelectionMentions(readMentions(rawPrompt, context))
}

function readMentions(rawPrompt: string, context: MentionContext): string {
  const prompt = withPastedText(rawPrompt, context)
  if (!prompt.includes("@[")) return prompt
  let text = context.adapterId === "claude" ? prompt : neutralizeEngineMentions(prompt)
  const slugs = systemAgentMentions(text)
  if (slugs.length === 0) return text
  const agents: Array<{ slug: string; name: string }> = []
  text = text.replace(SYSAGENT_RE, (_all, slug: string) => {
    const row = findAgentRow(slug)
    if (!row || row.archivedAt) return `@${slug}`
    const view = toView(row)
    if (!agents.some((agent) => agent.slug === view.slug)) agents.push({ slug: view.slug, name: view.name })
    return `@${view.name}`
  })
  if (agents.length === 0) return text
  const hub = context.chatKind === "hub"
  const projectChat = context.chatKind === "project"
  // Task and agent chats get no delegation directive: they are the ones doing the work.
  const mode = hub || projectChat ? delegationModeForChat(context.chatId) : "chat"
  const directive = agentMentionDirective(agents, { mode, hub })
  return directive ? `${text}\n\n${directive}` : text
}
