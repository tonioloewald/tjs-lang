/**
 * `test` and `mock` blocks are recognized ONCE (#4719).
 *
 * Two scanners decided what a block was: `extractTests` (what `tjs()` runs) and the parser's
 * `extractAndRunTests` (what `parse()`, `preprocess()`, the linter and the module loader run).
 * They disagreed. The parser knew no `mock { }`, no `test('…') { }` and no `test{ }`, so
 * `tjs check`, which lints through `parse()`, refused all three as parse errors while `tjs test`
 * ran them. And neither had a word boundary on the keyword, so legal JavaScript with a class
 * named `Latest` or `Unmock` lost its class body. Now both use `findTestBlocks`.
 */
import { describe, it, expect, afterEach } from 'bun:test'
import { findTestBlocks } from './test-blocks'
import { extractTests } from './tests'
import { tjs } from './index'
import { parse, preprocess } from './parser'
import { checkSource } from '../cli/check-report'

const g = globalThis as any
afterEach(() => {
  delete g.__TJS_BLOCKS__
})

/** Every block spelling the language documents, with what it should be read as. */
const FORMS: Array<[string, string, 'test' | 'mock', string | undefined]> = [
  ['anonymous', `test { expect(1).toBe(1) }`, 'test', undefined],
  ['anonymous, no space', `test{ expect(1).toBe(1) }`, 'test', undefined],
  ['single-quoted', `test 'sq' { expect(1).toBe(1) }`, 'test', 'sq'],
  ['double-quoted', `test "dq" { expect(1).toBe(1) }`, 'test', 'dq'],
  ['backticked', 'test `bt` { expect(1).toBe(1) }', 'test', 'bt'],
  ['parenthesized', `test('paren') { expect(1).toBe(1) }`, 'test', 'paren'],
  ['mock', `mock { const K = 1 }`, 'mock', undefined],
]

describe('findTestBlocks: every documented form', () => {
  for (const [label, block, kind, description] of FORMS) {
    it(label, () => {
      const src = `export const v = 1\n${block}\nexport const w = 2`
      const [found, ...rest] = findTestBlocks(src)
      expect(rest).toEqual([])
      expect(found.kind).toBe(kind)
      expect(found.description).toBe(description)
      expect(found.line).toBe(2)
      expect(src.slice(found.start, found.end)).toBe(block)
    })
  }
})

describe('findTestBlocks: not a block', () => {
  const NOT: Array<[string, string]> = [
    ['a class whose name ends in test', `class Latest { at() { return 1 } }`],
    ['a class whose name ends in mock', `class Unmock { at() { return 1 } }`],
    ['a class named test', `class test { at() { return 1 } }`],
    ['a class named mock', `class mock { at() { return 1 } }`],
    ['extending mock', `class A extends mock { at() { return 1 } }`],
    ['extending a member', `class A extends lib.test { at() { return 1 } }`],
    ['a Type named test', `Type test { example: 1 }`],
    ['an Enum named test', `Enum test 'x' { A, B }`],
    ['a non-ASCII name ending in test', `class Ñtest { at() { return 1 } }`],
    ['in a string', `const s = 'test { x }'`],
    ['in a template', 'const s = `mock { x }`'],
    ['in a line comment', `// test { x }\nconst v = 1`],
    ['in a block comment', `/* note: mock { x } */\nconst v = 1`],
    ['in a doc comment', `/#\nUse \`test 'x' { }\` blocks.\n#/\nconst v = 1`],
  ]
  for (const [label, src] of NOT) {
    it(label, () => expect(findTestBlocks(src)).toEqual([]))
  }

  it('a block inside a block is part of it', () => {
    const src = `test 'outer' { mock { const K = 1 } }`
    expect(findTestBlocks(src).map((b) => b.description)).toEqual(['outer'])
  })
})

describe('legal JavaScript naming a class *test or *mock keeps its class body', () => {
  // Static methods: the class body is exercised without `new`, which `.tjs` refuses for a
  // local class (a class is called there).
  const CLASSES: Array<[string, string, number]> = [
    [
      'Latest',
      `class Latest { static at() { return 1 } }\nconst r = Latest.at()`,
      1,
    ],
    [
      'Unmock',
      `class Unmock { static at() { return 2 } }\nconst r = Unmock.at()`,
      2,
    ],
    ['test', `class test { static at() { return 3 } }\nconst r = test.at()`, 3],
    [
      'extends mock',
      `class mock { static at() { return 4 } }\nclass A extends mock {}\nconst r = A.at()`,
      4,
    ],
  ]
  for (const [label, src, value] of CLASSES)
    for (const dialect of ['js', 'tjs'] as const)
      it(`${label} (dialect: '${dialect}')`, () => {
        const { code } = tjs(src, { dialect, runTests: false })
        expect(new Function(`${code}\nreturn r`)()).toBe(value)
      })
})

describe('tjs() and parse() agree on every form', () => {
  for (const [label, block] of FORMS) {
    it(label, () => {
      const src = `export const v = 1\n${block}\nexport const w = 2`
      expect(() =>
        parse(src, { filename: 'a.tjs', dangerouslySkipTests: true })
      ).not.toThrow()
      const viaParser = preprocess(src, { dangerouslySkipTests: true })
      const viaTjs = extractTests(src)
      expect(viaParser.tests.length).toBe(viaTjs.tests.length)
      // Both blank the block in place, so every later position is the user's.
      expect(viaParser.source.split('\n').length).toBe(src.split('\n').length)
    })
  }
})

describe('tjs check accepts every form (#4719)', () => {
  it('the card: a mock block the test reads', async () => {
    const src = [
      'export function f(x: 1): 2 { return x + 1 }',
      '',
      'mock {',
      '  const N = 3',
      '}',
      '',
      'test "uses the mock" {',
      '  expect(f(N)).toBe(4)',
      '}',
    ].join('\n')
    const report = await checkSource(src, 'a.tjs')
    expect(report.diagnostics).toEqual([])
  })

  for (const [label, block] of FORMS)
    it(label, async () => {
      const report = await checkSource(
        `export const v = 1\n${block}\n`,
        'a.tjs'
      )
      expect(report.diagnostics.filter((d) => d.severity === 'error')).toEqual(
        []
      )
    })

  it('a test that fails against its mock still fails (control)', async () => {
    const src = `export const v = 1\nmock { const K = 2 }\ntest 'k' { expect(K).toBe(3) }\n`
    const report = await checkSource(src, 'a.tjs')
    expect(report.diagnostics.map((d) => [d.code, d.line])).toEqual([
      ['test-failed', 3],
    ])
  })
})

describe("the parser's own test run", () => {
  it('runs each test after the mocks, as tjs() does', () => {
    const r = preprocess(
      `mock { const K = 2 }\ntest 'k' { if (K !== 2) throw new Error('no K') }`
    )
    expect(r.tests.length).toBe(1)
    expect(r.testErrors).toEqual([])
  })

  it('does not run prose that mentions a test block inside a comment', () => {
    preprocess(
      `/* note: test { globalThis.__TJS_BLOCKS__ = 1 } */\nconst v = 1`
    )
    expect(g.__TJS_BLOCKS__).toBeUndefined()
  })

  it('still runs the TS-compat spelling, a test inside a comment', () => {
    const r = preprocess(
      `/*test 'embedded' { globalThis.__TJS_BLOCKS__ = 'ran' }*/\nconst v = 1`
    )
    expect(r.tests.map((t) => t.description)).toEqual(['embedded'])
    expect(g.__TJS_BLOCKS__).toBe('ran')
  })

  it('tjs() runs an embedded test once, not three times', () => {
    g.__TJS_BLOCKS__ = 0
    const r = tjs(
      `export const v = 1\n/*test 'once' { globalThis.__TJS_BLOCKS__++ }*/`,
      { filename: 'a.tjs' }
    )
    expect(r.testResults?.length).toBe(1)
    expect(g.__TJS_BLOCKS__).toBe(1)
  })
})
