/**
 * Whether what the world hands a program needs a type, however that is written, and whether it says what to write.
 */
import { describe, expect, it } from 'bun:test'
import { write } from './write'

const refusal = (source: string): string | undefined => {
  try {
    write(source)
  } catch (error: any) {
    return error.message
  }
}
/** What a message says to write. */
const advice = (message: string) =>
  /(?:used: |that is: )`(.*)`\.$/.exec(message)![1]

/** Each of the world's, with what it is called on and its name, if it has them. */
const CALLS: [of: string, name: string, given: string][] = [
  ['JSON', 'parse', '(a)'],
  ['localStorage', 'getItem', "('a')"],
  ['sessionStorage', 'getItem', "('a')"],
  ['', 'prompt', "('a')"],
]
const member = (of: string, name: string) => [
  `${of}.${name}`,
  `${of}?.${name}`,
  `(${of}).${name}`,
  `(${of}.${name})`,
  `${of}['${name}']`,
  `${of}[("${name}")]`,
  `${of}[\`${name}\`]`,
  `${of}\n  // why\n  .${name}`,
]
/** Every way to write one of them. */
const spelled = ([of, name, given]: (typeof CALLS)[number]) =>
  ['', 'window', 'globalThis', 'self', 'window.window'].flatMap((root) => {
    const names = of ? member(of, name) : [name]
    const first = of || name
    const rooted = root
      ? names.flatMap((one) =>
          member(root, first).map((its) => one.replace(first, () => its))
        )
      : names
    return rooted.flatMap((one) => [`${one}${given}`, `${one}?.${given}`])
  })

const CHECKED: ((it: string) => string)[] = [
  (it) => `const x: 'a' | null = ${it}`,
  (it) => `const x: 'a' | null = (${it})`,
  (it) => `const x: 'a' | null = await ${it}`,
  (it) => `const x: 'a' | null = ${it} ?? 'b'`,
  (it) => `const x: 'a' | null = b && ${it} || 'c'`,
  (it) => `const x: 'a' | null = b ? ${it} : 'c'`,
  (it) => `const x: 'a' | null = given b {\n 1: ${it}\n else: ''\n}`,
  (it) => `const x: 'a' | null = given b {\n 1: ''\n else: ${it}\n}`,
  (it) => `const x: 'a' | null = (b, ${it})`,
  (it) => `const x: ['a'] = [${it}]`,
  (it) => `const x: { a: 'a' } = { a: ${it} }`,
  (it) => `const x: 'a' = await b.then((c) => ${it})`,
  (it) => `const x: 'a' = await b.then(function (c) { return ${it} })`,
  (it) =>
    `const x: 'a' = await b.then(async (c) => { if (c) { return await ${it} } })`,
  (it) => `const x: 'a' = await b.then((c) => c).catch(() => ${it})`,
  (it) => `import { Check } from 'tjs-lang'\nconst x = Check('a', ${it}).b`,
  (it) => `import { Fits } from 'tjs-lang'\nif (Fits('a', ${it})) b()`,
  // Nobody uses it: whether it throws is all that is asked.
  (it) => `try { ${it} } catch { b() }`,
]
const UNCHECKED: ((it: string) => string)[] = [
  (it) => `const x = ${it}`,
  (it) => `let x = ${it}`,
  (it) => `x = ${it}`,
  (it) => `f(${it})`,
  (it) => `f(...${it})`,
  (it) => `f({ a: [${it}] })`,
  (it) => `const x: 3 = ${it}.b`,
  (it) => `const x: 3 = f(${it})`,
  (it) => `const x: 3 = ${it} ? 1 : 2`,
  (it) => `const x: 3 = (${it}, 1)`,
  // After a bracket, what it is about is on one line.
  (it) =>
    `const x: 3 = given ${it.replace(/\n.*\n */, '')} {\n 1: 2\n else: 3\n}`,
  (it) => `const x: 3 = given b {\n ${it}: 2\n else: 3\n}`,
  (it) => `const x: { a: 1 } = { [${it}]: 1 }`,
  (it) => `const x: 3 = b.then((c) => ${it}).then((d) => d)`,
  (it) => `const x: 3 = b.map((c) => ${it})`,
  (it) => `const x: 3 = b.then((c) => { ${it}.d })`,
  (it) => `const f = () => ${it}`,
  (it) => `function f() { return ${it} }`,
  (it) => `export const f = (a: 1): 1 => ${it}`,
  (it) => `import { Check } from 'tjs-lang'\nCheck(${it}, 'a')`,
  (it) => `throw ${it}`,
]

describe('what comes from outside needs an example', () => {
  const all = CALLS.flatMap(spelled)
  const fetched = [
    'a.json()',
    'a?.json()',
    'a.json?.()',
    "a['json']()",
    '(a.json)()',
    '(f(a), b).json()',
  ]
  const kept = [
    'localStorage.theme',
    "localStorage['the theme']",
    'sessionStorage[b]',
    'window.localStorage?.theme',
  ]
  it.each([...all, ...fetched, ...kept])('%s', (call) => {
    for (const use of UNCHECKED)
      expect([use(call), refusal(use(call))]).toEqual([
        use(call),
        expect.stringContaining('comes from outside, so it needs an example'),
      ])
    for (const use of CHECKED)
      expect([use(call), refusal(use(call))]).toEqual([use(call), undefined])
  })

  it('and it isn’t handed on, where nobody says what it gives', () => {
    for (const [of, name] of CALLS)
      for (const way of [
        (it: string) => `f(${it})`,
        (it: string) => `const a = ${it}`,
        (it: string) => `a.then(${it})`,
        (it: string) => `${it}.call(null, a)`,
        (it: string) => `(0, ${it})(a)`,
        (it: string) => `const a: 'a' = ${it}`,
        (it: string) => `const a = { b: ${it} }`,
      ]) {
        const it = way(of ? `${of}.${name}` : name)
        expect([it, refusal(it)]).toEqual([
          it,
          expect.stringContaining('so it isn’t handed on'.replace('’', "'")),
        ])
      }
    for (const it of [
      'const { parse } = JSON',
      'const { parse: a } = window.JSON',
      'const { prompt: a } = window',
      'const { JSON: { parse } } = window',
      'const { JSON: { parse } = {} } = globalThis',
      '({ self: { JSON: { parse: a.b } } } = window)',
      'const f = ({ JSON: { parse } } = window) => 1',
      'const { localStorage: { getItem: a } } = window',
      '({ parse: a.b } = JSON)',
      'const { getItem } = localStorage',
      'const { ...a } = JSON',
      'f({ prompt })',
    ])
      expect([it, refusal(it)]).toEqual([
        it,
        it === 'const { ...a } = JSON'
          ? undefined
          : expect.stringContaining("so it isn't handed on"),
      ])
    expect(refusal('const { localStorage: { theme } } = window')).toContain(
      'needs an example'
    )
    expect(refusal('const { theme } = localStorage')).toContain(
      'needs an example'
    )
    expect(
      refusal("const { theme }: { theme: 'dark' | null } = localStorage")
    ).toBe(undefined)
  })

  it('unless the name is the file’s own, or nothing is read', () => {
    for (const source of [
      "import { prompt } from './ask'\nconst a = prompt('b')",
      "import { prompt as ask } from './ask'\nconst a = ask('b')",
      "export { prompt } from './ask'",
      "export { prompt as ask } from './ask'",
      "export * as prompt from './ask'",
      'const ask = 1\nexport { ask as prompt }',
      'const a = prompt(1)\nfunction prompt(b) { }',
      'const f = (prompt) => prompt(1)',
      'const f = ({ a: [prompt = 1] }) => { if (a) { return prompt(1) } }',
      'for (const prompt of a) b(prompt(1))',
      'for (let prompt = a; ; ) b(prompt(1))',
      'try { } catch (prompt) { b(prompt) }',
      'a = function prompt() { return prompt() }',
      'a = class prompt { b() { return prompt() } }',
      '{ class prompt { }\n a = new prompt() }',
      "const JSON = { parse: (a) => a }\nconst b = JSON.parse('c')",
      'const window = f()\nconst a = window.localStorage.b',
      'export const prompt = (a: 1): 1 => a\nexport const b = prompt(1)',
      'const { localStorage: a, JSON: b, name } = window',
      'const { a: { prompt } } = window, { JSON: { parse } } = c',
      'const a = b.prompt(1), c = { prompt: 1, prompt() { } }.prompt',
      'class A { prompt() { } json() { return this.json() } }',
      'switch (a) { case 1: const prompt = b; c(prompt()) }',
      'localStorage.theme = 1\nlocalStorage["a"] ??= 2',
      'delete localStorage.theme',
      "if (typeof prompt == 'function' && typeof localStorage.getItem == 'a') b()",
      "localStorage.setItem('a', 'b')\nconst a = localStorage.length",
      'f(a.json(b))',
      'f(JSON.stringify(a))',
      'const a: null!! = JSON.parse(b)',
    ])
      expect([source, refusal(source)]).toEqual([source, undefined])
    // One that is declared somewhere else isn't this one.
    for (const source of [
      'const f = (prompt) => 1\nconst a = prompt(1)',
      'if (a) { const prompt = 1 }\nconst b = prompt(1)',
      'const a = prompt(1), b = { prompt: 1 }',
      'const a = import(prompt(1))',
      "export { prompt } from './ask'\nconst a = prompt(1)",
      'const { prompt: b } = a\nconst c = prompt(1)',
    ])
      expect([source, refusal(source)]).toEqual([
        source,
        expect.stringContaining('comes from outside'),
      ])
  })

  it('and what it says to write is right', () => {
    const long = `{ a: "${'x'.repeat(80)}" }`
    const said = (source: string) => advice(refusal(source)!)
    expect(
      [
        'f(JSON.parse(a))',
        'f(await a.json())',
        'x = (await (await fetch(a)).json()).b',
        'f(await fetch(a).then((b) => b.json()))',
        'f({ a: JSON.parse(a) })',
        "f(localStorage.getItem('b') ?? 'c')",
        'f(localStorage.theme)',
        "if (prompt('b') == 'c') d()",
        `f(JSON.parse(${long}))`,
        'f(JSON /* a */\n .parse(a))',
        'f(JSON.parse)',
        'f(localStorage.getItem)',
      ].map((source) => {
        expect([source, refusal(said(source))]).toEqual([source, undefined])
        return said(source)
      })
    ).toEqual([
      "const user: { name: 'Ada', age: 36.5 } = JSON.parse(a)",
      "const user: { name: 'Ada', age: 36.5 } = await a.json()",
      "const user: { name: 'Ada', age: 36.5 } = (await (await fetch(a)).json())",
      "const user: { name: 'Ada', age: 36.5 } = await fetch(a).then((b) => b.json())",
      "const user: { name: 'Ada', age: 36.5 } = JSON.parse(a)",
      "const theme: 'dark' | null = localStorage.getItem('b')",
      "const theme: 'dark' | null = localStorage.theme",
      "const name: 'Ada' | null = prompt('b')",
      "const user: { name: 'Ada', age: 36.5 } = JSON.parse(text)",
      "const user: { name: 'Ada', age: 36.5 } = JSON .parse(a)",
      "() => { const user: { name: 'Ada', age: 36.5 } = JSON.parse(text); return user }",
      "() => { const theme: 'dark' | null = localStorage.getItem('theme'); return theme }",
    ])
    // Each kind, in each place that isn't checked.
    for (const call of [
      ...CALLS.map(([of, name, given]) => (of ? `${of}.` : '') + name + given),
      ...fetched,
      ...kept,
    ])
      for (const use of UNCHECKED) {
        const text = said(use(call))
        expect([text, refusal(text)]).toEqual([text, undefined])
      }
  })
})
