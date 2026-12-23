/** An image as an object URL: the bytes live once in the browser's blob store, not as megabytes of base64 in the state and in every element's style. */
export function objectUrlOf(dataUrl: string): string {
  if (typeof URL.createObjectURL !== "function") return dataUrl
  const m = /^data:(image\/[a-z+.-]+);base64,(.+)$/s.exec(dataUrl)
  if (!m) return dataUrl
  try { return URL.createObjectURL(new Blob([Uint8Array.from(atob(m[2]!), (c) => c.charCodeAt(0))], { type: m[1]! })) } catch { return dataUrl }
}
