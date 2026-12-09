// A tiny stdio MCP server for the scenario tests: one tool that says which process answered.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"

const server = new McpServer({ name: "fake-browser", version: "1.0.0" })
server.tool("whoami", "Tells which server process answered.", {}, async () => ({ content: [{ type: "text", text: `pid:${process.pid}` }] }))
await server.connect(new StdioServerTransport())
