/**
 * No capability is ever handed a value that expands past the membrane budget (0.14.5 re-review 2:
 * X1 and its guard gap M1).
 *
 * The outbound copy keeps shared references and charges each distinct object once, so a guest DAG
 * (`d = [d, d]`, k levels) crossed for a few fuel and a capability that serialized it built 2^k
 * copies: the LLM battery's request body (0.5 GB for ~113 fuel), the deployed functions' URL, a
 * host store. The door now refuses a cycle, and refuses a value whose copy (as the heap counts it)
 * plus what its sharing adds when serialized (`JsonMeasure`) passes `membraneMaxBytes` or what the
 * fuel can pay; the excess is billed. A value that shares nothing is held to its copy, not its JSON
 * size (a string of control characters is six times larger as JSON and crosses).
 *
 * The verdict here is SIZE, not time: spy capabilities measure the expanded size of every argument
 * they receive, across every core and battery atom with a DAG in every input slot, and the real
 * LLM battery runs against a spy `fetch` that measures its request. A time-only verdict passed a
 * fast 125 MB serialization. And the capability methods the VM calls are found by PARSING its call
 * sites; each must be exercised here, or listed with why it cannot be.
 */
import { describe, it, expect, afterAll } from 'bun:test'
import { AgentVM } from './vm'
import { coreAtoms } from './runtime'
// the spies measure with an INDEPENDENT oracle, never the function under test (re-review 3:
// measuring with expandedBytes itself could not see expandedBytes undercount a cycle)
import { oracleBytes } from './expansion-oracle.probe'
import { batteryAtoms } from '../batteries/atoms'
import { systemClock, systemRandom } from './system-sources'
import { capabilityCalls, FILES } from './capability-calls.probe'
import { getLLMCapability } from '../batteries/llm'

const BUDGET = 4 * 1024 * 1024 // the default membraneMaxBytes
const dag = (k: number) => {
  let d: unknown = ['xxxxxxxx']
  for (let i = 0; i < k; i++) d = [d, d]
  return d
}
const D = dag(23) // ~67 MB expanded
const V = { $expr: 'ident', name: 'd' }
const FIELDS = [
  'content',
  'text',
  'value',
  'embedding',
  'description',
  'name',
  'schema',
  'parameters',
  'body',
  'url',
  'id',
  'model',
]
const wideNode = () => ({
  $expr: 'object',
  properties: FIELDS.map((key) => ({ key, value: V })),
})
/** A cyclic DAG and its partner (re-review 3, Y2): measured by DFS order, one child order crossed
 * at 2.6 MB and expanded to 32 GB in a path-based serializer, the other was refused. */
const BIG = 'x'.repeat(500_000)
const CYC_A: any[] = ['a']
const CYC_B: any[] = [CYC_A, BIG]
CYC_A.push(CYC_B)
let CYC_D: unknown = CYC_A
for (let i = 0; i < 15; i++) CYC_D = [CYC_D, CYC_D]
const ident = (name: string) => ({ $expr: 'ident', name })
const FORMS: Array<[string, () => unknown]> = [
  ['value', () => V],
  [
    'cyclic DAG, then its partner',
    () => ({ $expr: 'array', elements: [ident('cd'), ident('cb')] }),
  ],
  [
    'partner, then cyclic DAG',
    () => ({ $expr: 'array', elements: [ident('cb'), ident('cd')] }),
  ],
  ['nested values', wideNode],
  ['array of nested', () => ({ $expr: 'array', elements: [wideNode()] })],
]

/** Inputs that pass an atom's own checks (required keys, from its schema). */
function exampleFor(name: string, schema: any): unknown {
  if (/^(steps|try|catch|then|else|body|do)$/.test(name)) return []
  if (/^(condition|test)$/.test(name)) return { $expr: 'literal', value: false }
  if (name === 'agentId') return 'remote-agent'
  if (name === 'url') return 'https://example.com/x'
  if (name === 'ast') return { $expr: 'ident', name: 'ast' }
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
const schemaOf = (atom: any) =>
  atom?.inputSchema?.schema ?? atom?.inputSchema ?? {}
function inputsOf(atom: any): Record<string, unknown> {
  const schema = schemaOf(atom)
  const out: Record<string, unknown> = {}
  for (const k of schema.required ?? [])
    out[k] = exampleFor(k, schema.properties?.[k])
  return out
}

/** Every method a spy saw, and the largest expanded argument any was handed (and where). */
const seen = new Set<string>()
let largest = { bytes: 0, where: '' }
let currentCase = ''
function spy(name: string, answer: (...a: any[]) => unknown) {
  return (...args: unknown[]) => {
    seen.add(name)
    for (const a of args) {
      const bytes = Math.min(oracleBytes(a, BUDGET), BUDGET + 1)
      if (bytes > largest.bytes)
        largest = { bytes, where: `${name} ← ${currentCase}` }
    }
    return answer(...args)
  }
}
const TOKEN = 'proc_' + 'a'.repeat(32)
function spies() {
  return {
    clock: systemClock,
    random: systemRandom,
    store: {
      get: spy('get', async () => undefined),
      set: spy('set', async () => {}),
      query: spy('query', async () => []),
      queryPredicate: spy('queryPredicate', async () => []),
      vectorSearch: spy('vectorSearch', async () => []),
      createCollection: spy('createCollection', async () => {}),
      vectorAdd: spy('vectorAdd', async () => {}),
    },
    procedures: {
      put: spy('put', async () => TOKEN),
      get: spy('get', async () => ({ $ajs: 2, op: 'seq', steps: [] })),
      delete: spy('delete', async () => true),
      sweep: spy('sweep', async () => 0),
    },
    llm: {
      predict: spy('predict', async () => 'ok'),
      embed: spy('embed', async () => [1, 0]),
    },
    agent: { run: spy('run', async () => ({})) },
    xml: { parse: spy('parse', async () => ({})) },
    code: { transpile: spy('transpile', () => ({ op: 'seq', steps: [] })) },
    fetch: spy('fetch', async () => ({ ok: true, status: 200, body: '' })),
    llmBattery: {
      predict: spy('predict', async () => ({ content: 'ok' })),
      embed: spy('embed', async () => [1, 0]),
    },
    vector: { embed: spy('embed', async () => [1, 0]) },
  }
}

/** What reached a spy in the REACH pass (a small `d`): the DAG pass is refused at the door, as it
 * should be, so it cannot show what the steps reach. */
const reached = new Set<string>()
async function runCase(
  vm: AgentVM,
  label: string,
  steps: unknown[],
  d: unknown = D
) {
  currentCase = label
  await vm.run(
    { $ajs: 2, op: 'seq', steps } as any,
    {
      d,
      cd: CYC_D,
      cb: CYC_B,
      ast: { $ajs: 2, op: 'seq', steps: [] },
      pred: { key: 'k', canonical: 'x => true', entry: 'f' },
    },
    {
      fuel: 10_000,
      timeoutMs: 20_000,
      maxHeapBytes: 64 * 1024 * 1024,
      capabilities: spies(),
      context: { allowedFetchDomains: ['example.com'] },
    }
  )
}

/** Programs that reach a capability method no generic step reaches. */
const REACH: Array<[string, unknown[]]> = [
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
    'storeQueryWhere (d in the predicate)',
    [
      {
        op: 'storeQueryWhere',
        collection: 'k',
        predicate: {
          $expr: 'object',
          properties: [
            {
              key: 'canonical',
              value: { $expr: 'literal', value: 'x => true' },
            },
            { key: 'ast', value: V },
            { key: 'entry', value: V },
          ],
        },
        limit: 1,
      },
    ],
  ],
  ['storeProcedure', [{ op: 'storeProcedure', ast: V }]],
  [
    'storeProcedure (an AST)',
    [{ op: 'storeProcedure', ast: { $expr: 'ident', name: 'ast' } }],
  ],
  ['releaseProcedure', [{ op: 'releaseProcedure', token: TOKEN }]],
  ['agentRun (token)', [{ op: 'agentRun', agentId: TOKEN, input: V }]],
  ['clearExpiredProcedures', [{ op: 'clearExpiredProcedures' }]],
  ['storeVectorize', [{ op: 'storeVectorize', text: V }]],
]

describe('no capability is handed more than the membrane budget, expanded', () => {
  const vm = new AgentVM(batteryAtoms, { coreAtoms: 'all' })
  const atoms = [
    ...Object.entries(coreAtoms as Record<string, any>),
    ...Object.entries(batteryAtoms as Record<string, any>),
  ].filter(([op]) => op !== 'seq')

  const everyCase = async (d: unknown) => {
    for (const [op, atom] of atoms) {
      // the atom with valid inputs alone, then with each slot replaced
      await runCase(vm, `${op} (as is)`, [{ op, ...inputsOf(atom) }], d)
      const slots = Object.keys(schemaOf(atom).properties ?? {})
      for (const slot of slots)
        for (const [form, of] of FORMS)
          await runCase(
            vm,
            `${op}.${slot} (${form})`,
            [{ op, ...inputsOf(atom), [slot]: of() }],
            d
          )
    }
    for (const [label, steps] of REACH) await runCase(vm, label, steps, d)
  }

  it('the REACH pass: the same steps with a small value reach every capability method', async () => {
    expect(atoms.length).toBeGreaterThan(45) // apparatus
    seen.clear()
    await everyCase({ small: 'value', list: [1, 2] })
    for (const m of seen) reached.add(m)
    const called = new Set(
      FILES.filter((f) => !f.startsWith('atoms/browser'))
        .flatMap((f) => capabilityCalls(f))
        .map((c) => c.key.split('.').pop()!)
    )
    expect(called.size).toBeGreaterThan(10) // apparatus
    expect([...called].filter((m) => !reached.has(m))).toEqual([])
  }, 300_000)

  it('the SIZE pass: a DAG in every input slot, in every form, reaches no capability past the budget', async () => {
    largest = { bytes: 0, where: '' }
    await everyCase(D)
    expect(largest).toEqual({
      bytes: Math.min(largest.bytes, BUDGET),
      where: largest.where,
    })
  }, 300_000)

  it('the spies see a DAG, and a cyclic one in either order (apparatus: the size verdict can fail)', async () => {
    const before = largest
    for (const v of [D, [CYC_D, CYC_B], [CYC_B, CYC_D]]) {
      largest = { bytes: 0, where: '' }
      await spy('set', async () => {})('k', v)
      expect(largest.bytes).toBeGreaterThan(BUDGET)
    }
    largest = before
  })
})

describe('the shipped LLM battery builds no request past the budget (re-review 2, X1)', () => {
  const realFetch = globalThis.fetch
  afterAll(() => {
    globalThis.fetch = realFetch
  })
  it('a DAG in any input of llmPredictBattery, llmVision or storeVectorize', async () => {
    let longest = 0
    let where = ''
    globalThis.fetch = (async (url: string, init: any) => {
      const n = String(url).length + String(init?.body ?? '').length
      if (n > longest) {
        longest = n
        where = currentCase
      }
      return new Response('{}', { status: 500 })
    }) as any
    const models = {
      getLLM: () => ({ id: 'm' }),
      getStructuredLLM: () => ({ id: 'm' }),
      getEmbedding: () => ({ id: 'e' }),
      getVision: () => ({ id: 'v' }),
    } as any
    const llmBattery = getLLMCapability(models, 'http://127.0.0.1:9')
    const vm = new AgentVM(batteryAtoms, { coreAtoms: 'all' })
    // SHAPE-VALID tools and response formats, the DAG in each free field: the generic forms
    // fail the shape checks first, and so never reached the request body (re-review 2)
    const lit = (value: unknown) => ({ $expr: 'literal', value })
    const obj = (props: Record<string, unknown>) => ({
      $expr: 'object',
      properties: Object.entries(props).map(([key, value]) => ({ key, value })),
    })
    const arr = (...elements: unknown[]) => ({ $expr: 'array', elements })
    const tool = (fields: Record<string, unknown>) =>
      arr(
        obj({
          type: lit('function'),
          function: obj({ name: lit('f'), ...fields }),
        })
      )
    const format = (fields: Record<string, unknown>) =>
      obj({
        type: lit('json_schema'),
        json_schema: obj({
          name: lit('n'),
          schema: obj({ type: lit('object') }),
          ...fields,
        }),
      })
    const shaped: Array<[string, Record<string, unknown>]> = [
      ['tools[].function.description', { tools: tool({ description: V }) }],
      ['tools[].function.strict', { tools: tool({ strict: V }) }],
      ['tools[].function.name', { tools: tool({ name: V }) }],
      [
        'responseFormat.json_schema.name',
        { responseFormat: format({ name: V }) },
      ],
      [
        'responseFormat.json_schema.description',
        { responseFormat: format({ description: V }) },
      ],
      [
        'responseFormat.json_schema.strict',
        { responseFormat: format({ strict: V }) },
      ],
    ]
    for (const [field, inputs] of shaped) {
      currentCase = `llmPredictBattery ${field}`
      await vm.run(
        {
          $ajs: 2,
          op: 'seq',
          steps: [
            {
              op: 'llmPredictBattery',
              system: 's',
              user: 'u',
              ...inputs,
            },
          ],
        } as any,
        { d: D },
        { fuel: 10_000, timeoutMs: 20_000, capabilities: { llmBattery } }
      )
    }
    for (const op of ['llmPredictBattery', 'llmVision', 'storeVectorize']) {
      const atom = (batteryAtoms as any)[op]
      for (const slot of Object.keys(schemaOf(atom).properties ?? {}))
        for (const [form, of] of FORMS) {
          currentCase = `${op}.${slot} (${form})`
          await vm.run(
            {
              $ajs: 2,
              op: 'seq',
              steps: [{ op, ...inputsOf(atom), [slot]: of() }],
            } as any,
            { d: D },
            {
              fuel: 10_000,
              timeoutMs: 20_000,
              capabilities: {
                llmBattery,
                vector: { embed: llmBattery.embed },
              },
            }
          )
        }
    }
    expect({ longest, where }).toEqual({
      longest: Math.min(longest, BUDGET),
      where,
    })
  }, 300_000)
})
