/**
 * Whether what the compiler writes is JavaScript, whatever a file calls its things.
 *
 * A function that checks needs names and texts that are made from what it is called, and that can be anything: `404`,
 * `''`, a line break. So each place in the compiler that makes one is listed here, with who chooses what it is made from.
 */
import { expect, it } from 'bun:test'
import { parse, tokTypes } from 'acorn'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as RUN from './run'
import { reread, write } from './write'

/** What the file can choose: nothing, a name of JavaScript's, or any text. */
const MADE: Record<string, 'nothing' | 'a name' | 'any text'> = {
  'fresh("its")': 'nothing',
  'fresh("given")': 'nothing',
  'fresh(name.slice(0, -1))': 'a name',
  'fresh(called ?? "given")': 'a name',
  'fresh(name)': 'any text',
  'quoted(`what ${name} gives`)': 'any text',
  'quoted(called ?? `what ${name} is given`)': 'any text',
}

it('has each place that makes a name or a text in the list', () => {
  const source = readFileSync(join(import.meta.dir, 'write.ts'), 'utf8')
  const js = new Bun.Transpiler({ loader: 'ts' }).transformSync(source)
  const found = new Set<string>()
  const visit = (node: any): void => {
    if (!node || typeof node !== 'object') return
    const name = node.callee?.name ?? node.callee?.property?.name
    if (node.type === 'CallExpression' && /^(fresh|quoted)$/.test(name))
      found.add(
        `${name}(${js.slice(node.arguments[0].start, node.arguments[0].end)})`
      )
    Object.values(node).flat().forEach(visit)
  }
  visit(parse(js, { ecmaVersion: 'latest', sourceType: 'module' }))
  expect([...found].sort()).toEqual(Object.keys(MADE).sort())
})

/** What something in a record can be called, as it is written there. */
const KEYS = [
  '404',
  '1.5',
  '0x1F',
  '1n',
  '[404]',
  '[key]',
  "['a b']",
  "'404'",
  "'2fa'",
  "''",
  "'-'",
  "'·x'",
  "'\\u0301x'",
  "'\\u200dx'",
  "'a\\rb'",
  "'a\\nb'",
  "'a\\r\\nb'",
  "'\\u2028'",
  "'\\0'",
  '"\'"',
  "'\\\\'",
  "'\\\\u'",
  "'*/'",
  "'${a}`'",
  "'👍'",
  "'\\ud83d'",
  'class',
  "'class'",
  'await',
  'its',
  'Check',
  '$',
  'it$',
  'größe',
  "'__proto__'",
  'constructor',
]
const FORMS = [
  "(path: '/a') => path",
  '({ b }: { b: 3 }) => b',
  '(all: { b: 3 }, size = 1) => all',
  '(n: 3): 3 whole? => n',
  '([n]: [3], b = n): [3 whole?] => [b]',
  'function (n: 3) { return n }',
  '(...all: [3]) => all',
]

it.each(KEYS)('is JavaScript where a function is called %s', async (key) => {
  const at = /^\[/.test(key)
    ? key
    : /^[\p{ID_Start}$]/u.test(key)
    ? `.${key}`
    : `[${key}]`
  const isOfClass = !/constructor|__proto__/.test(key)
  const source = [
    'function whole?(n: 3) { return n % 1 == 0 }',
    "const key = 'a', all = [], keep = (its) => { all.push(...Object.values(its)) }",
    ...FORMS.map((form) => `keep({ ${key}: ${form} })`),
    ...FORMS.map(
      (form) =>
        `{ const to = Object.create(null); to${at} = ${form}; keep(to) }`
    ),
    ...FORMS.map((form) => `keep((() => ({ ${key}: ${form} }))())`),
    `keep({ ${key}(n: 3): 3 whole? { return n } })`,
    ...(isOfClass
      ? FORMS.flatMap((form) => [
          `keep(new (class { ${key} = ${form} })())`,
          `keep(class { static ${key} = ${form} })`,
        ])
      : []),
  ]
  const js = write(source.join('\n'), { run: 'run' })
  expect(js.split('\n').length).toBe(source.join('\n').split('\n').length)
  const names = /^import \{(.*?)\} from "run";/.exec(js)!
  const all = new Function(
    'run',
    `'use strict'; const {${names[1].replaceAll(
      ' as ',
      ': '
    )}} = run;${js.slice(names[0].length)}\nreturn all`
  )(RUN) as ((one: unknown) => unknown)[]
  // `{ '__proto__': f }` has no such member, and is there for the others.
  expect(all.length).toBeGreaterThan(key === "'__proto__'" ? 7 : 20)
  for (const one of all) expect(() => one(Symbol('wrong'))).toThrow(TypeError)
})

it('says that it is the compiler’s mistake, where it isn’t', () => {
  expect(() => reread('const a = 1\nvar 404$ = 2')).toThrow(
    expect.objectContaining({
      line: 2,
      message: expect.stringMatching(
        /^The compiler wrote something for this line that isn't JavaScript: `.*var 404\$ = 2`.*Please report it/
      ),
    })
  )
})

it('takes a `given` of thousands of lines, which is deeper than it can read itself', () => {
  const lines = Array.from({ length: 20_000 }, (_, n) => `${n}: '${n}'`)
  const js = write(
    `export const f = (a) => given a {\n${lines.join('\n')}\nelse: ''\n}`
  )
  expect(() =>
    parse(js, { ecmaVersion: 'latest', sourceType: 'module' })
  ).toThrow('Not enough stack space')
  expect(js).toContain("(a, 19999) ? '19999'")
})

it('makes no name that the file has, however it is spelled there', () => {
  const source = (name: string) =>
    `export const f = (n: 3) => { const ${name} = () => {}; return n }`
  for (const name of [
    'Check$',
    'Check\\u0024',
    '\\u{43}heck$',
    'Chec\\u006b\\u{24}',
  ])
    expect(write(source(name))).toContain('{ Check as Check$2 }')
})

it('makes no name that an older engine doesn’t take', () => {
  // U+30FB and U+FF65 are in no name on Node 18.
  const made = write(
    "export const all = { 'ジョン・ス･ミス': (n: 3) => n, größe: (n: 3) => n }"
  ).split('export const')[0]
  expect(made).toContain('var allジョンスミス$ =')
  expect(made).toContain('var allgröße$ =')
})

// --- Where what is written touches a word -------------------------------------------------------------------------

/** Each word that something to work out can follow, and a place for it. `new` and `extends` take no `==`. */
const AFTER: Record<string, (value: string) => string> = {
  return: (value) => `function f() { return${value} }`,
  throw: (value) => `throw${value}`,
  else: (value) => `if (a) { } else${value}`,
  do: (value) => `do${value}\nwhile (a)`,
  case: (value) => `switch (a) { case${value}: }`,
  default: (value) => `export default${value}`,
  of: (value) => `for (const c of${value}) { }`,
  in: (value) => `for (const c in${value}) { }`,
  yield: (value) => `function* f() { yield${value} }`,
  typeof: (value) => `c = typeof${value}`,
  void: (value) => `c = void${value}`,
  delete: (value) => `c = delete${value}`,
  await: (value) => `c = await${value}`,
  instanceof: (value) => `c = d instanceof${value}`,
  new: (value) => `c = new${value}`,
  extends: (value) => `class C extends${value} { }`,
}
/** What can come after one of them with no space between, where something else is written for it. */
const VALUES = [
  '(a) == b',
  '(a) != b',
  '(a == b)',
  '[a] == b',
  "'a' == b",
  '"a" == b',
  '`a${b}` == b',
  '/a/ == b',
  '{} == b',
  '(typeof a)',
  '(typeof a.b)',
  '({})',
  '[a == b]',
  '(given a { b: c, else: d })',
  '(given a { b: c, else: d }) == b',
  '`${a == b}`',
]

/** What JavaScript reads, without where it stands. */
const treeOf = (js: string) =>
  JSON.stringify(
    parse(js, { ecmaVersion: 'latest', sourceType: 'module' }),
    (key, value) =>
      key === 'start' || key === 'end'
        ? undefined
        : typeof value === 'bigint'
        ? String(value)
        : value
  )

it('has each word that something to work out can follow', () => {
  const words = Object.values(tokTypes as Record<string, any>).flatMap((type) =>
    type.keyword && type.beforeExpr ? [type.keyword] : []
  )
  // These three are names, as far as JavaScript's own list goes.
  expect(Object.keys(AFTER).sort()).toEqual(
    [...words, 'await', 'of', 'yield'].sort()
  )
})

it.each(Object.keys(AFTER))('keeps what it writes apart from `%s`', (word) => {
  let tried = 0
  for (const value of VALUES) {
    const spaced = AFTER[word](` ${value}`)
    let js: string
    try {
      js = write(spaced)
    } catch {
      // `new {}`, or a class that extends `a == b`.
      continue
    }
    tried++
    expect(treeOf(write(AFTER[word](value)))).toBe(treeOf(js))
  }
  expect(tried).toBeGreaterThan(3)
})

it('keeps what it writes apart from a word that comes after it', () => {
  for (const same of ['a = `b${c}d${e}`', 'a = b`c${d}`', 'a = /b/g\nc = 1.5'])
    expect(write(same)).toBe(same)
  const whole = 'function whole?(n: 3) { return n % 1 == 0 }\n'
  for (const word of ['in', 'instanceof'])
    for (const value of ['whole?', '{}', '(a == b)', '(typeof a)', '[a == b]'])
      expect(treeOf(write(`${whole}c = ${value}${word}(d)`))).toBe(
        treeOf(write(`${whole}c = ${value} ${word} (d)`))
      )
  const ruled = (gap: string) =>
    `${whole}export function f(n: 3): 3 whole? { return${gap}(n * 2) }`
  expect(treeOf(write(ruled('')))).toBe(treeOf(write(ruled(' '))))
})
