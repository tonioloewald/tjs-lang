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
 * what `JSON.stringify` writes for one.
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
  return r.result
}

describe('an AJS array literal means what JavaScript means in every position', () => {
  for (const [where, wrap] of Object.entries(POSITIONS))
    for (const lit of LITERALS)
      it(`${lit} as ${where}`, async () => {
        const body = wrap(lit)
        expect(await ajs(body)).toEqual(js(body))
      })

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
