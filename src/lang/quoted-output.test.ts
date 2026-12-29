/**
 * What the emitter writes between quotes may hold anything (#4597).
 *
 * A check in the output carries the file's path, the parameter's, and what was expected, as string
 * literals. They were pasted between quotes, so a folder called `it's`, a Windows path, or a parameter
 * typed `"it's" | 'no'` gave a module that did not parse, and `tjs()` refused the file as its own error.
 */
import { describe, expect, it } from 'bun:test'
import { tjs } from './index'

const run = (source: string, value: string, filename?: string) =>
  new Function(
    `${tjs(source, { runTests: false, filename }).code}\nreturn (${value})`
  )()

const FILES = [
  "it's.tjs",
  "/home/o'neil/a.tjs",
  'C:\\users\\new\\x.tjs',
  'a "quoted" name.tjs',
  'a`b${c}.tjs',
  'a\nb.tjs',
  'a\\',
  "a\\'b.tjs",
  'a\u2028b.tjs',
  'plain.tjs',
]

describe("a file's name reaches the error as it is", () => {
  const source = `Type T { example: { x: 0 } }
function f(a: 0, o: { p: [0] }, t: T) { return a }
function g(a: 0):? 0 { return 'x' }
function h(opts = { k: 0 }) { return opts }
function i({ k: 0 }) { return k }
class C { m(a: 0) { return a } }`
  for (const file of FILES)
    it(JSON.stringify(file), () => {
      const paths = run(
        source,
        `[f('x'), f(1, { p: ['x'] }), f(1, { p: [1] }, 1), g(1), h({ k: 'x' }), i({ k: 'x' }), C().m('x')].map((e) => e.path)`,
        file
      )
      for (const path of paths) expect(path.startsWith(`${file}:`)).toBe(true)
      expect(paths).toHaveLength(7)
    })
})

describe('so does what was expected, and the name of a member', () => {
  const TEXTS = [
    "it's",
    'a\\b',
    'a\nb',
    'say "no"',
    '`',
    '${x}',
    "\\'",
    '</script>',
  ]
  for (const text of TEXTS)
    it(JSON.stringify(text), () => {
      const lit = JSON.stringify(text)
      const label = `${lit} | "no"`
      const union = `${lit} | 'no'`
      expect(run(`function f(a: ${union}) { return a }`, `f(1).expected`)).toBe(
        label
      )
      expect(run(`function f(a: ${union}) { return a }`, `f(${lit})`)).toBe(
        text
      )
      expect(
        run(`function f(a: [${union}]) { return a }`, `f([1]).expected`)
      ).toBe(label)
      expect(
        run(
          `function f(o: { a: ${union} }) { return o }`,
          `f({ a: 1 }).expected`
        )
      ).toBe(label)
      expect(
        run(`function f(a: 0):? ${union} { return 1 }`, `f(1).expected`)
      ).toBe(label)
      expect(
        run(
          `function f(o: { ${lit}: 0 }) { return o }`,
          `f({ ${lit}: 'x' }).path`
        )
      ).toBe(`<source>:1:f.o.${text}`)
      expect(
        run(
          `function f(o = { ${lit}: 0 }) { return o }`,
          `f({ ${lit}: 'x' }).path`
        )
      ).toBe(`<source>:1:f.o.${text}`)
    })
})

describe('in a list, with the index of the element that failed', () => {
  it('whatever the names around it hold', () => {
    const list = `function f(o: { "it's": [{ 'a\\\\b': 0 }] }) { return o }`
    expect(
      run(
        `${list}\nfunction g(xs: ["it's" | 'no']) { return xs }`,
        `[g(['no', 'x']), g([1])].map((e) => [e.path, e.expected])`,
        "o'neil.tjs"
      )
    ).toEqual([
      ["o'neil.tjs:2:g.xs[1]", `"it's" | "no"`],
      ["o'neil.tjs:2:g.xs[0]", `"it's" | "no"`],
    ])
  })
})
