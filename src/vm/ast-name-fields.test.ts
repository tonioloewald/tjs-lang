/**
 * A name or key an AST supplies is a string, or it is refused before it is used (0.14.4
 * security review).
 *
 * Used as a property key, a non-string was converted: an array `['__proto__']` became
 * `'__proto__'` past every guard (a scope's prototype replaced, a `const` reassigned), and a
 * shared-reference array (`d = [d, d]`, k levels) was expanded per path to build its string,
 * outside every budget: about 15 fuel for gigabytes of host memory. Interpolated into a message
 * or stringified for one, the same.
 *
 * Each row puts a 24-level DAG in one field of an AST a guest builds for agentRun's inline route
 * (no capability needed), from transpile() output, and asserts a refusal naming the field,
 * cheaply. Fields not listed take no name (steps, expressions), or are checked elsewhere.
 */
import { describe, it, expect } from 'bun:test'
import { transpile } from '../lang/index'
import { AgentVM } from './ast'

const FIELDS: Record<string, [string, RegExp]> = {
  'an object node key': [
    `{ op: 'seq', steps: [ { op: 'evaluate', value: { $expr: 'object', properties: [ { key: d, value: 1 } ] } } ] }`,
    /An object key must be a string/,
  ],
  'a varSet key': [
    `{ op: 'seq', steps: [ { op: 'varSet', key: d, value: 1 } ] }`,
    /A name or key must be a string/,
  ],
  "a step's op": [`{ op: 'seq', steps: [ { op: d } ] }`, /op must be a string/],
  // 0.14.5 pre-release review: it answered with the host engine's TypeError text
  "varGet's key": [
    `{ op: 'seq', steps: [ { op: 'varGet', key: d } ] }`,
    /varGet's key must be a string, got an array/,
  ],
  'an identifier': [
    `{ op: 'seq', steps: [ { op: 'evaluate', value: { $expr: 'ident', name: d } } ] }`,
    /An identifier must be a string/,
  ],
  "a step's result": [
    `{ op: 'seq', steps: [ { op: 'evaluate', value: 1, result: d } ] }`,
    /A name or key must be a string/,
  ],
  'a method': [
    `{ op: 'seq', steps: [ { op: 'evaluate', value: { $expr: 'methodCall', object: 'x', method: d, arguments: [] } } ] }`,
    /must be a string/,
  ],
  'a callee': [
    `{ op: 'seq', steps: [ { op: 'evaluate', value: { $expr: 'call', callee: d, arguments: [] } } ] }`,
    /A callee must be a string/,
  ],
  'an expression type': [
    `{ op: 'seq', steps: [ { op: 'evaluate', value: { $expr: d } } ] }`,
    /An expression type must be a string/,
  ],
  "try's catchParam": [
    `{ op: 'seq', steps: [ { op: 'try', try: [ { op: 'Error', args: ['boom'] } ], catch: [], catchParam: d } ] }`,
    /catchParam must be a string/,
  ],
  "callLocal's name": [
    `{ op: 'seq', helpers: {}, steps: [ { op: 'callLocal', name: d, args: [] } ] }`,
    /callLocal's name must be a string/,
  ],
  "map's as": [
    `{ op: 'seq', steps: [ { op: 'map', items: [1], as: d, steps: [] } ] }`,
    /A name or key must be a string/,
  ],
  'the $ajs version': [
    `{ op: 'seq', $ajs: d, steps: [] }`,
    /\$ajs. field is present but unreadable \(<an array>\)/,
  ],
}

const program = (child: string) =>
  transpile(`function f() {
  let d = ['xxxxxxxx']
  let i = 0
  while (i < 24) { d = [d, d]; i = i + 1 }
  const child = ${child}
  const r = agentRun({ agentId: child, input: {} })
  return { r }
}`).ast

describe('every name field of a guest-built AST takes only a string', () => {
  for (const [field, [child, why]] of Object.entries(FIELDS))
    it(field, async () => {
      const t = performance.now()
      const r = await new AgentVM({}, { coreAtoms: 'all' }).run(
        program(child),
        {},
        { fuel: 1000, maxHeapBytes: 4 * 1024 * 1024 }
      )
      expect(String(r.error?.message)).toMatch(why)
      // Measured: a few ms. Converted, 2^24 paths: seconds and GBs.
      expect(performance.now() - t).toBeLessThan(1000)
    })
})

describe('the same rule at the other key sinks', () => {
  it("pick's keys", async () => {
    const r = await new AgentVM({}, { coreAtoms: 'all' }).run(
      transpile(`function f() {
  let d = ['x']
  let i = 0
  while (i < 24) { d = [d, d]; i = i + 1 }
  const r = pick({ obj: {}, keys: [d] })
  return { r }
}`).ast,
      {},
      { fuel: 1000 }
    )
    expect(String(r.error?.message)).toMatch(/pick's key must be a string/)
  })

  it("filter's example is converted within the schema node cap", async () => {
    const t = performance.now()
    const r = await new AgentVM({}, { coreAtoms: 'all' }).run(
      transpile(`function f() {
  let d = { a: 1 }
  let i = 0
  while (i < 24) { d = { a: d, b: d }; i = i + 1 }
  const r = filter(1, d)
  return { r }
}`).ast,
      {},
      { fuel: 1000 }
    )
    expect(String(r.error?.message)).toMatch(/too large for a schema/)
    expect(performance.now() - t).toBeLessThan(1000)
  })

  it('an array key cannot replace a scope prototype or reassign a const', async () => {
    // HAND-BUILT: the transpiler never writes a non-string key; a guest's AST can.
    for (const steps of [
      [{ op: 'varSet', key: ['__proto__'], value: { injected: 1 } }],
      [
        { op: 'constSet', key: 'c', value: 1 },
        { op: 'varAssign', key: ['c'], value: 2 },
      ],
    ]) {
      const r = await new AgentVM({}, { coreAtoms: 'all' }).run(
        { $ajs: 2, op: 'seq', steps } as any,
        {}
      )
      expect(String(r.error?.message)).toMatch(/A name or key must be a string/)
    }
  })
})
