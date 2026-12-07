/**
 * The independent ORACLE for `expandedBytes` (0.14.5 re-reviews 3 to 5): a naive path-by-path
 * expansion that cuts only TRUE cycles (an object already on the current path) and stops at a
 * limit, pricing every leaf and key by calling the real `JSON.stringify` on it. It shares no code
 * with the measure it checks, so a guard that uses it cannot be blind the way one that measured
 * with `expandedBytes` itself was. For an acyclic value it is exactly `JSON.stringify(v).length * 2`
 * (the tests check that too). Exponential: only run under a limit. A probe, not shipped.
 */
export function oracleBytes(value: unknown, limit: number): number {
  let total = 0
  const path = new Set<object>()
  const isContainer = (x: unknown) =>
    x !== null && typeof x === 'object' && !(x instanceof Date)
  // a leaf as JSON writes it in an array slot (undefined and the inexpressible write null)
  const leaf = (x: unknown): number => {
    const json = JSON.stringify(x)
    return (json === undefined ? 4 : json.length) * 2
  }
  const visit = (x: unknown): void => {
    if (total > limit) return
    if (!isContainer(x)) {
      total += leaf(x)
      return
    }
    const o = x as Record<string, unknown>
    if (path.has(o)) {
      total += 24 // `"[Circular]"`
      return
    }
    path.add(o)
    total += 4 // braces or brackets
    let first = true
    if (Array.isArray(o)) {
      for (let i = 0; i < o.length; i++) {
        if (!first) total += 2
        first = false
        visit(o[i])
      }
    } else
      for (const k of Object.keys(o)) {
        const v = o[k]
        if (v === undefined || typeof v === 'function' || typeof v === 'symbol')
          continue // JSON omits the key
        if (!first) total += 2
        first = false
        total += (JSON.stringify(k).length + 1) * 2 // "key":
        visit(v)
      }
    path.delete(o)
  }
  visit(value)
  return total > limit ? Infinity : total
}
