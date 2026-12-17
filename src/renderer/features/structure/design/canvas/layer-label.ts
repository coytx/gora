import type { CanvasNode } from "../../../../../shared/design-canvas/model"

/** What a row of the layers tree says about its node. */
export interface LayerLabel {
  /** The words of the row. */
  text: string
  /** A quieter second part (the text of a kit element, the icon of a button). */
  hint?: string
  /** The node was made by a kit call and still carries it: the row is one named element of the kit. */
  kit?: boolean
  /** The words are not the node's own name (a text read from inside, the type): drawn quieter. */
  derived?: boolean
}

// i18n-ignore: names tools give to nodes, matched not shown
const GENERIC = /^(frame|group|rectangle|ellipse|vector|line|polygon|star|boolean|instance|component|section|icon|text|кадр|группа|прямоугольник|эллипс|вектор|линия|текст|иконка|t)( ?\d+)?$/i
const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim()
const short = (s: string, max = 48): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s)

/** The name and the first quoted word of a kit call: `comp Button "Войти" wide` gives Button and «Войти». */
export function kitCall(call: string | undefined): { name: string; text?: string } | null {
  if (typeof call !== "string") return null
  const m = /^\s*comp\s+([A-Za-z][\w-]*)/.exec(call)
  if (!m) return null
  const q = /"((?:[^"\\]|\\.)*)"/.exec(call.slice(m[0].length))
  const text = q ? oneLine(q[1]!.replace(/\\(.)/g, "$1")) : ""
  return text ? { name: m[1]!, text } : { name: m[1]! }
}

/** A name a tool gave by itself («Frame», «Icon», «T 2»): it says nothing, so the row reads what is inside instead. */
export const isGenericName = (name: string | undefined): boolean => !name || GENERIC.test(name.trim())

/**
 * The rows' words for a board's nodes: a kit element is its kit name, a text is what it says, a node with a name of its own keeps it,
 * and an unnamed frame is called by the first text (or the icon) inside it. `typeName` gives the word of a type when nothing else is known.
 */
export function layerLabels(rows: ReadonlyArray<{ n: CanvasNode; parent: string | null }>, typeName: (n: CanvasNode) => string): Map<string, LayerLabel> {
  const kids = new Map<string, CanvasNode[]>()
  for (const r of rows) if (r.parent) { const l = kids.get(r.parent); if (l) l.push(r.n); else kids.set(r.parent, [r.n]) }
  const textMemo = new Map<string, string>()
  const iconMemo = new Map<string, string>()
  const firstText = (n: CanvasNode, depth = 0): string => {
    const hit = textMemo.get(n.id)
    if (hit !== undefined) return hit
    let out = ""
    if (n.type === "TEXT") out = oneLine(n.characters ?? "")
    else if (depth < 12) for (const c of kids.get(n.id) ?? []) { if (c.visible === false) continue; out = firstText(c, depth + 1); if (out) break }
    textMemo.set(n.id, out)
    return out
  }
  const firstIcon = (n: CanvasNode, depth = 0): string => {
    const hit = iconMemo.get(n.id)
    if (hit !== undefined) return hit
    let out = typeof n.gora?.icon === "string" ? n.gora.icon : ""
    if (!out && depth < 12) for (const c of kids.get(n.id) ?? []) { out = firstIcon(c, depth + 1); if (out) break }
    iconMemo.set(n.id, out)
    return out
  }
  const out = new Map<string, LayerLabel>()
  for (const { n, parent } of rows) {
    const kit = kitCall(n.gora?.kit)
    if (kit) { out.set(n.id, { text: kit.name, hint: kit.text ? short(kit.text, 32) : firstIcon(n) || undefined, kit: true }); continue }
    if (parent === null) { out.set(n.id, { text: n.name || typeName(n) }); continue }
    if (n.type === "TEXT") { const said = oneLine(n.characters ?? ""); out.set(n.id, said ? { text: short(said) } : { text: n.name || typeName(n), derived: !n.name }); continue }
    if (!isGenericName(n.name)) { out.set(n.id, { text: n.name }); continue }
    const said = firstText(n)
    const icon = firstIcon(n)
    if (said) out.set(n.id, { text: short(said), derived: true })
    else if (icon) out.set(n.id, { text: icon, derived: true })
    else out.set(n.id, { text: typeName(n), derived: true })
  }
  return out
}
