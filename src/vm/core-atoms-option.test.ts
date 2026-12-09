/**
 * `new AgentVM(atoms, { coreAtoms })`: a host chooses which core atoms its VM has (#4897).
 *
 * tosijs-platform shadowed every non-pure core atom with a refusal, one by one, because every
 * `AgentVM` merged all of them. A list it had to keep in step with ours by hand.
 *
 * Since 0.15 the choice a host does not make is the safe one (#5018): a VM built with no
 * options has the PURE core, and every atom that reaches a capability or has an effect outside
 * the run is one its host named.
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
  const PURE_OPS = Object.keys(coreAtoms)
    .filter((op) => !(EFFECTFUL_CORE_OPS as readonly string[]).includes(op))
    .sort()

  it('defaults to the pure core: no atom that reaches a capability', async () => {
    const vm = new AgentVM()
    expect(Object.keys(vm.atoms).sort()).toEqual(PURE_OPS)
    expect(Object.keys(new AgentVM({}, {}).atoms).sort()).toEqual(PURE_OPS)
    expect(
      Object.keys(new AgentVM({}, { coreAtoms: undefined }).atoms).sort()
    ).toEqual(PURE_OPS)
    for (const op of EFFECTFUL_CORE_OPS) expect(vm.atoms).not.toHaveProperty(op)
    // and a capability the host hands over does not bring its atom with it
    const r = await vm.run(
      FETCH,
      { input: { u: 'https://example.com' } },
      {
        capabilities: { fetch: async () => ({ ok: true }) } as any,
        context: { allowedFetchDomains: ['example.com'] },
      }
    )
    expect(String(r.error?.message)).toMatch(/Unknown Atom: httpFetch/)
  })

  it("'all' is every core atom", () => {
    expect(
      Object.keys(new AgentVM({}, { coreAtoms: 'all' }).atoms).sort()
    ).toEqual(Object.keys(coreAtoms).sort())
  })

  it("a list that starts from 'pure' adds the atoms it names", async () => {
    // neither word names an atom, so neither can be mistaken for one
    expect(coreAtoms).not.toHaveProperty('pure')
    expect(coreAtoms).not.toHaveProperty('all')
    const vm = new AgentVM({}, { coreAtoms: ['pure', 'httpFetch', 'storeGet'] })
    expect(Object.keys(vm.atoms).sort()).toEqual(
      [...PURE_OPS, 'httpFetch', 'storeGet'].sort()
    )
    // wherever in the list it is written, and written twice
    expect(
      Object.keys(
        new AgentVM({}, { coreAtoms: ['httpFetch', 'pure', 'pure'] }).atoms
      ).sort()
    ).toEqual([...PURE_OPS, 'httpFetch'].sort())
    expect(
      Object.keys(new AgentVM({}, { coreAtoms: ['pure'] }).atoms).sort()
    ).toEqual(PURE_OPS)
    // a pure atom named again is the same atom
    expect(
      Object.keys(new AgentVM({}, { coreAtoms: ['pure', 'seq'] }).atoms).sort()
    ).toEqual(PURE_OPS)
    let asked = ''
    const r = await vm.run(
      FETCH,
      { input: { u: 'https://example.com/x' } },
      {
        capabilities: {
          fetch: async (url: string) => ((asked = url), { ok: true }),
        } as any,
        context: { allowedFetchDomains: ['example.com'] },
      }
    )
    expect(r.error).toBeUndefined()
    expect(asked).toBe('https://example.com/x')
    expect(() => new AgentVM({}, { coreAtoms: ['pure', 'nope'] })).toThrow(
      /'nope', which is not a core atom/
    )
  })

  it('a missing atom is named as one the VM was built without, if it is a core atom', async () => {
    const said = async (source: string, vm = new AgentVM()) =>
      String((await vm.run(transpile(source).ast, {})).error?.message)
    expect(
      await said(
        `function f() { const r = httpFetch({ url: 'https://example.com' })\n return { r } }`
      )
    ).toBe(
      'Unknown Atom: httpFetch (a core atom this VM was built without: name it in coreAtoms)'
    )
    // a name that is no core atom gets no such advice
    expect(
      await said(`function f() { const r = nope({ a: 1 })\n return { r } }`)
    ).toBe('Unknown Atom: nope')
    // nor does an inherited name, which is no atom at all
    expect(
      await said(
        `function f() { const r = hasOwnProperty({ a: 1 })\n return { r } }`
      )
    ).toBe('Unknown Atom: hasOwnProperty')
  })

  it("the transpiler refuses a core atom the VM lacks, given the VM's atoms", () => {
    const source = `function f(input: { u: '' }) { const r = httpFetch({ url: input.u })\n return { r } }`
    const refusal = (atoms: Record<string, any>) => {
      try {
        transpile(source, { atoms })
        return undefined
      } catch (e) {
        return String((e as Error).message)
      }
    }
    // the default VM's atoms are a whole set (they include seq), and httpFetch is not in it
    expect(refusal(new AgentVM().atoms)).toMatch(
      /'httpFetch' is a core atom this VM does not have\. .*coreAtoms: \['pure', 'httpFetch'\]/
    )
    expect(
      refusal(
        new AgentVM({}, { coreAtoms: ['seq', 'return', 'constSet'] }).atoms
      )
    ).toMatch(/'httpFetch' is a core atom this VM does not have/)
    // a VM that has it, however it came by it
    expect(refusal(new AgentVM({}, { coreAtoms: 'all' }).atoms)).toBeUndefined()
    expect(
      refusal(new AgentVM({}, { coreAtoms: ['pure', 'httpFetch'] }).atoms)
    ).toBeUndefined()
    // the host's own atoms alone are not a VM's whole set, so they say nothing about the core
    const echo = defineAtom(
      'echo',
      s.object({ v: s.any }),
      s.any,
      async ({ v }) => v,
      {
        effects: 'pure',
      }
    )
    expect(refusal({ echo })).toBeUndefined()
    expect(refusal({})).toBeUndefined()
    // and with no atoms given there is nothing to check against
    expect(() => transpile(source)).not.toThrow()
    // a pure atom is on every VM that has the pure core
    expect(() =>
      transpile(
        `function f(input: { xs: [1] }) { return { n: input.xs.length } }`,
        {
          atoms: new AgentVM().atoms,
        }
      )
    ).not.toThrow()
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
      [['all'], /'all', which is not a core atom/],
      [['pure', 'all'], /'all', which is not a core atom/],
      [[], /must include 'seq'/],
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
