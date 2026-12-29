/**
 * AN ERROR THAT WAITS FOR ITS `finally` COUNTS, WHATEVER IT KEEPS.
 *
 * While the block runs, the error is set aside, where no name holds it. Calls nested in `finally` blocks each
 * have one waiting, up to 256 of them, and none was counted. A host's atom makes it worse: the program's
 * message is cut short, and the error keeps what was thrown, whole, and what caused that; and V8 keeps the
 * frames it was thrown in, with whatever they close over, until somebody reads the stack.
 *
 * Each row runs in a process of its own, on Bun and in a real `node` against `dist/`, and asks the engine what
 * a hundred waiting errors hold. Not timed.
 */
import { describe, expect, it } from 'bun:test'
import { join } from 'path'
import { transpile } from '../lang/core'
import { AgentVM, defineAtom } from './ast'

const DIST = join(import.meta.dir, '../../dist/tjs-vm-ast.js')
const TEXT = {
  type: 'object',
  properties: { t: { type: 'string' } },
} as any
const COUNT = {
  type: 'object',
  properties: { i: { type: 'number' } },
} as any

const listing = new AgentVM({
  fail: defineAtom('fail', TEXT, undefined, async () => 1),
  measure: defineAtom('measure', COUNT, undefined, async () => 1),
})
const program = (fails: string) => {
  const { ast } = transpile(
    `function hold(n, len) {
  try { ${fails} } finally { if (n > 0) { const rest = hold(n - 1, len) } else { measure({ i: n }) } }
  return 1
}
function f({ n, len }) {
  let said = ''
  try { const r = hold(n, len) } catch (e) { said = e.slice(0, 40) }
  return { said }
}`,
    { atoms: listing.atoms as any }
  ) as any
  ast.inputSchema = undefined
  return ast
}

/** How an atom may fail with the text it was given, as source. */
const ATOMS: Record<string, string> = {
  'quotes it': "throw new Error('no such thing: ' + t)",
  'wraps an error that quotes it':
    "throw new Error('failed', { cause: new Error('no such thing: ' + t) })",
  'only closes over it':
    "const look = () => { if (t.length > 0) throw new Error('no such thing') }\n look()",
}
const ROWS: Record<string, [ast: any, atom: string]> = {
  "the program's own error": [program("Error('é'.repeat(len) + n)"), ''],
  ...Object.fromEntries(
    Object.entries(ATOMS).map(([how, atom]) => [
      `an atom that ${how}`,
      [program("fail({ t: 'é'.repeat(len) + n })"), atom],
    ])
  ),
}

const probe = (ast: any, atom: string) => `
  const { AgentVM, defineAtom } = await import(${JSON.stringify(DIST)})
  const engine = process.versions.bun ? await import('bun:jsc') : undefined
  const used = () => {
    for (let i = 0; i < 3; i++) if (engine) Bun.gc(true); else gc()
    if (!engine) return process.memoryUsage().heapUsed
    const { heapSize, extraMemorySize } = engine.heapStats()
    return heapSize + extraMemorySize
  }
  let held = 0
  const vm = new AgentVM({
    fail: defineAtom('fail', ${JSON.stringify(
      TEXT
    )}, undefined, async ({ t }) => { ${atom} }, { cost: 0 }),
    measure: defineAtom('measure', ${JSON.stringify(
      COUNT
    )}, undefined, async () => { held = used() }, { cost: 0 }),
  })
  const ast = ${JSON.stringify(ast)}
  const run = (n, len) => vm.run(ast, { n, len }, { fuel: 1e9, maxHeapBytes: 4 << 20, timeoutMs: 60_000 })
  await run(2, 10)
  const before = used()
  held = before
  const r = await run(100, 200_000)
  console.log(JSON.stringify({ mb: (held - before) / (1 << 20), said: r.result?.said, error: r.error?.message }))`

describe('a hundred errors that wait hold what the ceiling allows', () => {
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
    for (const [name, [ast, atom]] of Object.entries(ROWS))
      it(`${name} (${engine})`, async () => {
        if (!(await Bun.file(DIST).exists())) {
          expect(process.env.CI).toBeUndefined()
          return
        }
        const proc = Bun.spawn([...command, '-e', probe(ast, atom)], {
          stdout: 'pipe',
          stderr: 'inherit',
          timeout: 60_000,
        })
        const r = JSON.parse(await new Response(proc.stdout).text())
        // 20 MB and more if none of them counts
        expect({ ...r, few: r.mb < 10 }).toMatchObject({ few: true })
        // The program may catch the refusal, and one on its way to an atom ends the run: either way it was
        // the ceiling, but for the row whose error keeps nothing once its stack has been read.
        const ended = r.error ?? r.said
        expect(ended).toMatch(
          name.endsWith('closes over it')
            ? /no such thing|Heap limit/
            : /^Heap limit/
        )
      }, 90_000)
})

it('and with room, the program still gets the error it made', async () => {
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
  const vm = new AgentVM({ fail, measure })
  const r = await vm.run(
    program("fail({ t: 'é'.repeat(len) + n })"),
    { n: 3, len: 100 },
    { fuel: 1e6 }
  )
  expect(r.error).toBeUndefined()
  expect(r.result).toEqual({ said: 'failed' })
})
