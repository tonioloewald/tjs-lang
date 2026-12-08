/**
 * DIFFERENTIAL: our synchronous SHA-256 against `node:crypto`. Two implementations of one
 * function stay equal only if something compares them (see `unwrap-boxed.test.ts`).
 */
import { describe, it, expect } from 'bun:test'
import { createHash } from 'node:crypto'
import { sha256Hex, sha256Utf16Hex } from './sha256'

const reference = (s: string) =>
  createHash('sha256').update(s, 'utf8').digest('hex')

describe('sha256Hex', () => {
  it('matches the published test vectors', () => {
    expect(sha256Hex('')).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
    )
    expect(sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    )
    expect(
      sha256Hex('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')
    ).toBe('248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1')
  })

  it('matches node:crypto at every length across the padding boundaries', () => {
    const mismatched: number[] = []
    for (let n = 0; n <= 300; n++) {
      const s = 'x'.repeat(n)
      if (sha256Hex(s) !== reference(s)) mismatched.push(n)
    }
    expect(mismatched).toEqual([])
  })

  it('matches node:crypto on multi-byte text and lone surrogates', () => {
    for (const s of [
      'é',
      '日本語',
      '🙂 emoji',
      '\u{10FFFF}',
      '\uD800',
      'a\uDC00b',
      '\0\n\r\t',
    ])
      expect({ [s]: sha256Hex(s) }).toEqual({ [s]: reference(s) })
  })

  it('matches node:crypto on a long input and on generated text', () => {
    const long = 'predicate'.repeat(20_000)
    expect(sha256Hex(long)).toBe(reference(long))
    let seed = 7
    for (let i = 0; i < 200; i++) {
      let s = ''
      const len = (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % 500
      for (let j = 0; j < len; j++)
        s += String.fromCharCode(
          (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % 0x3000
        )
      expect(sha256Hex(s)).toBe(reference(s))
    }
  })
})

describe('sha256Utf16Hex: the SHA-256 of the UTF-16 code units, losslessly (0.14.5 re-review 9)', () => {
  const reference16 = (s: string) =>
    createHash('sha256').update(Buffer.from(s, 'utf16le')).digest('hex')
  it('matches node:crypto across every block and padding boundary', () => {
    const bad: number[] = []
    for (let n = 0; n <= 140; n++)
      for (const s of [
        'a'.repeat(n),
        '\uD800'.repeat(n),
        'é😀\uDC00\uFFFDx'.repeat(n).slice(0, n),
      ])
        if (sha256Utf16Hex(s) !== reference16(s)) bad.push(n)
    expect(bad).toEqual([])
  })
  it('matches on long input around V8 hashing length and on generated text', () => {
    for (const n of [16383, 16384, 16385, 32768, 100_000])
      for (const end of ['\uD800', '\uDC00', '\uFFFD', 'z']) {
        const s = 'k'.repeat(n - 1) + end
        expect(sha256Utf16Hex(s)).toBe(reference16(s))
      }
    let seed = 11
    for (let i = 0; i < 200; i++) {
      let s = ''
      const len = (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % 300
      for (let j = 0; j < len; j++)
        s += String.fromCharCode(
          (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % 0x10000
        )
      expect(sha256Utf16Hex(s)).toBe(reference16(s))
    }
  })
  it('keeps apart the strings UTF-8 merges (re-review 8)', () => {
    const base = 'k'.repeat(17_000)
    const keys = ['\uD800', '\uDC00', '\uFFFD'].map((c) =>
      sha256Utf16Hex(base + c)
    )
    expect(new Set(keys).size).toBe(3)
    expect(sha256Hex(base + '\uD800')).toBe(sha256Hex(base + '\uFFFD')) // why UTF-8 failed
  })
})
