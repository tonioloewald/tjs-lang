/**
 * Which functions are checked at run time, as a TABLE, and the documentation says the same.
 *
 * "Is this function checked?" had no single answer anyone could point at: the syntax reference
 * said "a function inside another is not checked" while a class method or an object member
 * written inside a function WAS (0.14.7 review, B3), and nothing said that a plain nested
 * function's object default is JavaScript's and not a dictionary (#5183).
 *
 * Each row is one way of writing a function that takes `(n: 0)` and one that takes
 * `(opts = { size: 0, label: 'none' })`. Measured, per row:
 *   - `checked`: a wrong argument comes back as an error value;
 *   - `merged`: a partial object is merged with the default (a dictionary default).
 * The two always agree, and the test says so. `TJS-SYNTAX.md` carries the two lists; this
 * test renders them from the table and requires the page to hold each line.
 *
 * The owner's principle (2026-12-13): never surprise people by NOT checking what they expect
 * to be checked. From 0.15 `tjs check` reads the examples of the functions in the second list,
 * and `?` marks one for run-time checks.
 */
import { describe, it, expect, afterAll } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { tjs } from './index'
import { createRuntime, isMonadicError } from './runtime'

interface Form {
  /** The line the documentation carries for it. */
  doc: string
  /** Source declaring it, with `PARAMS` where its parameter list goes. */
  source: string
  /** An expression that calls it with `ARG` (`DEFAULT` is a module's default export). */
  call: string
  /** The source is a module with exports: it is written out and imported, not evaluated. */
  module?: true
  checked: boolean
}

const FORMS: Form[] = [
  // --- checked when they are called
  {
    doc: 'a function declaration at the top level (`function f(n: 0) { … }`, exported or not)',
    source: 'function f(PARAMS) { return RESULT }',
    call: 'f(ARG)',
    checked: true,
  },
  {
    doc: 'an arrow or function expression bound to a top-level `const` or `let`',
    source: 'const f = (PARAMS) => RESULT',
    call: 'f(ARG)',
    checked: true,
  },
  {
    doc: 'an arrow or function expression bound to a top-level `const` or `let`',
    source: 'let f = function (PARAMS) { return RESULT }',
    call: 'f(ARG)',
    checked: true,
  },
  {
    doc: "a class's methods (static and private ones too) and its constructor, wherever the class is declared",
    source: 'class C {\n  m(PARAMS) { return RESULT }\n}',
    call: 'new C().m(ARG)',
    checked: true,
  },
  {
    doc: "a class's methods (static and private ones too) and its constructor, wherever the class is declared",
    source: 'class C {\n  static m(PARAMS) { return RESULT }\n}',
    call: 'C.m(ARG)',
    checked: true,
  },
  {
    doc: "a class's methods (static and private ones too) and its constructor, wherever the class is declared",
    source:
      'function make() {\n  class C {\n    m(PARAMS) { return RESULT }\n  }\n  return C()\n}',
    call: 'make().m(ARG)',
    checked: true,
  },
  {
    doc: 'a function written as the value of an object member under a plain or quoted key (`{ m: (n: 0) => … }`), wherever the object is',
    source: 'const o = { m: (PARAMS) => RESULT }',
    call: 'o.m(ARG)',
    checked: true,
  },
  {
    doc: 'a function written as the value of an object member under a plain or quoted key (`{ m: (n: 0) => … }`), wherever the object is',
    source:
      'function make() {\n  return { m: function (PARAMS) { return RESULT } }\n}',
    call: 'make().m(ARG)',
    checked: true,
  },
  {
    doc: 'a function declaration at the top level (`function f(n: 0) { … }`, exported or not)',
    source: 'async function f(PARAMS) { return RESULT }',
    call: 'f(ARG)',
    checked: true,
  },
  {
    doc: 'a function declaration at the top level (`function f(n: 0) { … }`, exported or not)',
    source: 'export default function (PARAMS) { return RESULT }',
    call: 'DEFAULT(ARG)',
    module: true,
    checked: true,
  },
  {
    doc: "a class's methods (static and private ones too) and its constructor, wherever the class is declared",
    source:
      'class C {\n  #m(PARAMS) { return RESULT }\n  go(x) { return this.#m(x) }\n}',
    call: 'new C().go(ARG)',
    checked: true,
  },
  {
    // `new` on a refused argument answers the error value the constructor returned
    doc: "a class's methods (static and private ones too) and its constructor, wherever the class is declared",
    source: 'class C {\n  constructor(PARAMS) { this.v = RESULT }\n}',
    call: '((made) => (made && made.v !== undefined ? made.v : made))(new C(ARG))',
    checked: true,
  },
  {
    doc: 'a function written as the value of an object member under a plain or quoted key (`{ m: (n: 0) => … }`), wherever the object is',
    source: 'const o = { "m": (PARAMS) => RESULT, n: 1 }',
    call: 'o.m(ARG)',
    checked: true,
  },
  // --- not checked at run time
  {
    doc: 'a function declared inside another function',
    source:
      'function outer(x) {\n  function inner(PARAMS) { return RESULT }\n  return inner(x)\n}',
    call: 'outer(ARG)',
    checked: false,
  },
  {
    doc: 'an arrow or function expression bound to a name inside another function',
    source:
      'function outer(x) {\n  const inner = (PARAMS) => RESULT\n  return inner(x)\n}',
    call: 'outer(ARG)',
    checked: false,
  },
  {
    doc: 'an arrow or function expression bound to a name inside another function',
    source:
      'function outer(x) {\n  const inner = function (PARAMS) { return RESULT }\n  return inner(x)\n}',
    call: 'outer(ARG)',
    checked: false,
  },
  {
    doc: 'a function returned from, or passed to, another (`return (n: 0) => …`, `xs.map((n: 0) => …)`)',
    source: 'function outer() {\n  return (PARAMS) => RESULT\n}',
    call: 'outer()(ARG)',
    checked: false,
  },
  {
    doc: 'a function returned from, or passed to, another (`return (n: 0) => …`, `xs.map((n: 0) => …)`)',
    source: 'function outer(x) {\n  return [x].map((PARAMS) => RESULT)[0]\n}',
    call: 'outer(ARG)',
    checked: false,
  },
  {
    doc: 'a function bound to a name inside a block at the top level (`if (x) { const f = … }`)',
    source:
      'let f = null\nif (typeof globalThis === "object") {\n  const inner = (PARAMS) => RESULT\n  f = inner\n}',
    call: 'f(ARG)',
    checked: false,
  },
  {
    doc: 'a function that is the value of a class field (`class C { f = (n: 0) => … }`)',
    source: 'class C {\n  f = (PARAMS) => RESULT\n}',
    call: 'new C().f(ARG)',
    checked: false,
  },
  {
    doc: 'a function that is the value of a class field (`class C { f = (n: 0) => … }`)',
    source: 'class C {\n  static f = function (PARAMS) { return RESULT }\n}',
    call: 'C.f(ARG)',
    checked: false,
  },
  {
    doc: 'a setter (`set v(n: 0) { … }`): what a setter returns is discarded, so a refusal would be lost',
    source: 'class C {\n  set v(PARAMS) { this.kept = RESULT }\n}',
    call: '((c) => { c.v = ARG; return c.kept })(new C())',
    checked: false,
  },
  {
    doc: 'a function under a computed key (`{ [name]: (n: 0) => … }`)',
    source: 'const o = { ["m"]: (PARAMS) => RESULT }',
    call: 'o.m(ARG)',
    checked: false,
  },
  {
    doc: 'a function assigned after its name or its object was declared (`f = (n: 0) => …`, `o.m = (n: 0) => …`)',
    source: 'let f = null\nf = (PARAMS) => RESULT',
    call: 'f(ARG)',
    checked: false,
  },
  {
    doc: 'a function assigned after its name or its object was declared (`f = (n: 0) => …`, `o.m = (n: 0) => …`)',
    source: 'const o = {}\no.m = (PARAMS) => RESULT',
    call: 'o.m(ARG)',
    checked: false,
  },
  {
    doc: "an arrow that is a module's default export (`export default (n: 0) => …`)",
    source: 'export default (PARAMS) => RESULT',
    call: 'DEFAULT(ARG)',
    module: true,
    checked: false,
  },
  {
    doc: "a function written as any other value: an element of an array, a parameter's default, the result of a call",
    source: 'const fs = [(PARAMS) => RESULT]',
    call: 'fs[0](ARG)',
    checked: false,
  },
  {
    doc: "a function written as any other value: an element of an array, a parameter's default, the result of a call",
    source: 'const f = (g = (PARAMS) => RESULT) => g',
    call: 'f()(ARG)',
    checked: false,
  },
  {
    doc: "a function written as any other value: an element of an array, a parameter's default, the result of a call",
    source: 'const f = (() => (PARAMS) => RESULT)()',
    call: 'f(ARG)',
    checked: false,
  },
]

const scratch = mkdtempSync(join(tmpdir(), 'tjs-forms-'))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

/** Compile a form with one parameter list and evaluate one call of it. */
async function run(
  form: Form,
  params: string,
  result: string,
  arg: string
): Promise<unknown> {
  const g = globalThis as any
  const saved = g.__tjs
  g.__tjs = createRuntime()
  try {
    const source =
      form.source.replace('PARAMS', params).replace('RESULT', result) + '\n'
    const code = tjs(source).code
    const call = form.call.replace('ARG', arg)
    if (form.module) {
      // its own directory each time: Bun lists a directory once, and a file written into it
      // afterwards is not found
      const file = join(mkdtempSync(join(scratch, 'm-')), 'form.mjs')
      writeFileSync(file, code)
      const mod = await import(file)
      return await new Function('DEFAULT', `return ${call}`)(mod.default)
    }
    return await new Function(`${code}\nreturn ${call}`)()
  } finally {
    g.__tjs = saved
  }
}

describe('which functions are checked at run time', () => {
  for (const form of FORMS)
    it(`${form.checked ? 'checked' : 'not checked'}: ${form.source
      .replace(/\s+/g, ' ')
      .slice(0, 70)}`, async () => {
      // a wrong argument
      const wrong = await run(form, 'n: 0', 'n', "'x'")
      expect(isMonadicError(wrong)).toBe(form.checked)
      if (!form.checked) expect(wrong).toBe('x')
      // a right one arrives either way
      expect(await run(form, 'n: 0', 'n', '7')).toBe(7)
      // an object default: a dictionary exactly where the function is checked
      const partial = await run(
        form,
        "opts = { size: 0, label: 'none' }",
        'opts',
        '{ size: 2 }'
      )
      expect(partial).toEqual(
        form.checked ? { size: 2, label: 'none' } : { size: 2 }
      )
    })

  it('the table holds both kinds (apparatus)', () => {
    expect(FORMS.filter((f) => f.checked).length).toBeGreaterThan(10)
    expect(FORMS.filter((f) => !f.checked).length).toBeGreaterThan(12)
  })
})

describe('TJS-SYNTAX.md says what the table says', () => {
  const page = readFileSync(
    join(import.meta.dir, '..', '..', 'TJS-SYNTAX.md'),
    'utf8'
  )
  const start = page.indexOf('### Which functions are checked')
  const section = page.slice(start, page.indexOf('\n### ', start + 5))
  const list = (checked: boolean) =>
    [...new Set(FORMS.filter((f) => f.checked === checked).map((f) => f.doc))]
      .map((line) => `- ${line}`)
      .join('\n')

  it('the section exists', () => {
    expect(start).toBeGreaterThan(0)
  })

  it("it lists every checked form, in the table's words", () => {
    expect(section).toContain(list(true))
  })

  it('and every form that is not', () => {
    expect(section).toContain(list(false))
  })

  it('and no longer says that `tjs check` lists the functions it checks', () => {
    // methods and members are checked and never listed; untyped functions are listed
    expect(section).not.toContain('missing from the list')
  })
})

describe('whose return example is run as a signature test', () => {
  // Each returns a + b for the examples 2 and 3, with the WRONG return example 0: a form whose
  // example is run fails to compile; one whose example is only recorded compiles.
  const WRONG: Array<[form: string, source: string, outcome: string]> = [
    [
      'a top-level function declaration',
      'function add(a: 2, b: 3): 0 { return a + b }',
      'run',
    ],
    [
      'a method of a class whose constructor has examples',
      'class C {\n  constructor(k: 1) { this.k = k }\n  add(a: 2, b: 3): 0 { return a + b }\n}',
      'run',
    ],
    ['a top-level arrow', 'const add = (a: 2, b: 3): 0 => a + b', 'recorded'],
    [
      'a method of a class with no constructor',
      'class C {\n  add(a: 2, b: 3): 0 { return a + b }\n}',
      'recorded',
    ],
    [
      'a static method',
      'class C {\n  static add(a: 2, b: 3): 0 { return a + b }\n}',
      'recorded',
    ],
    [
      'a function declared inside another',
      'function outer() {\n  function add(a: 2, b: 3): 0 { return a + b }\n  return add\n}',
      'inconclusive',
    ],
  ]
  for (const [form, source, outcome] of WRONG)
    it(`${form}: ${outcome}`, () => {
      let got: string
      try {
        const results: any[] = (tjs(source + '\n') as any).testResults ?? []
        const signature = results.filter((r) => r.isSignatureTest)
        got = signature.some((r) => r.inconclusive)
          ? 'inconclusive'
          : signature.length
          ? 'ran and passed'
          : 'recorded'
      } catch (e: any) {
        got = /signature example is inconsistent/.test(e.message)
          ? 'run'
          : `threw: ${e.message}`
      }
      expect(got).toBe(outcome)
    })
})
