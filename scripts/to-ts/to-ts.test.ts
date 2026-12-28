/**
 * The converter (#5968). Three questions, each asked a different way:
 *
 * - is the TypeScript still the same program? By syntax tree, over every TJS example in the docs;
 * - does it answer the same? By running both on the same arguments;
 * - does it say so when it can't? By name, and nothing is written.
 */
import { afterAll, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { tjs } from '../../src/lang'
import { blankDocComments, maskLiterals } from '../../src/strip-comments'
import { checkRepo } from './check'
import { dropIsMonadicError, writeMeaning } from './meaning'
import { convertRepo } from './repo'
import { report } from './report'
import { firstDifference, withoutTypes } from './same-program'
import { CannotConvert, toTypeScriptSyntax, TYPE_DECLARATION } from './syntax'
import type { KindOf } from './types'

const kindsIn = (source: string): KindOf => {
  const types = new Set(
    [...maskLiterals(blankDocComments(source)).matchAll(TYPE_DECLARATION)].map(
      (found) => found[2]
    )
  )
  return (name) =>
    types.has(name)
      ? 'declared'
      : /^[A-Z]\w*[a-z]/.test(name)
      ? 'class'
      : 'value'
}

function convert(source: string, proven = true) {
  const kindOf = kindsIn(source)
  const syntax = toTypeScriptSyntax(source, { kindOf, proven: () => proven })
  const meaning = writeMeaning(syntax.text, kindOf)
  return {
    text: meaning.text,
    merged: meaning.merged,
    notes: [...syntax.notes, ...meaning.notes],
    difference: firstDifference(source, syntax.text, kindOf),
  }
}

describe('what is written', () => {
  const ROWS: Array<[string, string, string]> = [
    [
      'an example is a type',
      `function f(a: 'x', b: 1.5, c: true) { return a }`,
      `function f(a: string, b: number, c: boolean) { return a }`,
    ],
    [
      'a list of them',
      `function f(a: [''], b: [0, '']) { return a }`,
      `function f(a: string[], b: (number | string)[]) { return a }`,
    ],
    [
      'a shape',
      `function f(a: { id: '', on: true }) { return a }`,
      `function f(a: { id: string; on: boolean }) { return a }`,
    ],
    [
      'a set of values',
      `function f(a: 'on' | 'off' | null) { return a }`,
      `function f(a: 'on' | 'off' | null) { return a }`,
    ],
    [
      'a union of types',
      `function f(a: 0 | '' | undefined) { return a }`,
      `function f(a: number | string | undefined) { return a }`,
    ],
    [
      'nothing shown is unknown, never any',
      `function f(a: null, b: {}, c: []) { return a }`,
      `function f(a: unknown, b: Record<string, unknown>, c: unknown[]) { return a }`,
    ],
    [
      'nor written where nobody wrote it',
      `function f(a, b) { return a }`,
      `function f(a, b) { return a }`,
    ],
    [
      'a function',
      `function f(a: (n: 0, s: '') => true) { return a }`,
      `function f(a: (n: number, s: string) => boolean) { return a }`,
    ],
    [
      'a promise',
      `function f(a: Promise.resolve('')) { return a }`,
      `function f(a: Promise<string>) { return a }`,
    ],
    [
      'a type by name',
      `function f(a: number, b: int, c: string[]) { return a }`,
      `function f(a: number, b: number, c: string[]) { return a }`,
    ],
    [
      'rest',
      `function f(...a: [0]) { return a }`,
      `function f(...a: number[]) { return a }`,
    ],
    [
      'a default TypeScript reads by itself',
      `const f = (a = 'x', b = [1], c = 0) => a`,
      `const f = (a = 'x', b = [1], c = 0) => a`,
    ],
    [
      'a default that shows nothing',
      `const f = (a = null, b = [], c = {}) => a`,
      `const f = (a: unknown = null, b: unknown[] = [], c: Record<string, unknown> = {}) => a`,
    ],
    [
      'a type and a default',
      `function f(a: '' | null = null) { return a }`,
      `function f(a: string | null = null) { return a }`,
    ],
    [
      'optional, which defaults to its example',
      `function f(a?: 'x') { return a }`,
      `function f(a = 'x') { return a }`,
    ],
    [
      'a return type',
      `const f = (a: 0):! '' => String(a)`,
      `const f = (a: number): string => String(a)`,
    ],
    [
      'of a promise',
      `async function f(a: 0):! '' { return String(a) }`,
      `async function f(a: number): Promise<string> { return String(a) }`,
    ],
    [
      'a return whose example shows only part is left to tsc',
      `function f(a: 0):! { id: '', of: null } { return { id: '', of: a } }`,
      `function f(a: number) { return { id: '', of: a } }`,
    ],
    [
      'a ternary with brackets is no signature',
      `const f = (a) => a ? (a) : (b) => b`,
      `const f = (a) => a ? (a) : (b) => b`,
    ],
    ['a variable', `let a: 0 | null = null`, `let a: number | null = null`],
    [
      'a Type',
      `export Type Pet {\n  description: 'a pet'\n  example: { name: '', age: 0 }\n}`,
      `/** a pet */\nexport type Pet = { name: string; age: number }`,
    ],
    [
      'and where it is used',
      `Type Pet = { name: '' }\nfunction f(a: Pet, b: [Pet]) { return a }`,
      `type Pet = { name: string }\nfunction f(a: Pet, b: Pet[]) { return a }`,
    ],
    [
      'a doc comment',
      `/#\nIt's a /* comment */ too.\n#/\nconst a = 1`,
      `/*#\nIt's a /* comment *\\/ too.\n*/\nconst a = 1`,
    ],
    [
      'prose that reads as code',
      `/#\nIt's \`here.\n#/\nfunction f(a: ''):! '' { return a }`,
      `/*#\nIt's \`here.\n*/\nfunction f(a: string): string { return a }`,
    ],
    [
      'an imported class, which is a value too',
      `import { XMLParser } from 'x'\nconst f = (a: XMLParser) => a ?? new XMLParser()`,
      `import { XMLParser } from 'x'\nconst f = (a: XMLParser) => a ?? new XMLParser()`,
    ],
    ['a line that begins a statement', `const a = b\n(c)`, `const a = b\n;(c)`],
    [
      'the escapes',
      `const f = (a = LegacyDefault({ x: 1 })) => [LegacyDate(a.x), LegacyTypeOf(a), LegacyTypeOf(a ?? 1)]`,
      `const f = (a = { x: 1 }) => [new Date(a.x), typeof a, typeof (a ?? 1)]`,
    ],
    [
      'an error looked for',
      `const f = (a) => !isMonadicError(a) || isMonadicError(a.b)`,
      `const f = (a) => !(a instanceof Error) || a.b instanceof Error`,
    ],
  ]
  for (const [what, from, to] of ROWS)
    it(what, () => {
      const { text, difference } = convert(from)
      expect(text).toBe(to)
      expect(difference).toBeNull()
    })

  it('a worked example runs as a test, in the function’s own comment when it has one', () => {
    expect(convert(`function add(a: 2, b = 3): 5 { return a + b }`).text).toBe(
      `/** @example add(2, 3) // 5 */\nfunction add(a: number, b = 3): number { return a + b }`
    )
    expect(
      convert(
        `/**\n * Adds.\n */\nfunction add(a: 2, b: 3): 5 { return a + b }`
      ).text
    ).toStartWith(`/**\n * Adds.\n * @example add(2, 3) // 5\n */\nfunction`)
    expect(
      convert(`/** Adds. */\nfunction add(a: 2, b: 3): 5 { return a + b }`).text
    ).toStartWith(`/** Adds. \n * @example add(2, 3) // 5\n */\nfunction`)
    // One too long for a line.
    const long = 'x'.repeat(200)
    expect(
      convert(`function same(a: '${long}'): '${long}' { return a }`).text
    ).toEndWith(
      `test('same: its worked example', () => {\n    expect(same('${long}')).toEqual('${long}')\n  })\n}`
    )
  })

  it('and one that never ran in TJS is a note instead', () => {
    const { text, notes } = convert(
      `function add(a: 2, b: 3): 5 { return a + b }`,
      false
    )
    expect(text).not.toContain('@example')
    expect(notes.map((note) => note.text)).toEqual(['`add(2, 3) // 5`'])
  })

  it('tests go in one guard for each run of them, with their mock', () => {
    const { text } = convert(
      [
        'mock {',
        '  const TWO = 2',
        '}',
        '',
        '// Why it is here.',
        `test 'one' {`,
        '  const text = `a',
        'b`',
        '  expect([text]).toBe([text])',
        '}',
        `test("two") {`,
        '  expect(await Promise.resolve(TWO)).toBe(2)',
        '}',
      ].join('\n')
    )
    expect(text).toBe(
      [
        'if (import.meta.inlineTest) {',
        '  const { test, expect } = import.meta.inlineTest',
        '',
        '  const TWO = 2',
        '',
        '  // Why it is here.',
        `  test('one', () => {`,
        '    const text = `a',
        'b`',
        '    expect([text]).toEqual([text])',
        '  })',
        `  test("two", async () => {`,
        '    expect(await Promise.resolve(TWO)).toBe(2)',
        '  })',
        '}',
      ].join('\n')
    )
  })

  it('a function that returns its error says so', () => {
    const { text } = convert(
      `function read(a: ''):! [''] {\n  try {\n    return JSON.parse(a)\n  }\n}\nasync function load(a: ''):! '' {\n  try { return await a }\n}`
    )
    expect(text).toContain('function read(a: string): string[] | Error {')
    expect(text).toContain(
      'function load(a: string): Promise<string | Error> {'
    )
    expect(text).toContain(
      'return error instanceof Error ? error : new Error(String(error))'
    )
  })
})

describe('the same program', () => {
  it('for every TJS example in the docs, or it says what it can’t do', () => {
    const root = join(import.meta.dir, '../..')
    const files = Bun.spawnSync([
      'git',
      '-C',
      root,
      'ls-files',
      '*.md',
      '*.tjs',
    ])
      .stdout.toString()
      .trim()
      .split('\n')
      .filter((file) => !/^docs\/reviews|^CHANGELOG/.test(file))
    const counts = { same: 0, cannot: 0, notTjs: 0 }
    const wrong: string[] = []
    for (const file of files) {
      const text = readFileSync(join(root, file), 'utf8')
      const sources = file.endsWith('.tjs')
        ? [text]
        : [...text.matchAll(/^```tjs[^\n]*\n([\s\S]*?)^```/gm)].map((m) => m[1])
      for (const source of sources) {
        let emitted: string
        try {
          emitted = tjs(source, { runTests: false }).code
        } catch {
          counts.notTjs += 1
          continue
        }
        try {
          const { difference, merged } = convert(source)
          const levels = mergesIn(emitted)
          if (difference || merged !== levels)
            wrong.push(
              `${file}: ${difference ?? `${levels} merges, wrote ${merged}`}`
            )
          else counts.same += 1
        } catch (error) {
          if (!(error instanceof CannotConvert)) throw error
          counts.cannot += 1
        }
      }
    }
    expect(wrong).toEqual([])
    // Not a pass because everything was refused, or nothing was found.
    expect(counts.same).toBeGreaterThan(400)
    expect(counts.cannot).toBeLessThan(250)
  })

  it('and the comparison sees one that isn’t', () => {
    const source = `Type Pet = { name: '' }\nexport function f(a: 'x', b = 2) {\n  try { return typeof a == 'string' ? a : b }\n}`
    const { text } = toTypeScriptSyntax(source, {
      kindOf: kindsIn(source),
      proven: () => true,
    })
    const differs = (from: string | RegExp, to: string) => {
      const changed = text.replace(from, to)
      expect(changed).not.toBe(text)
      return firstDifference(source, changed, kindsIn(source))
    }
    expect(firstDifference(source, text, kindsIn(source))).toBeNull()
    expect(differs('b = 2', 'b: number')).toContain('AssignmentPattern')
    expect(differs('a: string', `a = 'x'`)).toContain('AssignmentPattern')
    expect(differs('typeof a', 'typeof b')).toContain('"a" became "b"')
    expect(differs('export function', 'function')).not.toBeNull()
    expect(differs(/ catch[\s\S]*?\n\s*\}/, ' finally { }')).not.toBeNull()
  })
})

/** How many objects, nested ones too, TJS's compiler merges into a default. */
function mergesIn(emitted: string): number {
  const parts = emitted.split(/let (__dd\d+)f = 0/)
  return parts.filter((name, i) => i % 2 && parts[i + 1].includes(`${name}f++`))
    .length
}

describe('the same answers', () => {
  const PROGRAMS: Array<[string, string, unknown[][]]> = [
    [
      'a default object merges, nested ones too',
      `export function f(at = { x: 1, y: { z: 2, w: 'w' }, list: ['a'], none: null }, n = 1) { return [at, n] }`,
      [
        [],
        [{}],
        [{ x: 5 }],
        [{ y: {} }],
        [{ y: { z: 9 } }, 2],
        [{ x: 1, y: { z: 1, w: '' }, list: [], none: 3 }],
        [{ more: true }],
      ],
    ],
    [
      'in an arrow with an expression for a body, and in a body on one line',
      `const top = (at = { x: 1 }) => ({ got: at.x })\nexport function f(at = { x: 2 }) { return [at.x, top(at), top({}), top()] }`,
      [[], [{}], [{ x: 5 }]],
    ],
    [
      'in the members of an object, and not in a function inside another or one with a !',
      `function inner() {\n  const near = (at = { x: 1, y: 2 }) => at\n  return near\n}\nconst own = { m: (at = { x: 1, y: 2 }) => at, n(at = { x: 1, y: 2 }) { return at } }\nfunction loose(! at = { x: 1, y: 2 }) { return at }\nexport function f(a = {}) { return [inner()(a), own.m(a), own.n(a), loose(a)] }`,
      [[], [{}], [{ x: 5 }]],
    ],
    [
      'a default written to later',
      `export function f(at = { x: 1 }) {\n  if (at.x > 1) at = { x: 0 }\n  return at\n}`,
      [[], [{}], [{ x: 5 }]],
    ],
    [
      'typeof null is not object',
      `export function f(a = null, b = null) {\n  const c = [typeof a == 'object', typeof a != 'object', a && typeof b === 'object', !(typeof b == 'object'), typeof a?.x == 'object' || b, typeof a == 'null', typeof b !== 'null']\n  if (a == null) return c\n  return [...c, typeof a == 'object' ? 'thing' : 'word']\n}`,
      [
        [],
        [null, null],
        [{}, {}],
        ['x', []],
        [{ x: null }],
        [{ x: {} }, 'b'],
        [undefined, 0],
      ],
    ],
    [
      'a try with nothing after it returns what was thrown',
      `export function f(a: '') {\n  try {\n    if (a == 'text') throw 'just text'\n    return JSON.parse(a)\n  }\n}`,
      [['{"a":1}'], ['nope'], ['text']],
    ],
    [
      'Is compares all the way down',
      `export function f(a = null, b = null) { return [Is(a, b), IsNot(a, b)] }`,
      [
        [1, 1],
        ['a', 'b'],
        [{ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] }],
        [{ a: 1 }, { a: 2 }],
        [[1], [1, 2]],
        [null, undefined],
        [NaN, NaN],
        [{}, []],
        [{ a: 1 }, { b: 1 }],
      ],
    ],
    [
      'a statement on a line of its own',
      `export function f(a: [0]) {\n  let sum = 0\n  const add = (n) => { sum += n }\n  const first = a[0]\n  ;[1, 2].forEach(add)\n  add(first)\n  return sum\n}`,
      [[[4]]],
    ],
  ]
  const shown = (value: any): unknown =>
    value instanceof Error ? `Error: ${value.message}` : value
  for (const [what, source, calls] of PROGRAMS)
    it(what, () => {
      const run = (js: string) => {
        const f = new Function(`${js.replace(/^export /gm, '')}\nreturn f`)()
        return calls.map((args) => [args, shown(f(...structuredClone(args)))])
      }
      const { text, difference } = convert(source)
      expect(difference).toBeNull()
      expect(run(withoutTypes(text))).toEqual(
        run(tjs(source, { runTests: false }).code)
      )
    })

  it('no null check is written where there is one already', () => {
    const guarded = [
      `a != null && typeof a == 'object'`,
      `a && typeof a == 'object'`,
      `a == null || typeof a != 'object'`,
      `!a || typeof a != 'object'`,
      `a !== null ? typeof a == 'object' : 0`,
    ]
    for (const expression of guarded)
      expect(convert(`const f = (a, b) => ${expression}`).text).toEndWith(
        expression
      )
    const later = `function f(a) {\n  if (b || a == null) return 1\n  return typeof a == 'object'\n}`
    expect(convert(later).text).toBe(later)
    // Neither of these says that \`a\` isn't null.
    expect(
      convert(`const f = (a, b) => b != null && typeof a == 'object'`).text
    ).toEndWith(`b != null && a !== null && typeof a == 'object'`)
    expect(
      convert(`const f = (a, b) => a != null || typeof a == 'object'`).text
    ).toEndWith(`a != null || a !== null && typeof a == 'object'`)
  })
})

describe('what it can’t do, it says', () => {
  const ROWS: Array<[string, number, string]> = [
    [`const a = 1\nconst! b = {}`, 2, 'const!'],
    [`const a = b!.c`, 1, 'x!.y'],
    [`extend String {\n  last() { return this }\n}`, 1, 'extend'],
    [`function f(a) {\n  given a { 1 { return 2 } }\n}`, 2, 'given'],
    [`wasm function f(a: f64): f64 { return a }`, 1, 'wasm'],
    [`Enum Status 'x' { A = 1 }`, 1, 'Enum'],
    [`Type Box<T> { example: { value: T } }`, 1, 'parameter'],
    [`class A { }`, 1, 'class'],
    [
      `function f(a: 0) { return 1 }\nfunction f(a: '') { return 2 }`,
      2,
      'two functions called f',
    ],
    [`Settings = { a: 1 }`, 1, 'write `const`'],
    [`const f = (a, b) => a.c().d Is b`, 1, 'longer expression'],
    [`const f = ({ id: 'x' }) => id`, 1, "TypeScript can't read this"],
  ]
  for (const [source, line, what] of ROWS)
    it(what, () => {
      let error: unknown
      try {
        convert(source)
      } catch (caught) {
        error = caught
      }
      expect(error).toBeInstanceOf(CannotConvert)
      expect((error as CannotConvert).message).toContain(what)
      expect((error as CannotConvert).line).toBe(line)
    })

  it('and names in text or comments are nobody’s business', () => {
    const source = `// given x { } and class A\nconst a = 'const! b Is c'`
    expect(convert(source).text).toBe(source)
  })
})

describe('a repo', () => {
  const made: string[] = []
  afterAll(() =>
    made.forEach((path) => rmSync(path, { recursive: true, force: true }))
  )
  const repoOf = async (files: Record<string, string>) => {
    const repo = mkdtempSync(join(tmpdir(), 'to-ts-'))
    made.push(repo)
    for (const [name, text] of Object.entries(files))
      await Bun.write(join(repo, name), text)
    for (const args of [
      ['init', '-q'],
      ['add', '-A'],
      ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x'],
    ])
      expect(Bun.spawnSync(['git', '-C', repo, ...args]).exitCode).toBe(0)
    return repo
  }
  const read = (repo: string, file: string) =>
    readFileSync(join(repo, file), 'utf8')

  it('is converted in one go, and what is left to read is listed', async () => {
    const repo = await repoOf({
      'bunfig.toml':
        'preload = ["tjs-lang/bun-plugin"]\n\n[test]\npreload = ["tjs-lang/bun-plugin"]\n',
      'package.json':
        '{ "main": "src/shop.tjs", "scripts": { "check": "tjs check src" } }',
      'README.md': 'See src/shop.tjs, and src/pets.tjs.',
      'build.ts': `await Bun.build({ entrypoints: ['src/shop.tjs'] })\nawait Bun.build({ entrypoints: [], define: { A: '1' } })\n`,
      'src/pets.tjs': `import { it } from './shop.tjs'\nexport Type Pet {\n  example: { name: '' }\n  predicate(x) { return x.name != '' }\n}\nexport const named = (pet: Pet) => pet.name\ntest 'it' { expect(it).toBe(1) }`,
      'src/shop.tjs': `// Beside pets.tjs, and unlike lost.tjs.\nimport { Pet, named } from './pets.tjs'\nexport const it = 1\nexport const of = (pet: Pet, stored = null) => [named(pet), stored == 5, stored == 'five', \`\${typeof stored}\`]\nexport function price(cents: 250): '2.50' { return (cents / 100).toFixed(2) }\nexport const was = (a: '') => isMonadicError(price(a))`,
      'src/shop.test.ts': `import { isMonadicError, errors } from 'tjs-lang/runtime'\nimport { price } from './shop.tjs'\nconst a = isMonadicError(price('x'))\nexpect(price('x')).toBeInstanceOf(Error)\n`,
    })
    const converted = await convertRepo(repo)
    expect(converted.left).toEqual([])
    expect(converted.files).toEqual(['src/pets.ts', 'src/shop.ts'])
    expect(existsSync(join(repo, 'src/shop.tjs'))).toBe(false)

    const shop = read(repo, 'src/shop.ts')
    expect(shop).toStartWith('// Beside pets.ts, and unlike lost.tjs.')
    expect(shop).toContain(`import { type Pet, named } from './pets.ts'`)
    expect(shop).toContain(`/** @example price(250) // '2.50' */`)
    expect(read(repo, 'package.json')).toContain('"src/shop.ts"')
    expect(read(repo, 'bunfig.toml')).toContain('tosijs-ui/inline-tests')
    expect(read(repo, 'src/inline.test.ts')).toContain(
      `collectInlineTests('src')`
    )
    expect(read(repo, 'src/shop.test.ts')).toBe(
      `import { errors } from 'tjs-lang/runtime'\nimport { price } from './shop.ts'\nconst a = price('x') instanceof Error\nexpect(price('x')).toBeInstanceOf(Error)\n`
    )
    const build = read(repo, 'build.ts')
    expect(build).toContain(`define: { 'import.meta.inlineTest': 'false' },`)
    expect(build).toContain(
      `define: { 'import.meta.inlineTest': 'false', A: '1' }`
    )

    const checked = checkRepo(repo, converted.files)
    const { page, summary } = report(converted, checked)
    expect(summary).toStartWith('2 files are TypeScript now.')
    for (const line of [
      'src/shop.ts:7: `price(a) instanceof Error`',
      "src/shop.test.ts:3: `price('x') instanceof Error`",
      "src/shop.test.ts:4: `expect(price('x')).toBeInstanceOf(Error)`",
      "src/pets.ts:2: `Pet` also checked each value at run time, and nothing does now: `predicate(x) { return x.name != '' }`",
      'src/shop.ts:4: `typeof stored`',
      'src/shop.ts:4: `stored == 5`',
      'src/pets.ts:1: only the inline tests use `it`.',
      'package.json:1: ',
      'README.md:1: names a .tjs file, 2 times',
      'src/shop.ts:1: `// Beside pets.ts, and unlike lost.tjs.`',
    ])
      expect(page).toContain(`- ${line}`)
    // No number is a word, so this one can't convert.
    expect(page).not.toContain("stored == 'five'")
  })

  it('nothing is written when one file can’t be, or when there is work not committed', async () => {
    const repo = await repoOf({
      'src/a.tjs': 'export const a = (b: 0) => b',
      'src/b.tjs': 'const x = 1\nclass B { }',
    })
    const { left, files } = await convertRepo(repo)
    expect(files).toEqual([])
    expect(left.map(({ file, line }) => [file, line])).toEqual([
      ['src/b.tjs', 2],
    ])
    expect(existsSync(join(repo, 'src/a.ts'))).toBe(false)
    expect(
      Bun.spawnSync([
        'git',
        '-C',
        repo,
        'status',
        '--porcelain',
      ]).stdout.toString()
    ).toBe('')

    await Bun.write(join(repo, 'src/a.tjs'), 'export const a = 2')
    await expect(convertRepo(repo)).rejects.toThrow('uncommitted changes')
  })
})

it('dropIsMonadicError leaves a file without it alone', () => {
  const source = `import a, { isMonadicError } from 'x'\nif (!isMonadicError(a)) a()\n`
  expect(dropIsMonadicError(source)).toBe(
    `import a, {  } from 'x'\nif (!(a instanceof Error)) a()\n`
  )
  expect(dropIsMonadicError('const a = 1')).toBe('const a = 1')
})
