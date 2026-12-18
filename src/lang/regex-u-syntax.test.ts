/**
 * With `u`, the VM's regex engine accepts exactly the patterns JavaScript accepts, and reads an
 * escaped surrogate pair as one character (0.14.4 security review L3). It took about twenty
 * Annex-B forms that `u` rejects (`\a`, `\x4`, `\c`, a lone `{`, `[\d-a]`), and read
 * `😀` as two units, so `[^😀]` let 😀 through: a deny-list failing open.
 * A GENERATED differential against the host engine, over constructs this engine supports.
 */
import { describe, it, expect } from 'bun:test'
import { compileRegex, execRegex } from './regex'

const ATOMS = [
  'a',
  '\\a',
  '\\x4',
  '\\x41',
  '\\u12',
  '\\u0041',
  '\\uD83D',
  '\\uDE00',
  '\\uD83D\\uDE00',
  '\\c',
  '\\cA',
  '\\-',
  '\\/',
  '\\.',
  '{',
  '}',
  '{1}',
  '{1,2}',
  ']',
  '[',
  '[a]',
  '[\\d-a]',
  '[a-\\d]',
  '[\\w-]',
  '[\\-]',
  '\\d',
  '\\_',
  '\\ ',
  '\\z',
  '(',
  ')',
  '(a)',
  '|',
  '\\0',
  '.',
  '\\q',
  '\\M',
  '\\{',
  '\\}',
  '\\]',
  'a{',
  'a{1',
  'a{,2}',
  '\\e',
  '\\u{1F600}',
]
// refusals this engine makes on purpose, which the host engine does not
const ON_PURPOSE =
  /backreference|lookaround|lookahead|lookbehind|property escapes|named group|not supported/i

describe('u-mode syntax matches the host engine', () => {
  it('accepts and refuses the same patterns (generated pairs)', () => {
    const divergences: string[] = []
    const seen = new Set<string>()
    for (const a of ATOMS)
      for (const b of ['', ...ATOMS]) {
        const p = a + b
        if (seen.has(p)) continue
        seen.add(p)
        let native = true
        try {
          new RegExp(p, 'u')
        } catch {
          native = false
        }
        let ours = true
        let why = ''
        try {
          compileRegex(p, 'u', () => {})
        } catch (e: any) {
          ours = false
          why = e.message
        }
        if (!ours && ON_PURPOSE.test(why)) continue
        if (native !== ours)
          divergences.push(`${JSON.stringify(p)} native=${native} ours=${ours}`)
      }
    expect(divergences).toEqual([])
    expect(seen.size).toBeGreaterThan(1500) // apparatus: the generator ran
  })

  it('an escaped surrogate pair is one character', () => {
    const run = (p: string, s: string) => {
      const re = compileRegex(p, 'u', () => {})
      return execRegex(re, s, 0, () => {}) !== null
    }
    for (const [p, s] of [
      ['[^\\uD83D\\uDE00]', '😀'],
      ['^\\uD83D\\uDE00$', '😀'],
      ['^[\\uD83D\\uDE00]$', '😀'],
      ['^.$', '😀'],
    ] as const)
      expect(run(p, s)).toBe(new RegExp(p, 'u').test(s))
  })

  it('without u, Annex-B forms keep their meaning', () => {
    for (const p of ['\\a', '\\x4', 'a{', '[\\d-a]', '\\c'])
      expect(() => compileRegex(p, '', () => {})).not.toThrow()
  })
})
