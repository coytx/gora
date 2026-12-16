#!/usr/bin/env node
/**
 * Bundle the headless Gora server (src/server/main.ts) into server-dist/.
 *
 *   node scripts/build-server.mjs            # → server-dist/server.cjs (+ .map, migrations/, bin/)
 *   node scripts/check-server-bundle.mjs     # contract: the bundle never requires "electron"
 *
 * Mirrors electron.vite.config.ts for the main bundle: CommonJS output,
 * keepNames, native/ESM-only packages external (they are installed from
 * deploy/server/package.server.json in the image). An esbuild plugin turns any
 * `electron` import reachable from the server entry into a build error, so a
 * stray desktop import fails here rather than at runtime on the server.
 */
import { build } from "esbuild"
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const OUT_DIR = join(ROOT, "server-dist")
const ENTRY = join(ROOT, "src/server/main.ts")

/** Runtime dependencies of the server image (deploy/server/package.server.json). */
export const SERVER_EXTERNALS = [
  "better-sqlite3",
  "node-pty",
  "@anthropic-ai/claude-agent-sdk",
  "@agentclientprotocol/codex-acp",
  "@openai/codex",
  "@openai/codex-*",
  "ws",
  // ssh2's optional native addons: left as failing requires, so ssh2 uses its pure-JS fallbacks
  "cpu-features",
  "*.node",
]

/** Fail the build on any import of "electron" (or "electron/...") from server code. */
const electronDenyPlugin = {
  name: "electron-deny",
  setup(pluginBuild) {
    pluginBuild.onResolve({ filter: /^electron(\/.*)?$/ }, (args) => ({
      errors: [
        {
          text: `"${args.path}" must not be imported by server code`,
          detail: `imported from ${args.importer}`,
          location: null,
        },
      ],
    }))
  },
}

/**
 * ssh2 loads two OPTIONAL native speed-ups inside try/catch (cpu-features, sshcrypto.node) and falls back to pure JS.
 * They are not installed here, so bundle them as modules that throw: the try/catch takes the fallback and
 * check-server-bundle sees no bare require of a package the image lacks.
 */
const sshOptionalNativePlugin = {
  name: "ssh2-optional-native",
  setup(pluginBuild) {
    pluginBuild.onResolve({ filter: /^cpu-features$|sshcrypto\.node$/ }, (args) => ({ path: args.path, namespace: "ssh2-optional-native" }))
    pluginBuild.onLoad({ filter: /.*/, namespace: "ssh2-optional-native" }, () => ({ contents: 'throw new Error("optional native module not bundled")', loader: "js" }))
  },
}

/**
 * electron-vite turns `import x from "./file?modulePath"` into the path of a separately bundled file (worker threads).
 * esbuild has no such query, so on the server it resolves to the sibling `<name>.cjs` this script also builds
 * (see WORKER_ENTRIES), next to server.cjs.
 */
export const WORKER_ENTRIES = { "preview-worker": "src/main/lib/office/preview-worker.ts" }
const modulePathPlugin = {
  name: "module-path",
  setup(pluginBuild) {
    pluginBuild.onResolve({ filter: /\?modulePath$/ }, (args) => ({ path: args.path, namespace: "module-path" }))
    pluginBuild.onLoad({ filter: /.*/, namespace: "module-path" }, (args) => {
      const base = args.path.replace(/\?modulePath$/, "").split("/").pop().replace(/\.[cm]?[jt]s$/, "")
      return { contents: `module.exports = require("node:path").join(__dirname, ${JSON.stringify(base + ".cjs")})`, loader: "js" }
    })
  },
}

function isAppleDouble(name) {
  return name.startsWith("._")
}

function copyMigrations() {
  const source = join(ROOT, "drizzle")
  const target = join(OUT_DIR, "migrations")
  mkdirSync(join(target, "meta"), { recursive: true })
  let count = 0
  for (const name of readdirSync(source)) {
    if (isAppleDouble(name) || !name.endsWith(".sql")) continue
    cpSync(join(source, name), join(target, name))
    count += 1
  }
  cpSync(join(source, "meta", "_journal.json"), join(target, "meta", "_journal.json"))
  return count
}

function copyClaudeBinary() {
  const binDir = join(ROOT, "resources", "bin")
  const source = join(binDir, "linux-x64", "claude")
  const target = join(OUT_DIR, "bin")
  if (!existsSync(source)) {
    console.log(
      "[build-server] resources/bin/linux-x64/claude not present; the Docker image downloads it " +
        "(or run: node scripts/download-claude-binary.mjs --platform linux-x64)",
    )
    return false
  }
  mkdirSync(target, { recursive: true })
  cpSync(source, join(target, "claude"))
  const version = join(binDir, "VERSION")
  if (existsSync(version)) cpSync(version, join(target, "VERSION"))
  return true
}

async function main() {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"))
  rmSync(OUT_DIR, { recursive: true, force: true })
  mkdirSync(OUT_DIR, { recursive: true })

  const result = await build({
    entryPoints: { server: ENTRY },
    outdir: OUT_DIR,
    outExtension: { ".js": ".cjs" },
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    keepNames: true,
    sourcemap: true,
    minify: false,
    legalComments: "none",
    metafile: true,
    logLevel: "warning",
    absWorkingDir: ROOT,
    external: SERVER_EXTERNALS,
    plugins: [electronDenyPlugin, modulePathPlugin, sshOptionalNativePlugin],
    // Bundled ESM packages (e.g. @mcpc-tech/acp-ai-provider) call
    // `createRequire(import.meta.url)`; in CommonJS output import.meta is empty,
    // so point it at the bundle file: bare requires then resolve from
    // server-dist/ upwards (repo node_modules on a Mac, /opt/gora/node_modules
    // in the image).
    banner: {
      js: 'const __gora_import_meta_url = require("node:url").pathToFileURL(__filename).href;',
    },
    define: {
      "process.env.GORA_SERVER_VERSION": JSON.stringify(pkg.version),
      "process.env.NODE_ENV": JSON.stringify("production"),
      "import.meta.url": "__gora_import_meta_url",
      // Vite-only build-time env (MAIN_VITE_*) does not exist on the server:
      // lib/config.ts and routers/voice.ts read it and must see "unset".
      "import.meta.env": "{}",
    },
  })

  // The Blender MCP: a stdio server the agent engines start as `node blender-mcp.cjs`.
  // Self-contained (the MCP SDK and zod are bundled in), unlike server.cjs.
  await build({
    entryPoints: { "blender-mcp": join(ROOT, "src/main/lib/agent-mcp/blender/main.ts") },
    outdir: OUT_DIR,
    outExtension: { ".js": ".cjs" },
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    keepNames: true,
    sourcemap: false,
    minify: false,
    legalComments: "none",
    logLevel: "warning",
    absWorkingDir: ROOT,
    plugins: [electronDenyPlugin],
  })

  // Worker-thread entries (the Office preview), each self-contained like blender-mcp.cjs.
  await build({
    entryPoints: Object.fromEntries(Object.entries(WORKER_ENTRIES).map(([name, file]) => [name, join(ROOT, file)])),
    outdir: OUT_DIR,
    outExtension: { ".js": ".cjs" },
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    keepNames: true,
    sourcemap: false,
    minify: false,
    legalComments: "none",
    logLevel: "warning",
    absWorkingDir: ROOT,
    define: { "process.env.NODE_ENV": JSON.stringify("production"), "import.meta.url": "__gora_import_meta_url", "import.meta.env": "{}" },
    banner: { js: 'const __gora_import_meta_url = require("node:url").pathToFileURL(__filename).href;' },
    plugins: [electronDenyPlugin],
  })

  cpSync(join(ROOT, "src/server/finder/posix-commit.py"), join(OUT_DIR, "posix-commit.py"))
  const migrations = copyMigrations()
  const claude = copyClaudeBinary()
  writeFileSync(
    join(OUT_DIR, "BUILD.json"),
    JSON.stringify(
      {
        name: "gora-server",
        version: pkg.version,
        builtAt: new Date().toISOString(),
        node: process.version,
        externals: SERVER_EXTERNALS,
        migrations,
        claudeBinary: claude,
      },
      null,
      2,
    ) + "\n",
  )

  const bytes = Object.values(result.metafile.outputs).reduce((sum, out) => sum + out.bytes, 0)
  const inputs = Object.keys(result.metafile.inputs).length
  console.log(
    `[build-server] server-dist/server.cjs (+ blender-mcp.cjs, preview-worker.cjs): ${(bytes / 1024 / 1024).toFixed(1)} MB from ${inputs} modules; ` +
      `${migrations} migrations copied; claude binary ${claude ? "copied" : "not bundled"}`,
  )
}

main().catch((error) => {
  console.error("[build-server] failed:", error.message ?? error)
  process.exit(1)
})
