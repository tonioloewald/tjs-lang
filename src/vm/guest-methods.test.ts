/**
 * The compiler and the VM have the same idea of which methods there are. `GUEST_METHODS` is ours, the
 * method table is tosijs-vm's, and it doesn't export it: so each name is tried on the VM.
 */
import { describe, it, expect } from 'bun:test'
import { GUEST_METHODS } from './guest-methods'
import { AgentVM } from './ast'

/** Every method name JavaScript has on what a program can hold, and ours. */
const names = new Set<string>(GUEST_METHODS)
for (const of of [
  String,
  Array,
  Number,
  Boolean,
  Date,
  Set,
  Map,
  RegExp,
  Object,
  Function, // prettier-ignore
])
  for (const o of [of, of.prototype])
    for (const n of Object.getOwnPropertyNames(o)) names.add(n)
for (const o of [Math, JSON])
  for (const n of Object.getOwnPropertyNames(o)) names.add(n)

/** On `null`, a method that exists says what it was called on, and one that doesn't says that. */
async function exists(method: string): Promise<boolean> {
  const call = {
    $expr: 'methodCall',
    object: { $expr: 'literal', value: null },
    method,
    arguments: [],
  }
  const program: any = {
    op: 'seq',
    $ajs: 2,
    steps: [{ op: 'return', value: { call } }],
  }
  const { error } = await new AgentVM().run(program)
  return error?.message === `Cannot call method '${method}' on null`
}

describe('GUEST_METHODS is the method table of tosijs-vm', () => {
  it('has every method the VM has, and no other', async () => {
    const there: string[] = []
    for (const n of names) if (await exists(n)) there.push(n)
    expect(names.size).toBeGreaterThan(GUEST_METHODS.size + 50)
    expect(there.sort()).toEqual([...GUEST_METHODS].sort())
  })
})
