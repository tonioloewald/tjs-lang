/**
 * A function created inside another is checked STATICALLY, and at run time only where its
 * author marks it (#5183).
 *
 * The owner's rule (2026-12-13): "nested functions should be checked statically but not
 * dynamically", "unless they are explicitly marked for checking". The emitter validates a
 * top-level function when it is called. One created in a function's body, or in a block, gets
 * no check there (it would be paid on every call of its parent), and until 0.15 nothing read
 * its examples at all: `inner({ size: 'x' })` passed `tjs check` and ran.
 *
 * Now:
 *   - unmarked, `lint()` reads its examples (`call-argument-mismatch`,
 *     `call-argument-missing`) wherever the source alone decides the question, and nothing
 *     is added to it at run time;
 *   - marked, `(? a: 0) => …`, it gets a top-level function's run-time checks and dictionary
 *     defaults, and the static rule leaves its calls to them.
 *
 * The oracle for both halves is the RUN-TIME check on a top-level function: the same
 * parameter and the same argument, through `tjs()` and the real runtime. The static rule
 * must report exactly the calls that check refuses, and a marked nested function must do
 * exactly what the top-level one does. One class differs on purpose and has its own rows: a
 * partial object literal passed to a `=` object default, which a top-level (or marked)
 * function MERGES and an unmarked nested one does not.
 */
import { describe, it, expect } from 'bun:test'
import { lint, type LintDiagnostic } from './linter'
import { tjs } from './index'
import { createRuntime, isMonadicError } from './runtime'

const CALL_RULES = ['call-argument-mismatch', 'call-argument-missing']
const calls = (source: string, options = {}): LintDiagnostic[] =>
  lint(source, options).diagnostics.filter((d) =>
    CALL_RULES.includes(String(d.rule))
  )
const rules = (source: string, options = {}) =>
  calls(source, options).map((d) => d.rule)

/** Run emitted code under a fresh runtime and return one of its bindings. */
function binding(source: string, name: string): any {
  const g = globalThis as any
  const saved = g.__tjs
  g.__tjs = createRuntime()
  try {
    return new Function(`${tjs(source).code}\nreturn ${name}`)()
  } finally {
    g.__tjs = saved
  }
}

/** A parameter as written: `p: example` (required) or `p = example` (a default). */
const param = (form: ':' | '=', example: string) =>
  form === ':' ? `p: ${example}` : `p = ${example}`

const EXAMPLES = [
  '0',
  '0.5',
  '+0',
  "''",
  'true',
  '[0]',
  "[0, '']",
  '[[0]]',
  '[]',
  '{}',
  '{ a: 0 }',
  "{ a: 0, b: { c: '' } }",
  '{ xs: [0] }',
  '{ a: 0 | null }',
  "{ a: '' | undefined }",
  // only an annotation can say these
  '0 | null',
  "'' | undefined",
  "'a' | 'b'",
  "0 | ''",
  '(x: 0) => 0',
  'string',
  'number',
  'any',
]
const ANNOTATION_ONLY = /\||string|number|any|=>/

const ARGUMENTS = [
  '1',
  '-1',
  '1.5',
  '2.0',
  "'s'",
  "'a'",
  '`t`',
  'true',
  '!0',
  '1n',
  'null',
  'undefined',
  '() => 0',
  '[]',
  '[1]',
  '[1.5]',
  "['x']",
  "[1, 'x']",
  '[[1]]',
  "[['x']]",
  '[null]',
  '[undefined]',
  '{}',
  '{ a: 1 }',
  "{ a: 'x' }",
  '{ a: null }',
  '{ a: undefined }',
  '{ a: 1, b: { c: 2 } }',
  "{ a: 1, b: { c: 'k' } }",
  '{ xs: [1] }',
  "{ xs: ['n'] }",
  '{ xs: 1 }',
]

describe('the static check reports what the run-time check refuses', () => {
  it('over every parameter × argument, against a top-level function', () => {
    let rows = 0
    let reportedRows = 0
    let unmergedRows = 0
    const disagreements: string[] = []
    for (const form of [':', '='] as const)
      for (const example of EXAMPLES) {
        if (form === '=' && ANNOTATION_ONLY.test(example)) continue
        const f = binding(
          `function f(${param(form, example)}) { return 'ok' }\n`,
          'f'
        )
        for (const argument of ARGUMENTS) {
          const found = calls(
            `export function outer() {\n  const inner = (${param(
              form,
              example
            )}) => 'ok'\n  return inner(${argument})\n}\n`
          )
          const refused = isMonadicError(
            f(new Function(`return (${argument})`)())
          )
          rows++
          if (found.length) reportedRows++
          // The one intended difference: a top-level function merges a partial literal into
          // its `=` object default, and a nested one does not. Checked on its own below.
          const unmerged =
            found.length > 0 &&
            found.every(
              (d) =>
                d.rule === 'call-argument-missing' &&
                d.message.includes('is not merged')
            )
          if (unmerged) {
            unmergedRows++
            if (refused || form !== '=')
              disagreements.push(`${form} ${example} <- ${argument}: unmerged?`)
            continue
          }
          if (found.length > 0 !== refused)
            disagreements.push(
              `p${form} ${example} <- ${argument}: static ${
                found.length ? 'reports' : 'is silent'
              }, the run-time check ${refused ? 'refuses' : 'accepts'}`
            )
        }
      }
    expect(disagreements).toEqual([])
    // Apparatus: the table holds both verdicts and the unmerged class. Exact, so a change to
    // the pools or to either checker shows up here as a number to explain.
    expect({ rows, reportedRows, unmergedRows }).toEqual({
      rows: 1152,
      reportedRows: 981,
      unmergedRows: 17,
    })
  })

  it('a partial literal: merged at the top level, NOT merged in a nested function, and reported', () => {
    const source = (where: 'top' | 'nested') =>
      where === 'top'
        ? `function inner(opts = { size: 0, label: 'none' }) { return opts }\n` +
          `function run() { return inner({ size: 2 }) }\n`
        : `function run() {\n  const inner = (opts = { size: 0, label: 'none' }) => opts\n` +
          `  return inner({ size: 2 })\n}\n`
    // what each does when run
    expect(binding(source('top'), 'run')()).toEqual({ size: 2, label: 'none' })
    expect(binding(source('nested'), 'run')()).toEqual({ size: 2 })
    // and what the checker says about each
    expect(rules(source('top'))).toEqual([])
    const [found, ...rest] = calls(source('nested'))
    expect(rest).toEqual([])
    expect(found.rule).toBe('call-argument-missing')
    expect(found.message).toContain("leaves 'label' out of inner's 'opts'")
    expect(found.message).toContain("'label' will be undefined")
  })

  it('the report from the card', () => {
    const found = calls(`export function outer() {
  const inner = (opts = { size: 0, label: '' }) => opts
  function declared(opts = { size: 0, label: '' }) { return opts }
  inner({ size: 'x', label: '' })
  declared({ size: 2 })
  return { inner, declared }
}
`)
    expect(found.map((d) => [d.line, d.rule])).toEqual([
      [4, 'call-argument-mismatch'],
      [5, 'call-argument-missing'],
    ])
    expect(found[0].message).toContain(
      "inner's 'opts.size' is an integer, and this call passes 'x' (a string)"
    )
  })
})

describe('which functions are checked here', () => {
  // Each holds one wrong call of a function no run-time check covers.
  const UNCHECKED: Record<string, string> = {
    'a nested declaration': `export function outer() {\n  function inner(a: 0) { return a }\n  return inner('x')\n}`,
    'a nested arrow': `export function outer() {\n  const inner = (a: 0) => a\n  return inner('x')\n}`,
    'a nested function expression': `export function outer() {\n  const inner = function (a: 0) { return a }\n  return inner('x')\n}`,
    'called before its declaration': `export function outer() {\n  const r = inner('x')\n  function inner(a: 0) { return a }\n  return r\n}`,
    'two deep': `export function outer() {\n  const middle = () => {\n    const inner = (a: 0) => a\n    return inner('x')\n  }\n  return middle()\n}`,
    'called from a deeper function': `export function outer() {\n  const inner = (a: 0) => a\n  return () => inner('x')\n}`,
    'in a block at the top level': `if (globalThis.x) {\n  const inner = (a: 0) => a\n  inner('x')\n}`,
    'in a class method': `class C {\n  run() {\n    const inner = (a: 0) => a\n    return inner('x')\n  }\n}\nexport const c = C`,
    'in an object member': `export const o = {\n  run() {\n    const inner = (a: 0) => a\n    return inner('x')\n  },\n}`,
    'in an arrow bound at the top level': `export const outer = () => {\n  const inner = (a: 0) => a\n  return inner('x')\n}`,
  }
  for (const [what, source] of Object.entries(UNCHECKED))
    it(`${what}: reported`, () => {
      expect(rules(source + '\n')).toEqual(['call-argument-mismatch'])
    })

  // Each holds the same wrong call, where the rule must say nothing.
  const SILENT: Record<string, string> = {
    'a top-level declaration (checked when it is called)': `function inner(a: 0) { return a }\nexport const r = inner('x')`,
    'a top-level arrow': `const inner = (a: 0) => a\nexport const r = inner('x')`,
    'a name that is reassigned': `export function outer() {\n  function inner(a: 0) { return a }\n  inner = (a: '') => a\n  return inner('x')\n}`,
    'a let (it may be reassigned)': `export function outer() {\n  let inner = (a: 0) => a\n  return inner('x')\n}`,
    'two declarations of one name (a polymorphic function)': `export function outer() {\n  function inner(a: 0) { return a }\n  function inner(a: '') { return a }\n  return inner('x')\n}`,
    'a method call': `export function outer() {\n  const o = { inner: (a: 0) => a }\n  return o.inner('x')\n}`,
    'a function received as a parameter': `export function outer(inner: (a: 0) => 0) {\n  return inner('x')\n}`,
    'a name from a destructuring': `export function outer() {\n  const { inner } = { inner: (a: 0) => a }\n  return inner('x')\n}`,
    'an unannotated parameter': `export function outer() {\n  const inner = (a) => a\n  return inner('x')\n}`,
  }
  for (const [what, source] of Object.entries(SILENT))
    it(`${what}: silent`, () => {
      expect(rules(source + '\n')).toEqual([])
    })

  it('a call resolves lexically: the nearest declaration of the name decides', () => {
    // the nested `f` takes a string and shadows the top-level `f`, which takes an integer
    const source = (argument: string) =>
      `function f(a: 0) { return a }\nexport function outer() {\n  const f = (a: '') => a\n  return f(${argument})\n}\nexport const top = f\n`
    expect(rules(source("'x'"))).toEqual([])
    expect(rules(source('1'))).toEqual(['call-argument-mismatch'])
    // and the other way: a nested `f` elsewhere says nothing about a call to the top-level one
    expect(
      rules(
        `function f(a: 0) { return a }\nexport function other() {\n  const f = (a: '') => a\n  return f\n}\nexport function outer() {\n  return f(1)\n}\n`
      )
    ).toEqual([])
  })
})

describe('what the source says about an argument', () => {
  const inside = (setup: string, argument: string) =>
    `function known(): '' { return 's' }\nexport function outer(count: 0, name = '', anything) {\n  const inner = (a: 0) => a\n${setup}\n  return inner(${argument})\n}\n`
  const KNOWN: Array<[string, string, string]> = [
    ['a literal', '', "'x'"],
    ['a const holding a literal', "  const word = 'w'", 'word'],
    ['an annotated let', "  let word: '' = 'w'", 'word'],
    ["a parameter's own example", '', 'name'],
    ["a top-level function's return example", '', 'known()'],
    ['a template literal', '', '`t`'],
  ]
  for (const [what, setup, argument] of KNOWN)
    it(`${what}: decided`, () => {
      expect(rules(inside(setup, argument))).toEqual(['call-argument-mismatch'])
    })

  const UNKNOWN: Array<[string, string, string]> = [
    ['an unannotated parameter', '', 'anything'],
    ['an expression', '', 'count + 1'],
    ['a member', '', 'anything.size'],
    ['a const holding a call', '  const got = anything()', 'got'],
    ['an unannotated let', "  let word = 'w'", 'word'],
    ['a parameter of the right type', '', 'count'],
  ]
  for (const [what, setup, argument] of UNKNOWN)
    it(`${what}: not reported`, () => {
      expect(rules(inside(setup, argument))).toEqual([])
    })
})

describe('arguments left out', () => {
  const call = (params: string, args: string) =>
    `export function outer(xs: [0]) {\n  const inner = (${params}) => 0\n  return inner(${args})\n}\n`

  it('a required parameter with no argument is reported, by name', () => {
    const found = calls(call("a: 0, b: ''", '1'))
    expect(found.map((d) => d.rule)).toEqual(['call-argument-missing'])
    expect(found[0].message).toContain(
      "inner requires 'b' (a string), and this call passes 1 argument."
    )
    expect(rules(call("a: 0, b: ''", ''))).toEqual([
      'call-argument-missing',
      'call-argument-missing',
    ])
  })

  it('a default, and a parameter that may be undefined, may be left out', () => {
    expect(rules(call("a: 0, b = ''", '1'))).toEqual([])
    expect(rules(call("a: 0, b: '' | undefined", '1'))).toEqual([])
  })

  it('`| null` is not `| undefined`: the argument is still required', () => {
    expect(rules(call("a: 0, b: '' | null", '1'))).toEqual([
      'call-argument-missing',
    ])
  })

  it('a spread may supply anything after it', () => {
    expect(rules(call("a: 0, b: ''", '...xs'))).toEqual([])
    expect(rules(call("a: 0, b: ''", "'x', ...xs"))).toEqual([
      'call-argument-mismatch',
    ])
    // and an argument written after a spread is at a position nobody knows
    expect(rules(call("a: 0, b: ''", '...xs, 1'))).toEqual([])
  })

  it('a rest parameter takes whatever is left', () => {
    expect(rules(call('a: 0, ...rest', "1, 'x', true"))).toEqual([])
  })
})

describe('a destructured parameter', () => {
  const call = (argument: string) =>
    `export function outer() {\n  const pick = ({ p, q }: { p: 0, q: '' }) => p + q\n  return pick(${argument})\n}\n`

  it('is checked member by member against its annotation', () => {
    expect(rules(call("{ p: 1, q: 'k' }"))).toEqual([])
    expect(rules(call("{ p: 'no', q: 'k' }"))).toEqual([
      'call-argument-mismatch',
    ])
    expect(rules(call('{ p: 1 }'))).toEqual(['call-argument-missing'])
    expect(rules(call('7'))).toEqual(['call-argument-mismatch'])
    expect(rules(call(''))).toEqual(['call-argument-missing'])
  })

  it('an object literal the source cannot see into is not reported', () => {
    const source = (argument: string) =>
      `export function outer(rest = { q: '' }, key = 'p') {\n  const pick = ({ p, q }: { p: 0, q: '' }) => p + q\n  return pick(${argument})\n}\n`
    expect(rules(source('{ p: 1, ...rest }'))).toEqual([])
    expect(rules(source('{ [key]: 1 }'))).toEqual([])
  })
})

describe('where and how it is reported', () => {
  it('at the argument, on the line it is written', () => {
    const [found] = calls(
      `export function outer() {\n  const inner = (a: 0, b: '') => a\n  return inner(\n    1,\n    { not: 'a string' }\n  )\n}\n`
    )
    expect([found.line, found.rule]).toEqual([5, 'call-argument-mismatch'])
  })

  it("at the call's name when the argument is a number (it holds no word to find)", () => {
    const [found] = calls(
      `export function outer() {\n  const inner = (a: '') => a\n\n  return inner(42)\n}\n`
    )
    expect([found.line, found.column]).toEqual([4, 9])
    expect(found.message).toContain('this call passes 42 (an integer)')
  })

  it('a warning; an error under strict', () => {
    const source = `export function outer() {\n  const inner = (a: 0) => a\n  return inner('x')\n}\n`
    expect(calls(source)[0].severity).toBe('warning')
    expect(calls(source, { strict: true })[0].severity).toBe('error')
    expect(lint(source, { strict: true }).valid).toBe(false)
  })

  it('native TJS only: under TjsCompat a default is only a default', () => {
    expect(
      rules(
        `TjsCompat\nexport function outer() {\n  const inner = (a = 0) => a\n  return inner('x')\n}\n`
      )
    ).toEqual([])
  })

  it('can be turned off, and can be suppressed with a reason', () => {
    const source = `export function outer() {\n  const inner = (a: 0) => a\n  return inner('x')\n}\n`
    expect(rules(source, { staticCalls: false })).toEqual([])
    const ignored = lint(
      source.replace(
        "inner('x')",
        "inner('x') // tjs-ignore call-argument-mismatch: exercising the unchecked path"
      )
    )
    expect(
      ignored.diagnostics.filter((d) => CALL_RULES.includes(String(d.rule)))
    ).toEqual([])
    expect(ignored.suppressed?.map((d) => d.rule)).toEqual([
      'call-argument-mismatch',
    ])
  })
})

describe('a MARKED nested function is checked at run time, as a top-level one is', () => {
  const FORMS: Record<string, (p: string) => string> = {
    'an arrow': (p) =>
      `function outer(x) {\n  const inner = (? ${p}) => p\n  return inner(x)\n}\n`,
    'a declaration': (p) =>
      `function outer(x) {\n  function inner(? ${p}) { return p }\n  return inner(x)\n}\n`,
    'a function expression': (p) =>
      `function outer(x) {\n  const inner = function (? ${p}) { return p }\n  return inner(x)\n}\n`,
  }
  for (const [what, write] of Object.entries(FORMS))
    it(`${what}: the same verdict and the same value, over every parameter × argument`, () => {
      let rows = 0
      let refusedRows = 0
      const differences: string[] = []
      for (const form of [':', '='] as const)
        for (const example of EXAMPLES) {
          if (form === '=' && ANNOTATION_ONLY.test(example)) continue
          const top = binding(
            `function f(${param(form, example)}) { return p }\n`,
            'f'
          )
          const outer = binding(write(param(form, example)), 'outer')
          for (const argument of ARGUMENTS) {
            const value = new Function(`return (${argument})`)()
            const expected = top(value)
            const got = outer(value)
            rows++
            if (isMonadicError(expected)) refusedRows++
            const same = isMonadicError(expected)
              ? isMonadicError(got)
              : !isMonadicError(got) && Bun.deepEquals(got, expected, true)
            if (!same) differences.push(`p${form} ${example} <- ${argument}`)
          }
        }
      expect(differences).toEqual([])
      // Apparatus: the same table as the static half, with both verdicts in it.
      expect({ rows, refusedRows }).toEqual({ rows: 1152, refusedRows: 964 })
    })

  it('a partial literal is MERGED into its object default, as at the top level', () => {
    const outer = binding(
      `function outer() {\n  const inner = (? opts = { size: 0, label: 'none' }) => opts\n  return inner({ size: 2 })\n}\n`,
      'outer'
    )
    expect(outer()).toEqual({ size: 2, label: 'none' })
  })

  it('the error names the function and the parameter', () => {
    const outer = binding(
      `function outer(x) {\n  const inner = (? count: 0) => count\n  return inner(x)\n}\n`,
      'outer'
    )
    const error = outer('seven')
    expect(isMonadicError(error)).toBe(true)
    expect(String(error.message)).toContain('inner.count')
  })

  it('the static rule leaves a marked function to its run-time check', () => {
    const source = (mark: string) =>
      `export function outer() {\n  const inner = (${mark}a: 0) => a\n  return inner('x')\n}\n`
    expect(rules(source(''))).toEqual(['call-argument-mismatch'])
    expect(rules(source('? '))).toEqual([])
  })

  it('a marked arrow in a default does not mark the function whose parameter it is', () => {
    // `host` is unmarked: only the arrow in its first parameter's default carries the mark
    const outer = binding(
      `function outer(v) {\n  const host = (cb = (? x: 0) => x, n: 0) => [n, cb('no')]\n  return host(undefined, v)\n}\n`,
      'outer'
    )
    const [n, fromCallback] = outer('not a number')
    expect(n).toBe('not a number') // host checked nothing
    expect(isMonadicError(fromCallback)).toBe(true) // the marked arrow did
  })

  it('a top-level function is checked anyway, and checked ONCE when it is also marked', () => {
    const source = `function top(? a: 0) { return a }\nconst arrow = (? c: 0) => c\n`
    const { code } = tjs(source)
    for (const path of ['top.a', 'arrow.c'])
      expect([path, code.split(`${path}'`).length - 1]).toEqual([path, 1])
    const top = binding(source, 'top')
    expect([top(1), isMonadicError(top('x'))]).toEqual([1, true])
    const arrow = binding(source, 'arrow')
    expect([arrow(2), isMonadicError(arrow('x'))]).toEqual([2, true])
  })

  it('a marked arrow inside a required parameter EXAMPLE is part of a type: nothing is added to it', () => {
    // the example leaves the output, so a check put inside it would have nowhere to go
    const outer = binding(
      `function outer(x) {\n  const inner = (cb: (? n: 0) => 0) => cb\n  return inner(x)\n}\n`,
      'outer'
    )
    const fn = () => 0
    expect(outer(fn)).toBe(fn)
  })

  it('`safety none` still means none: the mark does not turn checks back on', () => {
    const outer = binding(
      `safety none\nfunction outer(x) {\n  const inner = (? a: 0) => a\n  return inner(x)\n}\n`,
      'outer'
    )
    expect(outer('x')).toBe('x')
  })
})

describe('an UNMARKED nested function has nothing added at run time', () => {
  const FORMS: Record<string, (p: string) => string> = {
    'an arrow': (p) =>
      `function outer(...xs) {\n  const inner = (${p}) => p\n  return inner(...xs)\n}\n`,
    'a declaration': (p) =>
      `function outer(...xs) {\n  function inner(${p}) { return p }\n  return inner(...xs)\n}\n`,
    'a function expression': (p) =>
      `function outer(...xs) {\n  const inner = function (${p}) { return p }\n  return inner(...xs)\n}\n`,
  }
  for (const [what, write] of Object.entries(FORMS)) {
    it(`${what}: every argument reaches the body as it was passed`, () => {
      let rows = 0
      for (const form of [':', '='] as const)
        for (const example of EXAMPLES) {
          if (form === '=' && ANNOTATION_ONLY.test(example)) continue
          const outer = binding(write(param(form, example)), 'outer')
          for (const argument of ARGUMENTS) {
            if (argument === 'undefined') continue // a default's business, below
            const value = new Function(`return (${argument})`)()
            rows++
            // identity: not a copy, not a merge, not an error value
            expect([example, argument, outer(value) === value]).toEqual([
              example,
              argument,
              true,
            ])
          }
        }
      expect(rows).toBe(1116)
    })

    it(`${what}: a required parameter's example is a type, never a default`, () => {
      // `function inner(a: 7)` kept `a = 7` in a DECLARATION until 0.15: `inner()` was 7.
      expect(binding(write('p: 7'), 'outer')()).toBe(undefined)
      // An example that HOLDS an annotated function kept the whole example as a default in
      // every form: the inner annotation's deletion was taken for the outer one's.
      expect(binding(write('p: (x: 0) => 0'), 'outer')()).toBe(undefined)
      expect(binding(write('p: { each: (x: 0) => 0 }'), 'outer')()).toBe(
        undefined
      )
      // and a default is a default
      expect(binding(write('p = 7'), 'outer')()).toBe(7)
    })
  }
})

describe("a method's required parameter whose example holds an annotated function", () => {
  // Found by the table above. A method keeps its checks; this is the one shape where it
  // also kept the example as a run-time DEFAULT, so `m()` passed its own check.
  const C = () =>
    binding(
      `class C {\n  m(p: (x: 0) => 0) { return p }\n  static s(p: { each: (x: 0) => 0 }, q: 0) { return q }\n}\n`,
      'C'
    )

  it('is required: nothing passed is refused, as on a top-level function', () => {
    const top = binding(`function f(p: (x: 0) => 0) { return p }\n`, 'f')
    expect(isMonadicError(top(undefined))).toBe(true)
    expect(isMonadicError(new (C())().m(undefined))).toBe(true)
    expect(isMonadicError(C().s(undefined, 1))).toBe(true)
  })

  it('and still takes what it took', () => {
    const fn = () => 0
    expect(new (C())().m(fn)).toBe(fn)
    expect(C().s({ each: fn }, 1)).toBe(1)
    expect(isMonadicError(new (C())().m(5))).toBe(true)
  })
})
