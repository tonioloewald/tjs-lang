/**
 * A required parameter's example is a type, never a default (0.14.7 review, V1).
 *
 * `(a: 7)` says "an integer, required". Two shapes used the example when nothing was passed:
 *
 *   - a function DECLARATION inside another function: `function inner(a: 7)` compiled to
 *     `function inner(a = 7)`. The annotation was stripped from nested arrows and function
 *     expressions and not from declarations, so `inner()` was 7 where the same arrow gave
 *     undefined;
 *   - any method or nested function whose example HOLDS a function with an annotated parameter,
 *     `m(cb: (x: 0) => 0)`: the deletion of the inner arrow's own annotation was taken for the
 *     outer one's, the whole example stayed as a default, and a checked method passed its own
 *     check when called with nothing.
 *
 * Found while holding the #5184 fix ("a parameter's annotation is never dropped") to the same
 * behaviour in every position.
 */
import { describe, it, expect } from 'bun:test'
import { tjs } from './index'
import { createRuntime, isMonadicError } from './runtime'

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

const NESTED: Record<string, (p: string) => string> = {
  'a declaration': (p) =>
    `function outer(...xs) {\n  function inner(${p}) { return p }\n  return inner(...xs)\n}\n`,
  'an arrow': (p) =>
    `function outer(...xs) {\n  const inner = (${p}) => p\n  return inner(...xs)\n}\n`,
  'a function expression': (p) =>
    `function outer(...xs) {\n  const inner = function (${p}) { return p }\n  return inner(...xs)\n}\n`,
}

describe('a function inside a function', () => {
  for (const [what, write] of Object.entries(NESTED))
    it(`${what}: called with nothing, a required parameter is undefined`, () => {
      expect(binding(write('p: 7'), 'outer')()).toBe(undefined)
      expect(binding(write("p: 'text'"), 'outer')()).toBe(undefined)
      // an example that holds an annotated function, alone and as a member
      expect(binding(write('p: (x: 0) => 0'), 'outer')()).toBe(undefined)
      expect(binding(write('p: { each: (x: 0) => 0 }'), 'outer')()).toBe(
        undefined
      )
      // what was passed is what arrives
      expect(binding(write('p: 7'), 'outer')(3)).toBe(3)
      // and a default is still a default
      expect(binding(write('p = 7'), 'outer')()).toBe(7)
    })
})

describe('a method whose required example holds an annotated function', () => {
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
