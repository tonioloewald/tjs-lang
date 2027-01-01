/**
 * Whether what the compiler writes is JavaScript, whatever a file calls its things.
 *
 * A function that checks needs names and texts that are made from what it is called, and that can be anything: `404`,
 * `''`, a line break. So each place in the compiler that makes one is listed here, with who chooses what it is made from.
 */
import { expect, it } from 'bun:test'
import { parse } from 'acorn'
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
  // The one that is known: a name that is written with its number.
  const source = 'const it\\u0024 = 5\nexport const all = [(a: 3) => a]'
  expect(() => write(source)).toThrow(/^The compiler wrote something/)
})
