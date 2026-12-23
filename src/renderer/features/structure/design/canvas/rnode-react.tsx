import { createElement, memo, type ReactNode } from "react"
import { reactStyle, safeParts, type RNode } from "../../../../../shared/design-canvas/render"

/** An attribute name in React's spelling: `stroke-width` is `strokeWidth`; data-* and aria-* stay as they are. */
export const reactAttrName = (name: string): string => (/^(?:data|aria)-/.test(name) ? name : name.replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase()))

/**
 * The editor's drawing of a render tree: the same `RNode` the server turns into HTML, through the same allow-lists (`safeParts`), so
 * what the owner sees and what the PNG shows differ only by the browser that draws them.
 *
 * Memoised: the tree of a board is built once per change, so a pan or a zoom of the canvas (a new view, the same trees) costs nothing here.
 */
export const RNodeView = memo(function RNodeView({ node, keyPrefix = "n" }: { node: RNode | string; keyPrefix?: string }): ReactNode {
  if (typeof node === "string") return node
  const { attrs, style } = safeParts(node)
  const props: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(attrs)) props[reactAttrName(k)] = v
  if (Object.keys(style).length) props.style = reactStyle(style)
  if (node.tag === "img") return createElement("img", props)
  if (node.html !== undefined) return createElement(node.tag, { ...props, dangerouslySetInnerHTML: { __html: node.html } })
  return createElement(node.tag, props, ...(node.children ?? []).map((c, i) => (typeof c === "string" ? c : createElement(RNodeView, { key: `${keyPrefix}${i}`, node: c, keyPrefix: `${keyPrefix}${i}.` }))))
})
