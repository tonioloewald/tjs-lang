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
  const s = await new AgentVM().run(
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

for (const version of [2, 1] as const)
  describe(`v${version}: a container held as data never reaches an agent as itself`, () => {
    for (const [where, position] of Object.entries(POSITIONS))
      it(where, async () => {
        for (const [kind, procedures, token] of await stores(
          program(position, version)
        )) {
          const before = JSON.stringify(await procedures.get(token))
          const out: string[] = []
          for (let i = 0; i < 3; i++) {
            const r = await new AgentVM().run(
              token,
              {},
              { capabilities: { procedures } }
            )
            out.push(
              r.error ? `refused: ${r.error.message}` : JSON.stringify(r.result)
            )
          }
          // No run sees another run's write, and the store's copy is unchanged.
          expect([kind, new Set(out).size]).toEqual([kind, 1])
          expect([kind, JSON.stringify(await procedures.get(token))]).toEqual([
            kind,
            before,
          ])
          if (version === 2)
            expect([kind, out[0]]).toEqual([
              kind,
              expect.stringMatching(/An AST holds an? (array|object) as data/),
            ])
        }
      })
  })
