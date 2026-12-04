/**
 * `no-undef`: a name that is never declared is reported (#4735).
 *
 * `tjs check` passed a misspelt local (`return summ`) and a build-time flag a build forgot to
 * define (`TESTR`), and each threw `ReferenceError` the first time it ran. The linter's
 * `undefinedVariables` option had been on by default since the linter's first commit and
 * implemented nothing.
 */
import { describe, it, expect } from 'bun:test'
import { checkSource } from '../cli/check-report'

const undef = async (src: string, file = 'a.tjs') =>
  (await checkSource(src, file)).diagnostics
    .filter((d) => d.code === 'no-undef')
    .map((d) => [d.line, d.message])

describe('the card (#4735)', () => {
  it('a misspelt local', async () => {
    const src = [
      'export function total(items: [0]):! 0 {',
      '  let sum = 0',
      '  for (const item of items) sum += item',
      '  return summ',
      '}',
    ].join('\n')
    expect(await undef(src)).toEqual([
      [4, "'summ' is not defined (did you mean 'sum'?)"],
    ])
  })

  it('a build-time flag one build forgot to define', async () => {
    const src = [
      'export function allowed(count: 0):! true {',
      '  return TESTR || count < 10',
      '}',
    ].join('\n')
    expect(await undef(src)).toEqual([[2, "'TESTR' is not defined"]])
  })
})

describe('naming a global the build or page supplies', () => {
  const uses =
    'export function allowed(count: 0):! true {\n  return TESTR || count < 10\n}'
  for (const comment of [
    '/* global TESTR */',
    '/* globals TESTR, OTHER */',
    '/* global TESTR:writable */',
    '/*global OTHER TESTR*/',
  ])
    it(comment, async () => {
      expect(await undef(`${comment}\n${uses}`)).toEqual([])
    })

  it('a line comment saying global does not count', async () => {
    expect((await undef(`// global TESTR\n${uses}`)).length).toBe(1)
  })

  it('// tjs-ignore no-undef silences one line, with its reason', async () => {
    const src = `export function allowed(count: 0):! true {\n  // tjs-ignore no-undef: set by build.ts (Bun define)\n  return TESTR || count < 10\n}`
    const report = await checkSource(src, 'a.tjs')
    expect(report.diagnostics).toEqual([])
    expect(report.suppressed.map((s) => [s.code, s.line])).toEqual([
      ['no-undef', 3],
    ])
  })
})

describe('what is reported', () => {
  it('an assignment to an undeclared name', async () => {
    expect(await undef(`export function f() {\n  count = 1\n}`)).toEqual([
      [2, "'count' is not defined"],
    ])
  })

  it('a type name used as a value, outside a signature', async () => {
    expect(await undef(`export const x = string`)).toEqual([
      [1, "'string' is not defined (did you mean 'String'?)"],
    ])
  })

  it('a type-only namespace (NodeJS has no value at run time)', async () => {
    expect(await undef(`export const t = NodeJS`)).toEqual([
      [1, "'NodeJS' is not defined (did you mean 'Node'?)"],
    ])
  })

  it('a typo of a global gets a suggestion', async () => {
    expect(await undef(`export function f() { consle.log(1) }`)).toEqual([
      [1, "'consle' is not defined (did you mean 'console'?)"],
    ])
  })

  it('an error under TjsStrict', async () => {
    const report = await checkSource(
      `TjsStrict\nexport function f() { return summ }`,
      'a.tjs'
    )
    expect(
      report.diagnostics
        .filter((d) => d.code === 'no-undef')
        .map((d) => d.severity)
    ).toEqual(['error'])
  })
})

describe('what is not reported', () => {
  const CLEAN: Array<[string, string]> = [
    [
      'a function called above its declaration',
      `export function a() { return b() }\nfunction b() { return 1 }`,
    ],
    [
      'a top-level const read in a function above it',
      `export function a() { return LIMIT }\nconst LIMIT = 3`,
    ],
    [
      'a class used above its declaration',
      `export function make() { return Box() }\nclass Box {}`,
    ],
    [
      'typeof an undeclared name',
      `export const hasDoc = typeof document2 !== 'undefined'`,
    ],
    [
      'globals of every target',
      `export function f() {\n  return [document, window, process, Bun, fetch, Intl, WebAssembly, Buffer, requestAnimationFrame, structuredClone, globalThis, undefined, NaN, require, __dirname]\n}`,
    ],
    [
      "TJS's ambient names",
      `export function f(x: 0) {\n  return [Is(x, 1), IsNot(x, 2), isMonadicError(x), wasmBuffer, __tjs.errors(), LegacyTypeOf(x), DangerousLegacyEquals(x, 0)]\n}`,
    ],
    [
      'type names in a signature',
      `export function f(a: string, b: int, c: unsigned, d: any, e: { n: number, ok: boolean }): float { return 1.5 }`,
    ],
    ['arguments', `export function f() { return arguments.length }`],
    [
      'imports, destructuring, catch and labels',
      // Not `{ a, b: [c] }`: in a .tjs parameter that is member \`b\` with the EXAMPLE \`[c]\`
      // (#3432), so \`c\` is rightly reported there.
      `import { join } from 'node:path'\nexport function f({ a, b }, ...rest) {\n  const [c, { d }] = rest\n  outer: for (const x of rest) { try { join(a, b, c, d, x) } catch (e) { break outer } }\n}`,
    ],
    [
      'a Type, a Generic, an Enum and a Union',
      `Type Name { example: 'Ada' }\nGeneric Box<T> { description: 'a box', predicate(x, T) { return T(x.v) } }\nEnum Color 'a color' { Red, Green }\nUnion Dir 'a direction' 'up' | 'down'\nexport function f(n: Name, d: Dir) { return [Color.Red, Box(Name)] }`,
    ],
    [
      'a polymorphic function and a polymorphic constructor',
      `export function area(r: 0.0) { return r * r }\nexport function area(w: 0.0, h: 0.0) { return w * h }\nexport class P {\n  constructor(x: 0.0) { this.x = x }\n  constructor(o: { x: 0.0 }) { this.x = o.x }\n}`,
    ],
    [
      'given, extend, bang access and a dictionary default',
      `extend String { shout() { return this.toUpperCase() } }\nexport function f(s: 'a', o = { n: 0, label: '' }, m: { v: { w: 0 } } | null = null) {\n  given s { 'a' { return s.shout() } } else { return m!.v!.w + o.n }\n}`,
    ],
    [
      'test and mock blocks',
      `export function f(x: 1): 2 { return x + 1 }\nmock { const N = 3 }\ntest 'uses the mock' { expect(f(N)).toBe(4) }`,
    ],
    [
      'a wasm block',
      `export function add(a: 0.0, b: 0.0): 0.0 {\n  wasm { return a + b }\n}`,
    ],
  ]
  for (const [label, src] of CLEAN)
    it(label, async () => {
      expect(await undef(src)).toEqual([])
    })
})

describe('one finding, one code: where the compiler reports the name, no-undef does not', () => {
  const codes = async (src: string) =>
    (await checkSource(src, 'a.tjs')).diagnostics.map((d) => d.code)
  const ROWS: Array<[string, string, string[]]> = [
    [
      'a parameter typed by a bare name',
      `export function f(b: NotAType) { return b }`,
      ['type-unresolved'],
    ],
    [
      'a parameter typed by a union',
      `export function f(s: Circle | Rect) { return s }`,
      ['union-member-unresolved'],
    ],
    [
      'a union with a literal',
      `export function f(s: Circle | 'x') { return s }`,
      ['union-member-unresolved'],
    ],
    [
      'a name in a Type example',
      `export Type V {\n  example: { w: Widgit }\n}`,
      ['example-ref-undeclared'],
    ],
    // What the compiler does NOT judge, no-undef does.
    [
      'a call in a default',
      `export function f(b = makeOne()) { return b }`,
      ['no-undef'],
    ],
    [
      'a name nested in a parameter example',
      `export function f(o: { w: Widgit } | null) { return o }`,
      ['no-undef'],
    ],
    [
      "a name in a Generic's predicate",
      `export Generic G<T> { description: 'g', predicate(x, T) { return T(x) && Widg(x) } }`,
      ['predicate-unverified', 'no-undef'],
    ],
  ]
  for (const [label, src, expected] of ROWS)
    it(label, async () => expect(await codes(src)).toEqual(expected))
})

describe('the shipped .tjs files declare every name they use', () => {
  const { readdirSync, readFileSync } =
    require('node:fs') as typeof import('node:fs')
  const { join } = require('node:path') as typeof import('node:path')
  const root = join(import.meta.dir, '..', '..')
  const files = ['examples', 'functions/src'].flatMap((d) =>
    readdirSync(join(root, d))
      .filter((f: string) => f.endsWith('.tjs'))
      .map((f: string) => join(d, f))
  )
  it('has a corpus', () => expect(files.length).toBeGreaterThan(10))
  for (const f of files)
    it(f, async () => {
      expect(await undef(readFileSync(join(root, f), 'utf8'), f)).toEqual([])
    })
})

describe("TJS's ambient names match what the emitter provides", () => {
  const { readFileSync } = require('node:fs') as typeof import('node:fs')
  const { join } = require('node:path') as typeof import('node:path')
  const { TJS_AMBIENT_NAMES, TJS_INTERNAL_HELPERS } =
    require('./linter') as typeof import('./linter')
  const js = readFileSync(join(import.meta.dir, 'emitters', 'js.ts'), 'utf8')
  // Every name the preamble can alias into a module (`const X = __tjs_rt.X` for each
  // non-`__` entry of `rtExports`), and the safe-eval names it imports when called.
  const aliased = new Set<string>()
  for (const [, args] of js.matchAll(/rtExports\.push\(([^)]*)\)/g))
    for (const [, name] of args.matchAll(/'([\w$]+)'/g))
      if (!name.startsWith('__')) aliased.add(name)
  const safeEval = /CANDIDATES = \[([^\]]*)\]/.exec(js)![1]
  for (const [, name] of safeEval.matchAll(/'([\w$]+)'/g)) aliased.add(name)
  // Provided some other way, each with its reason in linter.ts.
  const OTHERWISE = new Set(['wasmBuffer', '__tjs'])

  it('the apparatus finds the aliases', () => {
    expect(aliased.has('Is')).toBe(true)
    expect(aliased.has('Eval')).toBe(true)
    expect(aliased.size).toBeGreaterThan(20)
  })

  it('every alias is classified: ambient or internal', () => {
    const unclassified = [...aliased].filter(
      (n) => !TJS_AMBIENT_NAMES.has(n) && !TJS_INTERNAL_HELPERS.has(n)
    )
    expect(unclassified).toEqual([])
  })

  it('every listed name is provided', () => {
    const stale = [...TJS_AMBIENT_NAMES, ...TJS_INTERNAL_HELPERS].filter(
      (n) => !aliased.has(n) && !OTHERWISE.has(n)
    )
    expect(stale).toEqual([])
  })
})
