/**
 * A class may stand wherever JavaScript lets it, and checks its parameters there.
 *
 * TJS makes a declared class callable by rebinding its name, `let K = class K { … }; K = new Proxy(…)`.
 * That was done to every `class Name {` in the text, so one used as a value, `const X = class Y { … }` or
 * a mixin's `return class extends Base { … }`, gave `const X = let Y = …`; `export default class` gave
 * `export default let`; and a class inside a class's method was written out twice (#5552, #4642). None of
 * them compiled.
 */
import { afterAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { tjs } from './index'

const run = (source: string, value: string) =>
  new Function(`${tjs(source, { runTests: false }).code}\nreturn (${value})`)()

const METHOD = `m(n: 0) { return n + 1 }`

describe('a class used as a value', () => {
  for (const [place, source, made] of [
    ['named', `const X = class Y { ${METHOD} }`, 'new X()'],
    ['anonymous', `const X = class { ${METHOD} }`, 'new X()'],
    [
      'returned, a mixin',
      `class Base { b() { return 'b' } }\nfunction mix(Of: any) { return class Mixed extends Of { ${METHOD} } }`,
      'new (mix(Base))()',
    ],
    [
      'returned, anonymous',
      `class Base { b() { return 'b' } }\nfunction mix(Of: any) { return class extends Of { ${METHOD} } }`,
      'new (mix(Base))()',
    ],
    [
      'in a call',
      `const made = []\nmade.push(class Y { ${METHOD} })`,
      'new (made[0])()',
    ],
    ['a member', `const o = { K: class Y { ${METHOD} } }`, 'new (o.K)()'],
    [
      'a static field',
      `class A { static In = class In { ${METHOD} } }`,
      'new (A.In)()',
    ],
    ['on the next line', `const X =\n  class Y { ${METHOD} }`, 'new X()'],
    ['after an arrow', `const f = () => class Y { ${METHOD} }`, 'new (f())()'],
  ])
    it(place, () => {
      expect(run(source, `[${made}.m(1), ${made}.m('x').expected]`)).toEqual([
        2,
        'integer',
      ])
    })
})

describe('a class declared inside another', () => {
  it('in a method, callable there, and what follows is still a class', () => {
    expect(
      run(
        `class A {
  make(k: 1) {
    class B {
      constructor(n: 0) { this.n = n }
      twice() { return this.n * 2 }
    }
    return B(k).twice()
  }
}
class D { ${METHOD} }`,
        "[A().make(4), A().make('x').expected, D().m(1), D().m('x').expected]"
      )
    ).toEqual([8, 'integer', 2, 'integer'])
  })
  it('three deep, two in one body', () => {
    expect(
      run(
        `class A { a() {
  class B { b() { class C { c(n: 0) { return n } }
    return C().c(5) } }
  class E { e() { return 'e' } }
  return [B().b(), E().e()] } }`,
        'A().a()'
      )
    ).toEqual([5, 'e'])
  })
})

describe('a declaration is one, whatever ends the line before it', () => {
  // each is a statement with no semicolon; the class after it must still be callable
  for (const before of [
    'const a = 1',
    'const a = b',
    "const a = 'x'",
    'const a = `x`',
    'const a = [1]',
    'const a = f()',
    'const a = { b }',
    'const a = /x/',
    'const a = /x/g',
    'n++',
    'n--',
    'if (b) { f() }',
    '// a comment',
    '/* a comment */',
    ';',
    '',
  ])
    it(before || '(nothing)', () => {
      expect(
        run(
          `let n = 0\nconst b = 1\nfunction f() { return 1 }\n${before}\nclass K { ${METHOD} }`,
          'K().m(1)'
        )
      ).toBe(2)
    })
})

describe('export default class, in a real node', () => {
  const dir = mkdtempSync(join(tmpdir(), 'class-positions-'))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  for (const [kind, head, name] of [
    ['named', 'export default class K', 'K'],
    ['anonymous', 'export default class', 'default'],
    ['with a parent', 'class P {}\nexport default class K extends P', 'K'],
    [
      'anonymous, with a parent',
      'class P {}\nexport default class extends P',
      'default',
    ],
    ['over lines', 'export default\nclass K', 'K'],
  ])
    it(kind, async () => {
      const file = kind.replace(/\W/g, '-')
      const { code } = tjs(
        `${head} {\n  ${METHOD}\n}\nexport const after = 1`,
        {
          runTests: false,
        }
      )
      writeFileSync(join(dir, `${file}.mjs`), code)
      writeFileSync(
        join(dir, `${file}-use.mjs`),
        `import K, { after } from './${file}.mjs'
console.log(JSON.stringify([K().m(1), new K().m(1), K().m('x').expected, K.name, after]))`
      )
      const p = Bun.spawn(['node', join(dir, `${file}-use.mjs`)], {
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const out = await new Response(p.stdout).text()
      expect(await new Response(p.stderr).text()).toBe('')
      expect(JSON.parse(out)).toEqual([2, 2, 'integer', name, 1])
    })
})

it('and an error names the line the user wrote', () => {
  const source = `const X = class Y {
  a() { return 1 }
  ${METHOD}
}
class A {
  make() {
    class B {
      ${METHOD}
    }
    return B()
  }
}`
  expect(run(source, "[new X().m('x').path, A().make().m('x').path]")).toEqual([
    '<source>:3:Y.m.n',
    '<source>:8:B.m.n',
  ])
})
