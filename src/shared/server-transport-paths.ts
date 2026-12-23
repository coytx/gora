/**
 * How the Gora client splits its calls between transports (HTTP batch stream, a request of its own, the open WebSocket).
 * Shared by the desktop's ServerClient (src/main/server-connection/client.ts, node) and the web build's link
 * (src/web/link.ts, browser): one list, so the two clients cannot drift apart.
 */

/** WebSocket close code the server sends when it shuts down for a restart (src/server/http.ts). */
export const WS_CLOSE_SERVICE_RESTART = 1012

/**
 * Calls sent over the already-open WebSocket instead of one HTTP POST each:
 * terminal keystrokes, resizes and output acknowledgements. Over the tunnel a POST per key meant a fresh
 * ssh channel whenever keys outran one round trip (or after 5 s idle), and
 * order across connections was not guaranteed. The socket is open for as long
 * as `terminal.stream` is subscribed, runs the same context, and keeps order.
 */
export const WS_MUTATION_PATHS: ReadonlySet<string> = new Set(["terminal.write", "terminal.resize", "terminal.ack"])

/**
 * Procedures whose answer can be megabytes (chat transcripts, diffs, exports) or whose input is. They never share
 * an HTTP request with other calls: bytes of one response are written in order on one connection, so a cheap
 * answer queued behind a 100 MB transcript still waits for it over a 0.4 MB/s tunnel.
 */
export const HEAVY_SERVER_PATHS: ReadonlySet<string> = new Set([
  "chats.get",
  "chats.getSubChat",
  "chats.getSubChatMessages",
  "chats.getSubChatMessagesPage",
  "chats.getSubChatToolPart",
  "chats.getToolOutput",
  "chats.updateSubChatMessages",
  "chats.getDiff",
  "chats.getParsedDiff",
  "chats.exportChat",
])

/**
 * A query is sent as a GET with its input in the URL, and a URL has a ceiling (the browser link refuses one over 4 000
 * characters, the server's HTTP parser one over 16 KB). A query whose input is larger (the canvas names every board it
 * holds, a page asks for hundreds of pictures) failed without a word: nothing was sent, or the server answered 431.
 * Such a query travels as a POST in a request of its own (`methodOverride`; the server allows it).
 */
export const LARGE_QUERY_INPUT_CHARS = 1_500
export function isLargeQuery(op: { type: string; input: unknown }): boolean {
  if (op.type !== "query" || op.input === undefined || op.input === null) return false
  try { return JSON.stringify(op.input).length > LARGE_QUERY_INPUT_CHARS } catch { return false }
}
