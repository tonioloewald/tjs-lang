/**
 * No array or object leaves an AST as itself (0.14.4: review B1 and re-reviews R2, M1, D1, N1).
 *
 * A stored procedure is one AST every run shares, and a host may cache an AST object; so a value
 * the AST holds as DATA (a literal's value, or a bare array or object where an expression goes)
 * that reached an agent as itself let one run's write show up in the next run, the next caller
 * and the store's memory. Fixing it at the store (freezing, normalising to JSON) missed a route
 * three rounds running; the rule now lives where values leave an AST (`astData`): a v2 AST
 * refuses such a value, a v1 AST (a persisted format) gets a copy.
 *
 * This is the closed set, generated: every child position of every expression node kind, read
 * from the `ExprNode` type (so a new kind or field fails the coverage row until it is listed),
 * holding a bare container, run three times through three kinds of store, in v2 and v1 ASTs.
 * The ASTs are HAND-BUILT: the transpiler never writes a container held as data, which is the
 * point.
 */
import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { transpile } from '../lang/index'
import { AgentVM } from './ast'
import { createProcedureStore, type ProcedureStore } from './procedure-store'

const lit = (value: unknown) => ({ $expr: 'literal', value })
const ident = (name: string) => ({ $expr: 'ident', name })
const member = (object: unknown, property: unknown, computed = false) => ({
  $expr: 'member',
  object,
  property,
  ...(computed ? { computed: true } : {}),
})

/**
 * One position: `build(X)` puts the bare container `X` at it; `path` is how to reach `X` in the
 * expression's value (null when the value does not contain it), so the program can write into it.
 */
interface Position {
  build: () => unknown
  path: Array<string | number> | null
}

const POSITIONS: Record<string, Position> = {
  'literal.value': { build: () => lit([]), path: [] },
  'member.object': {
    build: () => member({ xs: [] }, 'xs'),
    path: [],
  },
  'member.property': {
    build: () => member({ $expr: 'object', properties: [] }, [], true),
    path: null,
  },
  'binary.left': {
    build: () => ({ $expr: 'binary', op: '==', left: [], right: lit(1) }),
    path: null,
  },
  'binary.right': {
    build: () => ({ $expr: 'binary', op: '==', left: lit(1), right: [] }),
    path: null,
  },
  'unary.argument': {
    build: () => ({ $expr: 'unary', op: '!', argument: [] }),
    path: null,
  },
  'logical.left': {
    build: () => ({ $expr: 'logical', op: '||', left: [], right: lit(1) }),
    path: [],
  },
  'logical.right': {
    build: () => ({ $expr: 'logical', op: '&&', left: lit(true), right: [] }),
    path: [],
  },
  'conditional.test': {
    build: () => ({
      $expr: 'conditional',
      test: [],
      consequent: lit(1),
      alternate: lit(2),
    }),
    path: null,
  },
  'conditional.consequent': {
    build: () => ({
      $expr: 'conditional',
      test: lit(true),
      consequent: [],
      alternate: lit(2),
    }),
    path: [],
  },
  'conditional.alternate': {
    build: () => ({
      $expr: 'conditional',
      test: lit(false),
      consequent: lit(1),
      alternate: [],
    }),
    path: [],
  },
  'array.elements': {
    build: () => ({ $expr: 'array', elements: [[]] }),
    path: [0],
  },
  'object.properties': {
    build: () => ({ $expr: 'object', properties: [{ key: 'k', value: [] }] }),
    path: ['k'],
  },
  'call.arguments': {
    build: () => ({ $expr: 'call', callee: 'Set', arguments: [[]] }),
    path: null,
  },
  // A write through the receiver, then through an argument, changes the AST if either is it.
  'methodCall.object': {
    build: () => ({
      $expr: 'methodCall',
      object: [],
      method: 'push',
      arguments: [lit(1)],
    }),
    path: null,
  },
  'methodCall.arguments': {
    build: () => ({
      $expr: 'methodCall',
      object: ident('Object'),
      method: 'assign',
      arguments: [
        {},
        {
          $expr: 'object',
          properties: [{ key: 'a', value: lit(1) }],
        },
      ],
    }),
    path: null,
  },
}

/** Fields that hold no expression, with why. */
const NOT_EXPRESSIONS = new Set([
  'ident.name',
  'member.computed',
  'member.optional',
  'binary.op',
  'unary.op',
  'logical.op',
  'call.callee',
  'methodCall.method',
  'methodCall.optional',
  'regex.pattern',
  'regex.flags',
])

/** Every `kind.field` of the ExprNode union in runtime.ts, parsed. */
function exprNodeFields(): string[] {
  const path = join(import.meta.dir, 'runtime.ts')
  const sf = ts.createSourceFile(
    path,
    readFileSync(path, 'utf8'),
    ts.ScriptTarget.Latest,
    true
  )
  const out: string[] = []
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
      for (const f of fields) out.push(`${kind}.${f}`)
    }
  })
  return out
}

describe('the positions cover the ExprNode type', () => {
  it('every field of every kind is a position or named as holding no expression', () => {
    const fields = exprNodeFields()
    expect(fields.length).toBeGreaterThan(20) // apparatus: the parse found the union
    const uncovered = fields.filter(
      (f) => !(f in POSITIONS) && !NOT_EXPRESSIONS.has(f)
    )
    expect(uncovered).toEqual([])
    // and nothing listed is stale
    for (const p of [...Object.keys(POSITIONS), ...NOT_EXPRESSIONS])
      expect(fields).toContain(p)
  })
})

/** The program: r = <expression>; write into what it holds at `path`; return the length. */
function program(position: Position, version: 1 | 2): any {
  let reach: any = ident('r')
  for (const k of position.path ?? [])
    reach = member(reach, k, typeof k === 'number')
  const steps: any[] = [{ op: 'varSet', key: 'r', value: position.build() }]
  if (position.path) {
    steps.push({
      op: 'evaluate',
      value: {
        $expr: 'methodCall',
        object: reach,
        method: 'push',
        arguments: [lit(1)],
      },
    })
    steps.push({ op: 'return', value: { n: member(reach, 'length') } })
  } else steps.push({ op: 'return', value: { n: lit(0) } })
  return version === 2 ? { $ajs: 2, op: 'seq', steps } : { op: 'seq', steps }
}

const STORE = transpile(`function f(input: { ast: {} }) {
  const token = storeProcedure({ ast: input.ast })
  return { token }
}`).ast

/** Three kinds of store holding `ast`: the in-memory one (through storeProcedure), a host store
 * returning the same object each time, and one returning a fresh parse. */
async function stores(
  ast: any
): Promise<Array<[string, ProcedureStore, string]>> {
  const procedures = createProcedureStore()
  const s = await new AgentVM({}, { coreAtoms: 'all' }).run(
    STORE,
    { input: { ast } },
    { capabilities: { procedures } }
  )
  const token = (s.result as any).token
  const same = JSON.parse(JSON.stringify(ast))
  const host = (get: () => unknown): ProcedureStore => ({
    put: () => 'proc_host',
    get,
    delete: () => true,
    sweep: () => 0,
  })
  return [
    ['createProcedureStore', procedures, token],
    ['a host store returning one object', host(() => same), 'proc_host'],
    [
      'a host store parsing per get',
      host(() => JSON.parse(JSON.stringify(ast))),
      'proc_host',
    ],
  ]
}

/** v2 only: in v1 the guest's Object.assign writes only into the copy, so nothing could show. */
const V2_ONLY_POSITIONS = new Set(['methodCall.arguments'])

for (const version of [2, 1] as const)
  describe(`v${version}: a container held as data never reaches an agent as itself`, () => {
    for (const [where, position] of Object.entries(POSITIONS))
      if (!(version === 1 && V2_ONLY_POSITIONS.has(where)))
        it(where, async () => {
          for (const [kind, procedures, token] of await stores(
            program(position, version)
          )) {
            const before = JSON.stringify(await procedures.get(token))
            const out: string[] = []
            for (let i = 0; i < 3; i++) {
              const r = await new AgentVM({}, { coreAtoms: 'all' }).run(
                token,
                {},
                { capabilities: { procedures } }
              )
              out.push(
                r.error
                  ? `refused: ${r.error.message}`
                  : JSON.stringify(r.result)
              )
            }
            // No run sees another run's write, and the store's copy is unchanged.
            expect([kind, new Set(out).size]).toEqual([kind, 1])
            expect([kind, JSON.stringify(await procedures.get(token))]).toEqual(
              [kind, before]
            )
            if (version === 2)
              expect([kind, out[0]]).toEqual([
                kind,
                expect.stringMatching(
                  /An AST holds an? (array|object) as data/
                ),
              ])
          }
        })
  })

/**
 * STEP-LEVEL data (re-review 4, Fix 2). The transpiler writes bare arrays and objects in step
 * fields (`constSet value: [1, 2]`), so there they are not refused but COPIED (resolveValue),
 * charged as they are built; a Date is copied, and a non-data object (a class instance) is
 * refused in v2 and copied as plain data in v1. These rows put each kind in each field where a
 * value reaches a program and can be written, store the AST directly (the host's put, so the
 * store holds exactly this object), and run it through both entry points, by token and through
 * agentRun, asserting the value each run sees, not only that the runs agree.
 */
import { AgentVM as FullVM } from './index'
import { CORE_ATOM_INPUTS } from './core-atom-inputs'

class Box {
  xs: unknown[] = []
}

/** A kind of value, how a program writes into what it gets, and what one run then sees. */
const KINDS: Record<
  string,
  {
    make: () => unknown
    write: (r: any) => any[]
    read: (r: any) => any
    v1: unknown
    v2: unknown
  }
> = {
  array: {
    make: () => [],
    write: (r) => [
      { $expr: 'methodCall', object: r, method: 'push', arguments: [lit(1)] },
    ],
    read: (r) => member(r, 'length'),
    v1: 1,
    v2: 1,
  },
  object: {
    make: () => ({ xs: [] }),
    write: (r) => [
      {
        $expr: 'methodCall',
        object: member(r, 'xs'),
        method: 'push',
        arguments: [lit(1)],
      },
    ],
    read: (r) => member(member(r, 'xs'), 'length'),
    v1: 1,
    v2: 1,
  },
  date: {
    make: () => new Date(0),
    write: (r) => [
      {
        $expr: 'methodCall',
        object: r,
        method: 'setTime',
        arguments: [
          {
            $expr: 'binary',
            op: '+',
            left: {
              $expr: 'methodCall',
              object: r,
              method: 'getTime',
              arguments: [],
            },
            right: lit(1000),
          },
        ],
      },
    ],
    read: (r) => ({
      $expr: 'methodCall',
      object: r,
      method: 'getTime',
      arguments: [],
    }),
    v1: 1000,
    v2: 1000,
  },
  'class instance': {
    make: () => new Box(),
    write: (r) => [
      {
        $expr: 'methodCall',
        object: member(r, 'xs'),
        method: 'push',
        arguments: [lit(1)],
      },
    ],
    read: (r) => member(member(r, 'xs'), 'length'),
    v1: 1,
    v2: 'refused',
  },
}

/** Where a value reaches a program and can be written: how each field hands X to `r`. */
const STEP_FIELDS: Record<string, (x: unknown) => any[]> = {
  'varSet.value': (x) => [{ op: 'varSet', key: 'r', value: x }],
  'constSet.value': (x) => [{ op: 'constSet', key: 'r', value: x }],
  'varAssign.value': (x) => [
    { op: 'varSet', key: 'r', value: lit(0) },
    { op: 'varAssign', key: 'r', value: x },
  ],
  'push.item': (x) => [
    { op: 'varSet', key: 'acc', value: [] },
    { op: 'push', list: 'acc', item: x },
    { op: 'varSet', key: 'r', value: member(ident('acc'), 0, true) },
  ],
  'map.items': (x) => [
    { op: 'varSet', key: 'r', value: lit(null) },
    {
      op: 'map',
      items: [x],
      as: 'it',
      steps: [{ op: 'varAssign', key: 'r', value: ident('it') }],
    },
  ],
}

/**
 * Every other core-atom input, and why it needs no row here: what it holds is not data that
 * reaches a program, or it reaches one only through resolveValue, the door the rows exercise.
 */
const OTHER_INPUTS: Record<string, string> = {
  name: 'a name',
  key: 'a name or a store key',
  as: 'a name',
  catchParam: 'a name',
  keys: 'names',
  collection: 'a name',
  algorithm: 'a name',
  responseType: 'a name',
  method: 'a name',
  format: 'a name',
  steps: 'code: run, never handed to a program as data',
  then: 'code',
  else: 'code',
  body: 'code',
  try: 'code',
  catch: 'code',
  finally: 'code',
  condition: 'an expression',
  loop: 'a flag',
  ttlMs: 'a number',
  ttl: 'a number',
  maxSize: 'a number',
  limit: 'a number',
  k: 'a number',
  min: 'a number',
  max: 'a number',
  length: 'a number',
  agentId:
    'an AST or token: the run itself, covered by the agentRun route above',
  input: 'data through resolveValue (agentRun)',
  args: 'data through resolveValue',
  value:
    'data through resolveValue (this field in the rows above; elsewhere, an atom input)',
  item: 'data through resolveValue',
  items: 'data through resolveValue',
  initial: 'data through resolveValue',
  accumulator: 'a name',
  list: 'a name or data through resolveValue',
  obj: 'data through resolveValue (an atom input)',
  a: 'data through resolveValue (an atom input)',
  b: 'data through resolveValue (an atom input)',
  vars: 'data through resolveValue (an atom input)',
  tmpl: 'a string',
  str: 'a string',
  sep: 'a string',
  pattern: 'a string',
  message: 'host output',
  token: 'a string',
  code: 'source: transpiled, never data',
  query: 'host IO input: crosses the outbound membrane as a copy',
  predicate: 'host IO input: crosses the outbound membrane as a copy',
  vector: 'host IO input: crosses the outbound membrane as a copy',
  url: 'host IO input',
  headers: 'host IO input',
  prompt: 'host IO input',
  options: 'host IO input',
  ast: 'host IO input: crosses the outbound membrane as a copy (storeProcedure)',
}

describe('step-level inputs are classified', () => {
  it('every core-atom input is a live row or named with a reason', () => {
    const inputs = Object.entries(CORE_ATOM_INPUTS).flatMap(([atom, spec]) =>
      (spec.keys ?? []).map((k) => [atom, k] as const)
    )
    expect(inputs.length).toBeGreaterThan(80) // apparatus
    const unplaced = inputs
      .filter(
        ([atom, k]) => !(`${atom}.${k}` in STEP_FIELDS) && !(k in OTHER_INPUTS)
      )
      .map(([atom, k]) => `${atom}.${k}`)
    expect(unplaced).toEqual([])
  })
})

const CALLER = (token: string) =>
  transpile(`function f() {
  const out = agentRun({ agentId: '${token}', input: {} })
  return { out }
}`).ast

/** Fields only a v1 AST has: `push` is a v1 data atom (v2 writes `xs.push(…)`, a methodCall). */
const V1_ONLY = new Set(['push.item'])

for (const version of [2, 1] as const)
  describe(`v${version}: step-level data reaches a program as a copy`, () => {
    for (const [field, hand] of Object.entries(STEP_FIELDS)) {
      if (version === 2 && V1_ONLY.has(field)) continue
      for (const [kindName, kind] of Object.entries(KINDS))
        it(`${field} holding a ${kindName}`, async () => {
          const steps = [
            ...hand(kind.make()),
            ...kind
              .write(ident('r'))
              .map((value) => ({ op: 'evaluate', value })),
            { op: 'return', value: { n: kind.read(ident('r')) } },
          ]
          const ast: any =
            version === 2 ? { $ajs: 2, op: 'seq', steps } : { op: 'seq', steps }
          const before = JSON.stringify(ast)
          const expected = version === 2 ? kind.v2 : kind.v1
          const memory = createProcedureStore()
          const token = (await memory.put(ast, { bytes: 10 })) as string
          const same: ProcedureStore = {
            put: () => 'proc_host',
            get: () => ast,
            delete: () => true,
            sweep: () => 0,
          }
          for (const [where, procedures, t] of [
            ['createProcedureStore', memory, token],
            ['a host store returning one object', same, 'proc_host'],
          ] as const) {
            const seen: unknown[] = []
            // both entry points, by token
            for (const VM of [AgentVM, FullVM, AgentVM]) {
              const r = await new VM().run(
                t,
                {},
                { capabilities: { procedures } }
              )
              seen.push(r.error ? 'refused' : (r.result as any)?.n)
            }
            // and through agentRun, from a caller's run
            const via = await new AgentVM({}, { coreAtoms: 'all' }).run(
              CALLER(t),
              {},
              {
                capabilities: { procedures },
              }
            )
            seen.push(via.error ? 'refused' : (via.result as any)?.out?.n)
            expect([where, seen]).toEqual([
              where,
              [expected, expected, expected, expected],
            ])
          }
          // No run wrote into the AST (a Date's time or an instance's array would show here).
          expect(JSON.stringify(ast)).toBe(before)
        })
    }
  })
