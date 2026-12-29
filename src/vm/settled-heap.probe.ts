/**
 * WHAT IS STILL HELD, once what isn't has gone. Test apparatus, not shipped.
 *
 * Bun's collector takes anything on the machine's stack that looks like a pointer for one, so a value
 * nothing refers to can outlive a collection, or several, until that stack is written over. A row that
 * read the heap after one collection failed now and then for a few megabytes nobody held (the last time:
 * a release run, 2026-12-29). What IS held is there after every collection, so patience can't hide it.
 */

/** Writes over the stack below, where dead values linger. */
const scrub = (depth: number): number =>
  depth > 0 ? scrub(depth - 1) + Math.random() : 0

/**
 * The least the heap holds over some collections; it stops early at `enough` bytes. A first reading, with
 * nothing to compare to, takes three: in the whole suite's process a collection is not quick.
 */
export async function settledHeap(
  enough = 0,
  collections = enough ? 40 : 3
): Promise<number> {
  let least = Infinity
  for (let i = 0; i < collections && least > enough; i++) {
    scrub(500)
    Bun.gc(true)
    least = Math.min(least, process.memoryUsage().heapUsed)
    await new Promise((r) => setTimeout(r, i))
  }
  return least
}
