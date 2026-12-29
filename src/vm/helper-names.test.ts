/**
 * A helper is one the program declares. Its helpers are a plain object, so a name every object has
 * (`constructor`) found Object's own function there: the call failed, with a TypeError from inside the VM
 * where a missing helper has a message (tosijs-vm f906818).
 */
import { describe, expect, it } from 'bun:test'
import { transpile } from '../lang/core'
import { AgentVM } from './ast'

describe('a helper no program declared', () => {
  // hand-built: transpile() calls only what the program declares
  const calls = (name: string, helpers: boolean): any => {
    const { ast } = transpile(`function twice(n) {
  return n * 2
}
function f() {
  const r = twice(4)
  return { r }
}`) as any
    ast.steps.find((s: any) => s.op === 'callLocal').name = name
    if (!helpers) delete ast.helpers
    return ast
  }
  for (const name of ['constructor', 'toString', 'hasOwnProperty', 'nope'])
    for (const helpers of [true, false])
      it(`${name}, ${
        helpers ? 'beside one it did' : 'and no others'
      }`, async () => {
        const r = await new AgentVM().run(calls(name, helpers), {})
        expect(r.error?.message).toContain('Unknown helper')
      })
  it('and the one it did declare is called', async () => {
    const r = await new AgentVM().run(calls('twice', true), {})
    expect(r.result).toEqual({ r: 8 })
  })
})
