/** The one place the `canvas` tool is built for both transports (Claude MCP and ACP/Codex/API agents) from the same definitions. */
import { readFile } from "node:fs/promises"
import { tool as aiTool } from "ai"
import { z } from "zod"
import type { ProjectToolContextLike } from "../structure/tool-run"
import { CANVAS_TOOL_NAME, canvasDescriptionFor, canvasShapeFor } from "./canvas-tool-definitions"
import { runCanvasAnswer, type CanvasToolDeps } from "./canvas-tool-run"
import { ReadyAnswer } from "./canvas-native"
import { designToolEnabledForChat } from "./tool-registration"
import type { DesignRole } from "./tool-definitions"
import { designPluginAcpTools, designPluginMcpTools } from "./provider/design-plugin-tool"

const MAX_IMAGE = 1_500_000
const MAX_IMAGES = 4
const MAX_IMAGES_TOTAL = 4_000_000

type Block = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }

/**
 * The JSON answer as text, and the pictures of a `shot` as image blocks, so a model with eyes sees them at once. Claude (MCP) and ACP agents
 * (Codex, Kimi) take image blocks in a tool result; an OpenAI-compatible API agent would get the base64 as text, so it gets the path and a
 * note instead (`images: false`). The path is in the answer in every case: the fallback for a model that cannot see.
 */
export async function canvasContent(result: Record<string, unknown> | ReadyAnswer, images: boolean) {
  if (result instanceof ReadyAnswer) return { content: [{ type: "text" as const, text: result.text }] as Block[], ...(result.ok ? {} : { isError: true }) }
  const shots = (result.shots ?? []) as Array<{ path?: string }>
  const blocks: Block[] = []
  let total = 0
  let sent = 0
  if (images) {
    for (const s of shots) {
      if (!s.path || sent >= MAX_IMAGES) continue
      try {
        const bytes = await readFile(s.path)
        if (bytes.length > MAX_IMAGE || total + bytes.length > MAX_IMAGES_TOTAL) continue
        blocks.push({ type: "image", data: bytes.toString("base64"), mimeType: "image/png" })
        total += bytes.length
        sent++
      } catch { /* the path is still in the answer */ }
    }
  }
  const answer: Record<string, unknown> = shots.length ? { ...result, pictures: images ? (sent ? `${sent} picture(s) attached below, in the order of shots: look at them` : "the pictures are too large to attach: open the paths") : "this model cannot receive pictures through tools: open the paths, or call critic for a reviewer with eyes" } : result
  return { content: [{ type: "text" as const, text: JSON.stringify(answer, null, 2) }, ...blocks] as Block[], ...(result.ok === false ? { isError: true } : {}) }
}

function active(context: ProjectToolContextLike, role: DesignRole | null, deps?: CanvasToolDeps): role is DesignRole {
  return role !== null && designToolEnabledForChat(context.chatId, deps)
}

/** Claude Agent SDK tools (`tool` is the SDK's `tool()`); empty when there is no role or the toggle is off. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function canvasMcpTools(tool: (...args: any[]) => unknown, context: ProjectToolContextLike, role: DesignRole | null, deps?: CanvasToolDeps): unknown[] {
  if (!active(context, role, deps)) return []
  const lite = deps?.short === true
  // The design plugin's tool rides with the canvas: it exists only where a plugin is attached to the project.
  return [tool(CANVAS_TOOL_NAME, canvasDescriptionFor(lite), canvasShapeFor(lite), async (args: unknown) => canvasContent(await runCanvasAnswer(args, context, role, deps), true)), ...designPluginMcpTools(tool, context, role, deps)]
}

/** AI SDK tools for ACP engines, Codex and API agents; empty when there is no role or the toggle is off. */
export function canvasAcpTools(context: ProjectToolContextLike, role: DesignRole | null, deps?: CanvasToolDeps): Record<string, unknown> {
  if (!active(context, role, deps)) return {}
  const lite = deps?.short === true
  return {
    [CANVAS_TOOL_NAME]: aiTool({
      description: canvasDescriptionFor(lite),
      inputSchema: z.object(canvasShapeFor(lite)),
      execute: async (args: unknown) => canvasContent(await runCanvasAnswer(args, context, role, deps), !lite),
    }),
    ...designPluginAcpTools(context, role, deps),
  }
}
