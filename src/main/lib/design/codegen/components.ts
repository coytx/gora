/**
 * Components: every COMPONENT_SET (or lone COMPONENT) of the document becomes a React component whose variant properties are typed
 * literal-union props and whose text layers are string props. An instance in a screen becomes a call of it only when the instance is
 * the component plus its own text and placement: an instance with other overrides is written inline (and said so), never approximated.
 */
import { flattenResolved, renderNodeRoot, type RNode } from "../../../../shared/design-canvas/render"
import type { CanvasDocument, CanvasNode } from "../../../../shared/design-canvas/model"
import { PLACEMENT_PROPS, classesOf } from "./css-tw"
import { emitNode, isElement, plainTextOf, textBoxOf, type ComponentCalls, type EmitEnv, type EmitScope } from "./emit"
import { camel, classAttr, indent, jsxAttr, pascal, str } from "./jsx"

interface Variant {
  id: string
  props: Record<string, string>
  tree: RNode
  byId: Map<string, CanvasNode>
  sig: string
  /** TEXT node id, prop name, default text of every text layer that is one plain run. */
  slots: Array<{ id: string; prop: string; text: string }>
}
interface CompDef {
  name: string
  file: string
  /** Variant property key (as in Figma) to the prop name and its values. */
  propDefs: Array<{ key: string; prop: string; values: string[] }>
  textProps: Array<{ prop: string; def: string }>
  variants: Variant[]
}

const norm = (s: string): string => s.replace(/id="[^"]*"/g, "").replace(/url\(#[^)]*\)/g, "url(#)")

/** A structure + style signature of a tree: placement of the root and plain text runs do not count, ids do not count. */
export function sigOf(rn: RNode | string, root: boolean): string {
  if (typeof rn === "string") return "t"
  const style: Record<string, string> = {}
  for (const [k, v] of Object.entries(rn.style ?? {})) { if (root && PLACEMENT_PROPS.has(k)) continue; style[k] = v }
  const attrs: Record<string, string> = {}
  for (const [k, v] of Object.entries(rn.attrs ?? {})) if (!k.startsWith("data-") || k === "data-text") attrs[k] = v
  const plain = rn.attrs?.["data-text"] === "1" && plainTextOf(rn) !== null
  const kids = plain ? ["#"] : (rn.children ?? []).map((c) => sigOf(c, false))
  return norm(JSON.stringify([rn.tag, attrs, style, kids, rn.html ?? null]))
}

/** The plain text runs of a tree in drawing order: the TEXT node id (or the position) and its text. */
function textRuns(rn: RNode, out: Array<{ id: string | undefined; text: string }> = []): Array<{ id: string | undefined; text: string }> {
  if (rn.attrs?.["data-t"] === "TEXT") {
    const box = textBoxOf(rn)
    const text = box ? plainTextOf(box) : null
    if (text !== null) out.push({ id: rn.attrs["data-id"], text })
    return out
  }
  for (const k of rn.children ?? []) if (isElement(k)) textRuns(k, out)
  return out
}

const variantPropsOf = (n: CanvasNode): Record<string, string> => {
  if (n.variantProperties && Object.keys(n.variantProperties).length) return n.variantProperties
  const out: Record<string, string> = {}
  for (const part of n.name.split(",")) { const m = /^\s*([^=]+?)\s*=\s*(.+?)\s*$/.exec(part); if (m) out[m[1]!] = m[2]! }
  return out
}

export class ComponentRegistry implements ComponentCalls {
  readonly defs: CompDef[] = []
  private readonly byVariant = new Map<string, { def: CompDef; variant: Variant }>()

  constructor(private readonly doc: Pick<CanvasDocument, "boards" | "variables">, private readonly options: { media?: (src: string) => string | null | undefined; fonts?: readonly string[]; nodeIds: boolean; warnings: string[] }) {
    const nodes = new Map<string, CanvasNode>()
    const all: CanvasNode[] = []
    for (const b of doc.boards) for (const n of b.nodes) { if (!nodes.has(n.id)) nodes.set(n.id, n); all.push(n) }
    const taken = new Set<string>()
    const uniqueName = (raw: string): string => { const base = pascal(raw, "Component"); let name = base, i = 2; while (taken.has(name)) name = `${base}${i++}`; taken.add(name); return name }
    const sets = all.filter((n) => n.type === "COMPONENT_SET")
    const lone = all.filter((n) => n.type === "COMPONENT" && !(n.p && nodes.get(n.p)?.type === "COMPONENT_SET"))
    for (const group of [...sets.map((s) => ({ root: s, parts: all.filter((n) => n.p === s.id && n.type === "COMPONENT") })), ...lone.map((c) => ({ root: c, parts: [c] }))]) {
      if (group.parts.length === 0) continue
      const def = this.build(group.root, group.parts, uniqueName(group.root.name))
      if (def) { this.defs.push(def); for (const v of def.variants) this.byVariant.set(v.id, { def, variant: v }) }
    }
  }

  private build(root: CanvasNode, parts: CanvasNode[], name: string): CompDef | null {
    const variants: Variant[] = []
    for (const part of parts) {
      const r = renderNodeRoot(this.doc, part.id, { media: this.options.media, fonts: this.options.fonts })
      if (!r) continue
      const byId = new Map(flattenResolved(r.resolved).map((e) => [e.n.id, e.n]))
      variants.push({ id: part.id, props: variantPropsOf(part), tree: r.tree, byId, sig: sigOf(r.tree, true), slots: [] })
    }
    if (variants.length === 0) { this.options.warnings.push(`component ${root.name}: nothing to draw`); return null }
    // variant properties
    const keys: string[] = []
    for (const v of variants) for (const k of Object.keys(v.props)) if (!keys.includes(k)) keys.push(k)
    const usedProps = new Set<string>(["className", "onClick", "gid", "children"])
    const propDefs = (keys.length === 0 && variants.length > 1 ? ["variant"] : keys).map((key) => {
      let prop = camel(key, "variant"), n = 2
      while (usedProps.has(prop)) prop = `${camel(key, "variant")}${n++}`
      usedProps.add(prop)
      const values = [...new Set(variants.map((v) => (keys.length === 0 ? parts.find((p) => p.id === v.id)!.name : v.props[key]) ?? ""))]
      return { key, prop, values }
    })
    if (keys.length === 0 && variants.length > 1) variants.forEach((v) => { v.props = { variant: parts.find((p) => p.id === v.id)!.name } })
    // text props, named by the layer
    const textProps: CompDef["textProps"] = []
    for (const v of variants) {
      const seen = new Set<string>()
      for (const run of textRuns(v.tree)) {
        const layer = v.byId.get(run.id ?? "")?.name ?? "text"
        let prop = camel(layer, "text"), n = 2
        const base = prop
        while (seen.has(prop)) prop = `${base}${n++}`
        seen.add(prop)
        if (!textProps.some((t) => t.prop === prop) && usedProps.has(prop)) prop = `${prop}Text`
        if (!textProps.some((t) => t.prop === prop)) { textProps.push({ prop, def: run.text }); usedProps.add(prop) }
        v.slots.push({ id: run.id ?? "", prop, text: run.text })
      }
    }
    return { name, file: `src/components/${name}.tsx`, propDefs, textProps, variants }
  }

  /** The component file text, written with `env`'s tokens (the shared maps are not touched except the warnings). */
  fileOf(def: CompDef, env: EmitEnv): string {
    const cenv: EmitEnv = { ...env, uses: new Set(), flags: { data: false, actions: false, go: false }, components: this }
    const bodies: string[][] = def.variants.map((v) => {
      const scope: EmitScope = { byId: v.byId, inComponent: true, slots: new Map(v.slots.map((s) => [s.id, s.prop])) }
      return emitNode(v.tree, cenv, scope, def.variants.length > 1 ? 3 : 2, { compRoot: true })
    })
    const propsType = [
      ...def.propDefs.map((p) => `  ${p.prop}?: ${p.values.map(str).join(" | ")}`),
      ...def.textProps.map((t) => `  ${t.prop}?: string`),
      "  className?: string", "  onClick?: () => void", ...(this.options.nodeIds ? ["  gid?: string"] : []),
    ]
    const destructure = [
      ...def.propDefs.map((p) => `${p.prop} = ${str(p.values[0] ?? "")}`),
      ...def.textProps.map((t) => `${t.prop} = ${str(t.def)}`),
      "className", "onClick", ...(this.options.nodeIds ? ["gid"] : []),
    ]
    const head = [
      `// @gora-generated: component ${def.name} of the design (regenerate, do not edit)`,
      `import { cx } from "@/lib/cx"`,
      ...[...cenv.uses].sort().filter((u) => u !== def.name).map((u) => `import { ${u} } from "./${u}"`),
      "",
      `export interface ${def.name}Props {`, ...propsType, "}", "",
      `export function ${def.name}({ ${destructure.join(", ")} }: ${def.name}Props) {`,
    ]
    if (this.options.nodeIds) head.push(`  const pre = gid === undefined ? "" : gid.startsWith("I") ? gid : \`I\${gid}\``, `  const gp = (local: string) => \`\${pre};\${local}\``)
    const lines = [...head]
    if (def.variants.length === 1) lines.push("  return (", ...bodies[0]!, "  )")
    else {
      lines.push(`  const variant = [${def.propDefs.map((p) => p.prop).join(", ")}].join("|")`, "  switch (variant) {")
      def.variants.forEach((v, i) => {
        const key = def.propDefs.map((p) => v.props[p.key] ?? "").join("|")
        lines.push(i === 0 ? `    default:` : `    case ${str(key)}:`, "      return (", ...bodies[i]!.map((l) => `  ${l}`), "      )")
      })
      lines.push("  }")
    }
    lines.push("}", "")
    return lines.join("\n")
  }

  call(rn: RNode, cn: CanvasNode, env: EmitEnv, scope: EmitScope, depth: number, extra: string[], cursor: boolean): string[] | null {
    const hit = this.byVariant.get(cn.componentId ?? "")
    if (!hit) return null
    const { def, variant } = hit
    if (sigOf(rn, true) !== variant.sig) {
      env.warnings.push(`instance ${cn.id} of ${def.name} differs from the component beyond its text: written inline`)
      return null
    }
    const runs = textRuns(rn)
    if (runs.length !== variant.slots.length) return null
    const attrs: string[] = []
    for (const p of def.propDefs) {
      const val = variant.props[p.key]
      if (val !== undefined) attrs.push(jsxAttr(p.prop, String(val)))
    }
    variant.slots.forEach((slot, i) => {
      const def0 = def.textProps.find((t) => t.prop === slot.prop)?.def
      if (runs[i]!.text !== def0) attrs.push(jsxAttr(slot.prop, runs[i]!.text))
    })
    const placement: Record<string, string> = {}
    for (const [k, v] of Object.entries(rn.style ?? {})) if (PLACEMENT_PROPS.has(k)) placement[k] = v
    const cls = `${classesOf(placement)}${cursor ? " cursor-pointer" : ""}`.trim()
    if (cls) attrs.push(classAttr(cls))
    const id = rn.attrs?.["data-id"]
    if (env.nodeIds && id !== undefined) attrs.push(scope.inComponent ? `gid={gp(${str(id)})}` : jsxAttr("gid", String(id)))
    attrs.push(...extra.filter((e) => !e.startsWith("role=") && !e.startsWith("tabIndex")))
    env.uses.add(def.name)
    return [`${indent(depth)}<${def.name}${attrs.length ? ` ${attrs.join(" ")}` : ""} />`]
  }

  /** The files of every component. */
  files(env: EmitEnv): Array<{ path: string; content: string; name: string }> {
    return this.defs.map((d) => ({ path: d.file, content: this.fileOf(d, env), name: d.name }))
  }
}
