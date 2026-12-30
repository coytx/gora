// The TypeScript side of examples/speed.rs: run with ts.sh.
import { cpSync, existsSync, rmSync } from "node:fs"
import { join } from "node:path"
import { performance } from "node:perf_hooks"
import { buildLinks } from "/src/src/main/lib/design/links"
import { loadScan } from "/src/src/main/lib/design/profile-store"
import { readDesignModel } from "/src/src/main/lib/design/store"
import { buildDesignSnapshot } from "/src/src/main/lib/design/snapshot"
import { runDesignChecks } from "/src/src/main/lib/design/checks"
import { runDesignTool } from "/src/src/main/lib/design/tool-run"
import { memoryKv } from "/src/src/main/lib/structure/__tests__/memory-kv"

async function median(what: string, run: (i: number) => unknown) {
  await run(0)
  const times: number[] = []
  for (let i = 1; i <= 5; i++) { const t = performance.now(); await run(i); times.push(performance.now() - t) }
  times.sort((a, b) => a - b)
  console.log(`SPEED\t${what}\t${times[2]!.toFixed(2)}`)
}

async function main() {
  const real = "/data/sample-design"
  const from = existsSync(join(real, ".gora/design")) ? join(real, ".gora/design") : existsSync(join(real, "design")) ? join(real, "design") : real
  const root = "/tmp/speed/root"
  rmSync("/tmp/speed", { recursive: true, force: true })
  // only the layout files (the canvas and the pictures are not read by these operations), so that the copy fits a memory disk
  for (const n of ["design.json", "brand.json", "brand.options", "components", "journeys", "screens"]) if (existsSync(join(from, n))) cpSync(join(from, n), join(root, ".gora/design", n), { recursive: true })
  const kv = memoryKv()
  const deps = { sqlite: kv, enabled: true, resolveRoot: () => ({ projectId: "p1", root, projectPath: "/project-main" }), gates: false } as never
  const loaded = await readDesignModel(root)
  const screen = loaded.screens[0]!.key
  const tool = async (args: Record<string, unknown>) => {
    const r = await runDesignTool(args as never, { chatId: "c" }, "orchestrator", deps) as { ok: boolean }
    if (!r.ok) console.log("refused", JSON.stringify(r).slice(0, 200))
    return r
  }
  console.log("answers", JSON.stringify(await tool({ action: "get" })).length, loaded.screens.length, loaded.components.length, loaded.files.length, screen)
  await median("read the design model", () => readDesignModel(root))
  await median("run the model checks", () => runDesignChecks(loaded))
  await median("design get (overview)", () => tool({ action: "get" }))
  await median("design get (one screen)", () => tool({ action: "get", key: screen }))
  await median("design check", () => tool({ action: "check" }))
  await median("design impact (a token)", () => tool({ action: "impact", key: "token:color.accent" }))
  await median("design set_screen (write)", (i) => tool({ action: "set_screen", key: screen, data: { purpose: `speed ${i}` } }))
  await median("design plan_build (dry run)", () => tool({ action: "plan_build" }))
  await median("tab snapshot", () => buildDesignSnapshot({ projectId: "p1", root, sqlite: kv }))
  const view = { enabled: false, items: [], plan: { exists: false }, code: { hasSnapshot: false } } as never
  await median("links layer", () => buildLinks(loaded, { view, map: null, scan: loadScan("p1", kv) }))
}
main().catch((e) => { console.error(e); process.exit(1) })
