/**
 * The module's bytes, carried inside a chunk of the bundle (loaded only when the switch is not «off»). No request is made for them,
 * so they load the same under `file://`, an app protocol, the web build under any base path and every `connect-src`. Compiling them
 * needs `'unsafe-eval'` or `'wasm-unsafe-eval'` in `script-src`: the Electron page has the first, the server's web page the second.
 */
// `url` makes Vite treat a `.wasm` as a file, `inline` puts it into the chunk
import url from "./gora-web/gora_web_bg.wasm?url&inline"

export function wasmBytes(): Uint8Array<ArrayBuffer> {
  const text = atob(url.slice(url.indexOf(",") + 1))
  const out = new Uint8Array(text.length)
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i)
  return out
}
