/** Vite: the file as a `data:` URL in the chunk that imports it. */
declare module "*.wasm?url&inline" {
  const url: string
  export default url
}
