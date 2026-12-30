/** Where two JSON results differ, as paths only: the values may hold code of the project and stay out of the log. */
export function differences(a: unknown, b: unknown, limit = 8): string[] {
  const found: string[] = []
  const walk = (x: unknown, y: unknown, path: string): void => {
    if (found.length >= limit || x === y) return
    if (!x || !y || typeof x !== "object" || typeof y !== "object" || Array.isArray(x) !== Array.isArray(y)) {
      found.push(path || "(root)")
      return
    }
    if (Array.isArray(x) && Array.isArray(y)) {
      if (x.length !== y.length) found.push(`${path}.length ${x.length} != ${y.length}`)
      for (let i = 0; i < Math.min(x.length, y.length); i++) walk(x[i], y[i], `${path}[${i}]`)
      return
    }
    const left = Object.keys(x)
    const right = Object.keys(y)
    for (const key of new Set([...left, ...right])) walk((x as Record<string, unknown>)[key], (y as Record<string, unknown>)[key], path ? `${path}.${key}` : key)
    const shared = left.filter((k) => k in y)
    if (found.length < limit && shared.join("\0") !== right.filter((k) => k in x).join("\0")) found.push(`${path || "(root)"} (order of keys)`)
  }
  walk(a, b, "")
  return found
}
