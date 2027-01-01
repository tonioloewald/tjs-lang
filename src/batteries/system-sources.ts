/**
 * The real wall clock and random source, for `capabilities.clock` / `capabilities.random` (#4091). The same as
 * tosijs-vm's own two, and here so that an app that wants only the batteries doesn't load the VM for them.
 */
/** The real wall clock, for `capabilities.clock` (#4091). */
export const systemClock: { readonly now: () => number } = Object.freeze({
  now: () => globalThis.Date.now(),
})

/** The real random source, crypto-backed where available, for `capabilities.random` (#4091). */
export const systemRandom: { readonly next: () => number } = Object.freeze({
  next: () => {
    if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
      const arr = new Uint32Array(1)
      crypto.getRandomValues(arr)
      return arr[0] / (0xffffffff + 1)
    }
    return Math.random()
  },
})
