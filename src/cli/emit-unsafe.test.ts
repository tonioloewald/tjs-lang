/**
 * `tjs emit --unsafe` leaves the metadata out, and what is left is the same program (#3992, A2.6).
 *
 * It was cut out by a pattern that ended at the first `}`: a function with one typed parameter gave
 * a file that did not parse, and nothing here ran the flag.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { pathToFileURL } from 'url'
import { tjs } from '../lang/index'
import { stripTJSMetadata } from './commands/emit'

let dir = ''
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'emit-unsafe-'))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const SOURCE = `export function greet(name: 'x'): 'Hi x' {
  return \`Hi \${name}\`
}
export const twice = (n: 1): 2 => n * 2
export const doc = \`before
foo.__tjs = { a: 1 };
after\`
export function outer(o: { a: { b: 0 } }) {
  function inner(k: 1) { return k + o.a.b }
  return inner(1)
}
export class Box { constructor(v: 0) { this.v = v } get(): 0 { return this.v * 0 } }
export function size(n: 0) { return 'int' }
export function size(s: '') { return 'string' }
`

describe('tjs emit --unsafe', () => {
  it('through the CLI, in a real node: the same answers, and no metadata', async () => {
    writeFileSync(join(dir, 'm.tjs'), SOURCE)
    const cli = join(import.meta.dir, 'tjs.ts')
    const emit = Bun.spawnSync([
      'bun',
      cli,
      'emit',
      '--unsafe',
      join(dir, 'm.tjs'),
      '-o',
      join(dir, 'm.mjs'),
    ])
    expect(emit.stderr.toString()).not.toContain('rror')
    expect(emit.exitCode).toBe(0)
    writeFileSync(
      join(dir, 'use.mjs'),
      `import * as m from ${JSON.stringify(
        pathToFileURL(join(dir, 'm.mjs')).href
      )}
const { greet, twice, doc, outer, Box, size } = m
console.log(JSON.stringify({
  answers: [greet('Ada'), twice(4), outer({ a: { b: 2 } }), Box(3).v, size(1), size('a')],
  // the checks stay
  refused: [greet(1), twice('a'), Box('a')].map((r) => r.expected),
  doc,
  metadata: [greet, twice, outer, size].map((f) => f.__tjs === undefined),
}))`
    )
    const ran = Bun.spawnSync(['node', join(dir, 'use.mjs')])
    expect(ran.stderr.toString()).toBe('')
    expect(JSON.parse(ran.stdout.toString())).toEqual({
      answers: ['Hi Ada', 8, 3, 3, 'int', 'string'],
      refused: ['string', 'integer', 'integer'],
      doc: 'before\nfoo.__tjs = { a: 1 };\nafter',
      metadata: [true, true, true, true],
    })
  })

  it('takes out what the compiler wrote, and an empty statement holds a place that needs one', () => {
    expect(
      stripTJSMetadata('const a = 1\nf.__tjs = {\n  "x": { "y": {} }\n}\nb()')
    ).toBe('const a = 1\nb()')
    expect(stripTJSMetadata('if (x) f.__tjs = { a: 1 }\nelse g()')).toBe(
      'if (x) ;\nelse g()'
    )
    expect(stripTJSMetadata('if (x)\n  f.__tjs = { a: 1 }\ng()')).toBe(
      'if (x)\n  ;\ng()'
    )
    expect(stripTJSMetadata('a(); f.__tjs = { a: 1 }; b()')).toBe('a(); ; b()')
    for (const kept of [
      'const s = "f.__tjs = { a: 1 }"',
      '// f.__tjs = { a: 1 }\ng()',
      'f.__tjs = other',
      'const m = f.__tjs',
      'use(f.__tjs = { a: 1 })',
    ])
      expect(stripTJSMetadata(kept)).toBe(kept)
  })

  it('every example in the repo still parses without its metadata', () => {
    const examples = join(import.meta.dir, '..', '..', 'examples')
    const files = readdirSync(examples).filter((f) => f.endsWith('.tjs'))
    expect(files.length).toBeGreaterThan(5) // apparatus
    for (const file of files) {
      const { code } = tjs(readFileSync(join(examples, file), 'utf8'), {
        filename: file,
        runTests: false,
      })
      // idempotent, which parses what the first pass gave
      const once = stripTJSMetadata(code)
      expect(stripTJSMetadata(once), file).toBe(once)
      expect(once.length, file).toBeLessThanOrEqual(code.length)
    }
  })
})
