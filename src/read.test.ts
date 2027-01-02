/**
 * The reader: the page parses, JavaScript parses as acorn has it, and what isn't TJS is refused by name.
 */
import { describe, expect, it } from 'bun:test'
import { parse, version } from 'acorn'
import { Glob } from 'bun'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Reader, Refused, read as readAll, readPart, type Node } from './read'

const ROOT = join(import.meta.dir, '..')
const SETTINGS = {
  ecmaVersion: 'latest',
  sourceType: 'module',
  preserveParens: true,
} as const

/** What is read here is mostly a line or two, whose rules are somewhere else. */
const read = (source: string, Kind?: typeof Reader) =>
  readPart(source, Kind).tree

// --- Saying back what was read --------------------------------------------------------------------------------------

const sayExample = (node: Node): string =>
  node.type === 'ListExample'
    ? `[${node.items.map(sayNote).join(', ')}]`
    : node.type === 'RecordExample'
    ? `{${node.fields
        .map(
          ({ name, note }: Node) =>
            `${node.isEach ? `[${name}]` : name}: ${sayNote(note)}`
        )
        .join(', ')}}`
    : JSON.stringify(node.value)

const sayNote = (note: Node): string =>
  note.ways
    .map((way: Node) =>
      [
        way.example && sayExample(way.example) + (way.meant ? '!!' : ''),
        way.rule?.name,
      ]
        .filter(Boolean)
        .join(' ')
    )
    .join(' | ')

/** Every node, in the order of the text. */
function* nodes(tree: unknown): Generator<Node> {
  if (Array.isArray(tree)) for (const one of tree) yield* nodes(one)
  else if (tree && typeof tree === 'object' && !(tree instanceof RegExp)) {
    if (typeof (tree as Node).type === 'string') yield tree as Node
    for (const one of Object.values(tree)) yield* nodes(one)
  }
}

/** The notes of a program: `name: what` for a parameter or a `const`, `=> what` for a result. */
function notes(source: string): string[] {
  const all: [number, string][] = []
  for (const node of nodes(read(source))) {
    const own = node.argument ?? node
    if (node.note && node.type !== 'Field')
      all.push([
        node.note.start,
        `${own.name ?? own.type}: ${sayNote(node.note)}`,
      ])
    if (node.type === 'AssignmentPattern' && node.rule)
      all.push([
        node.start,
        `${node.left.name ?? node.left.type} = ${source.slice(
          node.right.start,
          node.right.end
        )} ${node.rule.name}`,
      ])
    if (node.result) all.push([node.result.start, `=> ${sayNote(node.result)}`])
  }
  return all.sort((a, b) => a[0] - b[0]).map(([, text]) => text)
}

/** Each `given` of a program, a line to a line. */
const givens = (source: string): string[] =>
  [...nodes(read(source))]
    .filter((node) => node.type === 'Given')
    .map((node) => {
      const say = (one: Node) =>
        source.slice(one.start, one.end).replace(/\s+/g, ' ')
      return [
        node.about ? say(node.about) : '',
        ...node.lines.map(
          (line: Node) =>
            `${line.values.map(say).join(', ')}: ${say(line.answer)}`
        ),
        `else: ${say(node.otherwise)}`,
      ].join(' / ')
    })

function refusal(source: string): Refused {
  try {
    read(source)
  } catch (error) {
    if (error instanceof Refused) return error
    throw error
  }
  throw new Error(`wasn't refused: ${source}`)
}

// --- The page -------------------------------------------------------------------------------------------------------

const page = readFileSync(join(ROOT, 'docs/tjs.md'), 'utf8').split(
  '## How a feature earns its place'
)[0]

describe('the page', () => {
  const blocks = [...page.matchAll(/^```\n(.*?)^```$/gms)].map((m) =>
    m[1].replace(/[…◇]/g, '')
  )

  it('has its programs where this looks for them', () => {
    expect(blocks.length).toBe(5)
  })

  it.each(blocks)('reads\n%s', (block) => {
    expect(read(block).body.length).toBeGreaterThan(0)
  })

  const rows = [...page.matchAll(/^\| `(.*?)` \|/gm)].map((m) =>
    m[1].replaceAll('\\|', '|')
  )

  it('has its table where this looks for it', () => {
    expect(rows.length).toBe(6)
  })

  it.each(rows)('reads the parameter %s', (row) => {
    expect(read(`export function f(${row}) { }`).body.length).toBe(1)
  })

  it('says the notes of its first line', () => {
    expect(notes(blocks[0])).toEqual([
      'date: "2027-01-12"',
      'today: "2027-01-15"',
      '=> "3 days ago"',
    ])
  })
})

// --- JavaScript stays JavaScript ------------------------------------------------------------------------------------

/** The same reader, without what TJS takes away: so files with a `var` are compared too. */
const ACORN = Object.getPrototypeOf(Reader.prototype)
class Lenient extends Reader {
  parseVar(...all: unknown[]) {
    return ACORN.parseVar.apply(this, all)
  }
  checkUnreserved(name: Node) {
    ACORN.checkUnreserved.call(this, name)
  }
}

/** Where two trees part, or nothing. */
function difference(a: any, b: any, at = ''): string | undefined {
  if (Object.is(a, b)) return
  if (a instanceof RegExp && b instanceof RegExp && `${a}` === `${b}`) return
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object')
    return `${at}: ${String(a)} and ${String(b)}`
  const [mine, theirs] = [Object.keys(a), Object.keys(b)]
  if (mine.length !== theirs.length || mine.some((key) => !(key in b)))
    return `${at}: ${mine} and ${theirs}`
  for (const key of mine) {
    const found = difference(a[key], b[key], `${at}.${key}`)
    if (found) return found
  }
}

const JAVASCRIPT = [
  // What a file is imported as (0.14 doesn't read it: #6206).
  "import a from './a.json' with { type: 'json' }",
  "import('./a.json', { with: { type: 'json' } })",
  "export { a } from './a.json' with { type: 'json' }",
  // `given` is a name wherever JavaScript could have one.
  'given',
  'given(a)',
  'given (a)',
  'given\n(a)',
  'given(a)\n{ b }',
  'if (given(a)) { b }',
  'if (given) { b }',
  'while (x) given(a)\n{ b }',
  'given\n{ a }',
  'given(a) || { }',
  'given(a) ? { } : { }',
  'given(a) || function () { }',
  'given(a) instanceof class { }',
  'given(a) || (() => { })',
  'f(given(a), { })',
  'given(a), { }',
  'given(a); { }',
  '[given(a)], { }',
  'for (const a of given(b)) { }',
  'given(a).b(() => {\nc\n})\n{ d }',
  'given\nfoo',
  'given.a; given[a]; given`a`; given?.a; given ? a : b',
  'given + 1; given - 1; given / 2 / 3; given++; given--',
  'given => given; (given) => given; async given => given',
  'given = 1; given ||= 2; given in a; given instanceof a',
  'for (given of a) { }',
  'for (const given of a) { }',
  'for (given in a) { }',
  'class A extends given { }',
  'class A extends given(a) { }',
  'class A extends given(a)(b) { m() { return given(a) } }',
  'class given { }',
  'class A { given(a) { } }',
  '({ given(a) { }, given: 1 })',
  '({ given })',
  'let { given } = a',
  'new given(a); new given',
  'given: for (;;) break given',
  'function given(a) { }',
  'const given = (a) => { }\ngiven(a)',
  'import given from "a"',
  'import { given } from "a"; export { given }',
  // A `?` right after a name is a choice.
  'x = ok?(1):2',
  'x = ok?1:2',
  'x = ok?[1]:{a:2}',
  'x = ok?.5:1',
  'x = ok?.a',
  'x = ok??a',
  'x = a.ok?(1):2',
  'x = ok?(a):(b)=>c',
  'x = ok?(a):b=>c',
  'x = ok?(a,b):{c:1}',
  'x = ok?(a):[1]\ny = 2',
  'x = ok?async(a):b',
  'x = ok?(a)=>b:c',
  'x = ok ? (a) : 3',
  '// function ok?\nx = ok?(1):2',
  'x = "function ok?"; y = ok?(1):2',
  'x = `{ ok? }`; y = ok?(1):2',
  'f(a?b:c,d?e:f)',
  // What reads like an example, and isn't one.
  '({ a: 3, b: [1], c: { d: null } })',
  'label: { a }',
  'switch (a) { case 1: b; default: c }',
  'x = !!a; x = b != !a; x = !!!a',
  'x = a | b | 3',
  // Where a regular expression starts, and a division doesn't.
  'x = { } / 2',
  'function f() { }\n/a/.test(b)',
  'x = function () { } / 2',
  'if (a) /b/.test(c)',
  'x = a++ / 2',
  'x = `a${{ b: 1 }.b}c`',
  'a\n/b/c',
  'for await (const a of b) { }',
  'const a = await b',
  'async (a, ...b) => a',
  'async (a = 1, { b }) => a',
  'async (a, b)',
  'async\n(a)',
  'class A { #a = 1; static { } get b() { return this.#a } async *c() { yield* d } }',
  '#!/usr/bin/env node\na',
  'let a\n++b',
  'export default function () { }',
  'export default () => { }',
  'export * as a from "b"; import * as c from "d"',
  'import a, { b as c, default as d, "e f" as g } from "h"',
  'let async; async = 1',
  'const { a = 1, ...b } = c; const [d = 2, , ...e] = f',
]

describe('JavaScript', () => {
  it('is read by the version of acorn whose insides this was written for', () => {
    const { dependencies } = JSON.parse(
      readFileSync(join(import.meta.dir, '../package.json'), 'utf8')
    )
    expect(dependencies).toEqual({ acorn: version })
  })

  it.each(JAVASCRIPT)('is read as acorn reads it: %j', (source) => {
    expect(difference(read(source), parse(source, SETTINGS))).toBeUndefined()
  })

  it('is, in the modules of the packages installed here', () => {
    const files = [...new Glob('node_modules/**/*.{js,mjs}').scanSync(ROOT)]
    const wrong: string[] = []
    let [read_, bytes] = [0, 0]
    // Few files hold most of the text: bundles. They say little that the others don't, and take most of the time.
    for (const file of files.sort()) {
      const source = readFileSync(join(ROOT, file), 'utf8')
      if (source.length > 200_000 || !/^(import|export)\b/m.test(source))
        continue
      let theirs: Node
      try {
        theirs = parse(source, SETTINGS)
      } catch {
        continue
      }
      read_++
      bytes += source.length
      try {
        const found = difference(read(source, Lenient), theirs)
        if (found) wrong.push(`${file} ${found}`)
      } catch (error) {
        wrong.push(`${file} ${error}`)
      }
      try {
        read(source)
      } catch (error) {
        const { message, line } = error as Refused
        const text = source.split(/\r\n|[\n\r\u2028\u2029]/)[line - 1]
        const named = /no `(var|eval)`/.exec(message)?.[1]
        if (!named || !text.includes(named))
          wrong.push(`${file}:${line} ${message}`)
      }
    }
    expect(wrong).toEqual([])
    expect(read_).toBeGreaterThan(1000)
    expect(bytes).toBeGreaterThan(5_000_000)
  }, 60_000)
})

// --- What is added --------------------------------------------------------------------------------------------------

describe('a note', () => {
  it.each<[string, string[]]>([
    ['function f(a: 3) { }', ['a: 3']],
    ['function f(a: -3.5) { }', ['a: -3.5']],
    ["function f(a: 'x', b = 3, c) { }", ['a: "x"']],
    ['function f(a: `x\ny`) { }', ['a: "x\\ny"']],
    ['function f(a: 3 | null) { }', ['a: 3 | null']],
    ['function f(a: true | false) { }', ['a: true | false']],
    ['function f(a: 0!!) { }', ['a: 0!!']],
    ['function f(a: null!!) { }', ['a: null!!']],
    ['function f(a: null | 3) { }', ['a: null | 3']],
    ['function f(a: false) { }', ['a: false']],
    ['function f(a: [[]!!, { b: 0!! }]) { }', ['a: [[]!!, {b: 0!!}]']],
    ["function f(a: ''!! | null) { }", ['a: ""!! | null']],
    ['function f(a: []!!, b: {}!!) { }', ['a: []!!', 'b: {}!!']],
    ['function f(a: 3 whole?) { }', ['a: 3 whole?']],
    ['function f(a: 3 whole? | null) { }', ['a: 3 whole? | null']],
    ['function f(a: 0!! whole?) { }', ['a: 0!! whole?']],
    ['function f(a: [3 whole?, ]) { }', ['a: [3 whole?]']],
    [
      "function f(a: { b: 'x' | null, 'c d': [1, 2], if: { e: 3 even? }, }) { }",
      ['a: {b: "x" | null, c d: [1, 2], if: {e: 3 even?}}'],
    ],
    [
      'function f({ a, b: [c] }: { a: 1, b: [2] }) { }',
      ['ObjectPattern: {a: 1, b: [2]}'],
    ],
    [
      `function f(a: { ['Ada']: 36 }, b: { ["c d"]: 1 | null, ['e']: { f: 2 }, }) { }`,
      ['a: {[Ada]: 36}', 'b: {[c d]: 1 | null, [e]: {f: 2}}'],
    ],
    // (a pattern's own brackets are JavaScript's)
    ["function f({ ['a']: b }: { ['a']: 1 }) { }", ['ObjectPattern: {[a]: 1}']],
    ['function f([a]: [1]) { }', ['ArrayPattern: [1]']],
    ['function f(...all: [3]) { }', ['all: [3]']],
    ['function f(): 3 { }', ['=> 3']],
    ['function f(): { a: 1 } { }', ['=> {a: 1}']],
    ['function f(): uuid? { }', ['=> uuid?']],
    ['function f(): 3 whole? | null { }', ['=> 3 whole? | null']],
    ['async function f(a: 1): 2 { }', ['a: 1', '=> 2']],
    ['function* f(a: 1) { }', ['a: 1']],
    ['export default function (a: 1): 2 { }', ['a: 1', '=> 2']],
    ['const f = function (a: 1): 2 { }', ['a: 1', '=> 2']],
    [
      'class A { m(a: 1): 2 { } static s(b: 3) { } constructor(c: 4) { } set d(e: 5) { } get g(): 6 { } }',
      ['a: 1', '=> 2', 'b: 3', 'c: 4', 'e: 5', '=> 6'],
    ],
    [
      'const o = { m(a: 1): 2 { }, async n(b: 3) { } }',
      ['a: 1', '=> 2', 'b: 3'],
    ],
    ['function f(a = 3 whole?) { }', ['a = 3 whole?']],
    ['function f(a = -3 whole?, b: 1) { }', ['a = -3 whole?', 'b: 1']],
    [
      'function f(a = [1, { b: (2) }] whole?) { }',
      ['a = [1, { b: (2) }] whole?'],
    ],
    [
      'function f({ a } = { a: 1 } whole?): 2 { }',
      ['ObjectPattern = { a: 1 } whole?', '=> 2'],
    ],
    ['function f(a = 3\n whole?) { }', ['a = 3 whole?']],
    [
      'class A { m(a = 3 whole?) { } set b(c = 3 whole?) { } }',
      ['a = 3 whole?', 'c = 3 whole?'],
    ],
    ['const f = (a = 3 whole?) => a', ['a = 3 whole?']],
    [
      'const f = (a = (3) whole?, b: 1): 2 => a',
      ['a = (3) whole?', 'b: 1', '=> 2'],
    ],
    ["const f = async (a = 'x' whole?, b = 1) => a", ["a = 'x' whole?"]],
    ['x = c ? (a = 3 whole?) => a : 2', ['a = 3 whole?']],
    ['function f(a = (b = 3 whole?) => b) { }', ['b = 3 whole?']],
    // a choice, and bits
    ['function f(a = b ? c : d, e = 1 | 2, g = A | B) { }', []],
    ["function f(a = 'x' + 'y', b = c ?? null, d = e || 'x') { }", []],
    ["x = (a = 'x' | 'y')", []],
    ["f(a = 'x' | null)", []],
    ["const { a = 'x' | 'y' } = b", []],
    ['const f = (a: 1) => a', ['a: 1']],
    ['const f = (a: 1, b = 2, ...c: [3]): 4 => a', ['a: 1', 'c: [3]', '=> 4']],
    [
      'const f = ({ a }: { a: 1 }): { b: 2 } => ({ b: a })',
      ['ObjectPattern: {a: 1}', '=> {b: 2}'],
    ],
    ['const f = (): uuid? => a', ['=> uuid?']],
    ['const f = async (a: 1, ...b: [2]): 3 => a', ['a: 1', 'b: [2]', '=> 3']],
    ['const f = (a: 1) => (b: 2) => a + b', ['a: 1', 'b: 2']],
    ['x = c ? (a: 1) => a : 2', ['a: 1']],
    ['x = c ? (a: 1): 2 => a : 3', ['a: 1', '=> 2']],
    ['x = c ? (a) : (b: 1): 2 => b', ['b: 1', '=> 2']],
    ['f((a: 1) => a, 2)', ['a: 1']],
    ['f(async (a: 1) => a, 2)', ['a: 1']],
    ['const a: 3 = f()', ['a: 3']],
    [
      'const { a }: { a: 3 } = f(), b: 4 = g()',
      ['ObjectPattern: {a: 3}', 'b: 4'],
    ],
    ["const a: 'x' name? = f()", ['a: "x" name?']],
    ["export const a: 'x' | null = f()", ['a: "x" | null']],
  ])('is read: %s', (source, expected) => {
    expect(notes(source)).toEqual(expected)
  })

  it.each([
    // After a result comes a body, and not a value: what follows the body isn't a division.
    'function f(): uuid? { }\n/a/g.test(b)',
    'function f(): { a: 1 } { }\n/a/g.test(b)',
    'class A { m(): uuid? { } n() { return /a/g } }',
  ])('leaves the rest of the file as it was: %s', (source) => {
    expect([...nodes(read(source))].some((n) => n.regex?.flags === 'g')).toBe(
      true
    )
  })

  it.each([
    'x = function (): uuid? { } / a / g',
    'x = function (): { a: 1 } { } / a / g',
    'x = async function (a: 1): 3 { await /b/ } / a / g',
    'x = { m(): 3 { } } / a / g',
  ])('leaves a division one: %s', (source) => {
    const tree = read(source)
    expect([...nodes(tree)].filter((n) => n.operator === '/').length).toBe(2)
  })
})

describe('a rule', () => {
  const RULE = '\nfunction whole?(n: 3) { return true }'
  const names = (source: string) =>
    [...nodes(read(source))]
      .filter((n) => n.type === 'Identifier' && n.name.endsWith('?'))
      .map((n) => [n.name, source.slice(n.start, n.end)])

  it.each([
    'whole?(3)',
    'x = whole?(3) ? 1 : 2',
    'x = whole?(3)?1:2',
    'x = whole?(3) && whole?(4)',
    'x = list.every(whole?)',
    'x = [whole?, 1]',
    'x = { a: whole? }',
    'x = c ? whole?(3) : 2',
    'x = given { whole?(3): 1\nelse: 2 }',
  ])('is called by its name, which may come later: %s', (source) => {
    const found = names(source + RULE)
    expect(found.length).toBeGreaterThan(1)
    for (const [name, text] of found)
      expect([name, text]).toEqual(['whole?', 'whole?'])
  })

  it('comes from another file, and goes to one', () => {
    expect(
      names(
        "import { whole?, even? as twos?, 'odd one' as odd? } from 'a'\n" +
          'export { whole? }\nexport { twos? as even? }\nx = twos?(2) || odd?(1)'
      ).map(([name]) => name)
    ).toEqual([
      'whole?',
      'whole?',
      'even?',
      'twos?',
      'odd?',
      'whole?',
      'whole?',
      'twos?',
      'even?',
      'twos?',
      'odd?',
    ])
  })

  it('may have been declared in a way that no guess at the text finds', () => {
    expect(names('x = whole?(3)\nfunction /* a */ whole?(n) { }').length).toBe(
      2
    )
  })

  // Each slash could be read in two ways, so 80 took longer than anyone waits (and Bun gave up, and found no rule).
  it('is found where a line of slashes comes after the word `function`', () => {
    const line = '/'.repeat(80)
    const source = `// The render function\n${line}\nconst ok = whole?(3)\nfunction // ${line}\n whole?(n: 3) { return true }`
    for (const text of [source, source.replaceAll('\n', '\r\n')]) {
      const start = performance.now()
      expect(read(text).body[0].declarations[0].init.type).toBe(
        'CallExpression'
      )
      expect(performance.now() - start).toBeLessThan(1000)
    }
  })

  it('leaves a choice alone where the name has one too', () => {
    const tree = read(`x = whole ?(3):2; y = a.whole?(3):2${RULE}`)
    expect(
      [...nodes(tree)].filter((n) => n.type === 'ConditionalExpression').length
    ).toBe(2)
  })

  it('is exported only if there is one', () => {
    expect(refusal('export { whole? }').message).toContain('whole?')
  })
})

describe('given', () => {
  it.each<[string, string]>([
    ["x = given s { 'a': 1\nelse: 2 }", "s / 'a': 1 / else: 2"],
    ["x = given s {\n  'a', 'b': 1\n  else: 2\n}", "s / 'a', 'b': 1 / else: 2"],
    [
      'x = given {\n a < b: 1\n a || c: 2\n else: 3\n}',
      ' / a < b: 1 / a || c: 2 / else: 3',
    ],
    ['x = given { else: 1 }', ' / else: 1'],
    ["given s { 'a': f()\nelse: g() }", "s / 'a': f() / else: g()"],
    ['x = given (s) { 1: 2\nelse: 3 }', '(s) / 1: 2 / else: 3'],
    ['x = given (s + 1) { 1: 2\nelse: 3 }', '(s + 1) / 1: 2 / else: 3'],
    ['x = given (s + 1) % 2 { 1: 2\nelse: 3 }', '(s + 1) % 2 / 1: 2 / else: 3'],
    ['x = given (s).a(b)[c] { 1: 2\nelse: 3 }', '(s).a(b)[c] / 1: 2 / else: 3'],
    ['x = given (s || { }) { 1: 2\nelse: 3 }', '(s || { }) / 1: 2 / else: 3'],
    ['x = given (\ns\n) { 1: 2\nelse: 3 }', '( s ) / 1: 2 / else: 3'],
    ['x = given s.a(b)[c] { 1: 2\nelse: 3 }', 's.a(b)[c] / 1: 2 / else: 3'],
    ['x = given await s { 1: 2\nelse: 3 }', 'await s / 1: 2 / else: 3'],
    ['x = given !s { true: 2\nelse: 3 }', '!s / true: 2 / else: 3'],
    ['x = given typeof s { "a": 2\nelse: 3 }', 'typeof s / "a": 2 / else: 3'],
    ['x = given true { a: 2\nelse: 3 }', 'true / a: 2 / else: 3'],
    // What could go on with the line above starts one of its own.
    [
      'x = given s {\n 1: a\n -1: b\n +2: c\n else: d\n}',
      's / 1: a / -1: b / +2: c / else: d',
    ],
    [
      'x = given {\n a: b\n (c): d\n [e].f: g\n `h`: i\n /j/.test(k): l\n else: m\n}',
      ' / a: b / (c): d / [e].f: g / `h`: i / /j/.test(k): l / else: m',
    ],
    [
      'x = given {\n a: b\n /j/g.test(k): l\n else: m\n}',
      ' / a: b / /j/g.test(k): l / else: m',
    ],
    // What can't start a line goes on with the one above.
    [
      'x = given {\n a: b\n   .c()\n   ?.d\n a\n || e: f\n   ? g\n   : h\n else: i\n}',
      ' / a: b .c() ?.d / a || e: f ? g : h / else: i',
    ],
    // In brackets a new line means what it means in JavaScript.
    [
      'x = given {\n a: (b\n -1)\n c: d(e\n [0], f\n (1))\n else: [g\n -1]\n}',
      ' / a: (b -1) / c: d(e [0], f (1)) / else: [g -1]',
    ],
    [
      'x = given {\n a: () => {\n b\n (c)\n }\n else: d\n}',
      ' / a: () => { b (c) } / else: d',
    ],
    [
      'x = given {\n a: { b: 1, c }\n else: { }\n}',
      ' / a: { b: 1, c } / else: { }',
    ],
    ['x = given {\n a: b ? c : d\n else: e\n}', ' / a: b ? c : d / else: e'],
    ['x = given { a: b // why\n else: c }', ' / a: b / else: c'],
    ['x = (given { a: b\n else: c })\n(d)', ' / a: b / else: c'],
  ])('is read: %j', (source, expected) => {
    expect(givens(source)).toEqual([expected])
  })

  it('goes in another, whose lines go on after it', () => {
    expect(
      givens(
        'x = given a {\n 1: given b {\n -1: c\n -2: d\n else: e\n }\n -3: f\n else: g\n}'
      )
    ).toEqual([
      'a / 1: given b { -1: c -2: d else: e } / -3: f / else: g',
      'b / -1: c / -2: d / else: e',
    ])
  })

  it.each(['', 's', 'f(s)', 's + 1', 's[0]', '({}).a'])(
    'is a value like any other, whatever it asks about: %s',
    (about) => {
      const tree = read(
        `x = given ${about} { a: 1\nelse: 2 } / 2 / 3\ny = given ${about} { a: 1\nelse: 2 }.b`
      )
      const found = [...nodes(tree)]
      expect(found.filter((n) => n.operator === '/').length).toBe(2)
      expect(found.filter((n) => n.type === 'Given').length).toBe(2)
      expect(tree.body[1].expression.right.type).toBe('MemberExpression')
    }
  )
})

// --- What is refused ------------------------------------------------------------------------------------------------

describe('a refusal', () => {
  it.each<[string, number, RegExp]>([
    ['\nvar x = 1', 2, /no `var`.*`const`.*`let`/],
    ['for (var i = 0; ;) { }', 1, /no `var`/],
    ['\n\neval("1")', 3, /no `eval`.*tosijs-vm/],
    ['x = { eval }', 1, /no `eval`/],
    ['function f(a: string) { }', 1, /comes an example.*`string` is a name/],
    ['function f(a: 10n) { }', 1, /comes an example.*`10n`/],
    ['function f(a: +3) { }', 1, /comes an example.*`\+`/],
    ['function f(a: ) { }', 1, /comes an example.*`\)`/],
    ['function f(a: (3)) { }', 1, /comes an example.*`\(`/],
    ['function f(a:', 1, /comes an example.*file ends/],
    ['function f(a: `x${b}`) { }', 1, /no `\$\{…\}`/],
    ['function f(a: 3 whole) { }', 1, /ends in `\?`.*`whole`/],
    ['function f(a: 0!) { }', 1, /`!!`/],
    ['function f(a: 0! !) { }', 1, /`!!`/],
    ["function f(a: '') { }", 1, /`''` is empty.*`''!!`/],
    ['function f(a: 0) { }', 1, /`0` is empty/],
    ['function f(a: -0) { }', 1, /`-0` is empty/],
    ['function f(a: null) { }', 1, /`null` is empty/],
    ['function f(a: [ ]) { }', 1, /`\[ \]` is empty/],
    ['function f(a: {}) { }', 1, /`\{\}` is empty/],
    ["function f(a: 3 | '') { }", 1, /`''` is empty/],
    ['function f(a: 0 whole?) { }', 1, /`0` is empty/],
    ["function f(\na: {\nb: 1,\nc: '' }) { }", 4, /`''` is empty/],
    ['function f(a: [0]) { }', 1, /`0` is empty/],
    ['function f(): 0 { }', 1, /`0` is empty/],
    ['const a: {} = f()', 1, /`\{\}` is empty/],
    ['function f(a: 3 || null) { }', 1, /one `\|`/],
    ['function f(a?: 3) { }', 1, /may be left out/],
    ['function f(a: 3 = 4) { }', 1, /and not both/],
    ['function f(a = 4: 3) { }', 1, /and not both/],
    ['x = (a: 3 = 4) => a', 1, /and not both/],
    ['function f(a: 3 whole? = 4) { }', 1, /and not both.*`name = 3 whole\?`/],
    ['function f(a = 3 whole) { }', 1, /ends in `\?`.*`whole`/],
    ['x = (a = 3 whole) => a', 1, /ends in `\?`.*`whole`/],
    [
      'function f(a,\nb = now() whole?) { }',
      2,
      /`whole\?` is asked .* written out/,
    ],
    ['function f(a = b whole?) { }', 1, /written out/],
    ['x = (a = [now()] whole?) => a', 1, /written out/],
    ['x = (a = 3 whole?)', 1, /A rule stands after an example/],
    ['x = async (a = 3 whole?)', 1, /A rule stands after an example/],
    ['f(a = 3 whole?)', 1, /can't be here/],
    ["function f(a = 'x' | 'y') { }", 1, /A default is one value/],
    ["function f(a = ('x') | b | c) { }", 1, /A default is one value/],
    ['function f(a = b | null) { }', 1, /A default is one value/],
    ['function f(a = 3 whole? | null) { }', 1, /A default is one value/],
    ['x = (a = [3] | null) => a', 1, /A default is one value/],
    ['x = async (a = 3 whole? | null) => a', 1, /A default is one value/],
    ['class A { m(a = 3 | true) { } }', 1, /A default is one value/],
    [
      'function f(a: { b = 3 }) { }',
      1,
      /Only a parameter has a default.*`b: 3 \| null`/,
    ],
    ['function f(a: { b?: 3 }) { }', 1, /`\| null`/],
    ['function f(a: { b }) { }', 1, /`b: 'Ada'`/],
    ['function f(a: { b: 1, b: 2 }) { }', 1, /already/],
    ['function f(a: { __proto__: 1 }) { }', 1, /__proto__/],
    ["function f(a: { ['__proto__']: 1 }) { }", 1, /__proto__/],
    ["function f(a: { ['b']: 1, ['b']: 2 }) { }", 1, /already/],
    ["function f(a: {\n['b']: 1, c: 2 }) { }", 2, /Either every name/],
    ["function f(a: { b: 1,\n['c']: 2 }) { }", 2, /Either every name/],
    // A default that looks like such an example, and that nobody would check.
    ["function f(a = {\n['b']: 1, c: 2 }) { }", 2, /Either every name/],
    ["function f(a = { b: 1,\n['c']: 2 }) { }", 2, /Either every name/],
    ["function f(a = { [b]: 1,\n['c']: 2 }) { }", 2, /Either every name/],
    ["const f = (a = { ...b,\n['c']: 2 }) => 1", 2, /Either every name/],
    [
      "function f(a = [1, { b: ({\n['c']: 2, d: 1 }) }]) { }",
      2,
      /Either every name/,
    ],
    ["function f(a = { ['b']: 1,\n[`c`]: 2 }) { }", 1, /in quotes/],
    ['function f(a = {\n[`b`]: 1 }) { }', 2, /in quotes/],
    ['function f(a: { [b]: 1 }) { }', 1, /in quotes/],
    ['function f(a: { [1]: 1 }) { }', 1, /in quotes/],
    ["function f(a: { ['b' + c]: 1 }) { }", 1, /can't be here/],
    ["function f(a: { ['b']?: 1 }) { }", 1, /may be left out/],
    ['function f(a: [1,,2]) { }', 1, /comes an example/],
    ['let x: 3 = 4', 1, /Only a `const`/],
    ['const x: 3', 1, /Missing initializer/],
    ['for (const x: 3 of a) { }', 1, /loop/],
    ['{ function whole?(n) { } }', 1, /top of a file/],
    ['function f() { function whole?(n) { } }', 1, /top of a file/],
    ['x = function whole?(n) { }', 1, /top of a file/],
    ['async function whole?(n) { }', 1, /at once/],
    ['function* whole?(n) { }', 1, /at once/],
    ['function* f(): 3 { }', 1, /one thing after another/],
    ['class A { *f(): 3 { } }', 1, /one thing after another/],
    ['const whole? = (n) => true', 1, /`function whole\?\(…\)/],
    ['function f(a) { function a() { } }', 1, /already been declared/],
    ['function f() { function a() { }\nfunction a() { } }', 2, /already been/],
    ['x = (a: 3)', 1, /belongs to a parameter/],
    ['x = async (a: 3)', 1, /belongs to a parameter/],
    ['x = (a: 3, b)\n=> a', 1, /belongs to a parameter/],
    ['f(a: 3)', 1, /can't be here/],
    ['const [a: 3] = b', 1, /can't be here/],
    ['x = whole?(3)', 1, /no rule `whole\?`.*import/],
    ['x = list.every(whole?)', 1, /no rule `whole\?`/],
    ["x = given s { 'a': 1 }", 1, /ends with `else/],
    ["x = given s {\n 'a': 1,\n else: 2 }", 2, /without a `,`/],
    ["x = given s {\n 'a': 1;\n else: 2 }", 2, /without a `;`/],
    ["x = given s { 'a': 1 else: 2 }", 1, /line of its own/],
    ["x = given s {\n else: 2\n 'a': 1 }", 3, /last line/],
    ["x = given s {\n 'a' then 1\n else: 2 }", 2, /`:` comes before/],
    ["x = given s {\n 'a': 1\n else 2 }", 3, /`:` comes before/],
    ['x = given s\n', 2, /`\{ \}`|file ends/],
    ['x = 1 +', 1, /file ends/],
  ])('of %j is on line %i', (source, line, message) => {
    const found = refusal(source)
    expect(found.message).toMatch(message)
    expect(found.line).toBe(line)
  })

  it('is of a rule that the file doesn’t have, wherever it is asked', () => {
    const said = (source: string) => {
      try {
        readAll(source)
      } catch (error: any) {
        return `${error.line}:${error.column} ${error.message}`
      }
    }
    for (const source of [
      'function f(a: 3 whol?) { }',
      'function f(a = 3 whol?) { }',
      'function f(): [whol?] { }',
      'const f = (a: { b: 1 | 3 whol? }) => a',
      'const a: 3 whol? = f()',
    ])
      expect(said(`\n${source}\nfunction whole?(n) { }`)).toBe(
        `2:${source.indexOf(
          'whol?'
        )} There is no rule \`whol?\` in this file: declare it or import it.`
      )
    expect(said('const a: 3 whol? = f()\nfunction whol?(n) { }')).toBe(
      undefined
    )
    expect(
      said("import { whol? } from './a.tjs'\nconst a: 3 whol? = f()")
    ).toBe(undefined)
    expect(
      said("import { a as whol? } from './a.tjs'\nconst a: 3 whol? = f()")
    ).toBe(undefined)
    expect(
      said("import { whol? as b } from './a.tjs'\nconst a: 3 whol? = f()")
    ).toMatch(/^2:11 /)
    // The line after it is no part of what is wrong.
    expect(said('const a = whol?(3)\nexport const b = 3')).toMatch(
      /^1:10 There is no rule `whol\?`/
    )
  })

  it('is the first thing that is wrong, though a rule is declared after it', () => {
    const found = refusal('x = whole?(3)\nvar y\nfunction whole?(n) { }')
    expect(found.message).toContain('no `var`')
    expect(found.line).toBe(2)
  })
})

// --- Programs nobody thought of -------------------------------------------------------------------------------------

function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

describe('a generated program', () => {
  const next = random(Number(process.env.READ_SEED ?? 15))
  const pick = <T>(...all: T[]): T => all[Math.floor(next() * all.length)]
  const some = <T>(most: number, one: () => T): T[] =>
    Array.from({ length: Math.floor(next() * (most + 1)) }, one)
  // Between two signs there may be anything that is nothing.
  const gap = () => pick('', '', ' ', '\n', ' /* a: 3?, ` */ ', " // it's }\n")

  const EMPTY = new Set(['""', '[]', '{}', 'null'])

  /** A note, as it is said back and as somebody wrote it. */
  function note(depth: number): [string, string] {
    const ways = [way(depth), ...some(1, () => way(depth))]
    return [
      ways.map(([said]) => said).join(' | '),
      ways.map(([, written]) => written).join(`${gap()}|${gap()}`),
    ]
  }
  function way(depth: number): [string, string] {
    const rule = pick('', '', 'whole?', 'ñ1$?')
    if (rule && next() < 0.2) return [rule, rule]
    const [said, written] = example(depth)
    const meant = EMPTY.has(said) ? '!!' : pick('', '', '!!')
    return [
      said + meant + (rule && ` ${rule}`),
      written + (meant && gap() + meant) + (rule && ` ${gap()}${rule}`),
    ]
  }
  function example(depth: number): [string, string] {
    const kind = depth > 0 ? pick('one', 'list', 'record') : 'one'
    if (kind === 'list') {
      const all = some(3, () => note(depth - 1))
      return [
        `[${all.map(([said]) => said).join(', ')}]`,
        `[${gap()}${all.map(([, w]) => w + gap()).join(',' + gap())}]`,
      ]
    }
    if (kind === 'record') {
      const names = ['a', 'if', 'b c', 'given', '$'].filter(() => next() < 0.5)
      const isEach = next() < 0.3
      const all = names.map((name) => [name, note(depth - 1)] as const)
      return [
        `{${all
          .map(([name, [said]]) => `${isEach ? `[${name}]` : name}: ${said}`)
          .join(', ')}}`,
        `{${gap()}${all
          .map(([name, [, w]]) => {
            const key = isEach
              ? `[${gap()}'${name}'${gap()}]`
              : name.includes(' ')
              ? `'${name}'`
              : name
            return `${key}${gap()}:${gap()}${w}${gap()}`
          })
          .join(',' + gap())}}`,
      ]
    }
    return pick<[string, string]>(
      ['3', '3'],
      ['-0.5', `-${gap()}0.5`],
      ['"a | b"', "'a | b'"],
      ['"}"', '`}`'],
      ['""', "''"],
      ['true', 'true'],
      ['null', 'null']
    )
  }

  it('gives back the notes that were written', () => {
    for (let n = 0; n < 2000; n++) {
      const [a, b, c] = [note(3), note(2), note(2)]
      const source = pick(
        `function f(x${gap()}:${gap()}${a[1]}${gap()},${gap()}y:${
          b[1]
        }${gap()})${gap()}:${c[1]}${gap()}{ }`,
        `const f = (x${gap()}:${gap()}${a[1]}${gap()},${gap()}y:${
          b[1]
        }${gap()}):${c[1]} => x`,
        `const f = c ? async (x:${a[1]}${gap()}, y: ${b[1]}) : ${
          c[1]
        } => x : 3`,
        `class A { m(x${gap()}:${a[1]}, y:${b[1]}${gap()}):${c[1]}${gap()}{ } }`
      )
      let found: string[]
      try {
        found = notes(source)
      } catch (error) {
        throw new Error(source, { cause: error })
      }
      if (`${found}` !== `${[`x: ${a[0]}`, `y: ${b[0]}`, `=> ${c[0]}`]}`)
        throw new Error(`${found}\n${source}`)
    }
  })

  it('gives back the lines of a given', () => {
    // Each could go on with the line above it, or has a new line in it, or is a given.
    const value = (depth: number): string =>
      depth > 0 && next() < 0.2
        ? given(depth - 1)
        : pick(
            'a',
            '-1',
            '(b)',
            '[c\n-1]',
            '`d`',
            '/e/g',
            '+f(1,\n(2))',
            '{ g: 1 }',
            '() => {\nh\n(i)\n}',
            'j\n.k',
            "'l'",
            'm ? -1 : 2',
            'n\n|| o'
          )
    const test = () =>
      pick(
        'a',
        '-1',
        '(b)',
        '[c][0]',
        '`d`',
        '/e/.test(f)',
        "'l'",
        'm ? n : o',
        'p\n&& q'
      )
    function given(depth: number): string {
      const lines = some(4, () => {
        const values = [test(), ...some(2, test)]
        return `${values.join(', ')}: ${value(depth)}`
      })
      return `given ${pick('', 's ', '(s) ')}{\n${[
        ...lines,
        `else: ${value(depth)}`,
      ].join('\n')}\n}`
    }
    for (let n = 0; n < 2000; n++) {
      const source = `x = ${given(2)}\ny = 1 / 2`
      let tree: Node
      try {
        tree = read(source)
      } catch (error) {
        throw new Error(source, { cause: error })
      }
      // Put together again from its tree, it is the text that it was read from.
      const say = (node: Node): string => {
        if (node.type !== 'Given') return source.slice(node.start, node.end)
        const about = node.about ? `${say(node.about)} ` : ''
        const lines = node.lines.map(
          (line: Node) =>
            `${line.values.map(say).join(', ')}: ${say(line.answer)}`
        )
        return `given ${about}{\n${[
          ...lines,
          `else: ${say(node.otherwise)}`,
        ].join('\n')}\n}`
      }
      const [first, second] = tree.body
      expect(`x = ${say(first.expression.right)}\ny = 1 / 2`).toBe(source)
      expect(second.expression.right.operator).toBe('/')
    }
  })
})
