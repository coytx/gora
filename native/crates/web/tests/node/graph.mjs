// Parity of the module's maps against the goldens of the TypeScript:
//   node graph.mjs <pkg dir> <cases.jsonl>
import { createReadStream, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"

const [pkg, file] = process.argv.slice(2)
const web = await import(resolve(pkg, "index.mjs"))
web.initSync({ module: readFileSync(join(resolve(pkg), "gora_web_bg.wasm")) })

const view = new web.GraphView()
const layoutJson = (r) => ({ nodes: [...r.nodes], edges: [...r.edges] })
// `route` over the last layout must be `route` over its `absoluteRects`
const own = { layouts: 0, differ: 0 }
function ownRoutes(nodes, result) {
  const rects = new Map()
  const containers = new Set()
  const walk = (list, x, y) => {
    for (const n of list) {
      const r = result.nodes.get(n.id)
      if (!r) continue
      const abs = { x: x + r.x, y: y + r.y, w: r.w, h: r.h }
      rects.set(n.id, abs)
      if (n.children?.length) {
        containers.add(n.id)
        walk(n.children, abs.x, abs.y)
      }
    }
  }
  walk(nodes, 0, 0)
  const ids = [...rects.keys()]
  const requests = ids.slice(0, 40).map((from, i) => ({ id: `q${i}`, from, to: ids[(i * 7 + 3) % ids.length] }))
  const inside = JSON.stringify([...view.routeAround(requests, { apart: true })])
  view.setBoxes(rects, containers)
  own.layouts++
  if (inside !== JSON.stringify([...view.routeAround(requests, { apart: true })])) own.differ++
}
const OPS = {
  layout_structure: ({ nodes, edges, aspect }) => {
    const result = view.layoutStructure(nodes, edges, { aspect })
    ownRoutes(nodes, result)
    return layoutJson(result)
  },
  layout_grid: ({ nodes, width, height }) => {
    const result = view.layoutGrid(nodes, { width, height })
    ownRoutes(nodes, result)
    return layoutJson(result)
  },
  route_around: ({ rects, containers, requests, options }) => {
    view.setBoxes(new Map(rects), containers)
    return [...view.routeAround(requests, options)]
  },
  flow_layout: ({ steps, strings, expanded, collapsed }) => {
    view.setFlow(steps, (key) => strings[key] ?? key)
    return view.layoutFlow({ expanded, collapsed })
  },
  sequence_layout: ({ actors, items, width }) => {
    view.setSequence(actors, items)
    return view.layoutSequence(width)
  },
}

const counts = {}
const differ = []
for await (const line of createInterface({ input: createReadStream(file), crlfDelay: Infinity })) {
  const { op, name, input, output } = JSON.parse(line)
  if (!OPS[op]) continue
  const c = (counts[op] ??= { cases: 0, differ: 0 })
  c.cases++
  let got = null
  try {
    got = JSON.stringify(OPS[op](JSON.parse(input))) ?? "null"
  } catch (e) {
    got = null
    if (output !== null) differ.push(`${op} ${name}: threw ${String(e).slice(0, 200)}`)
  }
  if (got !== output) {
    c.differ++
    if (got !== null && differ.length < 40) {
      let at = 0
      while (output && got[at] === output[at]) at++
      differ.push(`${op} ${name} at ${at}: module ${got.slice(Math.max(0, at - 60), at + 90)} | ts ${output?.slice(Math.max(0, at - 60), at + 90)}`)
    }
  }
}
console.log(JSON.stringify(counts))
console.log("route over the last layout against its boxes", JSON.stringify(own))
for (const d of differ.slice(0, 12)) console.log(d)
