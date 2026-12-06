/**
 * An AJS array literal means what JavaScript means, wherever it sits (found 2026-12-06 while
 * checking the rewrites #4918's errors suggest).
 *
 * The transpiler compiles an array literal on two paths: as a VALUE (a `const` initializer, an
 * object member) and as an expression NODE (a call's argument, a ternary branch, the parts an
 * object spread is built from). The value path desugared a spread and wrote a hole as `null`.
 * The node path refused the spread ("Unsupported expression type in condition: SpreadElement")
 * and dropped the hole, so `[1, , 3]` had length 2 with no error, the same silent loss as #52.
 *
 * Each row is a differential: the expression run as plain JavaScript and run on the VM, put in
 * every position below, must agree. JSON has no holes, so a hole compares as `null`, which is
 * what `JSON.stringify` writes for one; the rows below read the hole itself.
 */
import { describe, it, expect } from 'bun:test'
import { transpile } from './index'
import { AgentVM } from '../vm/ast'

const INPUT = { a: [1, 2], o: { k: 1 } }
const SIG = `input: { a: [1], o: { k: 1 } }`

/** Each position wraps the literal `L` in a different kind of enclosing expression. */
const POSITIONS: Record<string, (lit: string) => string> = {
  'a const initializer': (l) => `const v = ${l}\nreturn { v }`,
  'an object member': (l) => `return { v: ${l} }`,
  'inside an object spread': (l) =>
    `const r = { ...input.o, v: ${l} }\nreturn { v: r.v }`,
  'a ternary branch': (l) =>
    `const v = input.a.length > 0 ? ${l} : []\nreturn { v }`,
  "a call's argument": (l) =>
    `const v = JSON.parse(JSON.stringify(${l}))\nreturn { v }`,
  'inside Object.assign': (l) =>
    `const r = Object.assign({}, { v: ${l} })\nreturn { v: r.v }`,
}

const LITERALS = [
  '[...input.a, 9]',
  '[0, ...input.a, ...input.a]',
  '[1, , 3]',
  '[, input.a[0]]',
  '[[...input.a], [1, , 2]]',
]

const js = (body: string) =>
  JSON.parse(
    JSON.stringify(new Function('input', body)(structuredClone(INPUT)))
  )

const ajs = async (body: string) => {
  const { ast } = transpile(`function f(${SIG}) {\n${body}\n}`)
  const r = await new AgentVM().run(ast, { input: structuredClone(INPUT) })
  if (r.error) throw new Error(r.error.message)
  // As the JavaScript side is compared: through JSON, where a hole is null.
  return JSON.parse(JSON.stringify(r.result))
}

describe('an AJS array literal means what JavaScript means in every position', () => {
  for (const [where, wrap] of Object.entries(POSITIONS))
    for (const lit of LITERALS)
      it(`${lit} as ${where}`, async () => {
        const body = wrap(lit)
        expect(await ajs(body)).toEqual(js(body))
      })

  it('a hole reads undefined, as in JavaScript, on both paths', async () => {
    for (const body of [
      `const xs = [1, , 3]\nreturn { u: xs[1] === undefined, len: xs.length }`,
      `const xs = input.a.length > 0 ? [1, , 3] : []\nreturn { u: xs[1] === undefined, len: xs.length }`,
    ])
      expect(await ajs(body)).toEqual({ u: true, len: 3 })
  })

  it('a hole survives a JSON round trip of the AST', async () => {
    const { ast } = transpile(
      `function f(${SIG}) {\nconst xs = [1, , 3]\nreturn { u: xs[1] === undefined }\n}`
    )
    const r = await new AgentVM().run(JSON.parse(JSON.stringify(ast)), {
      input: structuredClone(INPUT),
    })
    expect(r.result).toEqual({ u: true })
  })
})

/**
 * 0.14.4 review, M2: an array spread was `[].concat(…)`, which takes any value as one item, so a
 * non-array source gave an array where JavaScript throws, and a string stayed whole where
 * JavaScript splits it. Each source kind, in each position: where JavaScript throws, AJS
 * refuses; where JavaScript iterates (an array; a string), AJS matches or refuses.
 */
describe('an array spread of something other than an array is refused (review M2)', () => {
  const SOURCES: Array<[string, unknown]> = [
    ['an array', [1, 2]],
    ['a string', 'abc'],
    ['a number', 1],
    ['an object', { a: 1 }],
    ['null', null],
    ['undefined', undefined],
  ]
  const run = async (body: string, s: unknown) => {
    const { ast } = transpile(`function f(input: { o: {} }) {\n${body}\n}`)
    const r = await new AgentVM().run(ast, { input: { o: { s } } })
    return r.error
      ? { refused: r.error.message }
      : { result: JSON.parse(JSON.stringify(r.result)) }
  }
  const native = (body: string, s: unknown) => {
    try {
      return {
        result: JSON.parse(
          JSON.stringify(new Function('input', body)({ o: { s } }))
        ),
      }
    } catch (e: any) {
      return { threw: String(e.message) }
    }
  }
  for (const [where, wrap] of Object.entries(POSITIONS))
    for (const [kind, s] of SOURCES)
      it(`[...${kind}, 9] as ${where}`, async () => {
        const body = wrap('[...input.o.s, 9]').replace(
          'input.a.length > 0',
          'true'
        )
        const want = native(body, s)
        const got = await run(body, s)
        if ('threw' in want) expect(got).toHaveProperty('refused')
        else if (kind === 'a string') expect(got).toHaveProperty('refused')
        else expect(got).toEqual(want)
      })
})

describe('an array spread copies one level, whatever it holds (re-review)', () => {
  it('a source that shares its sub-arrays (a DAG) spreads like any array', async () => {
    // 40 levels of [a, a]: 2^40 paths, 41 arrays. The flat bound walked every path and
    // refused it ("~InfinityMB") though a spread copies only the top level.
    const { ast } = transpile(`function f() {
  let a = [1]
  let i = 0
  while (i < 40) {
    a = [a, a]
    i = i + 1
  }
  const b = [...a, 9]
  return { n: b.length }
}`)
    const r = await new AgentVM().run(ast, {}, { fuel: 10_000 })
    expect(r.error?.message).toBeUndefined()
    expect(r.result).toEqual({ n: 3 })
  })
})

describe('the messages', () => {
  it('a spread in a call\'s arguments is refused with the rewrite, not "in condition"', () => {
    let message = ''
    try {
      transpile(
        `function f(${SIG}) {\nconst n = Math.max(...input.a)\nreturn { n }\n}`
      )
    } catch (e: any) {
      message = e.message
    }
    expect(message).not.toMatch(/in condition/)
    expect(message).toMatch(
      /Spread \(\.\.\.\) in a call's arguments[\s\S]*xs\.reduce\(\(m, x\) => Math\.max\(m, x\), xs\[0\]\)/
    )
  })

  it('an arrow where AJS takes no callback names where callbacks go', () => {
    let message = ''
    try {
      transpile(
        `function f(${SIG}) {\nconst s = input.a.sort((x, y) => x - y)\nreturn { s }\n}`
      )
    } catch (e: any) {
      message = e.message
    }
    expect(message).not.toMatch(/in condition/)
    expect(message).toMatch(
      /argument of map, filter, find, reduce[\s\S]*sort takes no comparator/
    )
  })
})
