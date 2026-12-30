import { configDefaults, defineConfig } from "vitest/config"

// The one vitest config for the repo. Run it through `npm test` (scripts/test.mjs):
// better-sqlite3 and node-pty are built for Electron's ABI, so vitest has to run
// on Electron's Node (ELECTRON_RUN_AS_NODE), not on the system node.
export default defineConfig({
  test: {
    // Many tests open a real migrated SQLite profile or spawn processes: give slow or busy machines room.
    testTimeout: 30_000,
    hookTimeout: 60_000,
    exclude: [
      ...configDefaults.exclude,
      // exFAT drives store macOS AppleDouble sidecars next to every file
      "**/._*",
      "**/node_modules/**",
      // agent worktrees and scratch evidence directories live inside the repo root
      ".claude/**",
      ".unlazy/**",
      // the Android app (android/) has its own jest suite: `cd android && npm test`
      "android/**",
      // build output
      "out/**",
      "release/**",
      "server-dist/**",
      // the Rust workspace: its target/ holds gigabytes and no test of ours
      "native/**",
    ],
  },
})
