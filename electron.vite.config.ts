import { defineConfig, externalizeDepsPlugin } from "electron-vite"
import { resolve } from "path"
import { readFileSync } from "fs"
import react from "@vitejs/plugin-react"
import tailwindcss from "tailwindcss"
import autoprefixer from "autoprefixer"

const isDev = process.env.NODE_ENV !== "production"

// One value names a build everywhere: the number the updater orders releases by, the marker the release check
// reads back out of the artifact, and the `--build` of `gora-release publish`. A release build
// (GORA_RELEASE_BUILD=1) must be given it (`node scripts/release/build-number.mjs`); other builds are build 0.
const buildNumber = process.env.GORA_BUILD_NUMBER ?? "0"
if (process.env.GORA_RELEASE_BUILD === "1" && !/^[1-9]\d{0,14}$/.test(buildNumber)) {
  throw new Error("GORA_RELEASE_BUILD=1 needs GORA_BUILD_NUMBER, a positive integer (node scripts/release/build-number.mjs)")
}
const appVersion = (JSON.parse(readFileSync(resolve(__dirname, "package.json"), "utf8")) as { version: string }).version

export default defineConfig({
  main: {
    plugins: [
      externalizeDepsPlugin({
        // Don't externalize these - bundle them instead
        exclude: ["@ai-sdk/openai-compatible", "superjson", "trpc-electron", "gray-matter", "async-mutex", "ws", "@lezer/markdown",
          // Office and presentation libraries: the Mac app is updated by replacing only out/ inside app.asar, so a package missing from the installed node_modules must be inside the bundle.
          "pptxgenjs", "exceljs", "docx", "mammoth", "jszip", "fast-xml-parser", "marked",
          // egress-proxy runtime deps: not in the installed asar node_modules, so bundle them.
          "undici", "socks", "smart-buffer", "ip-address",
          // VDS auto-setup SSH client (pure-JS fallbacks; the optional native cpu-features/sshcrypto.node are not installed).
          "ssh2", "asn1", "bcrypt-pbkdf", "tweetnacl", "safer-buffer"],
      }),
    ],
    // keepNames: preserve class/function `.name` in the minified Node bundle
    // (error classes, bundled libs that inspect constructor names, readable stacks).
    esbuild: { keepNames: true },
    // `ws` (server connection) is bundled (see exclude above); its optional
    // native `bufferutil`/`utf-8-validate` resolve to empty stubs in the bundle, so
    // client frames could not be masked ("d.mask is not a function"). Force ws's
    // built-in JavaScript implementations.
    define: {
      "process.env.WS_NO_BUFFER_UTIL": JSON.stringify("1"),
      "process.env.WS_NO_UTF_8_VALIDATE": JSON.stringify("1"),
      // Monotonic build number the updater orders releases by, and the marker scripts/release/verify-desktop-artifact.mjs reads back.
      "process.env.GORA_BUILD_NUMBER": JSON.stringify(buildNumber),
      "process.env.GORA_BUILD_MARKER": JSON.stringify(`gora-build-marker=${appVersion}+${buildNumber}`),
    },
    build: {
      minify: isDev ? false : "esbuild",
      lib: {
        entry: resolve(__dirname, "src/main/index.ts"),
      },
      rollupOptions: {
        external: [
          "electron",
          "better-sqlite3",
          "@prisma/client",
          "@anthropic-ai/claude-agent-sdk", // ESM module - must use dynamic import
          // ssh2's optional native addons (cpu-features, sshcrypto.node): left out so its pure-JS fallbacks load
          "cpu-features",
          /\.node$/,
        ],
        output: {
          format: "cjs",
        },
      },
    },
  },
  preload: {
    plugins: [
      externalizeDepsPlugin({
        exclude: ["trpc-electron"],
      }),
    ],
    esbuild: { keepNames: true },
    build: {
      minify: isDev ? false : "esbuild",
      lib: {
        entry: resolve(__dirname, "src/preload/index.ts"),
      },
      rollupOptions: {
        external: ["electron"],
        output: {
          format: "cjs",
        },
      },
    },
  },
  renderer: {
    plugins: [
      react({
        // In dev mode, use WDYR as JSX import source to track ALL component re-renders
        jsxImportSource: isDev
          ? "@welldone-software/why-did-you-render"
          : undefined,
      }),
    ],
    resolve: {
      alias: {
        "@": resolve(__dirname, "src/renderer"),
      },
    },
    build: {
      // electron-vite 3 defaults minify to false for all targets; without this
      // the renderer entry chunk ships unminified (~17 MB).
      // GORA_NO_MINIFY=1 gives a readable stack for diagnosing a renderer crash (never set for a release build).
      minify: process.env.GORA_NO_MINIFY === "1" ? false : "esbuild",
      cssMinify: true,
      rollupOptions: {
        input: {
          index: resolve(__dirname, "src/renderer/index.html"),
        },
      },
    },
    css: {
      postcss: {
        plugins: [tailwindcss, autoprefixer],
      },
    },
  },
})
