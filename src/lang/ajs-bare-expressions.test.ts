/**
 * An expression as a statement does what JavaScript does, or is refused (#3837).
 *
 * Everything but a call, an assignment and `++` was dropped, with only a warning. `delete o.a` did
 * nothing, and so did what was beside a call: `ok || Error('no')` let the program carry on, and
 * `ok && storeSet(…)` stored nothing. Each row runs, and is held to JavaScript's own answer.
 *
 * What it cannot see: whether the warning is worded well. It checks only when there is one.
 */
import { describe, it, expect } from 'bun:test'
import { transpile } from './core'
import { AgentVM } from '../vm/vm'

const compile = (statement: string) =>
  transpile(`function f({ yes = true, no = false }) {
    let o = { a: 1, b: null }
    let xs = [1]
    ${statement}
    return { o, xs }
  }`)
const run = async (statement: string, capabilities = {}) => {
  const args = { yes: true, no: false }
  const vm = new AgentVM({}, { coreAtoms: 'all' })
  return vm.run(compile(statement).ast, args, { capabilities })
}
/** The same statement in JavaScript: what `xs` holds after it, or that it threw. */
const js = (statement: string): unknown => {
  const f = new Function(
    'yes',
    'no',
    `const o = { a: 1, b: null }; let xs = [1]; ${statement}; return xs`
  )
  try {
    return f(true, false)
  } catch {
    return 'threw'
  }
}

describe('an expression as a statement', () => {
  for (const statement of [
    'yes && xs.push(2)',
    'no && xs.push(2)',
    'yes || xs.push(2)',
    'no || xs.push(2)',
    'o.a ?? xs.push(2)',
    'o.b ?? xs.push(2)',
    'yes ? xs.push(2) : xs.push(3)',
    'no ? xs.push(2) : xs.push(3)',
    'no ? xs.push(2) : 0',
    'yes && no || xs.push(2)',
    'yes && (no || xs.push(2))',
    'no ? 0 : yes ? xs.push(4) : xs.push(5)',
    '!xs.push(2)',
    '1 + xs.push(2)',
    ';[xs.push(2), xs.push(3)]',
    'yes && (xs = [7])',
    'no || (xs = [7])',
    'o.a',
    '1 + 1',
    'xs',
    "'use strict'",
  ])
    it(statement, async () => {
      const { result, error } = await run(statement)
      expect(error ? 'threw' : (result as any).xs).toEqual(js(statement))
    })

  // not held to JavaScript: `Error('x')` raises in AJS, and only makes an object there
  for (const [statement, raises] of [
    ["no || Error('refused')", true],
    ["yes || Error('refused')", false],
    ["yes && Error('refused')", true],
    ["yes ? Error('refused') : 0", true],
    ["no ? Error('refused') : 0", false],
  ] as const)
    it(`${statement} ${raises ? 'raises' : 'does not raise'}`, async () => {
      const { error } = await run(statement)
      expect(error?.message).toBe(raises ? 'refused' : undefined)
    })

  it('calls a capability only when its condition holds', async () => {
    const stored: string[] = []
    const store = {
      get: async () => undefined,
      set: async (key: string) => void stored.push(key),
    }
    for (const [statement, key] of [
      ["yes && storeSet({ key: 'a', value: 1 })", 'a'],
      ["no && storeSet({ key: 'b', value: 1 })", undefined],
      ["no || storeSet({ key: 'c', value: 1 })", 'c'],
      ["no ? 0 : storeSet({ key: 'd', value: 1 })", 'd'],
    ]) {
      stored.length = 0
      const { error } = await run(statement!, { store })
      expect([statement, error, ...stored]).toEqual(
        [statement, undefined, key].slice(0, key ? 3 : 2)
      )
    }
  })

  it('one that can do nothing is left out, whatever is in it', () => {
    // as before 0.14.13: none of these is refused for a part AJS does not have
    for (const s of [
      'yes || (() => { return 1 })',
      'o.a',
      'yes ?? /a(?=b)/',
      'void 0',
    ])
      expect(JSON.stringify(compile(s).ast)).toBe(
        JSON.stringify(compile('1').ast)
      )
  })

  it('warns about one that can do nothing, and about no other', () => {
    const warned = (s: string) =>
      compile(s).warnings?.some((w: any) => /no effect/.test(w.message ?? w))
    for (const s of ['o.a', 'xs', '1 + 1', '!o.a', 'yes && no'])
      expect([s, warned(s)]).toEqual([s, true])
    for (const s of ['yes && xs.push(1)', 'no ? 0 : xs.push(1)', '!xs.push(1)'])
      expect([s, !!warned(s)]).toEqual([s, false])
  })
})

describe('delete and void', () => {
  for (const [statement, remedy] of [
    ['delete o.a', "o = omit({ obj: o, keys: ['a'] })"],
    ["delete o['a']", "o = omit({ obj: o, keys: ['a'] })"],
    ['const k = "a"\n delete o[k]', 'o = omit({ obj: o, keys: [k] })'],
    ['const gone = delete o.a', "o = omit({ obj: o, keys: ['a'] })"],
    ['const r = [1].map((x) => delete o.a)', "keys: ['a']"],
    ['delete o.a.b', 'omit('],
    ['const u = void 0', 'undefined'],
    ['void xs.push(1)', "'void'"],
  ])
    it(`${statement} is refused, with what to write`, () => {
      expect(() => compile(statement!)).toThrow(remedy!)
    })

  it('the rewrite it suggests works', async () => {
    const { result } = await run("o = omit({ obj: o, keys: ['a'] })")
    expect((result as any).o).toEqual({ b: null })
  })

  it('the message is bounded, whatever the source', () => {
    const long = 'k'.repeat(3000)
    for (const s of [
      `delete o.${long}`,
      `delete o['${long}']`,
      `delete o${'.a'.repeat(1000)}`,
    ])
      try {
        compile(s)
        throw new Error('compiled')
      } catch (e: any) {
        expect(e.message).toContain("'delete'")
        expect(e.message.length).toBeLessThan(600)
      }
  })
})
