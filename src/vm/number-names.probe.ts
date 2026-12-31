/**
 * What `number-names.test.ts` runs on both engines: each way that objects with number-like names are made, and
 * how long it takes for a unit of fuel. Test apparatus, not shipped.
 *
 * The difference between two numbers of turns, so that starting up is no part of it, each the quickest of three.
 */
import { transpile } from '../lang/core'
import { AgentVM } from './ast'
import { stopwatch } from './pace-verdict.probe'

const rows = (n: number, one: (i: number) => object) =>
  Array.from({ length: n }, (_, i) => one(i))

/** A table an engine makes long for a short name, one that grows as it is filled, and one it gives up on. */
export const SHAPES: Array<[shape: string, make: () => object[]]> = [
  [
    '{ 200, 404 }',
    () => rows(400, (i) => ({ host: 'h', codes: { 200: i, 404: 3 } })),
  ],
  ['{ 200 to 999 }', () => rows(400, (i) => ({ [200 + (i % 800)]: i }))],
  ['{ 1000 }', () => rows(400, () => ({ 1000: 1 }))],
  [
    '{ 500, 1000, 2000, 3000 }',
    () => rows(400, () => ({ 500: 1, 1000: 1, 2000: 1, 3000: 1 })),
  ],
]

/** `rows` is the shape, `text` its JSON. */
export const WAYS: Array<[way: string, step: string]> = [
  ['as a return', `const x = storeGet({ key: 'k' })`],
  ['as an input', `storeSet({ key: 'k', value: rows })`],
  ['JSON.parse', 'const x = JSON.parse(text)'],
  ['a spread', 'const x = rows.map((r) => ({ ...r, a: 1 }))'],
  [
    'Object.fromEntries',
    'const x = rows.map((r) => Object.fromEntries([[3000, r], [1500, 1]]))',
  ],
  ['a literal', "const x = rows.map((r) => ({ '900': r, '400': 1 }))"],
]

const program = (step: string) =>
  transpile(`function f(times: 0, rows: [{}], text: '') {
    let i = 0
    while (i < times) { i++; ${step} }
    return { i }
  }`).ast

export async function paces(): Promise<
  Array<[row: string, usPerFuel: number]>
> {
  const found: Array<[string, number]> = []
  for (const [shape, make] of SHAPES)
    for (const [way, step] of WAYS) {
      const data = make()
      const text = JSON.stringify(data)
      const ast = program(step)
      const run = async (times: number) => {
        const took = stopwatch()
        const r = await new AgentVM().run(
          ast,
          { times, rows: data, text },
          {
            fuel: 1e7,
            timeoutMs: 60_000,
            capabilities: {
              store: { get: async () => data, set: async () => {} },
            } as any,
          }
        )
        if (r.error) throw new Error(`${way}, ${shape}: ${r.error.message}`)
        return { ms: took(), paid: r.fuelUsed }
      }
      const best = async (times: number) => {
        const all = [await run(times), await run(times), await run(times)]
        return all.reduce((a, b) => (b.ms < a.ms ? b : a))
      }
      await run(10)
      const [few, many] = [await best(10), await best(40)]
      const usPerFuel = ((many.ms - few.ms) * 1000) / (many.paid - few.paid)
      found.push([`${way}: ${shape}`, usPerFuel])
    }
  return found
}

if (import.meta.main) console.log(JSON.stringify(await paces()))
