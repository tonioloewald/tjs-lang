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

/** One 64-byte block, as 16 big-endian words in `w[0..15]`, into the state `h`. */
function compress(h: Uint32Array, w: Uint32Array): void {
  const k = K!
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

const hexOf = (h: Uint32Array) => {
  let hex = ''
  for (const word of h) hex += word.toString(16).padStart(8, '0')
  return hex
}

export function sha256Hex(text: string): string {
  if (!K) constants()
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
    compress(h, w)
  }
  return hexOf(h)
}

/**
 * SHA-256 of a string's UTF-16 CODE UNITS (each as two bytes, little-endian: exactly the bytes of
 * `Buffer.from(text, 'utf16le')`), as 64 lowercase hex digits (0.14.5 re-review 9).
 *
 * LOSSLESS over the string itself, unlike `sha256Hex`: a lone surrogate is a code unit like any
 * other, where UTF-8 writes every lone surrogate as U+FFFD, so two different strings shared a key
 * (re-review 8's blocker, in the guest Set's index). Streaming: it reads the string with
 * `charCodeAt` into one fixed 64-byte block, so it allocates the same few hundred bytes whatever
 * the length (no encoded copy, no padded copy). `src/sha256.test.ts` holds it to `node:crypto`.
 */
export function sha256Utf16Hex(text: string): string {
  if (!K) constants()
  const n = text.length
  const h = Uint32Array.from(H0!)
  const w = new Uint32Array(64)
  // A word holds two code units: bytes lo0 hi0 lo1 hi1, read big-endian.
  const word = (c0: number, c1: number) =>
    ((c0 & 0xff) << 24) | ((c0 >>> 8) << 16) | ((c1 & 0xff) << 8) | (c1 >>> 8)
  const full = n - (n % 32) // 32 code units to a block
  for (let at = 0; at < full; at += 32) {
    for (let i = 0; i < 16; i++)
      w[i] = word(text.charCodeAt(at + 2 * i), text.charCodeAt(at + 2 * i + 1))
    compress(h, w)
  }
  // The tail, the 0x80 marker, zeros and the bit length, in one or two blocks.
  const tail = new Uint8Array(128)
  let len = 0
  for (let i = full; i < n; i++) {
    const c = text.charCodeAt(i)
    tail[len++] = c & 0xff
    tail[len++] = c >>> 8
  }
  tail[len] = 0x80
  const blocks = len + 1 + 8 > 64 ? 2 : 1
  const bits = n * 16
  const end = blocks * 64
  const hi = Math.floor(bits / 0x100000000)
  const lo = bits >>> 0
  tail[end - 8] = hi >>> 24
  tail[end - 7] = (hi >>> 16) & 0xff
  tail[end - 6] = (hi >>> 8) & 0xff
  tail[end - 5] = hi & 0xff
  tail[end - 4] = lo >>> 24
  tail[end - 3] = (lo >>> 16) & 0xff
  tail[end - 2] = (lo >>> 8) & 0xff
  tail[end - 1] = lo & 0xff
  for (let b = 0; b < blocks; b++) {
    for (let i = 0; i < 16; i++) {
      const o = b * 64 + i * 4
      w[i] =
        (tail[o]! << 24) |
        (tail[o + 1]! << 16) |
        (tail[o + 2]! << 8) |
        tail[o + 3]!
    }
    compress(h, w)
  }
  return hexOf(h)
}
