/**
 * No slot of an AST, no capability return and no input of a battery we ship turns a
 * shared-reference value into a string before a charge (0.14.5 pre-release review B1 and
 * re-review R1; the H2 class of the 0.14.4 security review).
 *
 * A guest DAG (`d = [d, d]`, k levels) is k objects and 2^k paths. Any slot the VM converts to a
 * string (a name used as a key, a value interpolated into a message) expands it per path, in one
 * synchronous call no budget sees. 0.14.5's first pass fixed the slots a hand-written list named,
 * and the pre-release review found five more. So this test lists NOTHING by hand. Its slots are:
 *   - every field of every ExprNode kind, PARSED from the type in runtime.ts, and
 *   - every declared input of every core atom, from CORE_ATOM_INPUTS (generated from coreAtoms),
 *   - plus the step fields every step has (`op`, `result`) and the `$kind: 'arg'` value node,
 *   - every core atom against capabilities whose every data-bearing method RETURNS a DAG (bare, in
 *     an object under every field name the VM reads, in an array): data a guest wrote comes back
 *     from a store, and `cache` compared a stored `_exp` with `<` (re-review R1),
 *   - every battery atom against the REAL `createBatteries()` store, with DAGs in nested fields
 *     (`doc.embedding`): the store we ship multiplied a guest's embedding (re-review R1).
 * The verdict is by SCALE, not a wall-clock constant: a row that is slow at k=23 (8M paths) runs
 * again at k=20, and fails when the deeper run is 3× slower or more. A conversion is linear in the
 * paths; everything else here is linear in the objects (k), so it does not depend on the machine.
 */
import { describe, it, expect } from 'bun:test'
import ts from 'typescript'
import { readFileSync } from 'fs'
import { join } from 'path'
import { AgentVM } from './vm'
import { CORE_ATOM_INPUTS } from './core-atom-inputs'
import { batteryAtoms } from '../batteries/atoms'
import { createProcedureStore } from './procedure-store'
import { coreAtoms } from './runtime'
import { capabilityCalls, FILES } from './capability-calls.probe'
import { systemClock, systemRandom } from './system-sources'

const dag = (k: number) => {
  let d: unknown = ['xxxxxxxx']
  for (let i = 0; i < k; i++) d = [d, d]
  return d
}
const D = dag(23)
const D20 = dag(20)
/** Below this at k=23 a row passes without the scale check. It was 150 ms, and a planted
 * `JSON.stringify` of a DAG (131 ms at k=23, 18 ms at k=20) passed under it (re-review 2, M1);
 * a clean row is a few ms at both depths, so the ratio decides from here up. Outbound SIZE is
 * checked by `egress-expansion.test.ts`, whose verdict does not depend on time at all. */
const FAST_MS = 50

/** Every `kind.field` of the ExprNode union, parsed (the same parse as ast-data-doors). */
function exprNodeFields(): Array<[string, string]> {
  const path = join(import.meta.dir, 'runtime.ts')
  const sf = ts.createSourceFile(
    path,
    readFileSync(path, 'utf8'),
    ts.ScriptTarget.Latest,
    true
  )
  const out: Array<[string, string]> = []
  sf.forEachChild((node) => {
    if (!ts.isTypeAliasDeclaration(node) || node.name.text !== 'ExprNode')
      return
    if (!ts.isUnionTypeNode(node.type)) return
    for (const member of node.type.types) {
      if (!ts.isTypeLiteralNode(member)) continue
      let kind = ''
      const fields: string[] = []
      for (const m of member.members) {
        if (!ts.isPropertySignature(m) || !m.name) continue
        const name = m.name.getText(sf)
        if (name === '$expr') kind = m.type!.getText(sf).replace(/'/g, '')
        else fields.push(name)
      }
      for (const f of fields) out.push([kind, f])
    }
  })
  return out
}

const L = { $expr: 'literal', value: 1 }
/** A minimal well-formed node of each kind; the slot under test replaces one field. */
const MINIMAL: Record<string, Record<string, unknown>> = {
  literal: { value: 1 },
  ident: { name: 'x' },
  member: { object: { $expr: 'ident', name: 'o' }, property: 'a' },
  binary: { op: '+', left: L, right: L },
  unary: { op: '-', argument: L },
  logical: { op: '&&', left: L, right: L },
  conditional: { test: L, consequent: L, alternate: L },
  array: { elements: [L] },
  object: { properties: [{ key: 'a', value: L }] },
  call: { callee: 'parseInt', arguments: [{ $expr: 'literal', value: '1' }] },
  methodCall: {
    object: { $expr: 'literal', value: 'abc' },
    method: 'toUpperCase',
    arguments: [],
  },
  regex: { pattern: 'a', flags: '' },
}

/** A plausible value for a core atom input, by name, so the slot under test is reached. */
function plausible(name: string): unknown {
  if (/^(steps|try|catch|then|else|body|do)$/.test(name)) return []
  if (/^(condition|test)$/.test(name)) return { $expr: 'literal', value: false }
  if (/^(items|args|keys|vector|queryVector|elements|tools)$/.test(name))
    return []
  if (/^(input|obj|options|filter|schema|context|headers)$/.test(name))
    return {}
  return 'k'
}

const capabilities = {
  clock: systemClock,
  random: systemRandom,
  llm: { predict: async () => 'a', embed: async () => [1] },
  fetch: async () => ({ ok: true, status: 200, body: '' }),
  agent: { run: async () => ({}) },
  procedures: createProcedureStore(),
  llmBattery: {
    predict: async () => ({ content: 'a' }),
    embed: async () => [1],
  },
  vector: { embed: async () => [1] },
  code: { transpile: () => ({ op: 'seq', steps: [] }) },
}

/** The DAG as a guest VALUE: an expression that resolves to it (`d`, a run argument). A slot
 * holding an expression gets the value it names, which no AST check sees. */
const V = { $expr: 'ident', name: 'd' }

async function timedAt(
  build: (d: unknown) => { steps: unknown[]; caps?: object },
  d: unknown,
  vm: AgentVM
): Promise<number> {
  const { steps, caps } = build(d)
  const t = performance.now()
  await vm.run(
    { $ajs: 2, op: 'seq', steps } as any,
    {
      d,
      ast: { $ajs: 2, op: 'seq', steps: [] },
      pred: { key: 'k', canonical: 'x => true', entry: 'f' },
    },
    {
      fuel: 10_000,
      timeoutMs: 20_000,
      maxHeapBytes: 16 * 1024 * 1024,
      capabilities: caps ?? capabilities,
    }
  )
  return performance.now() - t
}

/** How long a run with a k=23 DAG took, if it grows with the paths; undefined if it does not. */
async function expands(
  build: (d: unknown) => { steps: unknown[]; caps?: object },
  vm: AgentVM = new AgentVM({}, { coreAtoms: 'all' })
): Promise<number | undefined> {
  // A run that grows with the paths does so every time it is taken; one the machine made slow
  // (a collection, a busy shared runner: 231 ms once on GitHub's, for a slot that takes 2) does
  // not. So a slow reading counts only if it comes back slow twice more.
  let slow: number | undefined
  for (let reading = 0; reading < 3; reading++) {
    const t23 = await timedAt(build, D, vm)
    if (t23 < FAST_MS) return undefined
    const t20 = await timedAt(build, D20, vm)
    if (t23 < 3 * t20) return undefined
    slow = Math.round(t23)
  }
  return slow
}

/** The old shape: steps holding the DAG (built per depth) or the `d` reference. */
const timed = async (
  stepsFor: (d: unknown) => unknown[],
  vm?: AgentVM
): Promise<number> => {
  const ms = await expands((d) => ({ steps: stepsFor(d) }), vm)
  return ms ?? 0
}
const LIMIT_MS = 0 // `timed` returns 0 unless the run grows with the path count

describe('a shared-reference value in any AST slot is never expanded', () => {
  it('every ExprNode field (parsed from the type)', async () => {
    const fields = exprNodeFields()
    expect(fields.length).toBeGreaterThan(20) // apparatus
    const slow: string[] = []
    for (const [kind, field] of fields)
      for (const form of ['data', 'value'] as const) {
        const ms = await timed((d) => [
          {
            op: 'evaluate',
            value: {
              $expr: kind,
              ...MINIMAL[kind],
              [field]: form === 'data' ? d : V,
            },
          },
        ])
        if (ms > LIMIT_MS) slow.push(`${kind}.${field} (${form}): ${ms} ms`)
      }
    // and the nested name slots: an object node's property key
    const keyMs = await timed((d) => [
      {
        op: 'evaluate',
        value: { $expr: 'object', properties: [{ key: d, value: L }] },
      },
    ])
    if (keyMs > LIMIT_MS) slow.push(`object.properties[].key: ${keyMs} ms`)
    expect(slow).toEqual([])
  }, 120_000)

  it("the value node { $kind: 'arg', path }", async () => {
    const ms = await timed((d) => [
      { op: 'evaluate', value: { $kind: 'arg', path: d } },
    ])
    expect(ms).toBe(0)
  })

  it('every input of every core atom (CORE_ATOM_INPUTS), and every step’s op and result', async () => {
    const atoms = Object.entries(CORE_ATOM_INPUTS)
    expect(atoms.length).toBeGreaterThan(40) // apparatus
    const slow: string[] = []
    for (const [op, { keys }] of atoms) {
      for (const slot of [...(keys ?? []), 'result']) {
        const ms = await timed((d) => {
          const step: Record<string, unknown> = { op }
          for (const k of keys ?? []) step[k] = plausible(k)
          step[slot] = d
          return [step]
        })
        if (ms > LIMIT_MS) slow.push(`${op}.${slot}: ${ms} ms`)
      }
      // the slot ALONE, the other inputs omitted: a placeholder can fail validation before the
      // slot under test is reached (random's format sat behind its other inputs)
      for (const slot of keys ?? [])
        for (const form of ['data', 'value'] as const) {
          const alone = await timed((d) => [
            { op, [slot]: form === 'data' ? d : V },
          ])
          if (alone > LIMIT_MS)
            slow.push(`${op}.${slot} (alone, ${form}): ${alone} ms`)
          const ms = await timed((d) => {
            const full: Record<string, unknown> = { op }
            for (const k of keys ?? []) full[k] = plausible(k)
            full[slot] = form === 'data' ? d : V
            return [full]
          })
          if (ms > LIMIT_MS) slow.push(`${op}.${slot} (${form}): ${ms} ms`)
        }
      // an input given as an ARRAY of names or a record of paths (varsImport, varsExport)
      for (const slot of keys ?? [])
        for (const shape of ['[D]', '{a: D}', 'nested values'] as const) {
          const ms = await timed((d) => {
            const step: Record<string, unknown> = { op }
            for (const k of keys ?? []) step[k] = plausible(k)
            step[slot] =
              shape === '[D]' ? [d] : shape === '{a: D}' ? { a: d } : wideNode()
            return [step]
          })
          if (ms > LIMIT_MS) slow.push(`${op}.${slot} (${shape}): ${ms} ms`)
        }
    }
    const opMs = await timed((d) => [{ op: d }])
    if (opMs > LIMIT_MS) slow.push(`step.op: ${opMs} ms`)
    expect(slow).toEqual([])
  }, 300_000)
})

/**
 * Inputs that PASS an atom's own checks, from its declared input schema (required keys only), so a
 * step reaches the code behind them. Placeholder names (`plausible`) failed validation first:
 * `cache({ ttlMs: 'k' })` is refused before the store is read, and a re-review found the matrix
 * passing on a tree where the sink was live.
 */
function exampleFor(name: string, schema: any): unknown {
  if (/^(steps|try|catch|then|else|body|do)$/.test(name)) return []
  if (/^(condition|test)$/.test(name)) return { $expr: 'literal', value: false }
  if (name === 'agentId') return 'proc_' + 'a'.repeat(32)
  if (/^(queryVector|vector)$/.test(name)) return [1, 0]
  const type = Array.isArray(schema?.type)
    ? schema.type.find((t: string) => t !== 'null')
    : schema?.type
  if (type === 'string') return name === 'as' ? 'x' : 'k'
  if (type === 'number' || type === 'integer')
    return Math.max(1, schema?.minimum ?? 1)
  if (type === 'boolean') return false
  if (type === 'array') return []
  if (type === 'object') return {}
  return 'k'
}
function inputsOf(atom: any): Record<string, unknown> {
  const schema = atom?.inputSchema?.schema ?? atom?.inputSchema ?? {}
  const out: Record<string, unknown> = {}
  for (const k of schema.required ?? [])
    out[k] = exampleFor(k, schema.properties?.[k])
  return out
}

/**
 * Every field name the VM or a battery reads off data that came back from somewhere: a DAG under
 * each, so a capability return that a core atom inspects (as `cache` reads `_exp`) is reached.
 */
const FIELDS = [
  '_exp',
  'val',
  'value',
  'result',
  'content',
  'embedding',
  'text',
  'id',
  'ast',
  'op',
  'steps',
  'status',
  'body',
  'ok',
  'headers',
  'role',
  'tool_calls',
  'error',
  'message',
]
const wide = (d: unknown) => Object.fromEntries(FIELDS.map((f) => [f, d]))
/** The same, as a guest builds it: an object node whose every field is the shared VALUE `d` (a
 * literal DAG is refused by the membrane before any atom body runs, and charged). */
const wideNode = () => ({
  $expr: 'object',
  properties: FIELDS.map((key) => ({ key, value: V })),
})

/** Capabilities whose every data-bearing method returns `shape`. The clock and the random source
 * stay real: they are the host's own numbers, never data a guest wrote. */
/** Every capability method the inbound matrix invoked (checked against the parsed call sites). */
const returnedFrom = new Set<string>()
function returning(shape: unknown) {
  const giving = (name: string) => async () => {
    returnedFrom.add(name)
    return shape
  }
  const give = giving('?')
  void give
  return {
    clock: systemClock,
    random: systemRandom,
    store: {
      get: giving('get'),
      set: giving('set'),
      query: giving('query'),
      queryPredicate: giving('queryPredicate'),
      vectorSearch: giving('vectorSearch'),
      createCollection: giving('createCollection'),
      vectorAdd: giving('vectorAdd'),
    },
    procedures: {
      put: giving('put'),
      get: giving('get'),
      delete: giving('delete'),
      sweep: giving('sweep'),
    },
    llm: { predict: giving('predict'), embed: giving('embed') },
    agent: { run: giving('run') },
    xml: { parse: giving('parse') },
    code: {
      transpile: () => {
        returnedFrom.add('transpile')
        return shape
      },
    },
    fetch: giving('fetch'),
    llmBattery: { predict: giving('predict'), embed: giving('embed') },
    vector: { embed: giving('embed') },
  }
}

const TOKEN = 'proc_' + 'a'.repeat(32)
const INBOUND_REACH: Array<[string, unknown[]]> = [
  [
    'agentRun (a remote agent)',
    [{ op: 'agentRun', agentId: 'remote', input: {} }],
  ],
  [
    'storeQueryWhere',
    [
      {
        op: 'storeQueryWhere',
        collection: 'k',
        predicate: { $expr: 'ident', name: 'pred' },
        limit: 1,
      },
    ],
  ],
  [
    'storeProcedure',
    [{ op: 'storeProcedure', ast: { $expr: 'ident', name: 'ast' } }],
  ],
  ['releaseProcedure', [{ op: 'releaseProcedure', token: TOKEN }]],
  ['storeVectorize', [{ op: 'storeVectorize', text: 'k' }]],
  ['storeCreateCollection', [{ op: 'storeCreateCollection', collection: 'k' }]],
  [
    'storeVectorAdd',
    [
      {
        op: 'storeVectorAdd',
        collection: 'k',
        doc: { id: 'a', embedding: [1, 0] },
      },
    ],
  ],
]

/** An object node whose `field` holds the run argument `d` (a shared value, as a guest holds it). */
const holding = (field: string, rest: Record<string, unknown> = {}) => ({
  $expr: 'object',
  properties: [
    { key: field, value: V },
    ...Object.entries(rest).map(([key, value]) => ({
      key,
      value: { $expr: 'literal', value },
    })),
  ],
})

describe('a shared-reference value a capability RETURNS is never expanded (re-review R1)', () => {
  it("cache, given an entry a guest wrote itself (through the run's default store)", async () => {
    // the DAG reaches the store as a VALUE (a literal is refused by the membrane, and charged)
    const ms = await expands(() => ({
      steps: [
        {
          op: 'storeSet',
          key: 'cache:k',
          value: holding('_exp', { val: 1 }),
        },
        { op: 'cache', key: 'k', steps: [] },
      ],
      caps: { clock: systemClock, random: systemRandom },
    }))
    expect(ms).toBeUndefined()
  })

  it('every core and battery atom, against every data-bearing capability returning a DAG in each shape', async () => {
    const vm = new AgentVM(batteryAtoms, { coreAtoms: 'all' })
    const atoms = [
      ...Object.entries(coreAtoms as Record<string, any>),
      ...Object.entries(batteryAtoms as Record<string, any>),
    ]
    expect(atoms.length).toBeGreaterThan(40) // apparatus
    const slow: string[] = []
    for (const [shapeName, shapeOf] of [
      ['bare', (d: unknown) => d],
      ['wide object', wide],
      ['array of wide objects', (d: unknown) => [wide(d)]],
      ['array', (d: unknown) => [d]],
    ] as const) {
      for (const [op, atom] of atoms) {
        if (op === 'seq') continue
        const ms = await expands(
          (d) => ({
            steps: [{ op, ...inputsOf(atom) }],
            caps: returning((shapeOf as (d: unknown) => unknown)(d)),
          }),
          vm
        )
        if (ms !== undefined) slow.push(`${op} (${shapeName}): ${ms} ms`)
      }
      // programs that reach the methods no generic step reaches (a remote agent, a predicate
      // query, the procedure store's put and delete)
      for (const [label, steps] of INBOUND_REACH) {
        const ms = await expands(
          (d) => ({
            steps,
            caps: returning((shapeOf as (d: unknown) => unknown)(d)),
          }),
          vm
        )
        if (ms !== undefined) slow.push(`${label} (${shapeName}): ${ms} ms`)
      }
    }
    expect(slow).toEqual([])
  }, 300_000)

  it('the matrix invoked every capability method the VM calls (parsed from its call sites)', () => {
    const called = new Set(
      FILES.filter((f) => !f.startsWith('atoms/browser'))
        .flatMap((f) => capabilityCalls(f))
        .map((c) => c.key.split('.').pop()!)
    )
    expect(called.size).toBeGreaterThan(10) // apparatus
    expect([...called].filter((m) => !returnedFrom.has(m))).toEqual([])
  })
})

describe('a shared-reference value in any battery input is never expanded', () => {
  it("the battery store's search, over a document a guest added (re-review R1)", async () => {
    const { createBatteries } = await import('../batteries')
    const vm = new AgentVM(batteryAtoms, { coreAtoms: 'all' })
    const ms = await expands(() => {
      const batteries = createBatteries()
      return {
        steps: [
          { op: 'storeCreateCollection', collection: 'k' },
          {
            op: 'storeVectorAdd',
            collection: 'k',
            doc: holding('embedding', { id: 'x' }),
          },
          // the query has the DAG's length (2), so it is compared, element by element
          { op: 'storeSearch', collection: 'k', queryVector: [1, 0] },
        ],
        caps: { ...capabilities, store: batteries.store },
      }
    }, vm)
    expect(ms).toBeUndefined()
  })

  it('every input of every battery atom, against the REAL battery store (and nested fields)', async () => {
    const { createBatteries } = await import('../batteries')
    const vm = new AgentVM(batteryAtoms, { coreAtoms: 'all' })
    const atoms = Object.entries(batteryAtoms as Record<string, any>)
    expect(atoms.length).toBeGreaterThan(3) // apparatus
    const slow: string[] = []
    for (const [op, atom] of atoms) {
      const keys = Object.keys(atom.inputSchema?.schema?.properties ?? {})
      for (const slot of keys)
        for (const [form, of] of [
          ['data', (d: unknown) => d],
          ['value', () => V],
          ['nested fields', wide],
          ['array of nested', (d: unknown) => [wide(d)]],
          ['nested values', wideNode],
          [
            'array of nested values',
            () => ({ $expr: 'array', elements: [wideNode()] }),
          ],
        ] as const) {
          const ms = await expands((d) => {
            const batteries = createBatteries()
            return {
              steps: [
                { op: 'storeCreateCollection', collection: 'k' },
                {
                  op: 'storeVectorAdd',
                  collection: 'k',
                  doc: { id: 'a', embedding: [1, 0] },
                },
                {
                  op,
                  ...inputsOf(atom),
                  [slot]: (of as (d: unknown) => unknown)(d),
                },
                // and search what the step may have added: a document is compared there
                { op: 'storeSearch', collection: 'k', queryVector: [1, 0] },
              ],
              caps: { ...capabilities, store: batteries.store },
            }
          }, vm)
          if (ms !== undefined) slow.push(`${op}.${slot} (${form}): ${ms} ms`)
        }
    }
    expect(slow).toEqual([])
  }, 300_000)
})
