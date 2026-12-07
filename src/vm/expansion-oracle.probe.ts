/**
 * The independent ORACLE for `expandedBytes` (0.14.5 re-review 3, Y2): a naive path-by-path
 * expansion that cuts only TRUE cycles (an object already on the current path) and stops at a
 * limit. It shares no code with the measure it checks, so a guard that uses it cannot be blind the
 * way one that measured with `expandedBytes` itself was. Exponential: only run under a limit.
 * A probe, not shipped.
 */
export function oracleBytes(value: unknown, limit: number): number {
  let total = 0
  const path = new Set<object>()
  const leaf = (x: unknown): number => {
    if (x === null || x === undefined) return 8
    if (typeof x === 'string') return x.length * 2 + 8
    if (typeof x !== 'object') return 8
    if (x instanceof Date) return 48 // the spec: a Date at the membrane's cost
    return -1
  }
  const visit = (x: unknown): void => {
    if (total > limit) return
    const c = leaf(x)
    if (c >= 0) {
      total += c
      return
    }
    const o = x as Record<string, unknown>
    if (path.has(o)) {
      total += 8 // a cycle, cut
      return
    }
    path.add(o)
    total += 16
    if (Array.isArray(o)) {
      const keys = Object.keys(o)
      total += (o.length - keys.length) * 8 // holes write `null`
      for (const k of keys) visit(o[k as any])
    } else
      for (const k of Object.keys(o)) {
        total += k.length * 2 + 8
        visit(o[k])
      }
    path.delete(o)
  }
  visit(value)
  return total > limit ? Infinity : total
}
