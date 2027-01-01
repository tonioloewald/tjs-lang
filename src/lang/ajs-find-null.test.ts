/**
 * `find` gives `undefined` when nothing matches, where it gave `null` until 0.14.17. A guard written
 * `if (m !== null) { return { allowed: true } }` then lets everybody in, so the compiler says so.
 */
import { describe, it, expect } from 'bun:test'
import { transpile } from './core'
import { AgentVM } from '../vm'

const warned = (body: string, before = '') =>
  transpile(`${before}\nfunction f(xs: [1], y: 1) {\n${body}\n}`).warnings ?? []

describe('a `find` compared with null', () => {
  for (const [body, says] of [
    ['let m = xs.find(x => x == y)\nreturn { ok: m !== null }', '`!= null`'],
    ['let m = xs.find(x => x == y)\nreturn { ok: null !== m }', '`!= null`'],
    [
      'let m = xs.find(x => x == y)\nif (m === null) { return { ok: false } }\nreturn { ok: true }',
      '`== null`',
    ],
    ['let m = 0\nm = xs.find(x => x == y)\nreturn { ok: m !== null }', '!='],
    [
      'let r = xs.map(x => { let m = xs.find(z => z == x); return m !== null })\nreturn { r }',
      '!=',
    ],
  ])
    it(body.replace(/\n/g, '; '), () => {
      const found = warned(body)
      expect(found).toHaveLength(1)
      expect(found[0].message).toContain('undefined')
      expect(found[0].message).toContain(says)
      expect(found[0].line).toBeGreaterThan(2)
    })

  it('in a helper too, and once however often it is called', () => {
    const helper =
      'function has(list: [1], n: 1) { let m = list.find(x => x == n); return { ok: m !== null } }'
    const body =
      'let a = has(xs, 1)\nlet b = has(xs, 2)\nreturn { a: a.ok, b: b.ok }'
    expect(warned(body, helper)).toHaveLength(1)
  })

  for (const body of [
    'let m = xs.find(x => x == y)\nreturn { ok: m != null }',
    'let m = xs.find(x => x == y)\nreturn { ok: m !== undefined }',
    'let m = xs.find(x => x == y)\nreturn { ok: y !== null, m }',
    'let m = xs.filter(x => x == y)\nreturn { ok: m !== null }',
    "let m = xs.find(x => x == y)\nreturn { ok: m !== 'null' }",
  ])
    it(`says nothing of ${body.replace(/\n/g, '; ')}`, () => {
      expect(warned(body)).toEqual([])
    })

  it('means what it says: `!== null` is true of nothing found', async () => {
    const answer = async (test: string) =>
      (
        await new AgentVM().run(
          transpile(
            `function f(xs: [1]) { let m = xs.find(x => x == 9); return { ok: m ${test} null } }`
          ).ast,
          { xs: [1] }
        )
      ).result.ok
    expect(await answer('!==')).toBe(true)
    expect(await answer('!=')).toBe(false)
  })
})
