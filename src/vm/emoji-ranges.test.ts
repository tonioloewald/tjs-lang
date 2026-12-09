/**
 * The committed emoji table is what the host engine says TODAY. `emoji-ranges.ts` is generated
 * from the host's own `\p{Extended_Pictographic}`; if the host's Unicode data moves (a Bun or
 * ICU upgrade), this fails instead of the VM's `emoji` format drifting from JavaScript's in
 * silence. Regenerate with `bun scripts/build-emoji-ranges.ts`.
 */
import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import { pictographicRanges, render } from '../../scripts/build-emoji-ranges'
import { EMOJI_RANGES_HEX } from './emoji-ranges'
import { checkSchema } from './schema-check'

describe('emoji range table', () => {
  it('is fresh', () => {
    expect(readFileSync(join(import.meta.dir, 'emoji-ranges.ts'), 'utf8')).toBe(
      render()
    )
  })

  it('decodes to exactly the derived ranges: ascending, merged, inclusive pairs', () => {
    const ranges = EMOJI_RANGES_HEX.split(' ').map((h) => parseInt(h, 16))
    expect(ranges).toEqual(pictographicRanges())
    expect(ranges.length % 2).toBe(0)
    for (let i = 0; i < ranges.length; i += 2) {
      expect(ranges[i]).toBeLessThanOrEqual(ranges[i + 1])
      // merged: a gap of at least one code point before the next range
      if (i + 2 < ranges.length)
        expect(ranges[i + 1] + 1).toBeLessThan(ranges[i + 2])
    }
  })

  it('the VM answers as the host does for EVERY code point', () => {
    const host = /\p{Extended_Pictographic}/u
    const schema = { type: 'string', format: 'emoji' }
    const wrong: string[] = []
    for (let cp = 0; cp <= 0x10ffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue
      const ch = String.fromCodePoint(cp)
      if (checkSchema(ch, schema) !== host.test(ch) && wrong.length < 5)
        wrong.push(cp.toString(16))
    }
    expect(wrong).toEqual([])
  })

  it('apparatus: some are in and some are out', () => {
    const emoji = (v: string) =>
      checkSchema(v, { type: 'string', format: 'emoji' })
    expect(emoji('😀')).toBe(true)
    expect(emoji('©')).toBe(true)
    expect(emoji('a')).toBe(false)
    expect(emoji('')).toBe(false)
    expect(emoji('a😀')).toBe(true) // the format asks for one; the pattern asks for all
    expect(emoji('\ud83d')).toBe(false) // half a pair is not a character
  })
})
