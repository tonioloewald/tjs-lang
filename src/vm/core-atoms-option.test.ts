/**
 * `new AgentVM(atoms, { coreAtoms })`: a host chooses which core atoms its VM has (#4897).
 *
 * tosijs-platform shadowed every non-pure core atom with a refusal, one by one, because every
 * `AgentVM` merged all of them. A list it had to keep in step with ours by hand.
 */
import { describe, it, expect } from 'bun:test'
import { s } from 'tosijs-schema'
import { transpile } from '../lang/index'
import { AgentVM, coreAtoms, defineAtom, EFFECTFUL_CORE_OPS } from './ast'

const PURE = transpile(
  `function f(input: { xs: [1] }) { const n = input.xs.length\n return { n } }`
).ast
const FETCH = transpile(
  `function f(input: { u: '' }) { const r = httpFetch({ url: input.u })\n return { r } }`
).ast

describe('coreAtoms', () => {
  it('defaults to every core atom', () => {
    expect(Object.keys(new AgentVM().atoms).sort()).toEqual(
      Object.keys(coreAtoms).sort()
    )
  })

  it("'pure' keeps exactly the core atoms that touch no capability", async () => {
    const vm = new AgentVM({}, { coreAtoms: 'pure' })
    const kept = Object.keys(vm.atoms)
    for (const op of EFFECTFUL_CORE_OPS) expect(kept).not.toContain(op)
    expect(kept.length).toBe(
      Object.keys(coreAtoms).length - EFFECTFUL_CORE_OPS.length
    )
    expect((await vm.run(PURE, { input: { xs: [1, 2] } })).result).toEqual({
      n: 2,
    })
    const r = await vm.run(
      FETCH,
      { input: { u: 'https://example.com' } },
      { context: { allowedFetchDomains: ['example.com'] } }
    )
    expect(String(r.error?.message)).toMatch(/Unknown Atom: httpFetch/)
  })

  it('a list keeps exactly those, plus the host atoms', () => {
    const echo = defineAtom(
      'echo',
      s.object({ v: s.any }),
      s.any,
      async ({ v }) => v,
      { effects: 'pure' }
    )
    const vm = new AgentVM(
      { echo },
      { coreAtoms: ['seq', 'return', 'constSet'] }
    )
    expect(Object.keys(vm.atoms).sort()).toEqual(
      ['constSet', 'echo', 'return', 'seq'].sort()
    )
  })

  it('a host atom of an excluded name is the one the VM runs', async () => {
    const storeProcedure = defineAtom(
      'storeProcedure',
      s.object({ ast: s.any }),
      s.string,
      async () => 'refused by this host',
      { effects: 'pure' }
    )
    const vm = new AgentVM({ storeProcedure }, { coreAtoms: 'pure' })
    expect(vm.atoms.storeProcedure).toBe(storeProcedure as any)
  })

  it('refuses a bad choice where the VM is built', () => {
    const bad: Array<[unknown, RegExp]> = [
      [['return'], /must include 'seq'/],
      [['seq', 'nope'], /'nope', which is not a core atom/],
      [['seq', 'toString'], /'toString', which is not a core atom/],
      ['some', /must be 'all', 'pure' or a list/],
      [{ seq: true }, /must be 'all', 'pure' or a list/],
    ]
    for (const [choice, why] of bad)
      expect(() => new AgentVM({}, { coreAtoms: choice as any })).toThrow(why)
    expect(() => new AgentVM({}, null as any)).toThrow(
      /options must be an object/
    )
  })

  it('the default run timeout is derived from the atoms the VM has', () => {
    // httpFetch's 30s timeout set the floor-plus; without it the floor (60s) stands.
    expect(new AgentVM({}, { coreAtoms: 'pure' }).defaultRunTimeout).toBe(
      60_000
    )
  })
})
