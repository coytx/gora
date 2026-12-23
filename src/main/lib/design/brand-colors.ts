/**
 * One colour of the brand set by the owner's hand: a colour of the palette (bg, surface, fg, muted, border, accent) or one of the brand's own
 * (`token:color.<name>`), new or changed, for both themes. The canvas gets it at once (`$name`), so everything drawn with it is repainted.
 */
import { designFilePath, serializeDesignFile, type DesignBrand } from "../../../shared/design"
import { hexToOklch, roleHolders, tokenNameOf, type BridgeBrand } from "../../../shared/design-canvas/brand-bridge"
import { syncBrandToCanvas } from "./canvas-brand-sync"
import { canvasDir, readCanvasShared } from "./canvas-store"
import { DesignStoreError, readDesignModel, withDesignLock, writeDesignFile } from "./store"

const PALETTE = ["bg", "surface", "fg", "muted", "border", "accent"] as const
type PaletteName = (typeof PALETTE)[number]
const isPalette = (name: string): name is PaletteName => (PALETTE as readonly string[]).includes(name)

export type BrandColorEdit = { name: string; light: string; dark: string } | { name: string; remove: true }

const problem = (message: string): never => { throw new DesignStoreError("INVALID", message) }

/** How many places on the canvas are painted with `$name` (`$name/0.5` too). */
async function usesOf(root: string, name: string): Promise<number> {
  if (!(await canvasDir(root))) return 0
  let n = 0
  for (const b of (await readCanvasShared(root)).loaded.doc.boards) {
    const text = JSON.stringify(b.nodes)
    n += text.split(`"$${name}"`).length - 1 + (text.split(`"$${name}/`).length - 1)
  }
  return n
}

export async function editBrandColor(root: string, edit: BrandColorEdit): Promise<{ brand: DesignBrand; name: string }> {
  return withDesignLock(root, async () => {
    const loaded = await readDesignModel(root)
    const brand = loaded.brand
    if (!brand) return problem("This project has no brand yet") // i18n-ignore: only when the page is stale
    const name = tokenNameOf(edit.name)
    const next = { ...brand, tokens: [...brand.tokens] }
    const at = next.tokens.findIndex((t) => t.type === "color" && tokenNameOf(t.key) === name)
    if ("remove" in edit) {
      if (isPalette(name)) return problem("A colour of the palette can be changed, not removed") // i18n-ignore: the page offers no such button
      const used = await usesOf(root, name)
      if (used > 0) return problem(`$${name}: ${used}`)
      next.tokens = next.tokens.filter((_, i) => i !== at)
    } else {
      const themes = { light: edit.light.toLowerCase(), dark: edit.dark.toLowerCase() }
      if (isPalette(name)) {
        if (next.palette) next.palette = { ...next.palette, [name]: hexToOklch(themes.light) }
        if (next.paletteDark) next.paletteDark = { ...next.paletteDark, [name]: hexToOklch(themes.dark) }
      }
      // a token that holds this colour's role wins over the palette on the canvas: it is the one that has to change
      const holder = at < 0 && isPalette(name) ? roleHolders(brand as unknown as BridgeBrand).get(name) : undefined
      const to = holder ? next.tokens.indexOf(holder as never) : at
      if (to >= 0) next.tokens[to] = { ...next.tokens[to]!, value: undefined, alias: undefined, themes }
      else if (!isPalette(name) || !next.palette) next.tokens.push({ key: `token:color.${edit.name}`, type: "color", themes } as DesignBrand["tokens"][number])
    }
    const ser = serializeDesignFile("brand", JSON.parse(JSON.stringify(next)))
    if (!ser.ok) return problem(ser.issues.slice(0, 2).map((i) => i.message).join("; "))
    await writeDesignFile(root, designFilePath("brand")!, ser.text, loaded)
    const after = (await readDesignModel(root)).brand!
    await syncBrandToCanvas(root, after as never)
    return { brand: after, name }
  })
}
