/**
 * DIFFERENTIAL: our synchronous SHA-256 against `node:crypto`. Two implementations of one
 * function stay equal only if something compares them (see `unwrap-boxed.test.ts`).
 */
import { describe, it, expect } from 'bun:test'
import { createHash } from 'node:crypto'
import { sha256Hex } from './sha256'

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
