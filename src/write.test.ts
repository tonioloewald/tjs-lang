/**
 * What the compiler writes, by running it, in Bun and in Node.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { parse } from 'acorn'
import { Glob } from 'bun'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Each, Either, Fits, Ruled } from './fits'
import { Refused, read, type Node } from './read'
import { write } from './write'

const ROOT = join(import.meta.dir, '..')
const folder = mkdtempSync(join(tmpdir(), 'tjs-write-'))
let files = 0

beforeAll(async () => {
  const built = await Bun.build({
    entrypoints: [join(import.meta.dir, 'run.ts')],
    outdir: folder,
    naming: 'run.mjs',
  })
  expect(built.success).toBe(true)
})
afterAll(() => rmSync(folder, { recursive: true }))

/**
 * Writes a module's JavaScript where both can load it, and gives its place. Each has a folder of its own: Bun remembers
 * what was in a folder when it first looked.
 */
function put(source: string, others: Record<string, string> = {}): string {
  const own = join(folder, `m${files++}`)
  mkdirSync(own)
  for (const [name, text] of Object.entries({ ...others, 'it.mjs': source }))
    writeFileSync(join(own, name), write(text, { run: '../run.mjs' }))
  return join(own, 'it.mjs')
}
const load = (source: string, others?: Record<string, string>): Promise<any> =>
  import(put(source, others))

const inNode = (code: string): string => {
  const { stdout, stderr, exitCode } = Bun.spawnSync(
    ['node', '--input-type=module', '-e', code],
    { cwd: folder }
  )
  if (exitCode) throw new Error(stderr.toString())
  return stdout.toString()
}

/** What `x` is in a module that says so. */
const valueOf = async (text: string, before = '') =>
  (await load(`${before}\nexport const x = ${text}`)).x

const thrown = (go: () => unknown): any => {
  try {
    go()
  } catch (error) {
    return error
  }
  throw new Error('nothing was thrown')
}

describe('==', () => {
  const PROXY = `{ [Symbol.for('xin-value')]: 'a', [Symbol.for('xin-path')]: 'p' }`
  const MISSING = `{ [Symbol.for('xin-path')]: 'p' }`
  it.each<[string, boolean]>([
    ["'5' == 5", false],
    ["'5' != 5", true],
    ['[1] == [1]', false],
    ['[1] != [1]', true],
    ['null == undefined', true],
    ['null != undefined', false],
    ['null == 0', false],
    ["'' == 0", false],
    ['0 == -0', true],
    ['NaN == NaN', true],
    ['true == 1', false],
    ["new String('a') == 'a'", true],
    ["new String('a') == new String('a')", true],
    ['new Number(1) == new String("1")', false],
    ['new Boolean(false) == false', true],
    [`${PROXY} == 'a'`, true],
    [`'a' != ${PROXY}`, false],
    [`${MISSING} == null`, true],
    ['{}.a == null', true],
    ["'a' === 'a'", true],
    ["new String('a') === 'a'", false],
    ['1 + 1 == 2 == true', true],
    ['new (class extends Number { valueOf() { return 9 } })(1) == 1', true],
    ['new Proxy({}, { get() { throw 1 } }) == 1', false],
    ['new Proxy({}, { getPrototypeOf: () => String.prototype }) == 1', false],
    ['(1, 2) == 2', true],
    ['1 == 1 && 2 != 3', true],
    ['1 == /* == */ 1', true],
    ['1 // ==\n== // !=\n1', true],
    ['!(1 == 2)', true],
    ['(() => 1 == 1)()', true],
  ])('%s is %p', async (text, expected) => {
    expect(await valueOf(text.startsWith('{') ? `(${text})` : text)).toBe(
      expected
    )
  })
})

describe('typeof', () => {
  it.each<[string, unknown]>([
    ['typeof null', 'null'],
    ['typeof [null][0]', 'null'],
    ['typeof n', 'null'],
    ['typeof (n)', 'null'],
    ['typeof 3', 'number'],
    ['typeof [].a', 'undefined'],
    ['typeof [1]', 'object'],
    ['typeof nowhere', 'undefined'],
    ["typeof nowhere == 'undefined'", true],
    ["typeof nowhere == 'object'", false],
    ["typeof n == 'object'", false],
    ["typeof n === 'object'", false],
    ["typeof n !== 'object'", true],
    ["typeof n == 'null'", true],
    ["'null' == typeof n", true],
    ["'number' != typeof 3", false],
    ["'string' == typeof 3", false],
    ["typeof (typeof n == 'null') == 'boolean'", true],
    ["typeof 3 === 'number'", true],
    ['typeof typeof n', 'string'],
    ["typeof n + '!'", 'null!'],
  ])('%s is %p', async (text, expected) => {
    expect(await valueOf(text, 'const n = null')).toBe(expected)
  })
})

describe('{}', () => {
  it.each<[string, unknown]>([
    ["'constructor' in {}", false],
    ["'toString' in ({ /* } */ })", false],
    ['{}.constructor', undefined],
    ['Object.keys({}).join()', ''],
    ['JSON.stringify({})', '{}'],
    ['{ a: 1 }.a', 1],
    ["'constructor' in { a: 1 }", true],
    ['(({ a } = {}) => a)()', undefined],
    ["((a = {}) => 'toString' in a)()", false],
  ])('%s is %p', async (text, expected) => {
    expect(await valueOf(text)).toBe(expected)
  })

  it('counts words, whatever they are', async () => {
    const { count } = await load(
      'export const count = (words) => {\n const all = {}\n for (const word of words) all[word] = (all[word] ?? 0) + 1\n return all\n}'
    )
    expect({ ...count(['constructor', 'a', 'constructor']) }).toEqual({
      constructor: 2,
      a: 1,
    } as any)
  })
})

describe('given', () => {
  it.each<[string, unknown[], unknown[]]>([
    [
      "(s) => given s {\n 'a', 'b': 1\n 'c': 2\n else: 3\n}",
      ['a', 'b', 'c', 'd', null],
      [1, 1, 2, 3, 3],
    ],
    [
      '(s) => given s { null: 1\n NaN: 2\n else: 3 }',
      [undefined, NaN, 0],
      [1, 2, 3],
    ],
    [
      '(s) => given { s < 1: 1\n s < 2 || s > 9, s == 5: 2\n else: 3 }',
      [0, 1, 10, 5, 6],
      [1, 2, 2, 2, 3],
    ],
    ['(s) => given { s ? 0 : 1: 1\n else: 2 }', [0, 1], [1, 2]],
    [
      '(s) => given { s ?? 0, s == null: 1\n else: 2 }',
      [1, null, 0],
      [1, 1, 2],
    ],
    [
      '(s) => { const up = () => { s = 9 }\n return given s { up(): 1\n 1: 2\n else: 3 } }',
      [1, null],
      [2, 1],
    ],
    [
      '(s) => { let left = s\n class A { a = given left-- { left > 0 && new A(), s: 1\n else: 2 } }\n return new A().a }',
      [3],
      [1],
    ],
    ['(s) => given s { 1: {}\n else: { a: s } }.a', [1, 2], [undefined, 2]],
    [
      '(s) => given s { 1: given { s: 4\n else: 5 }\n else: given s { 2: 6\n else: 7 } }',
      [1, 2, 3],
      [4, 6, 7],
    ],
    [
      '(s) => { const a = []\n given s { 1: a.push(1)\n else: a.push(2) }\n return a[0] }',
      [1, 2],
      [1, 2],
    ],
    // The line above has no semicolon, and would be called with what this one makes.
    [
      '(s) => { let a = s\n given { a: a = 2\n else: a = 3 }\n return a }',
      [1, 0],
      [2, 3],
    ],
    [
      '(s) => { if (s) given s { 1: s = 5\n else: s = 6 }\n else s = 7\n return s }',
      [1, 2, 0],
      [5, 6, 7],
    ],
    ['(s) => given s { else: 1 }', [1], [1]],
    ['(s, d = given s + 1 { 2, 3: 1\n else: 2 }) => d', [1, 2, 3], [1, 1, 2]],
    [
      '(s) => new (class { a = given s + 1 { 2, 3: 1\n else: 2 } })().a',
      [1, 2, 3],
      [1, 1, 2],
    ],
    [
      '(s) => class { static a\n static { this.a = given s + 1 { 2, 3: 1\n else: 2 } } }.a',
      [1, 2, 3],
      [1, 1, 2],
    ],
    [
      '(s) => given s {\n 1: 1 // one: }\n /* else: */ else: 2 /* { */ }',
      [1, 2],
      [1, 2],
    ],
  ])('%s', async (text, asked, answers) => {
    const x = await valueOf(text)
    expect(asked.map((one) => x(one))).toEqual(answers)
  })

  it('works out once what it asks about, and no more lines than it needs', async () => {
    const calls: unknown[] = []
    const { x } = await load(
      'export const x = (t) => given t(2) { t(1), t(2): t(3)\n t(4): t(5)\n else: t(6) }'
    )
    x((n: unknown) => (calls.push(n), n))
    expect(calls).toEqual([2, 1, 2, 3])
  })

  it('may be asked again by what it calls', async () => {
    const { down } = await load(
      'export function down(n) { return given n - 1 { n > 0 && down(n - 1): 1\n -1, 99: 0\n else: 2 } }'
    )
    expect([0, 1, 2, 3].map(down)).toEqual([0, 1, 1, 2])
  })

  it('waits, and hands out', async () => {
    const { wait, hand } = await load(
      'export const wait = async (a) => given await a { await 1, await 2: await a + 1\n else: await 9 }\n' +
        'export function* hand(a) { return given yield a { 1, (yield a + 1): yield 5\n else: yield 6 } }\n' +
        'export const top = given await 3 { await 1, await 3: 1\n else: 2 }'
    )
    expect([await wait(1), await wait(2), await wait(3)]).toEqual([2, 3, 9])
    const go = hand(1)
    expect([go.next(), go.next(7), go.next(7), go.next('end')]).toEqual([
      { value: 1, done: false },
      { value: 2, done: false },
      { value: 5, done: false },
      { value: 'end', done: true },
    ])
  })
})

describe('an exported function', () => {
  const WHOLE = 'function whole?(n: 3) { return n % 1 == 0 }\n'
  const refuses = async (
    source: string,
    call: (all: any) => unknown,
    place: string
  ) => {
    const all = await load(source)
    const error = thrown(() => call(all))
    expect(error).toBeInstanceOf(TypeError)
    expect(error.message).toStartWith(`${place} is `)
    return error.message as string
  }

  it.each<[string, string]>([
    ['export function f(a: 3) { }', 'a declaration'],
    [
      'export default function (a: 3) { }\nexport { default as f } from "./f.mjs"',
      'skip',
    ],
    ['function f(a: 3) { }\nexport { f }', 'exported later'],
    ['function g(a: 3) { }\nexport { g as f }', 'under another name'],
    ['export const f = (a: 3) => a', 'an arrow'],
    ['export const f = (a: 3) => ({ a })', 'an arrow with a record'],
    ['export const f = (a: 3) => { return a }', 'an arrow with a body'],
    ['export const f = (a: 3) => (1, a)', 'an arrow with two values'],
    ['export const f = function (a: 3) { }', 'a function without a name'],
    ['const f = function g(a: 3) { }\nexport { f }', 'a function with another'],
    ['const f = ((a: 3) => a)\nexport { f }', 'in brackets'],
    [
      'const later = (go) => (a) => go(a)\nexport const f = later((a: 3) => a)',
      'handed to another',
    ],
    [
      "export function f(a = 3) { 'directive'\n }",
      'a default, which is an example',
    ],
    [
      'function odd?(n: 3) { return true }\nexport function f(a = 3 odd?) { }',
      'a default with a rule',
    ],
    ['export function f(...a: [3]) { }', 'the rest'],
  ])('checks: %s (%s)', async (source, what) => {
    if (what === 'skip') return
    const { f } = await load(source)
    expect(() => f(1)).not.toThrow()
    expect(thrown(() => f('x')).message).toMatch(
      /^a(\[0\])? is 'x', which is text/
    )
  })

  it('checks as a default export', async () => {
    for (const source of [
      'export default function (a: 3) { }',
      'export default (a: 3) => a',
      'const f = (a: 3) => a\nexport default f',
    ])
      await refuses(source, (all) => all.default('x'), 'a')
  })

  it('checks as a method, a setter or a constructor of what is exported', async () => {
    const source =
      'export class A { constructor(a: 3) { this.a = a }\n m(b: 3) { return b }\n static s(c: 3) { }\n set v(d: 3) { }\n get v() { return 1 }\n f = (e: 3) => e }\n' +
      'export const api = { m(a: 3) { }, more: { go: (b: 3) => b } }'
    const calls: [string, (all: any) => unknown][] = [
      ['a', ({ A }) => new A('x')],
      ['b', ({ A }) => new A(1).m('x')],
      ['c', ({ A }) => A.s('x')],
      ['d', ({ A }) => (new A(1).v = 'x')],
      ['e', ({ A }) => new A(1).f('x')],
      ['a', ({ api }) => api.m('x')],
      ['b', ({ api }) => api.more.go('x')],
    ]
    const lines: string[] = []
    for (const [place, call] of calls)
      lines.push(
        (await refuses(source, call, place)).split('\n').at(-1)!.trim()
      )
    expect(lines.map((line) => line.replace('This works: ', ''))).toEqual([
      'new A(3)',
      'm(3)',
      'A.s(3)',
      'v(3)',
      'f(3)',
      'api.m(3)',
      'api.more.go(3)',
    ])
  })

  it('doesn’t, if it isn’t exported', async () => {
    const { go } = await load(
      'function f(a: 3): 3 { return a }\nexport class A { #p(a: 3) { return a }\n q(a) { return this.#p(a) } }\nexport const go = () => [f("x"), new A().q("x")]'
    )
    expect(go()).toEqual(['x', 'x'])
  })

  it('says what is wrong, its first line, and a call that works', async () => {
    expect(
      await refuses(
        `${WHOLE}export function seats(\n  count: 3 whole?,\n  price: 12.5 | null,\n): 37.5 { return count * price }`,
        ({ seats }) => seats(1.5, 2),
        'count'
      )
    ).toBe(
      'count is 1.5, and whole? says no: n % 1 == 0.\n' +
        '  seats(count: 3 whole?, price: 12.5 | null): 37.5\n' +
        '  This works: seats(3, 12.5)'
    )
  })

  it.each<[string, string, string]>([
    [
      'export function f(n = 4 whole?) { return n }',
      'a declaration',
      'f(n = 4 whole?)',
    ],
    ['export const f = (n = (4) whole?) => n', 'an arrow', 'f(n = (4) whole?)'],
    [
      'export const f = ({ a }: { a: 1 } | null, n = /* why */ 4 whole?) => n',
      'after one that is taken apart',
      'f({ a }: { a: 1 } | null, n = 4 whole?)',
    ],
    [
      'export const f = (n = 4 whole?, { a } = { a: 1 }) => n',
      'before one',
      'f(n = 4 whole?, { a } = { a: 1 })',
    ],
  ])('asks the rule of a default: %s (%s)', async (source, what, line) => {
    const { f } = await load(WHOLE + source)
    const given = what.startsWith('after') ? [{ a: 1 }] : []
    expect([f(...given), f(...given, undefined), f(...given, 7)]).toEqual([
      4, 4, 7,
    ])
    const says = (n: unknown) =>
      thrown(() => f(...given, n)).message.split('\n')
    expect(says(1.5)).toEqual([
      'n is 1.5, and whole? says no: n % 1 == 0.',
      `  ${line}`,
      `  This works: f(${given.length ? '{ a: 1 }' : ''})`,
    ])
    expect(says('7')[0]).toBe(
      "n is '7', which is text, and a number such as 4 is wanted."
    )
    expect(says(null)[0]).toStartWith('n is null')
  })

  it.each<[string, string]>([
    ["function f(a: { ['x']: 3, ['y z']: 4 }) { return a }", 'an example'],
    [
      "function f(a = { ['x']: 3, [ /* : */ 'y z']: 4 }) { return a }",
      'a default',
    ],
    [
      "function few?(all: {}!!) { return Object.keys(all).length < 4 }\nexport function f(a = { ['x']: 3, ['y z']: 4 } few?) { return a }",
      'with a rule',
    ],
  ])(
    'takes any names where they are in brackets: %s (%s)',
    async (source, what) => {
      const { f } = await load(source.replace(/^(?=function f\()/, 'export '))
      expect(f({})).toEqual({})
      expect(f({ q: 1, r: 2, s: 3 })).toEqual({ q: 1, r: 2, s: 3 })
      expect(thrown(() => f({ q: 1, 'r s': '2' })).message).toStartWith(
        "a['r s'] is '2', which is text, and a number such as 3 or a number such as 4 is wanted."
      )
      expect(() => f([1])).toThrow(
        "a is a list of 1, and a record with any names, such as x and 'y z', is wanted"
      )
      if (what === 'an example')
        expect(thrown(() => f()).message).toContain(
          'This works: f({ x: 3, "y z": 4 })'
        )
      else expect(f()).toEqual({ x: 3, 'y z': 4 })
      if (what === 'with a rule')
        expect(() => f({ a: 1, b: 2, c: 3, d: 4 })).toThrow(/few\? says no/)
    }
  )

  it('looks for such names inside what a default holds, and leaves the rest to JavaScript', async () => {
    const { f, g } = await load(
      `const k = 'x'
export function f(a = [{ b: { ['c']: [1] }, 'd e': 2 }]) { return a }
export function g(a = { [k]: 1, y: 2 }, b = { [k]: 1 }, c = { [\`\${k}y\`]: 1 }) { return [a, b, c] }`
    )
    expect(f([{ b: { q: [2] }, 'd e': 3 }]).length).toBe(1)
    expect(f()).toEqual([{ b: { c: [1] }, 'd e': 2 }])
    expect(() => f([{ b: { q: 2 }, 'd e': 3 }])).toThrow(/^a\[0\]\.b\.q is 2/)
    expect(() => f([{ b: {} }])).toThrow(/^a\[0\]\['d e'\] is missing/)
    expect(g(3, 4, 5)).toEqual([3, 4, 5])
  })

  it('shows a call with a default that has a rule, where something comes after it', async () => {
    const source = `${WHOLE}export function f(n = 4 whole?, b: 3) { }`
    expect(await refuses(source, ({ f }) => f(4, 'x'), 'b')).toEndWith(
      'This works: f(4, 3)'
    )
  })

  it('has a rule say no to what the default of a rule’s own parameter isn’t like', async () => {
    const all = await load(
      `${WHOLE}export function even?(n = 2 whole?) { return n % 2 == 0 }`
    )
    expect([4, 3, 2.5, '4', undefined].map((n) => all['even?'](n))).toEqual([
      true,
      false,
      false,
      false,
      true,
    ])
  })

  it.each<[string, string, string]>([
    ['export function f(...a: [3]) { }', 'f(...a: [3])', 'f(3)'],
    [
      'export function f(a = 1, { b }: { b: 3 }) { }',
      'f(a = 1, { b }: { b: 3 })',
      'f(1, { b: 3 })',
    ],
    [
      'export function f(a: 3, b = 1, c = d()) { }',
      'f(a: 3, b = 1, c = d())',
      'f(3)',
    ],
    [
      'export function f(a = d(), b: 3) { }',
      'f(a = d(), b: 3)',
      'f(undefined, 3)',
    ],
    [
      "export function f(\n a: 'x//y', // why\n b: /* { */ 3\n) { }",
      "f(a: 'x//y', b: 3)",
      "f('x//y', 3)",
    ],
    [
      "export const f = (a: [3, 'x'], b: true) => a",
      "f(a: [3, 'x'], b: true)",
      "f([3, 'x'], true)",
    ],
    [
      'export const f = Object.assign(({ a }: { a: 3 } | null) => a)',
      'f({ a }: { a: 3 } | null)',
      'f({ a: 3 })',
    ],
  ])('shows its first line and a call: %s', async (source, line, call) => {
    const { f } = await load(source)
    const { message } = thrown(() => f(Symbol(), Symbol()))
    expect(message.slice(message.indexOf('.\n') + 1)).toBe(
      `\n  ${line}\n  This works: ${call}`
    )
  })

  it('checks before it works out a default that comes later', async () => {
    const { f, g } = await load(
      "export function f(a: 'x', b = a.length, { c } = { c: b }, d = 1) { return [a, b, c, d] }\nexport const g = (a: 'x', { b }) => b"
    )
    expect(f('xy')).toEqual(['xy', 2, 2, 1])
    expect(f.length).toBe(1)
    expect(() => f()).toThrow(/^a is missing/)
    expect(() => g(1)).toThrow(/^a is 1/)
    expect(g('x', { b: 2 })).toBe(2)
  })

  it('keeps what a default sees, and what it is called', async () => {
    const { f, g, h } = await load(
      `const k = 'outside'
export function f(a: 1, get = () => k, B = class { }, own = function its() { }) { const k = 'inside'; return [get(), k, get.name, B.name, own.name] }
export const g = (a: 1, b = c, c = 1) => b
export function h(a: 1, b = k, get = () => b) { b = 'another'; return get() }`
    )
    expect(f(1)).toEqual(['outside', 'inside', 'get', 'B', 'its'])
    // One before the first example sees what comes after that.
    const { later } = await load(
      "const c = 'outside'\nexport function later(get = () => c, b: 1, c = b + 1) { return [get(), c] }"
    )
    expect(later(undefined, 1)).toEqual([2, 2])
    // In JavaScript too, nobody can read a parameter before its turn.
    expect(() => g(1)).toThrow(ReferenceError)
    expect(g(1, 2)).toBe(2)
    expect(h(1)).toBe('another')
  })

  it('names what it makes in a few letters, however many there are', () => {
    const one = (n: number) => `all.map((a: ${n}.5) => a)`
    const text = (count: number) =>
      write(
        `const all = [1], it$ = 1\n${Array.from({ length: count }, (_, n) =>
          one(n)
        ).join('\n')}`
      )
    expect(text(3)).toMatch(/var it\$2 = .*var it\$3 = .*var it\$4 = /)
    expect(text(2000).length / 2000).toBeLessThan(
      1.1 * (text(1000).length / 1000)
    )
  })

  it('is called by its own name in what is exported without one', async () => {
    const api = (
      await load(
        'export default { f(a: 3) { }, "it\'s": ({ b }: { b: 3 }) => b }'
      )
    ).default
    expect(() => api.f('x')).toThrow('\n  f(a: 3)\n  This works: f(3)')
    expect(() => api["it's"]()).toThrow(/^what it's is given is missing/)
  })

  it('may be called by a file that it imports', async () => {
    const { early } = await load(
      "import { early } from './b.mjs'\nexport { early }\nexport function f(a: [3]) { return a }",
      { 'b.mjs': "import { f } from './it.mjs'\nexport const early = f('x')" }
    )
    expect(early).toBe('x')
  })

  it('has no call to show where no example says one', async () => {
    const message = await refuses(
      `${WHOLE}export function f(a: whole?) { }`,
      ({ f }) => f(1.5),
      'a'
    )
    expect(message).not.toContain('This works')
  })

  it('takes a record apart when it has been checked', async () => {
    const source =
      "export function f({ a, b: { c } = { c: a } }: { a: 3, b: { c: 'x' } | null }, [d, ...e] = [a], g = `${c}\n//` /* } */, ...h) { return [a, c, d, e, g, h] }"
    const { f } = await load(source)
    expect(f({ a: 1, b: { c: 'y' } }, undefined, undefined, 5)).toEqual([
      1,
      'y',
      1,
      [],
      'y\n//',
      [5],
    ])
    expect(f({ a: 1 }, [2, 3], 'z')).toEqual([1, 1, 2, [3], 'z', []])
    expect(f.length).toBe(1)
    expect(() => f({ a: 1, b: { c: 2 } })).toThrow(/^b.c is 2, and/)
    expect(() => f()).toThrow(/^what f is given is missing, and/)
  })

  it.each<[string, string]>([
    ['export const f = ({ a }: { a: 3 }) => a', 'an arrow'],
    ['export const f = async ({ a }: { a: 3 }, { b } = {}) => a', 'a promise'],
    ['export const f = ({ a } = { a: 3 }) => a', 'its default is an example'],
    [
      'export const f = (b: 5, { a }: { a: 3 }, c = 1, d = { a }) => d.a',
      'not the first',
    ],
    [
      "export const f = ({ a = given 'b' { 1, 2: 3\n else: 4 } }: { a: 3 }) => a",
      'given',
    ],
    [
      "export function f({ a }: { a: 3 }) { 'use x'\n 'use y'; return a }",
      'a directive',
    ],
    ['export const f = (...[{ a }]: [{ a: 3 }]) => a', 'the rest'],
  ])('takes apart: %s (%s)', async (source, what) => {
    const { f } = await load(source)
    const call = async (one: unknown) =>
      what === 'not the first' ? f(1, one) : f(one)
    expect(await call({ a: 1 })).toBe(1)
    expect(call({ a: 'x' })).rejects.toThrow(
      /^(\[0\]\.)?a is 'x', which is text/
    )
    if (what === 'its default is an example') expect(f()).toBe(3)
    // Bun leaves such a line out of what it runs.
    if (what === 'a directive')
      expect(write(source)).toContain("{ 'use x'; 'use y'; ")
  })

  it('checks a promise’s function inside the promise', async () => {
    const { f } = await load('export async function f(a: 3): 3 { return a }')
    expect(await f(2)).toBe(2)
    expect(f('x')).rejects.toThrow('a is ')
  })
})

describe('a rule', () => {
  const RULES =
    "export function short?(s: 'ab') { return s.length < 3 }\nfunction whole?(n: 3) { return n % 1 == 0 }\nexport { whole? }\nexport { whole? as int? }"

  it('has its own name for JavaScript', async () => {
    const all = await load(RULES)
    expect(Object.keys(all).sort()).toEqual(['int?', 'short?', 'whole?'])
    expect(all['short?'].name).toBe('short?')
  })

  it('says no to what isn’t of its example’s kind', async () => {
    const all = await load(RULES)
    expect([3, 3.5, '3', null].map(all['whole?'])).toEqual([
      true,
      false,
      false,
      false,
    ])
    expect(['a', 'abc', ['a'], undefined].map(all['short?'])).toEqual([
      true,
      false,
      false,
      false,
    ])
  })

  it('says no to it inside its file too', async () => {
    const { f } = await load(
      "function short?(s: 'ab') { return s.length < 3 }\nexport const f = (s) => short?(s)"
    )
    expect(['a', [], 'abc'].map(f)).toEqual([true, false, false])
  })

  it('goes from file to file', async () => {
    const { f, all } = await load(
      "import { whole?, short? as brief?, 'int?' as i? } from './rules.mjs'\nexport { short? } from './rules.mjs'\n" +
        'export const f = (a: 3 whole?, b: [brief?]) => [whole?(a), b.every(brief?), i?(a)?1:2]\nexport const all = { whole: whole? }',
      { 'rules.mjs': RULES }
    )
    expect(f(3, ['a'])).toEqual([true, true, 1])
    expect(() => f(3.5, [])).toThrow('whole? says no')
    expect(() => f(3, ['abc'])).toThrow('b[0] is ')
    expect(all.whole(3)).toBe(true)
  })
})

describe('a result that a rule is asked about', () => {
  const ODD = 'function odd?(n: 3) { return n % 2 == 1 }\n'
  it.each([
    'export function f(a): odd? { return a }',
    'export function f(a): 3 odd? | null { if (a == 3) return a\n else { return a } }',
    'export const f = (a): odd? => a',
    'export const f = (a): odd? => { const b = () => { return 1 - 1 }\n return a + b() }',
    'export const f = (...[a]: [3]): odd? => a',
    'export function f(a): [odd?] { return [a] }',
    'export class A { static f(a): { a: odd? } { return { a } } }\nexport const { f } = A',
  ])('is asked: %s', async (source) => {
    const { f } = await load(ODD + source)
    expect(() => f(3)).not.toThrow()
    const { message } = thrown(() => f(2))
    expect(message).toMatch(
      /^(what (A\.)?f gives|a|\[0\]) is 2, and odd\? says no/
    )
    expect(message).toMatch(/\n {2}(A\.)?f\(.*\): .*odd\?.*$/)
  })

  it('is asked of the last of two values, which is the result', async () => {
    const { f } = await load(
      'function small?(n: 3) { return n < 10 }\nexport function f(a: 1): small? { return a, a + 9 }'
    )
    expect(f(0)).toBe(9)
    expect(() => f(1)).toThrow(/^what f gives is 10/)
  })

  it('is asked of what an `async` function brings, and of nothing', async () => {
    const { f, g, h } = await load(
      `${ODD}export async function f(a): odd? { return a }\nexport const g = (a): odd? => a\nexport function h(a): odd? { if (a) return\n }`
    )
    expect(await f(Promise.resolve(3))).toBe(3)
    expect(f(Promise.resolve(2))).rejects.toThrow('what f gives is 2')
    // A function that isn't says something else than it does when it gives a promise.
    expect(() => g(Promise.resolve(3))).toThrow('what g gives is a promise')
    for (const a of [true, false])
      expect(() => h(a)).toThrow('what h gives is undefined')
  })

  it('isn’t, where the first line has the answer, or nobody else calls it', async () => {
    const { f, g } = await load(
      `${ODD}export const f = (a): 3 => a\nconst own = (a): odd? => a\nexport const g = (a) => own(a)`
    )
    expect([f('x'), g(2)]).toEqual(['x', 2])
  })
})

describe('a const with an example', () => {
  it('is checked where it gets its value', async () => {
    const { user } = await load(
      "export const user = (text) => {\n  const got: { name: 'Ada', age: 36.5 } = JSON.parse(text)\n  return got.name\n}"
    )
    expect(user('{"name":"Bo","age":3,"more":1}')).toBe('Bo')
    expect(() => user('{"name":"Bo"}')).toThrow(
      'got.age is missing, and a number such as 36.5 is wanted.'
    )
  })

  it('may take its value apart', async () => {
    const { f } = await load(
      "export const f = async (a) => { const { b, c: [d] }: { b: 3, c: ['x'] } = await a, e: true = b == 1\n return [b, d, e] }"
    )
    expect(await f({ b: 1, c: ['y'] })).toEqual([1, 'y', true])
    expect(f({ b: 1, c: [2] })).rejects.toThrow(
      "c[0] is 2, and text such as 'x' is wanted"
    )
  })
})

// --- The text that comes out ----------------------------------------------------------------------------------------

describe('the text', () => {
  const NAMED = /\bMARK\w*/g
  const linesOf = (text: string) =>
    text
      .split('\n')
      .flatMap((line, n) =>
        (line.match(NAMED) ?? []).map((m) => `${n + 1} ${m}`)
      )

  it.each([
    "export function f(\n a: 3,\n b: {\n c: 'x',\n } | null,\n): {\n d: 1\n} {\n MARK1\n return MARK2\n}\nMARK3",
    'export const f = (\n a: 3,\n b = MARK0\n): {\n d: 1\n} => MARK1\nMARK2',
    'export const f = async (\n {\n a,\n b: MARK0 }: {\n a: 3, b: [\n1] }, c = [\nMARK1]\n): 3 => {\n MARK2 }\nMARK3',
    'function whole?(n) { return true }\nexport function f(\n a = [\n3\n]\n // why\n whole?,\n b = MARK0\n whole?\n) { MARK1 }\nMARK2'.replace(
      'MARK0',
      '3'
    ),
    'function whole?(n) { return true }\nexport const f = ({ a }: { a: 1 }, b = (\n3) /* { */\n whole?, c = MARK1) => MARK2',
    'x = given (a\n + b) {\n 1,\n 2: MARK1\n\n // else\n c: MARK2\n else:\n MARK3\n}\nMARK4',
    'const a: {\n b: 1\n} =\n MARK1\nMARK2',
    'function whole?(\n a: 3\n) {\n return MARK1 }\nexport {\n whole?,\n MARK2 }\nlet MARK2',
    '#!/usr/bin/env node\nx = a\n ==\n MARK1\nMARK2',
    "'use client'\nx = {\n}\nMARK1 == a",
    'export function whole?(a) {\n return MARK1 }\nMARK2',
    'x = `\n${a == b}\n`; MARK1',
  ])('keeps its lines: %j', (source) => {
    const text = write(source)
    // What the compiler needed stands on the first line that isn't taken, and a message may quote a name.
    const own = text
      .split('\n')
      .map((line) =>
        line.replace(
          /^.*?(?=\bexport const f|\bexport function|\bfunction )/,
          ''
        )
      )
      .join('\n')
    expect(linesOf(own).filter((line) => !line.endsWith('"'))).toEqual(
      linesOf(source)
    )
    parse(text, { ecmaVersion: 'latest', sourceType: 'module' })
  })

  it('is what one would write', () => {
    expect(
      write(
        `function whole?(n: 3) { return n % 1 == 0 }

export function label(count: 3 whole?, unit: 'kg', more = 1): '3 kg' {
  if (typeof more == 'number' || count == 0) return ''
  const short = given unit {
    'kilogram', 'kg': 'kg' // as is
    else: unit
  }
  return count + more + short
}`,
        { run: './run.js' }
      )
    ).toBe(
      `import { Fits as Fits$, Name as Name$, Equals as Equals$, Ruled as Ruled$, Check as Check$ } from "./run.js"; Name$(whole$, 'whole?', "n % 1 == 0"); var label_count$ = Ruled$(3, whole$); var label$ = "\\n  label(count: 3 whole?, unit: 'kg', more = 1): '3 kg'\\n  This works: label(3, 'kg')"; function whole$(n) { if (!Fits$(3, n)) return false; return Equals$(n % 1, 0) }

export function label(count, unit, more = 1) { Check$(label_count$, count, 'count', label$); Check$('kg', unit, 'unit', label$); Check$(1, more, 'more', label$); 
  if (typeof more == 'number' || Equals$(count, 0)) return ''
  const short = ( 
    Equals$(unit, 'kilogram') || Equals$(unit, 'kg') ? 'kg' : // as is
     unit
  )
  return count + more + short
}`
    )
  })

  it('is the author’s, where nothing is TJS’s', () => {
    const source =
      "import { a } from 'b'\n\n/** A comment. */\nexport const c = (d, { e = 1, ...f }) =>\n  d === e ? [f] : a(`${d}`) // why\n"
    expect(write(source)).toBe(source)
  })

  it('takes no name that the file has', async () => {
    const { f } = await load(
      'const Check$ = 1, Equals$ = 2, f_a$ = 3, whole$ = 4\nexport function f(a: [3 whole?]) { const Equals$$ = 5\n return a == Equals$$ || Check$ + Equals$ + f_a$ + whole$ + Equals$$ }\nfunction whole?(n: 3) { return true }'
    )
    expect(f([1])).toBe(15)
  })

  it('has its additions after what has to come first', () => {
    expect(write("'use client'\na == b")).toMatch(/^'use client'; import /)
    expect(write("'use client';\na == b")).toMatch(/^'use client';; import /)
    expect(write('#!/usr/bin/env node\na == b')).toMatch(
      /^#!\/usr\/bin\/env node\nimport /
    )
    expect(write('// a\na == b')).toMatch(/^import .*\/\/ a\n/)
  })

  it('names the files that it imports as they will be, and no package', () => {
    const names = (extension?: string) =>
      write(
        `import a from './a.tjs'; import b from "../b.tjs"; import c from 'c/c.tjs'
export * from './d.tjs'; export { e } from './e.tjs'; import('./f.tjs'); import('./g.js')
const h = './h.tjs', i = import(h), j = import.meta`,
        { extension }
      ).match(/(?<=['"])[\w./]+(?=['"])/g)
    const all =
      './a.tjs ../b.tjs c/c.tjs ./d.tjs ./e.tjs ./f.tjs ./g.js ./h.tjs'
    expect(names()?.join(' ')).toBe(all)
    expect(names('.js')?.join(' ')).toBe(
      './a.js ../b.js c/c.tjs ./d.js ./e.js ./f.js ./g.js ./h.tjs'
    )
  })

  it('is JavaScript with the same lines, for the modules installed here', () => {
    const all = [
      ...new Glob('node_modules/**/*.{js,mjs}').scanSync(ROOT),
    ].sort()
    const wrong: string[] = []
    let count = 0
    for (const file of all) {
      const source = readFileSync(join(ROOT, file), 'utf8')
      if (source.length > 100_000 || !/^(import|export)\b/m.test(source))
        continue
      let text: string
      try {
        text = write(source)
      } catch (error) {
        if (!(error instanceof Refused)) wrong.push(`${file} ${error}`)
        continue
      }
      count++
      try {
        parse(text, { ecmaVersion: 'latest', sourceType: 'module' })
        if (text.split('\n').length !== source.split('\n').length)
          wrong.push(`${file}: other lines`)
      } catch (error) {
        wrong.push(`${file}: ${error}`)
      }
    }
    expect(wrong).toEqual([])
    expect(count).toBeGreaterThan(500)
  }, 60_000)
})

// --- Programs nobody thought of, against the page's rules -----------------------------------------------------------

describe('a generated program', () => {
  let seed = Number(process.env.WRITE_SEED ?? 15)
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const pick = <T>(...all: T[]): T => all[Math.floor(next() * all.length)]

  const LEAVES = [
    'a',
    'b',
    'c',
    'n',
    'u',
    '1',
    '0',
    '-1',
    "'1'",
    "''",
    "'a'",
    'true',
    'false',
    'null',
    'NaN',
    '{}',
    '[]',
    'box',
    "'object'",
    "'null'",
  ]
  /** An expression, in brackets where it isn't one thing. `t(…)` writes down that it was asked. */
  function expression(depth: number): string {
    if (depth <= 0 || next() < 0.15) return pick(...LEAVES)
    const e = () => expression(depth - 1)
    const inner = () => `(${e()})`
    const gap = () => pick(' ', ' ', '\n', ' /* == */ ', ' // else: }\n')
    switch (
      pick(
        '==',
        '==',
        'typeof',
        'typeof',
        'given',
        'given',
        'logic',
        'choice',
        'call',
        'call',
        'in'
      )
    ) {
      case '==':
        return `${inner()}${gap()}${pick(
          '==',
          '!=',
          '===',
          '!=='
        )}${gap()}${inner()}`
      case 'typeof':
        return pick(
          `typeof ${pick('a', 'n', 'nowhere', inner())}`,
          `typeof ${pick('a', 'n', 'nowhere', inner())} ${pick(
            '==',
            '!=='
          )} ${pick("'object'", "'null'", "'number'", "'undefined'")}`
        )
      case 'logic':
        return `${inner()} ${pick('&&', '||', '??')} ${inner()}`
      case 'choice':
        return `${inner()} ? ${e()} : ${e()}`
      case 'call':
        return `t(${e()})`
      case 'in':
        return `${pick("'constructor'", "'a'")} in ${pick('{}', '{ a: 1 }')}`
    }
    const about = pick(
      '',
      `${pick(...LEAVES.slice(0, 5))} `,
      `t(${e()}) `,
      `${inner()} `
    )
    const lines = Array.from({ length: Math.floor(next() * 4) }, () => {
      const values = Array.from({ length: 1 + Math.floor(next() * 2.5) }, () =>
        pick(pick(...LEAVES.slice(0, 15)), inner(), `t(${e()})`)
      )
      return `${values.join(pick(', ', ',\n'))}${gap()}:${gap()}${e()}`
    })
    return `given ${about}{${gap()}${[...lines, `else: ${e()}`].join(
      '\n'
    )}${gap()}}`
  }

  const nothing = (v: unknown) => v === null || v === undefined
  const unboxed = (v: unknown) => (v instanceof String ? `${v}` : v)
  const same = (a: unknown, b: unknown) => {
    const [x, y] = [unboxed(a), unboxed(b)]
    return nothing(x) || nothing(y)
      ? nothing(x) && nothing(y)
      : Object.is(x, y) || x === y
  }
  /** What the page says an expression is, worked out from its tree. */
  function work(
    node: Node,
    names: Record<string, unknown>,
    calls: unknown[]
  ): unknown {
    const go = (one: Node): any => work(one, names, calls)
    switch (node.type) {
      case 'Literal':
        return node.value
      case 'Identifier':
        return names[node.name]
      case 'ParenthesizedExpression':
        return go(node.expression)
      case 'ObjectExpression':
        return node.properties.length ? { a: 1 } : Object.create(null)
      case 'ArrayExpression':
        return []
      case 'CallExpression': {
        const value = go(node.arguments[0])
        calls.push(value)
        return value
      }
      case 'UnaryExpression': {
        const value = go(node.argument)
        return node.operator === '-'
          ? -value
          : value === null
          ? 'null'
          : typeof value
      }
      case 'LogicalExpression': {
        const left = go(node.left)
        const goesOn =
          node.operator === '&&'
            ? left
            : node.operator === '||'
            ? !left
            : nothing(left)
        return goesOn ? go(node.right) : left
      }
      case 'ConditionalExpression':
        return go(node.test) ? go(node.consequent) : go(node.alternate)
      case 'BinaryExpression': {
        const [left, right] = [go(node.left), go(node.right)]
        switch (node.operator) {
          case '==':
            return same(left, right)
          case '!=':
            return !same(left, right)
          case '===':
            return left === right
          case '!==':
            return left !== right
          case 'in':
            return left in right
        }
        break
      }
      case 'Given': {
        const about = node.about && go(node.about)
        for (const line of node.lines)
          for (const value of line.values) {
            const found = go(value)
            if (node.about ? same(about, found) : found) return go(line.answer)
          }
        return go(node.otherwise)
      }
    }
    throw new Error(`the page says nothing of ${node.type}`)
  }

  interface Example {
    text: string
    /** As `fits.ts` takes it. */
    made: unknown
    /** Something that fits it, mostly. */
    value: () => unknown
  }
  function example(depth: number): Example {
    const any = () =>
      pick<unknown>(1, 'x', true, null, undefined, [], {}, ['x'], { a: 1 }, NaN)
    const or = (value: () => unknown) => () => next() < 0.08 ? any() : value()
    if (depth <= 0 || next() < 0.3)
      return pick<Example>(
        { text: '3', made: 3, value: or(() => pick(0, 1.5, -1)) },
        { text: "'x'", made: 'x', value: or(() => pick('', 'y')) },
        { text: 'true', made: true, value: or(() => pick(true, false)) }
      )
    const [a, b] = [example(depth - 1), example(depth - 1)]
    return pick<Example>(
      {
        text: `[${a.text}]`,
        made: [a.made],
        value: or(() => pick([], [a.value()], [a.value(), a.value()])),
      },
      {
        text: `{ a: ${a.text}, b: ${b.text} }`,
        made: { a: a.made, b: b.made },
        value: or(() => ({ a: a.value(), b: b.value() })),
      },
      {
        text: `{ ['a b']: ${a.text} }`,
        made: Each({ 'a b': a.made }),
        value: or(() => pick<unknown>({}, { c: a.value(), d: a.value() })),
      },
      {
        text: `${a.text} | null`,
        made: Either(a.made, null),
        value: or(() => pick(null, undefined, a.value())),
      }
    )
  }

  const APT = "JSON.stringify(one).length % 2 > 0 || one === 3 || one === 'x'"
  const apt = new Function('one', `return ${APT}`) as (one: unknown) => boolean
  /** A parameter in TJS and in JavaScript, what it has to fit, and what a call gives it. */
  function parameter(name: () => string, isLast: boolean, number: number) {
    // A default that works something out: from outside, where the body may have the same name, or from a parameter,
    // which may be a later one.
    if (next() < 0.25) {
      const of = pick('far', 'near', 'far', `n${Math.floor(next() * 3)}`)
      const js = `${name()} = ${pick(
        of,
        `[${of}]`,
        `() => ${of}`,
        `class { static a = ${of} }.a`
      )}`
      return {
        tjs: js,
        js,
        fits: () => true,
        given: [next() < 0.6 ? undefined : number],
      }
    }
    const pattern = (deep = true): string =>
      pick(
        () => `{ a: ${name()}, ...${name()} }`,
        () => `{ a: ${name()} = 5, b: ${deep ? pattern(false) : name()} = {} }`,
        () => `[${name()}, ...${name()}]`
      )()
    const { text, made, value } = example(2)
    const to = next() < 0.5 ? name() : pattern()
    const gap = pick('', ' ', '\n', ' /* ,:) */ ', ' // }\n')
    if (isLast && next() < 0.3)
      return {
        tjs: `...${to}${gap}: [${text}]`,
        js: `...${to}`,
        fits: (all: unknown[]) => Fits([made], all),
        given: [value(), value()],
      }
    if (!text.includes('|') && next() < 0.3) {
      // The file is refused where a default doesn't keep its rule (calls.test.ts).
      const hasRule = next() < 0.7 && apt(new Function(`return ${text}`)())
      const wanted = hasRule ? Ruled(made, apt) : made
      return {
        tjs: `${to}${gap}= ${text}${hasRule ? pick(' apt?', '\napt?') : ''}`,
        js: `${to} = ${text}`,
        fits: ([one]: unknown[]) => one === undefined || Fits(wanted, one),
        given: [next() < 0.4 ? undefined : value()],
      }
    }
    const unsaid = next() < 0.2
    return {
      tjs: unsaid ? to + gap : `${to}${gap}: ${text}`,
      js: to,
      fits: ([one]: unknown[]) => unsaid || Fits(made, one),
      given: [value()],
    }
  }

  const FAR = `const far = 'outside', near = 'near'
const told = (one, deep = 2) => typeof one === 'function' ? [one.name, deep ? told(one(), deep - 1) : 'and so on'] : Array.isArray(one) ? one.map((each) => told(each, deep)) : one
const shown = (all) => told(all)`

  it('checks what the page says, and is JavaScript’s own function for the rest', async () => {
    const all = Array.from({ length: 1000 }, () => {
      const names: string[] = []
      // A parameter may be called what something outside is, which a default before it then no longer sees.
      const name = () => {
        const isFar = !names.includes('far') && next() < 0.2
        names.push(isFar ? 'far' : `n${names.length}`)
        return names.at(-1)!
      }
      const count = 1 + Math.floor(next() * 3)
      const params = Array.from({ length: count }, (_, n) =>
        parameter(name, n === count - 1, n)
      )
      const isArrow = next() < 0.5
      const has = pick(
        '',
        'let near; ',
        ...(names.includes('far')
          ? []
          : ["const far = 'its own'; ", 'function far() {} '])
      )
      const made = (kind: 'tjs' | 'js') => {
        const list = params.map((one) => one[kind]).join(', ')
        const gives = `shown([${names}])`
        return isArrow && !has
          ? `(${list}) => ${gives}`
          : isArrow
          ? `(${list}) => { ${has}return ${gives} }`
          : `function (${list}) { ${has}return ${gives} }`
      }
      return { params, tjs: made('tjs'), js: made('js') }
    })
    const ours = await import(
      put(
        `function apt?(one) { return ${APT} }\n${FAR}\n` +
          all.map(({ tjs }, n) => `export const f${n} = ${tjs}`).join('\n')
      )
    )
    let refused = 0
    const others: string[] = []
    const show = ({ value, error }: { value?: unknown; error?: Error }) =>
      error ? `${error}` : Bun.inspect(value)
    const outcome = (go: () => unknown) => {
      try {
        return { value: go() }
      } catch (error) {
        return { error: error as Error }
      }
    }
    all.forEach(({ params, tjs, js }, n) => {
      const wrong = params.some(({ fits, given }) => !fits(given))
      const given = params.flatMap((one) => one.given)
      const found = outcome(() => ours[`f${n}`](...given))
      const wanted = outcome(() =>
        new Function(`${FAR}\nreturn ${js}`)()(...given)
      )
      const told = `${tjs}\n${JSON.stringify(given)}`
      if (wrong) {
        refused++
        // Unless JavaScript throws before it comes to what is wrong: a default that reads a later parameter.
        const kinds = [TypeError, wanted.error?.constructor]
        expect([told, kinds.includes(found.error?.constructor)]).toEqual([
          told,
          true,
        ])
      } else if (
        !!found.error !== !!wanted.error ||
        !Bun.deepEquals(found.value, wanted.value)
      )
        others.push([told, show(found), show(wanted)].join('\n'))
    })
    expect(others).toEqual([])
    expect(refused).toBeGreaterThan(100)
    expect(refused).toBeLessThan(700)
  })

  const HELP = `export const say = (v) => v === undefined ? 'undefined' : v !== v ? 'NaN' : typeof v === 'object' && v ? (Array.isArray(v) ? 'list' : v instanceof String ? 'box' : 'record ' + Object.keys(v) + ('constructor' in v)) : typeof v + String(v)
export const run = (all) => Object.entries(all).map(([name, f]) => {
  const calls = []
  const value = f(1, 'a', [], null, undefined, new String('a'), (v) => (calls.push(v), v))
  return name + ' ' + say(value) + ' after ' + calls.map(say)
}).join('\\n')
`

  it('does what the page says, in Bun and in Node', async () => {
    const help = put(HELP)
    const { run, say } = await import(help)
    const texts = Array.from({ length: 3000 }, () => expression(4))
    const file = put(
      texts
        .map(
          (text, n) =>
            `export const f${n} = (a, b, c, n, u, box, t) => (${text})`
        )
        .join('\n')
    )
    const expected = texts.map((text, n) => {
      const calls: unknown[] = []
      const names = {
        a: 1,
        b: 'a',
        c: [],
        n: null,
        u: undefined,
        box: new String('a'),
        NaN,
      }
      const value = work(read(`(${text})`).body[0].expression, names, calls)
      return `f${n} ${say(value)} after ${calls.map(say)}`
    })
    const sorted = (text: string) => text.split('\n').filter(Boolean).sort()
    const found = {
      bun: sorted(run(await import(file))),
      node: sorted(
        inNode(
          `import * as all from ${JSON.stringify(
            file
          )}; import { run } from ${JSON.stringify(
            help
          )}; console.log(run(all))`
        )
      ),
    }
    for (const [where, lines] of Object.entries(found)) {
      const wanted = [...expected].sort()
      const at = lines.findIndex((line, n) => line !== wanted[n])
      if (at >= 0) {
        const n = Number(/\d+/.exec(wanted[at])![0])
        throw new Error(
          `${where}: ${lines[at]}\nthe page: ${wanted[at]}\n${texts[n]}`
        )
      }
      expect(lines.length).toBe(3000)
    }
  })
})
