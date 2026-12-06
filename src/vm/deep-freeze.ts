/**
 * Freeze an object and everything it holds. A leaf, and deliberately NOT re-exported from any
 * entry point: it mutates what it is given, so it is for objects the VM owns outright (a stored
 * AST, its own constant tables), never a guest's or a host's value (0.14.4 re-review).
 */

/** Every object a walk here has frozen all the way down, so no walk visits it twice. */
const DEEP_FROZEN = new WeakSet<object>()

/**
 * Freeze `value` and everything it holds, and return how many objects this call froze (0 when
 * it was already frozen by an earlier call). Iterative (an AST can be deep), visits shared and
 * cyclic objects once, and records every object it froze, so the cost of freezing a value is
 * paid once, however many times it is handed over (0.14.4 re-review, R1: only the root was
 * recorded, so each fresh wrapper re-walked the whole subtree).
 */
export function deepFreezeCount(value: unknown): number {
  if (value === null || typeof value !== 'object' || DEEP_FROZEN.has(value))
    return 0
  const seen = new Set<object>()
  const stack: object[] = [value]
  while (stack.length) {
    const v = stack.pop()!
    if (seen.has(v) || DEEP_FROZEN.has(v)) continue
    seen.add(v)
    Object.freeze(v)
    for (const key of Object.keys(v)) {
      const child = (v as any)[key]
      if (child !== null && typeof child === 'object') stack.push(child)
    }
  }
  // Recorded only once the whole walk is done, so an interrupted walk never marks an object
  // whose children are still unfrozen.
  for (const v of seen) DEEP_FROZEN.add(v)
  return seen.size
}

/** Freeze `value` and everything it holds, and return it. */
export function deepFreeze<T>(value: T): T {
  deepFreezeCount(value)
  return value
}
