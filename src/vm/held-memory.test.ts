/**
 * CALLS INSIDE CALLS HOLD WHAT THE CEILING ALLOWS, whatever the VM keeps for each, asked of the engine.
 *
 * `held-refs.test.ts` asks whether a value is alive that no root reaches. Some things can't be asked about so:
 * a text, a value the ceiling refused before any name had it, what a program takes out of itself. So here each
 * call keeps, or would, a good part of a 4 MB ceiling, forty calls deep, and the innermost asks
 * what is held. It must be under two and a half ceilings; before what is kept was counted, or let go of, each row
 * held from three to eleven on one engine at least.
 *
 * Each runs in a process of its own, on Bun and in a real `node` against `dist/`. Not timed.
 */
import { describe, expect, it } from 'bun:test'
import { join } from 'path'
import { transpile } from '../lang/core'
import { AgentVM, defineAtom } from './ast'

const DIST = join(import.meta.dir, '../../dist/tjs-vm-ast.js')
const TEXT = { type: 'object', properties: { t: { type: 'string' } } } as any
const COUNT = { type: 'object', properties: { i: { type: 'number' } } } as any
const LIMIT = 4 << 20

const listing = new AgentVM(
  {
    fail: defineAtom('fail', TEXT, undefined, async () => 1),
    measure: defineAtom('measure', COUNT, undefined, async () => 1),
    pair: defineAtom(
      'pair',
      { type: 'object', properties: {} } as any,
      undefined,
      async () => 1
    ),
  },
  { coreAtoms: 'all' }
)
const compiled = (source: string) => {
  const { ast } = transpile(source, { atoms: listing.atoms as any }) as any
  delete ast.inputSchema
  delete ast.outputSchema
  return ast
}
/** `body` in a function that calls itself. `o.t` is a text of a tenth of the ceiling. */
const inCalls = (body: string) =>
  compiled(`function hold(n, len, o) {
  if (n > 0) { ${body} } else { measure({ i: n }) }
  return 0
}
function f({ n, len }) {
  let said = ''
  const o = { t: 'é'.repeat(len) }
  try { const r = hold(n, len, o) } catch (e) { said = e.slice(0, 40) }
  return { said }
}`)
const DEEPER = 'const q = hold(n - 1, len, o)'
const NEW = "('é' + n).repeat(len)"
/** (Half of that. A list, because 0.14.15 made such a text of one piece many times over, until it was read.) */
const LIST = 'Array.from({ length: len / 4 }).fill(n)'

/** How an atom of the host's may fail with the text it was given, as source. */
const FAILS: Record<string, string> = {
  'quotes it': "throw new Error('no such thing: ' + t)",
  'wraps an error that quotes it':
    "throw new Error('failed', { cause: new Error('no such thing: ' + t) })",
  'has it in a field':
    "throw Object.assign(new Error('failed'), { config: { data: 'no: ' + t } })",
  'only closes over it':
    "const look = () => { if (t.length > 0) throw new Error('no such thing') }\n look()",
}
const REFUSED = `let x = 0
    try { x = [o.t, o.t, o.t, o.t, o.t, o.t, o.t, o.t, ${LIST}, ${LIST}, ${NEW}] } catch (e) { e = 0 }
    ${DEEPER}`
/** A program that takes the step it is in out of itself, and puts a copy there with a text of its own. */
const DETACHED = compiled(`function hold(n, len, box) {
  if (n > 0) {
    const steps = box[0].helpers.hold.steps
    let last = steps.pop()
    let own = steps.pop()
    steps.push(Object.assign({}, own, { pad: ${LIST} }))
    steps.push(last)
    own = 0
    const q = hold(n - 1, len, box)
  } else { measure({ i: n }) }
  return 0
}
function f({ t, n, len, box }) {
  if (t) {
    const b = [t]
    const r = agentRun({ agentId: b[0], input: { t: 0, n, len, box: b } })
  } else { const r = hold(n, len, box) }
  return { said: '' }
}`)

/**
 * Steps inside each other on ONE scope, each giving `x` a text it builds that is equal to the one before. A traced
 * step has the names it began with, and two equal texts are one value to the program and two to the engine. Built by
 * hand: the transpiler gives a block a scope of its own.
 */
const EQUAL = {
  $expr: 'methodCall',
  object: { $expr: 'literal', value: '中' },
  method: 'repeat',
  arguments: [{ $expr: 'literal', value: 200_000 }],
}
const SET = { op: 'varSet', key: 'x', value: EQUAL }
const MEASURE = { op: 'measure', i: { $expr: 'literal', value: 0 } }
const DONE = {
  op: 'return',
  value: {
    $expr: 'object',
    properties: [{ key: 'said', value: { $expr: 'literal', value: '' } }],
  },
}
const onOneScope = (
  deep: number,
  inside: any[],
  around: (steps: any[]) => any
) =>
  Array.from({ length: deep }).reduce<any[]>(
    (steps) => [...inside, around(steps)],
    [MEASURE]
  )
const IN_SEQS = {
  $ajs: 2,
  op: 'seq',
  steps: [
    SET,
    ...onOneScope(60, [SET], (steps) => ({ op: 'seq', steps })),
    DONE,
  ],
}
const NOTHING = {
  $expr: 'binary',
  op: '==',
  left: { $expr: 'literal', value: 1 },
  right: { $expr: 'literal', value: 1 },
}
/** The old format, where a block has no scope of its own. */
const IN_IFS = {
  op: 'seq',
  steps: [
    SET,
    ...onOneScope(45, [SET], (then) => ({
      op: 'if',
      condition: NOTHING,
      then,
    })),
    { op: 'varSet', key: 'said', value: '' },
    {
      op: 'return',
      schema: { type: 'object', properties: { said: { type: 'string' } } },
    },
  ],
}

/**
 * A host's atom that runs two bodies of steps at once on the context it was given, which a program can't do. Each
 * of its steps may be given the program's `v`, which must be counted then, or let go of.
 */
const AT_ONCE = (first: string, second: string, then = '') => `
  const step = (ctx, op, input) => ctx.resolver(op).exec({ op, ...input }, ctx)
  const lit = (value) => ({ $expr: 'literal', value })
  const BIG = { v: { $expr: 'ident', name: 'v' } }
  const letGo = (ctx) => step(ctx, 'varSet', { key: 'v', value: lit(0) })
  const turns = async (n) => { for (let i = 0; i < n; i++) await new Promise((done) => setTimeout(done, 0)) }
  const deeper = (ctx, n, len) =>
    step(ctx, 'callLocal', { name: 'hold', args: [lit(n - 1), lit(len), lit(0)] })
  const waits = defineAtom('waits', ANY, undefined, ({ n }) => turns(n), { cost: 0 })
  const later = defineAtom('later', ANY, undefined, async ({ n, len }, ctx) => {
    await turns(3)
    await letGo(ctx)
    await deeper(ctx, n, len)
  }, { cost: 0, timeoutMs: 0 })
  const pair = defineAtom('pair', ANY, undefined, async ({ n, len }, ctx) => {
    await Promise.all([${first}, ${second}])
    ${then}
  }, { cost: 0, timeoutMs: 0 })
  Object.assign(more, { waits, later, pair })`

const PAIR =
  inCalls(`let v = Array.from({ length: len / 100 }).fill(0).map((x) => [n])
    pair({ n, len })`)

interface Row {
  ast: any
  atom?: string
  /** source that puts atoms of the host's in `more` */
  atoms?: string
  args?: object
  trace?: boolean
  deep?: number
}
const ROWS: Record<string, Row> = {
  "the program's own error, that waits": {
    ast: inCalls(`try { Error(${NEW}) } finally { ${DEEPER} }`),
  },
  ...Object.fromEntries(
    Object.entries(FAILS).map(([how, atom]) => [
      `the error of an atom that ${how}, that waits`,
      {
        ast: inCalls(`try { fail({ t: ${NEW} }) } finally { ${DEEPER} }`),
        atom,
      },
    ])
  ),
  'the texts of errors that were caught, and let go of': {
    ast: inCalls(
      Array.from({ length: 8 }).reduce<string>(
        (body) =>
          `try { Error(('é' + n).repeat(4000)) } catch (e) { e = 0\n ${body} }`,
        DEEPER
      )
    ),
    deep: 100,
  },
  'a value the ceiling refused': { ast: inCalls(REFUSED) },
  'traced: a value the ceiling refused': {
    ast: inCalls(REFUSED),
    trace: true,
  },
  "a reduce's first value": {
    ast: inCalls(`let v = ${LIST}
    const r = [1, 2].reduce((a, x) => {
      if (x === 2) { a = 0
        v = 0
        ${DEEPER} }
      return 0 }, v)`),
  },
  "traced: a map's item": {
    ast: inCalls(`const xs = [${LIST}]
    const r = xs.map((v) => { v = 0
      xs.pop()
      ${DEEPER}
      return 0 })`),
    trace: true,
  },
  'traced: a name given an equal text': { ast: IN_SEQS, trace: true },
  'traced: a name given an equal text, in the old format': {
    ast: IN_IFS,
    trace: true,
  },
  'the input of a step that is over, after two bodies at once': {
    ast: PAIR,
    atoms: AT_ONCE(
      `step(ctx, 'waits', { ...BIG, n: lit(1) })`,
      `step(ctx, 'waits', { n: lit(2) })`,
      'await letGo(ctx)\nawait deeper(ctx, n, len)'
    ),
  },
  'the input of an atom that runs its steps when the body beside it is over': {
    ast: PAIR,
    atoms: AT_ONCE(
      `step(ctx, 'waits', { n: lit(1) })`,
      `step(ctx, 'later', { ...BIG, n: lit(n), len: lit(len) })`
    ),
  },
  // (nothing kept: what the running steps themselves take)
  'blocks in blocks, with nothing in them': {
    ast: inCalls(
      Array.from({ length: 8 }).reduce<string>(
        (body) => `if (n > 0) { ${body} }`,
        DEEPER
      )
    ),
    deep: 250,
  },
  'steps a program took out of itself': {
    ast: DETACHED,
    args: { t: DETACHED, box: 0 },
  },
}

const probe = ({
  ast,
  atom = '',
  atoms = '',
  args = {},
  trace,
  deep = 40,
}: Row) => `
  const { AgentVM, defineAtom } = await import(${JSON.stringify(DIST)})
  const engine = process.versions.bun ? await import('bun:jsc') : undefined
  const used = () => {
    for (let i = 0; i < 3; i++) if (engine) Bun.gc(true); else gc()
    if (!engine) return process.memoryUsage().heapUsed
    const { heapSize, extraMemorySize } = engine.heapStats()
    return heapSize + extraMemorySize
  }
  let held = 0
  const ANY = { type: 'object', properties: {} }
  const more = {}
  ${atoms}
  const vm = new AgentVM({
    ...more,
    fail: defineAtom('fail', ${JSON.stringify(
      TEXT
    )}, undefined, async ({ t }) => { ${atom} }, { cost: 0 }),
    measure: defineAtom('measure', ${JSON.stringify(
      COUNT
    )}, undefined, async () => { held = used() }, { cost: 0 }),
  }, { coreAtoms: 'all' })
  const ast = ${JSON.stringify(ast)}
  const args = ${JSON.stringify(args)}
  const run = (n, len) => vm.run(ast, { ...args, n, len }, {
    fuel: 1e9, maxHeapBytes: ${LIMIT}, timeoutMs: 60_000, trace: ${!!trace},
    membraneMaxBytes: ${LIMIT}, timeoutOverrides: { agentRun: 0 },
  })
  await run(2, 10)
  const before = used()
  held = 0
  const r = await run(${deep}, 200_000)
  console.log(JSON.stringify({
    held: held ? (held - before) / ${LIMIT} : 0, inside: held > 0,
    ended: r.error?.message ?? r.result?.said,
  }))`

describe('calls inside calls hold what the ceiling allows', () => {
  for (const [engine, command] of [
    ['Bun', [process.execPath]],
    [
      'node',
      [
        'node',
        '--expose-gc',
        '--max-old-space-size=500',
        '--input-type=module',
      ],
    ],
  ] as const)
    for (const [name, row] of Object.entries(ROWS))
      it(`${name} (${engine})`, async () => {
        if (!(await Bun.file(DIST).exists())) {
          expect(process.env.CI).toBeUndefined()
          return
        }
        const proc = Bun.spawn([...command, '-e', probe(row)], {
          stdout: 'pipe',
          stderr: 'inherit',
          timeout: 60_000,
        })
        const r = JSON.parse(await new Response(proc.stdout).text())
        if (process.env.HELD_STATS)
          console.log(engine, name, r.held.toFixed(2), r.inside, r.ended)
        // it got to the innermost call, or the ceiling ended it before
        expect(
          r.inside || /^Heap limit exceeded/.test(r.ended) ? 'ran' : r.ended
        ).toBe('ran')
        expect({ ...r, few: r.held < 2.5 }).toMatchObject({ few: true })
      }, 90_000)
})

it('and with room, a program gets the error that waited', async () => {
  const fail = defineAtom(
    'fail',
    TEXT,
    undefined,
    async ({ t }: any) => {
      throw new Error('failed', { cause: new Error('no such thing: ' + t) })
    },
    { cost: 0 }
  )
  const measure = defineAtom('measure', COUNT, undefined, async () => 1)
  const r = await new AgentVM({ fail, measure }, { coreAtoms: 'all' }).run(
    inCalls(`try { fail({ t: ${NEW} }) } finally { ${DEEPER} }`),
    { n: 3, len: 100 },
    { fuel: 1e6 }
  )
  expect(r.error).toBeUndefined()
  expect(r.result).toEqual({ said: 'failed' })
})
