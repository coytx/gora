/**
 * `diary.markdownImport` / `markdownExport` in the browser (the desktop's are
 * src/main/server-connection/split/diary-portable.ts): the server renders and
 * reads the same Markdown, the browser picks the files and downloads the result.
 */
import type { ClientHandlerDeps } from "./client-handlers"

interface Bundle {
  files: Array<{ path: string; content: string; assets: Array<{ path: string; assetId: string }> }>
  warnings: string[]
}

export interface DiaryPortableDeps {
  pick?: () => Promise<Array<{ name: string; text: () => Promise<string> }>>
  save?: (name: string, blob: Blob) => void
}

const pickMarkdown = () =>
  new Promise<File[]>((resolve) => {
    const input = document.createElement("input")
    input.type = "file"
    input.accept = ".md"
    input.multiple = true
    input.onchange = () => resolve(Array.from(input.files ?? []))
    input.oncancel = () => resolve([])
    input.click()
  })

function saveBlob(name: string, blob: Blob) {
  const link = document.createElement("a")
  link.href = URL.createObjectURL(blob)
  link.download = name
  link.click()
  // The download starts after the click returns.
  setTimeout(() => URL.revokeObjectURL(link.href), 60_000)
}

/** Pictures lying next to the files cannot be read by a browser: the server reports them as missing. */
export async function importMarkdown(call: ClientHandlerDeps["call"], input: unknown, deps: DiaryPortableDeps = {}) {
  const picked = await (deps.pick ?? pickMarkdown)()
  if (!picked.length) return { canceled: true as const, entries: [] }
  const files = await Promise.all(picked.map(async (file) => ({ name: file.name, content: await file.text() })))
  return call("mutation", "diary.importMarkdownFiles", { ...(input as object), files })
}

/** One entry without attachments is a .md; anything with folders or pictures is a .zip. */
export async function exportMarkdown(call: ClientHandlerDeps["call"], input: unknown, deps: DiaryPortableDeps = {}) {
  const bundle = (await call("query", "diary.exportMarkdownBundle", input)) as Bundle
  const save = deps.save ?? saveBlob
  const entry = Boolean((input as { entryId?: string }).entryId)
  const [first] = bundle.files
  if (entry && first && !first.assets.length) {
    save(first.path, new Blob([first.content], { type: "text/markdown" }))
  } else {
    const { default: JSZip } = await import("jszip")
    const zip = new JSZip()
    for (const file of bundle.files) {
      zip.file(file.path, file.content)
      for (const asset of file.assets) {
        // fetch() of gora-asset:// carries the login (./assets.ts).
        const response = await fetch(`gora-asset://${asset.assetId}`)
        if (!response.ok) throw new Error(`Attachment download failed (${response.status})`)
        zip.file(asset.path, await response.arrayBuffer())
      }
    }
    save(entry && first ? first.path.replace(/\.md$/, ".zip") : "notes.zip", await zip.generateAsync({ type: "blob" }))
  }
  return { canceled: false as const, success: true as const, count: bundle.files.length, warnings: bundle.warnings }
}
