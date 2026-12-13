/**
 * Overloads declared inside a function work (found 2026-12-13, with #5183).
 *
 * Two declarations of one name in one scope are a polymorphic function: the variants are
 * renamed (`inner$1`, `inner$2`) and a dispatcher takes the name. The dispatcher was always
 * appended to the END OF THE FILE, so for a group declared inside a function it named
 * variants that were not in scope there:
 *
 *     function outer() {
 *       function inner(a: 0) { … }      ->  function inner$1 …   (inside outer)
 *       function inner(a: '') { … }     ->  function inner$2 …   (inside outer)
 *       return inner('x')               ->  ReferenceError: inner$2 is not defined
 *     }
 *     function inner(...__args) { … inner$2(…) }                 (top level)
 *
 * Three more shapes failed for the same reason, each differently: a top-level function of the
 * same name (a duplicate declaration, so the file did not compile), a group inside another
 * group's variant (the outer variant's original text was spliced back over the inner
 * renames: corrupt output), and a group in a block.
 *
 * The dispatcher now goes in the scope its variants are in. Every row here failed before.
 */
import { describe, it, expect } from 'bun:test'
import { tjs } from './index'
import { parse } from './parser'
import { createRuntime, isMonadicError } from './runtime'

/** Run emitted code under a fresh runtime and evaluate one expression in its scope. */
function evaluate(source: string, expression: string): any {
  const g = globalThis as any
  const saved = g.__tjs
  g.__tjs = createRuntime()
  try {
    return new Function('__isErr', `${tjs(source).code}\nreturn ${expression}`)(
      isMonadicError
    )
  } finally {
    g.__tjs = saved
  }
}

describe('overloads declared inside a function', () => {
  it('dispatch by type, in the scope they were declared in', () => {
    const source = `function outer(value: any) {
  function inner(a: 0) { return 'int' }
  function inner(a: '') { return 'str' }
  function inner(a: 0, b: 0) { return 'two' }
  return [inner(1), inner('x'), inner(1, 2), __isErr(inner(true))]
}
`
    expect(evaluate(source, 'outer(0)')).toEqual(['int', 'str', 'two', true])
  })

  it('see the variables of the function they are in', () => {
    const source = `function outer(prefix: '') {
  function label(n: 0) { return prefix + '#' + n }
  function label(s: '') { return prefix + ':' + s }
  return label(7) + ' ' + label('k')
}
`
    expect(evaluate(source, "outer('p')")).toBe('p#7 p:k')
  })

  it('in a block', () => {
    const source = `function outer(flag: true) {
  if (flag) {
    function pick(x: 0) { return 'int' }
    function pick(x: '') { return 'str' }
    return pick(2) + pick('s')
  }
  return 'none'
}
`
    expect(evaluate(source, 'outer(true)')).toBe('intstr')
  })

  it('async variants', async () => {
    const source = `function outer() {
  async function get(x: 0) { return 'int' }
  async function get(x: '') { return 'str' }
  return get('s')
}
`
    expect(await evaluate(source, 'outer()')).toBe('str')
  })

  it('two levels down, and two groups in one function', () => {
    const source = `function outer() {
  const run = () => {
    function a(x: 0) { return 'a-int' }
    function a(x: '') { return 'a-str' }
    function b(x: 0) { return 'b-int' }
    function b(x: true) { return 'b-bool' }
    return [a('s'), b(true), a(1), b(1)]
  }
  return run()
}
`
    expect(evaluate(source, 'outer()')).toEqual([
      'a-str',
      'b-bool',
      'a-int',
      'b-int',
    ])
  })

  it('the same name in two functions is two groups, each its own', () => {
    const source = `function one() {
  function f(x: 0) { return 'one-int' }
  function f(x: '') { return 'one-str' }
  return f('s')
}
function two() {
  function f(x: 0) { return 'two-int' }
  function f(x: '') { return 'two-str' }
  return f(1)
}
`
    expect(evaluate(source, '[one(), two()]')).toEqual(['one-str', 'two-int'])
  })

  it('two groups written back to back, with nothing between them', () => {
    // the first group's dispatcher goes exactly where the second group's first rename starts
    const source = `function outer() {
  function a(x: 0) { return 'a0' } function a(x: '') { return 'as' }function b(y: 0) { return 'b0' } function b(y: '') { return 'bs' }
  return a('s') + b(1) + a(2) + b('t')
}
`
    expect(evaluate(source, 'outer()')).toBe('asb0a0bs')
  })
})

describe('a nested group and the top level do not collide', () => {
  it('a top-level function of the same name stays its own, and stays checked', () => {
    // it did not compile: the nested group's dispatcher was a second top-level `f`
    const source = `function f(a: 0) { return 'top' }
function other() {
  function f(a: 0) { return 'int' }
  function f(a: '') { return 'str' }
  return f('x')
}
`
    expect(evaluate(source, "[f(1), __isErr(f('wrong')), other()]")).toEqual([
      'top',
      true,
      'str',
    ])
    // its signature is still the single function's, not a dispatcher's
    expect(Object.keys(tjs(source).types.f.params)).toEqual(['a'])
  })

  it('a group inside a variant of a top-level group', () => {
    // corrupt output: the outer variant's ORIGINAL text was written back over the renames
    const source = `function outer(a: 0) {
  function g(x: 0) { return 'g-int' }
  function g(x: '') { return 'g-str' }
  return 'int:' + g('s') + g(1)
}
function outer(a: '') { return 'str' }
`
    expect(evaluate(source, "[outer(1), outer('s')]")).toEqual([
      'int:g-strg-int',
      'str',
    ])
  })

  it('a top-level group is emitted byte for byte as before', () => {
    const { code } = tjs(
      `export function greet(name: '') { return 'hi ' + name }\nexport function greet(n: 0) { return 'n' + n }\n`
    )
    // the dispatcher is the last top-level function, on its own lines, exported
    expect(code).toContain('\nexport function greet(...__args) {\n  if (')
    expect(code).toContain(
      "\n  // No overload matched: if an argument is already a MonadicError, THAT propagates — the\n  // same rule every other failed check follows (decided in typeError, via its root arg).\n  return __tjs.typeError('greet', 'no matching overload'"
    )
    expect(code.indexOf('function greet$2(')).toBeLessThan(
      code.indexOf('function greet(...__args)')
    )
  })

  it('a nested dispatcher adds no line: what follows it keeps its line', () => {
    const source = `function outer() {
  function inner(a: 0) { return 'int' }
  function inner(a: '') { return 'str' }
  return inner('x')
}
function after(n: 0) { return n }
`
    const lineOf = (text: string, needle: string) =>
      text.slice(0, text.indexOf(needle)).split('\n').length
    const { processedSource } = parse(source, { colonShorthand: true })
    expect(processedSource).toContain('function inner(...__args)')
    for (const needle of ["return inner('x')", 'function after('])
      expect([needle, lineOf(processedSource, needle)]).toEqual([
        needle,
        lineOf(source, needle),
      ])
  })
})
