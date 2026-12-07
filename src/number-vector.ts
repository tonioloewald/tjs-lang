/**
 * An array of finite numbers, every index checked (a hole is not a number). ONE predicate for the
 * battery store and the `storeVectorAdd` contract (0.14.5 re-review 3, F6: the contract used
 * `.every`, which skips holes). Guest data does not honour a declared `number[]`: `*` on an element
 * that is an array converts it, and a shared-reference array expands per path.
 */
export function isNumberVector(x: unknown): x is number[] {
  if (!Array.isArray(x)) return false
  for (let i = 0; i < x.length; i++)
    if (typeof x[i] !== 'number' || !Number.isFinite(x[i])) return false
  return true
}
