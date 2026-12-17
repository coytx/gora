import type { AnyRouter } from "@trpc/server"
import { createHeadlessContext } from "../trpc"
import { zodSchema } from "ai"
import { z } from "zod"
import { MODULES, MODULE_IDS, type ModuleId } from "../../../shared/modules"
import { moduleOn } from "../modules/config"

export const HUB_GORA_TOOL_NAME = "gora"
// i18n-ignore: tool description/result or input matcher for the AI model, not shown to the user
const GORA_DESCRIPTION_HEAD = "Access Gora sections from the main personal assistant. First catalog (optionally section) to discover operations and exact input schemas, then call with section, operation, input (an object; if its numbers come out empty, pass the same object as a JSON string). Existing validation, revisions and lifecycle rules apply. Timestamps are Unix milliseconds."
// i18n-ignore: tool description/result or input matcher for the AI model, not shown to the user
const GORA_DESCRIPTION_FINANCE = "Finance amounts and balances are in major units (4000 = 4 000 ₽), in and out. finance.transactionsCreate: pass source = where the money came from by name («сбер», «тинькофф», «наличные»; a credit card makes it a card purchase that adds to its debt); without source an expense uses the owner's usual source (result.paidWith) — if none is remembered, the call fails: ask once «с какой карты?»."
// i18n-ignore: tool description/result or input matcher for the AI model, not shown to the user
const GORA_DESCRIPTION_TAIL = "Use project_manager for project agents and delegation; agents in this catalog manages working agent definitions, unlike the personality modes tool."

/** Whether a section of the `gora` tool can be used: core sections always, others while their module is on. */
export function isGoraSectionOn(section: string, isOn: (id: ModuleId) => boolean = moduleOn): boolean {
  const owner = MODULE_IDS.find((id) => (MODULES[id].goraSections as readonly string[]).includes(section))
  return owner === undefined || isOn(owner)
}

/** The tool description of one turn: finance guidance only while the finance module is on. */
export function hubGoraToolDescription(isOn: (id: ModuleId) => boolean = moduleOn): string {
  return [GORA_DESCRIPTION_HEAD, ...(isOn("finance") ? [GORA_DESCRIPTION_FINANCE] : []), GORA_DESCRIPTION_TAIL].join(" ")
}

/** Everything on: the description as it ships. */
export const HUB_GORA_TOOL_DESCRIPTION = hubGoraToolDescription(() => true)
export const hubGoraToolShape = {
  action: z.enum(["catalog", "call"]),
  section: z.string().optional(),
  operation: z.string().optional(),
  /** The operation input; the same object as a JSON string is accepted too (some models drop numbers in free-form objects). */
  input: z.union([z.record(z.unknown()), z.string()]).optional(),
}

/** `input` as an object; a JSON string is parsed. */
function operationInput(raw: Record<string, unknown> | string | undefined): Record<string, unknown> | undefined {
  if (typeof raw !== "string") return raw
  if (!raw.trim()) return undefined
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { throw new Error("input: pass an object, or the object as valid JSON text") }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("input: the JSON must be an object")
  return parsed as Record<string, unknown>
}

// Explicit capabilities, not a generic IPC escape hatch. Native dialogs,
// credentials, approval resolution and synchronization setup stay in the UI.
export const HUB_SECTION_OPERATIONS = {
  calendar: ["eventsList", "entriesList", "eventsCreate", "eventsUpdate", "eventsDelete"],
  reminders: ["create", "list", "get", "update", "complete", "reopen", "snooze", "delete", "upcoming"],
  finance: ["accountsList", "accountsCreate", "accountsUpdate", "accountsDelete", "transactionsList", "transactionsCreate", "transactionsUpdate", "transactionsDelete"],
  boards: ["list", "get", "create", "update", "delete", "columnsList", "columnsCreate", "columnsUpdate", "columnsDelete", "tasksList", "tasksCreate", "tasksUpdate", "tasksDelete", "tasksMove", "subtasksList", "subtasksAdd", "subtasksUpdate", "subtasksReorder", "subtasksDelete", "membersList", "membersCreate", "membersUpdate", "membersArchive"],
  spaces: ["spacesList", "foldersList", "entriesList", "entriesGet", "historyList", "organizationTrash", "folderHistoryList", "spaceHistoryList"],
  library: ["overview", "pageLocation", "children", "commentsList", "sourcesList", "sourceLink", "sourceRead", "sourceRestore", "sourceDelete"],
  agents: ["list", "listEnabled", "get", "create", "update", "delete"],
  subagents: ["list", "activeRuns", "cancel"],
  // The owner's own system agents (roles with a prompt, skills, model and a direct chat), not the personality modes or the agent definition files.
  systemAgents: ["list", "get", "create", "update", "archive", "duplicate", "openChat", "listChats"],
} as const
type Section = keyof typeof HUB_SECTION_OPERATIONS

async function loadSection(section: Section): Promise<AnyRouter> {
  switch (section) {
    case "calendar": return (await import("../trpc/routers/calendar")).calendarRouter
    case "reminders": return (await import("../trpc/routers/reminders")).remindersRouter
    case "finance": return (await import("../trpc/routers/finance")).financeRouter
    case "boards": return (await import("../trpc/routers/boards")).boardsRouter
    case "spaces": return (await import("../trpc/routers/diary")).diaryRouter
    case "library": return (await import("../trpc/routers/space-library")).spaceLibraryRouter
    case "agents": return (await import("../trpc/routers/agents")).agentsRouter
    case "subagents": return (await import("../trpc/routers/subagents")).subagentsRouter
    case "systemAgents": return (await import("../trpc/routers/gora-agents")).goraAgentsRouter
  }
}

export async function isActiveHub(sourceChatId: string) {
  const { getDatabase, chats } = await import("../db")
  const { eq } = await import("drizzle-orm")
  const chat = getDatabase().select().from(chats).where(eq(chats.id, sourceChatId)).get()
  return chat?.kind === "hub" && !chat.archivedAt && !chat.deletedAt
}

type Dependencies = {
  isModuleOn: (id: ModuleId) => boolean
  isActiveHub: (sourceChatId: string) => boolean | Promise<boolean>
  loadSection: (section: Section) => Promise<AnyRouter>
  ownedSubagentRunIds: () => Promise<Set<string>>
}

async function ownedSubagentRunIds() {
  const { subagentActivityRegistry } = await import("../subagents/activity-registry")
  const { getDatabase, chats } = await import("../db")
  const knownChats = new Set(getDatabase().select({ id: chats.id }).from(chats).all().map(chat => chat.id))
  return new Set(subagentActivityRegistry.list().filter(run => run.parentChatId && knownChats.has(run.parentChatId)).map(run => run.runId))
}

export function createHubGoraToolHandler(sourceChatId: string, dependencies?: Partial<Dependencies>) {
  const deps = { isActiveHub, loadSection, ownedSubagentRunIds, isModuleOn: moduleOn, ...dependencies }
  return async (raw: unknown) => {
    try {
      if (!await deps.isActiveHub(sourceChatId)) throw new Error("Gora management is available only in the main personal assistant chat.")
      const parsedArgs = z.object(hubGoraToolShape).parse(raw)
      const args = { ...parsedArgs, input: operationInput(parsedArgs.input) }
      if (args.action === "catalog" && !args.section) {
        const sections = Object.fromEntries(Object.entries(HUB_SECTION_OPERATIONS).filter(([name]) => isGoraSectionOn(name, deps.isModuleOn)))
        const moduleTools = ["diary", "habits", "goals", "people"].filter((name) => !MODULE_IDS.some((id) => (MODULES[id].hubTools as readonly string[]).includes(name) && !deps.isModuleOn(id)))
        return result({ sections, otherTools: ["documents (edit spaces, folders, pages, comments and hierarchy with revision checks)", ...moduleTools, "memory_graph", "evo_memory", "agents (personality modes)", "workspaces", "project_manager"], next: "Use catalog with a section to obtain its operation input schemas. Use documents for document mutations." })
      }
      if (!args.section || !Object.hasOwn(HUB_SECTION_OPERATIONS, args.section)) throw new Error("Unknown section. Use catalog to discover available sections.")
      const section = args.section as Section
      // i18n-ignore: tool description/result or input matcher for the AI model, not shown to the user
      if (!isGoraSectionOn(section, deps.isModuleOn)) throw new Error(`The ${section} section is turned off by the owner.`)
      const allowed: readonly string[] = HUB_SECTION_OPERATIONS[section]
      if (args.action === "call" && (!args.operation || !allowed.includes(args.operation))) throw new Error("Unknown operation for this section. Use catalog first.")
      const router = await deps.loadSection(section)
      if (args.action === "catalog") {
        const operations = await Promise.all(allowed.map(async name => {
          const procedure = router._def.procedures[name]
          if (!procedure) throw new Error(`Unavailable operation: ${section}.${name}`)
          const inputs = procedure._def.inputs as z.ZodTypeAny[]
          return { operation: name, kind: procedure._def.type, inputSchema: inputs.length
            ? await zodSchema(inputs.reduce((a, b) => z.intersection(a, b))).jsonSchema
            : null }
        }))
        return result({ section, operations })
      }
      const ownedRuns = section === "subagents" && args.operation !== "list" ? await deps.ownedSubagentRunIds() : null
      if (ownedRuns && args.operation === "cancel" && !ownedRuns.has(String(args.input?.runId ?? ""))) throw new Error("Subagent run does not belong to the current profile.")
      if (!await deps.isActiveHub(sourceChatId)) throw new Error("Hub profile changed; retry from the current main chat.")
      const caller = router.createCaller(createHeadlessContext("hub-gora-tool"))
      const procedure = router._def.procedures[args.operation!]
      if (!procedure || procedure._def.type === "subscription") throw new Error("Operation unavailable")
      let input: Record<string, unknown> | undefined = procedure._def.inputs.length ? args.input ?? {} : undefined
      // Finance stores minor units (kopecks); the assistant speaks major units (4000 = 4 000 ₽).
      if (section === "finance" && input) input = mapMoney(input, toMinor)
      // Spending needs a payment source: the one named (remembered as the usual one), else the usual one.
      let paidWith: { name: string; kind: string; usual?: boolean } | null = null
      if (section === "finance" && input && (args.operation === "transactionsCreate" || args.operation === "transactionsUpdate")) {
        const chosen = await financeSource(args.operation, input)
        input = chosen.input
        paidWith = chosen.paidWith
      }
      let output = await (caller[args.operation!] as (input?: unknown) => Promise<unknown>)(input)
      if (section === "finance") output = mapMoney(output, toMajor)
      if (ownedRuns && args.operation === "activeRuns" && Array.isArray(output)) output = output.filter(run => ownedRuns.has(run.runId))
      return result({ section, operation: args.operation, result: output ?? null, ...(paidWith ? { paidWith } : {}) })
    } catch (error) {
      return { ...result({ error: error instanceof Error ? error.message : String(error) }), isError: true }
    }
  }
}

/**
 * `transactionsCreate`/`Update` from the assistant: `source` (a name) →
 * accountId / liabilityId and remembered as the usual source; an expense
 * created with none of them takes the usual source; with no usual source
 * the assistant must ask once.
 */
async function financeSource(operation: string, input: Record<string, unknown>) {
  const named0 = typeof input.source === "string" ? input.source.trim().toLowerCase() : ""
  // i18n-ignore: tool description/result or input matcher for the AI model, not shown to the user
  if (["none", "без счёта", "без счета"].includes(named0)) {
    const { source: _none, ...plain } = input
    // i18n-ignore: tool description/result or input matcher for the AI model, not shown to the user
    return { input: { ...plain, accountId: null, liabilityId: null }, paidWith: { name: "без счёта", kind: "none" } }
  }
  const { getFinanceService } = await import("../finance/accounts")
  const { readDefaultSource, rememberDefaultSource } = await import("../finance/default-source")
  const named = typeof input.source === "string" && input.source.trim() ? input.source.trim() : null
  const { source: _source, ...rest } = input
  if (named) {
    const found = getFinanceService().resolveSource(named)
    rememberDefaultSource(found)
    return {
      input: { ...rest, accountId: found.kind === "account" ? found.id : null, liabilityId: found.kind === "card" ? found.id : null },
      // i18n-ignore: tool description/result or input matcher for the AI model, not shown to the user
      paidWith: found.kind === "none" ? { name: "без счёта", kind: "none" } : { name: found.name, kind: found.kind },
    }
  }
  const explicit = rest.accountId !== undefined || rest.liabilityId !== undefined
  if (operation !== "transactionsCreate" || explicit || (rest.type ?? "expense") !== "expense") return { input: rest, paidWith: null }
  const usual = readDefaultSource()
  // i18n-ignore: tool description/result or input matcher for the AI model, not shown to the user
  if (!usual) throw new Error("Не указано, с какого счёта или карты списать, и обычный источник не запомнен. Спроси коротко один раз («с какой карты?») и передай source; «без счёта» — source: \"none\".")
  return {
    input: { ...rest, accountId: usual.kind === "account" ? usual.id : null, liabilityId: usual.kind === "card" ? usual.id : null },
    paidWith: { name: usual.name, kind: usual.kind, usual: true },
  }
}

const MONEY_KEYS = new Set(["amount", "balance"])
const toMinor = (value: number) => Math.round(value * 100)
const toMajor = (value: number) => value / 100

function mapMoney<T>(value: T, convert: (value: number) => number): T {
  if (Array.isArray(value)) return value.map(item => mapMoney(item, convert)) as T
  if (!value || typeof value !== "object" || value instanceof Date) return value
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key,
    MONEY_KEYS.has(key) && typeof item === "number" ? convert(item) : mapMoney(item, convert),
  ])) as T
}

function result(value: unknown): { content: { type: "text"; text: string }[]; isError?: boolean } {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }] }
}

/** What a space chat may use of the `gora` tool: the owner's schedule and the system agents (read), nothing that moves money or edits boards. */
export const DOCUMENT_GORA_OPERATIONS = {
  calendar: ["eventsList", "entriesList", "eventsCreate"],
  reminders: ["create", "list", "get", "upcoming", "complete"],
  systemAgents: ["list", "get", "listChats"],
} as const
// i18n-ignore: tool description for the AI model, not shown to the user
export const DOCUMENT_GORA_TOOL_DESCRIPTION = "Read the owner's calendar and reminders (and add an event or a reminder), and look up the owner's system agents. First catalog (optionally section), then call with section, operation, input (an object). Sections here: calendar, reminders, systemAgents. Pages and spaces are the documents tool."

/** The `gora` tool of a space chat: the same engine as the Home chat's, narrowed to DOCUMENT_GORA_OPERATIONS. */
export function createDocumentGoraToolHandler(sourceChatId: string, dependencies?: Partial<Dependencies>) {
  const inner = createHubGoraToolHandler(sourceChatId, { isActiveHub: () => true, ...dependencies })
  return async (raw: unknown) => {
    try {
      const args = z.object(hubGoraToolShape).parse(raw)
      if (args.action === "catalog" && !args.section) return result({ sections: DOCUMENT_GORA_OPERATIONS, next: "Use catalog with a section to obtain its operation input schemas." })
      const allowed = (DOCUMENT_GORA_OPERATIONS as Record<string, readonly string[]>)[args.section ?? ""]
      if (!allowed) throw new Error("Unknown section. Use catalog to discover available sections.")
      if (args.action === "call" && (!args.operation || !allowed.includes(args.operation))) throw new Error("Unknown operation for this section. Use catalog first.")
      const output = await inner(raw)
      if (args.action !== "catalog") return output
      // The catalog of a section lists only what this chat may call.
      try {
        const body = JSON.parse(output.content[0].text) as { operations?: Array<{ operation: string }> }
        if (body.operations) return result({ ...body, operations: body.operations.filter(op => allowed.includes(op.operation)) })
      } catch { /* an error result passes through as it is */ }
      return output
    } catch (error) {
      return { ...result({ error: error instanceof Error ? error.message : String(error) }), isError: true }
    }
  }
}
