/**
 * WHAT A PRICE COSTS TO WORK OUT.
 *
 * A call is allowed by what it would take, worked out first from its arguments. That is work too, and
 * three times in one release it was work nobody had counted: a list for every `{` of a text about to
 * be parsed, fifty thousand names listed two hundred times to merge one object with itself, and a
 * refused `Set` that looked at half a million members for nothing, as often as it was asked.
 *
 * So the calls are not listed here: the table is. The first test finds where a price is asked for, in
 * the source, and holds each place to a reason. The second prices every method of every kind, and every
 * global, on arguments made to be awkward, in a heap little larger than those, and counts the keys the
 * VM lists against the fuel it took. The third asks for
 * calls that are refused, and looks at the fuel.
 *
 * It can't see time (`hostile-pace.test.ts`), a walk over a list's elements, or arguments nobody thought
 * of. Its memory is Node's alone: `peak-memory.test.ts` measures whole programs on both engines.
 */
import { describe, it, expect } from 'bun:test'
import { readFileSync, readdirSync } from 'fs'
import { join } from 'path'
import ts from 'typescript'
import { transpile } from '../lang/core'
import { AgentVM } from './ast'

const GATE = 'priced inside allowPriced, so a refusal pays for the look'
const PAYS =
  'treeBytes charges its walk as it goes, and stops at the room that is left'
const TESTS = 'methodBudgets, for tests'

/** Who asks for memory, or for a price: `function › callee`, how often, and why it is cheap to ask. */
const ASKS: Record<string, [n: number, why: string]> = {
  'allowPriced › allocate': [1, 'THE gate: a refusal pays for the look'],
  'allowCall › allowPriced': [1, GATE],
  'allowCall › priceOf': [1, GATE],
  'priceOf › bound': [1, 'the second test below prices every one'],
  'evaluateCallable › allowCall': [2, GATE],
  'guestCall › allowCall': [1, GATE],
  'pick › allowPriced': [1, GATE],
  'omit › allowPriced': [1, GATE],
  'merge › allowPriced': [1, GATE],
  'bound › priceOf': [1, TESTS],
  'allow › allowCall': [1, TESTS],
  'allowGlobal › allowCall': [1, TESTS],
  'globalBound › priceOf': [1, TESTS],
  'evaluateCallable › allocate': [
    4,
    'a list or an object the program writes out, by the count of its own nodes; and a regex, piece by piece as it is compiled and then for what it keeps',
  ],
  'evaluateSum › allocate': [
    1,
    'the length of each operand; objects are refused',
  ],
  'jsonOf › allocate': [1, PAYS],
  'vmSchemaMethod › allocate': [1, PAYS],
  'copyAstData › allocate': [1, 'the length of one text, before it is kept'],
  'copyCharge › allocate': [1, 'a number its caller counted, before each copy'],
  'alloc › allocate': [1, 'string-methods.ts asks before each piece it builds'],
  'egressValue › allocate': [1, 'the membrane counts as it copies'],
  'template › allocate': [
    1,
    'its placeholders were paid for on the line above, and its values by treeBytes',
  ],
  'random › allocate': [1, 'a length, checked first'],
}

const keysOf = (o: object) => Object.keys(o)

const calls = (): Map<string, number> => {
  const found = new Map<string, number>()
  const dir = import.meta.dir
  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.ts') || /\.(test|probe|bench|d)\.ts$/.test(f)) continue
    const source = ts.createSourceFile(
      f,
      readFileSync(join(dir, f), 'utf8'),
      ts.ScriptTarget.Latest,
      true
    )
    const visit = (node: ts.Node, inside: string): void => {
      const named = node as any
      if (
        (ts.isFunctionLike(node) || ts.isVariableDeclaration(node)) &&
        named.name?.getText
      )
        inside = named.name.getText(source)
      else if (
        ts.isPropertyAssignment(node) &&
        ts.isFunctionLike(node.initializer)
      )
        inside = node.name.getText(source)
      if (ts.isCallExpression(node)) {
        const to = node.expression
        const callee = ts.isIdentifier(to)
          ? to.text
          : ts.isPropertyAccessExpression(to) && to.name.text === 'bound'
          ? 'bound'
          : ts.isParenthesizedExpression(to) &&
            /\.bound\b/.test(to.getText(source))
          ? 'bound'
          : ''
        if (
          ['allocate', 'allowCall', 'allowPriced', 'priceOf', 'bound'].includes(
            callee
          )
        ) {
          const key = `${inside} › ${callee}`
          found.set(key, (found.get(key) ?? 0) + 1)
        }
      }
      ts.forEachChild(node, (child) => visit(child, inside))
    }
    visit(source, '<module>')
  }
  return found
}

describe('what a price costs to work out', () => {
  it('every place that asks for one is listed, at its count', () => {
    expect(Object.fromEntries([...calls()].sort())).toEqual(
      Object.fromEntries(
        Object.entries(ASKS)
          .map(([k, [n]]) => [k, n] as const)
          .sort()
      )
    )
  })

  it('no price in the table keeps more than its arguments', async () => {
    const built = await Bun.build({
      entrypoints: [join(import.meta.dir, 'pricing-memory.probe.ts')],
      target: 'node',
    })
    expect(built.success).toBe(true)
    // the arguments take about 45 MB; the code before this test died at 140
    const proc = Bun.spawn(
      [
        'node',
        '--max-old-space-size=90',
        '--max-semi-space-size=2',
        '--input-type=module',
        '-',
      ],
      {
        stdin: new Blob([await built.outputs[0].text()]),
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 80_000,
      }
    )
    const [out, err] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    const tried = err.split('\n').filter((l) => /^[\w:-]+(\.\w+)?$/.test(l))
    if (!out) throw new Error(`it died pricing ${tried.at(-1)}`)
    const r = JSON.parse(out)
    // apparatus: it reached every entry there is
    expect(r.unpriced).toEqual([])
    // and none of them listed keys that no fuel paid for
    expect(r.unpaid).toEqual([])
    expect(r.calls).toBeGreaterThan(50_000)
  }, 90_000)

  it('a program that names objects many times has them looked at once each, while there is fuel', async () => {
    const wide = (n: number, name = 'k') =>
      Object.fromEntries(Array.from({ length: n }, (_, i) => [name + i, 1]))
    const id = (name: string) => ({ $expr: 'ident', name })
    const assign = (names: string[]) => ({
      $ajs: 2,
      op: 'seq',
      steps: [
        {
          op: 'varSet',
          key: 'r',
          value: {
            $expr: 'methodCall',
            object: id('Object'),
            method: 'assign',
            arguments: names.map(id),
          },
        },
      ],
    })
    const many = Object.fromEntries(
      Array.from({ length: 60 }, (_, i) => ['o' + i, wide(2_000, `n${i}_`)])
    )
    // (hand-built: a program is stored as this, and need not come from the compiler)
    const listedBy = async (
      ast: any,
      args: any,
      maxHeapBytes = 64 << 20,
      /** what it has beside what taking the arguments in costs */
      spare = 500
    ) => {
      const { keys } = Object
      let listed = 0
      const count = (o: object) => {
        const names = keys(o)
        listed += names.length
        return names
      }
      const vm = new AgentVM({}, { coreAtoms: 'all' })
      // what taking the arguments in lists, which is not what is asked
      const run = async (program: any, fuel: number) => {
        listed = 0
        Object.keys = count as typeof keys
        try {
          const r = await vm.run(program, args, { fuel, maxHeapBytes })
          return { listed, error: r.error?.message, took: r.fuelUsed }
        } finally {
          Object.keys = keys
        }
      }
      const nothing = await run({ $ajs: 2, op: 'seq', steps: [] }, 1e6)
      expect(nothing.error).toBeUndefined()
      const all = await run(ast, nothing.took + spare)
      expect(all.error).toMatch(/Out of Fuel|Heap limit/)
      return all.listed - nothing.listed
    }
    const o = wide(20_000)
    expect(await listedBy(assign(Array(2_000).fill('o')), { o })).toBeLessThan(
      5 * 20_000
    )
    // each paid for before the next: 50 fuel is 16,666 keys, of the 120,000 they have
    expect(
      await listedBy(assign(keysOf(many)), many, 64 << 20, 50)
    ).toBeLessThan(30_000)
    // the version 1 atoms, refused by their size
    for (const step of [
      { op: 'merge', a: id('o'), b: id('o'), result: 'r' },
      { op: 'omit', obj: id('o'), keys: id('none'), result: 'r' },
    ])
      expect(
        await listedBy(
          { $ajs: 2, op: 'seq', steps: [step] },
          { o, none: [] },
          1_300_000
        )
      ).toBeLessThan(10 * 20_000)
  })

  it('a call that is refused has paid for the look', async () => {
    const list = Array.from({ length: 100_000 }, () => null)
    const upTo = (n: number) => Array.from({ length: n }, (_, i) => i).join()
    const fields = Object.fromEntries(list.map((_, i) => ['k' + i, 1]))
    const paidFor = async (
      times: number,
      call: string,
      args: any,
      maxHeapBytes: number
    ) => {
      const { ast } = transpile(
        `function f({ h }) { const s = Set([1])\n let n = 0\n for (const i of [${upTo(
          times
        )}]) { try { const x = ${call} } catch (e) { n = n + 1 } }\n return { n } }`
      ) as any
      ast.inputSchema = undefined
      const r = await new AgentVM().run(ast, args, {
        fuel: 1e6,
        maxHeapBytes,
        argsMaxBytes: 1e8,
      })
      expect([call, r.error, r.result]).toEqual([call, undefined, { n: times }])
      return r.fuelUsed
    }
    // what one more costs, whatever taking the arguments in did
    const refused = async (call: string, args: any, maxHeapBytes: number) =>
      ((await paidFor(4, call, args, maxHeapBytes)) -
        (await paidFor(2, call, args, maxHeapBytes))) /
      2
    // 100,000 looks at up to 31 ns, at 100 µs a unit of fuel
    for (const call of ['Set(h)', 's.union(h)', 'Object.fromEntries(h)'])
      expect(await refused(call, { h: list }, 3e6)).toBeGreaterThan(20)
    // by the type of the last thing in it
    const bad = [...list.map(() => ['k', 1]), 'x']
    expect(
      await refused('Object.fromEntries(h)', { h: bad }, 1 << 26)
    ).toBeGreaterThan(20)
    expect(
      await refused('Date(0).add(h)', { h: { ...fields, z: 'x' } }, 1 << 26)
    ).toBeGreaterThan(20)
    for (const call of ['Object.keys(h)', 'Object.entries(h)'])
      expect(await refused(call, { h: fields }, 1.2e7)).toBeGreaterThan(20)
  })
})
