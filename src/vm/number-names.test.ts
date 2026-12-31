/**
 * OBJECTS WITH NUMBER-LIKE NAMES COST ABOUT WHAT THEY TAKE.
 *
 * An engine keeps a table for such names, kilobytes for `{ 1000: x }`. It counts whole as memory
 * (`engine-bytes.test.ts`, and `host-boundary.test.ts` for what crosses), and a sixteenth in fuel (`TABLE_FUEL`):
 * filling one with nothing is quick work. Until 0.14.16 it cost no fuel at all, and four hundred objects of four
 * such names took Node 406 µs a unit; priced as other bytes are, a program with status codes for names ran out
 * of fuel. So this times every way such objects are made, at four shapes, on both engines.
 *
 * The line is half as much again as the pace the VM holds itself to: the worst, four such names given to a
 * capability or taken from one, is 85 to 113 on Node. It can't see a way of making them that isn't in WAYS.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { SHAPES, WAYS } from './number-names.probe'
import { overInEverySweep, PACE_TAG, withinPace } from './pace-verdict.probe'

const CEILING_US = 150
const dir = mkdtempSync(join(tmpdir(), 'number-names-'))
afterAll(() => rmSync(dir, { recursive: true }))
let bundle = ''
beforeAll(async () => {
  const built = await Bun.build({
    entrypoints: [join(import.meta.dir, 'number-names.probe.ts')],
    target: 'node',
    format: 'esm',
    external: ['typescript'],
  })
  expect(built.success).toBe(true)
  bundle = join(dir, 'probe.mjs')
  writeFileSync(bundle, await built.outputs[0].text())
})

async function sweep(engine: string): Promise<Array<[string, number]>> {
  const child = Bun.spawn([engine, bundle], {
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 60_000,
  })
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  if (!out.trim()) throw new Error(err.slice(0, 800) || 'nothing was printed')
  return Object.entries(JSON.parse(out))
}

describe(`every way to make one is paid for${PACE_TAG}`, () => {
  for (const [name, engine] of [
    ['Bun', process.execPath],
    ['Node', 'node'],
  ])
    it(
      name,
      async () => {
        const { slow, rows } = await overInEverySweep(
          () => sweep(engine),
          ([row, usPerFuel]) =>
            withinPace(usPerFuel, CEILING_US)
              ? undefined
              : `${row}: ${usPerFuel.toFixed(0)} µs a unit`
        )
        expect(slow).toEqual([])
        // each was really timed
        expect(rows).toHaveLength(
          Object.keys(WAYS).length * Object.keys(SHAPES).length
        )
        expect(rows.every(([, usPerFuel]) => usPerFuel > 0)).toBe(true)
      },
      200_000
    )
})
