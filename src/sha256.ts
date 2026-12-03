/**
 * SHA-256 of a string's UTF-8 bytes, as 64 lowercase hex digits. Synchronous and dependency-free.
 *
 * Why not the platform's: `crypto.subtle.digest` is async, and the API that needs a digest
 * (`predicateKey`, `canonicalizePredicate`) is synchronous; Node's synchronous `createHash` does
 * not exist in a browser. A small implementation keeps the API synchronous and the answer the
 * same in every host. `src/sha256.test.ts` holds it to `node:crypto` over the padding boundaries,
 * multi-byte text and lone surrogates (both encode a lone surrogate as U+FFFD).
 *
 * The round constants are computed, not tabled (the first 32 bits of the fractional parts of the
 * cube roots of the first 64 primes, and the square roots of the first 8 for the initial state),
 * lazily on the first call so importing this module runs nothing.
 */

let K: Uint32Array | undefined
let H0: Uint32Array | undefined

function constants(): void {
  const primes: number[] = []
  for (let n = 2; primes.length < 64; n++)
    if (primes.every((p) => n % p !== 0)) primes.push(n)
  const frac = (x: number) => ((x - Math.floor(x)) * 0x100000000) >>> 0
  K = Uint32Array.from(primes, (p) => frac(Math.cbrt(p)))
  H0 = Uint32Array.from(primes.slice(0, 8), (p) => frac(Math.sqrt(p)))
}

const ror = (x: number, n: number) => (x >>> n) | (x << (32 - n))

export function sha256Hex(text: string): string {
  if (!K) constants()
  const k = K!
  const bytes = new TextEncoder().encode(text)
  // The message, a 1 bit, zeros, and the bit length as 64 bits big-endian, to a multiple of 64.
  const padded = new Uint8Array((((bytes.length + 8) >> 6) + 1) << 6)
  padded.set(bytes)
  padded[bytes.length] = 0x80
  const view = new DataView(padded.buffer)
  const bits = bytes.length * 8
  view.setUint32(padded.length - 8, Math.floor(bits / 0x100000000))
  view.setUint32(padded.length - 4, bits >>> 0)

  const h = Uint32Array.from(H0!)
  const w = new Uint32Array(64)
  for (let at = 0; at < padded.length; at += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(at + i * 4)
    for (let i = 16; i < 64; i++) {
      const a = w[i - 15]!
      const b = w[i - 2]!
      const s0 = ror(a, 7) ^ ror(a, 18) ^ (a >>> 3)
      const s1 = ror(b, 17) ^ ror(b, 19) ^ (b >>> 10)
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) | 0
    }
    let [a, b, c, d, e, f, g, hh] = h as unknown as number[]
    for (let i = 0; i < 64; i++) {
      const t1 =
        (hh! +
          (ror(e!, 6) ^ ror(e!, 11) ^ ror(e!, 25)) +
          ((e! & f!) ^ (~e! & g!)) +
          k[i]! +
          w[i]!) |
        0
      const t2 =
        ((ror(a!, 2) ^ ror(a!, 13) ^ ror(a!, 22)) +
          ((a! & b!) ^ (a! & c!) ^ (b! & c!))) |
        0
      hh = g
      g = f
      f = e
      e = (d! + t1) | 0
      d = c
      c = b
      b = a
      a = (t1 + t2) | 0
    }
    h[0] = h[0]! + a!
    h[1] = h[1]! + b!
    h[2] = h[2]! + c!
    h[3] = h[3]! + d!
    h[4] = h[4]! + e!
    h[5] = h[5]! + f!
    h[6] = h[6]! + g!
    h[7] = h[7]! + hh!
  }
  let hex = ''
  for (const word of h) hex += word.toString(16).padStart(8, '0')
  return hex
}
