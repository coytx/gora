import { trpcClient } from "./trpc"

/** The browser's substitute for «open in an editor»: the server's file, saved by the browser (20 MB at most). */
export async function downloadServerFile(filePath: string): Promise<void> {
  const file = await trpcClient.files.readBinaryFile.query({ filePath })
  if (!file.ok) throw new Error(file.reason)
  const link = document.createElement("a")
  link.href = `data:${file.mimeType};base64,${file.data}`
  link.download = filePath.split("/").pop() || "file"
  link.click()
}
