#!/usr/bin/env node
/**
 * `npm run build:native` - what Gora takes from native/ (Rust), built for the machine this runs on:
 *   gora-core       -> resources/bin/<platform>-<arch>/   (electron-builder ships that folder as Resources/bin)
 *   the WASM module -> src/renderer/lib/native-core/gora-web/ (checked in; Vite takes it from there)
 * Gora builds and starts without them: the TypeScript does the work then.
 * Needs cargo; for the module also the wasm32-unknown-unknown target and wasm-bindgen 0.2.130.
 */
import { execFileSync } from "node:child_process"
import { chmodSync, copyFileSync, mkdirSync, renameSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const NATIVE = join(ROOT, "native")

/** By the folder of resources/bin, so that what is built is what that folder says even when Node runs under Rosetta. */
const TARGETS = {
  "darwin-arm64": "aarch64-apple-darwin",
  "darwin-x64": "x86_64-apple-darwin",
  "linux-arm64": "aarch64-unknown-linux-gnu",
  "linux-x64": "x86_64-unknown-linux-gnu",
}

const run = (command, args, options) => execFileSync(command, args, { stdio: "inherit", ...options })

function buildCore(platform, target) {
  run("cargo", ["build", "--release", "--locked", "--target", target, "-p", "gora-core"], { cwd: NATIVE })
  const metadata = execFileSync("cargo", ["metadata", "--no-deps", "--format-version", "1"], { cwd: NATIVE, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
  const built = join(JSON.parse(metadata).target_directory, target, "release", "gora-core")
  const dir = join(ROOT, "resources", "bin", platform)
  mkdirSync(dir, { recursive: true })
  const out = join(dir, "gora-core")
  // Renamed into place: writing over a binary that is running fails on Linux and gets it killed on macOS.
  copyFileSync(built, `${out}.tmp`)
  chmodSync(`${out}.tmp`, 0o755)
  renameSync(`${out}.tmp`, out)
  console.log(`[build-native] ${out}`)
}

const platform = `${process.platform}-${process.arch}`
if (process.platform === "win32") {
  console.log("[build-native] gora-core is unix only: on Windows Gora stays on TypeScript. The WASM module is checked in; rebuild it on macOS or Linux.")
} else if (!TARGETS[platform]) {
  console.error(`[build-native] no target for ${platform}`)
  process.exit(1)
} else {
  try {
    buildCore(platform, TARGETS[platform])
    run("sh", [join(ROOT, "scripts", "build-native-web.sh")], { cwd: ROOT, env: { ...process.env, GORA_NATIVE_DIR: NATIVE } })
  } catch (error) {
    console.error(`[build-native] ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
}
