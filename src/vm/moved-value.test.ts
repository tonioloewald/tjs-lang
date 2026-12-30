/**
 * A VALUE NOTHING HOLDS, WHILE A STEP MOVES IT.
 *
 * `nums.unshift(l.pop())` takes a list out of one and puts it in another, and in between only the step
 * has it. The step charges for what it inserts, and for what that makes beside it: room at the front of
 * the list, the names an object gains, an entry in a Set's index. Made as two charges, the second could
 * cross the ceiling and measure, and the value, in nobody's hands, was forgotten: a run then held it
 * and as much again (3.5 times `maxHeapBytes`).
 *
 * The window is as wide as the second charge, so each row slides a list's length through the end of what
 * fits. Then it fills another until it is stopped, and all that was pushed must fit, at 16 bytes each.
 * (`Object.assign` gives a new object in 0.14, so those rows bind it.) It also reads the source: a charge
 * that names nothing pending is listed, with who holds the value.
 */
import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import { transpile } from '../lang/core'
import { AgentVM, defineAtom } from './ast'

/** The step, where the list is before it, and how finely to slide past the window. */
const MOVES: Record<
  string,
  {
    step: string
    at?: string
    by: number
    limit?: number
    gains?: number
    text?: boolean
  }
> = {
  push: { step: 'nums.push(l.pop())', by: 200 },
  unshift: { step: 'nums.unshift(l.pop())', by: 200 },
  splice: { step: 'nums.splice(0, 0, l.pop())', by: 200 },
  'Object.assign to an object': {
    step: 'const u = Object.assign(t, l.pop())',
    at: '{ v: [] }',
    by: 20,
  },
  'Object.assign to a list': {
    step: "const u = Object.assign(nums, Object.fromEntries([['1100', l.pop()]]))",
    by: 40,
    // (an index of 1,100 is priced as the long table it makes)
    limit: 1 << 18,
  },
  // it moves nothing, but the names `u` gets must outlast the step that charged for them
  'Object.assign of many names': {
    step: 'const u = Object.assign(t, many)',
    by: 200,
    limit: 1 << 17,
    gains: 300,
  },
  // its text goes to the warnings, which nothing in the program names
  'console.warn': {
    step: 'consoleWarn({ message: l.pop() })',
    text: true,
    by: 80,
    limit: 1 << 17,
  },
  'Set.add': { step: 'set.add(l.pop())', by: 5 },
}

describe('a value a step moves still counts', () => {
  for (const [
    name,
    { step, at = '[]', by, limit = 1 << 16, gains = 0, text = false },
  ] of Object.entries(MOVES))
    it(
      name,
      async () => {
        // (`many` and what `u` has of it, at 88 bytes a name)
        const most = (limit - 2 * gains * 88) / 16
        const many = Object.fromEntries(
          Array.from({ length: gains }, (_, i) => ['g' + i, 1])
        )
        let pushed = 0
        const tick = defineAtom(
          'tick',
          { type: 'object', properties: { i: { type: 'number' } } },
          undefined,
          async ({ i }: any) => void (pushed = i),
          { cost: 0 }
        )
        const vm = new AgentVM({ tick }, { coreAtoms: 'all' })
        const list = at === '[]' ? 'l[0]' : 'l[0].v'
        const { ast } = transpile(
          `function f({ n, nums, t, many }) {
  const set = Set([])
  ${
    text
      ? // eight characters for each number a list would hold
        "const l = ['x'.repeat(8 * n)]\n let i = n"
      : `const l = [${at}]\n let i = 0\n while (i < n) { ${list}.push(i)\n i = i + 1 }`
  }
  tick({ i })
  ${step}
  const rest = []
  while (true) { rest.push(i)\n i = i + 1\n tick({ i }) }
}`,
          { atoms: vm.atoms as any }
        ) as any
        ast.inputSchema = undefined
        const nums = Array.from({ length: 1_000 }, (_, i) => i)
        const t = Object.fromEntries(
          Array.from({ length: 16 }, (_, i) => ['k' + i, 1])
        )
        const run = async (n: number) => {
          pushed = 0
          const r = await vm.run(
            ast,
            { n, nums, t, many },
            { fuel: 1e6, maxHeapBytes: limit }
          )
          expect(r.error?.message).toStartWith('Heap limit exceeded')
          return pushed
        }
        // the longest that can be moved, by halving
        let fits = 0
        let not = most
        while (not - fits > 1) {
          const n = (fits + not) >> 1
          if ((await run(n)) > n) fits = n
          else not = n
        }
        expect(fits).toBeGreaterThan(most / 4)
        const held: number[] = []
        for (let k = 0; k < 24; k++) held.push(await run(fits - k * by))
        expect(Math.max(...held)).toBeLessThanOrEqual(most)
      },
      60_000
    )
})

/** `function › the call`: why no value is in nobody's hands there. */
const NOTHING_PENDING: Record<string, string> = {
  'defineAtom › chargeHeap(ctx, 0, op, []':
    'charges nothing, before a nested body: what the steps around it hold is a root (`holding`)',
  'measureIfDue › reconcileHeap(ctx, []':
    'only ever raises the estimate, so what it does not see is not forgiven',
  'reserve › reconcileHeap(ctx, []':
    'asks for room for what is not made yet; what the step holds is in flight',
  'chargeKeysCopied › holdForRun(ctx, bytes, op, []':
    "a copy not made yet, and passed as such; its values are the program's",
  'chargeResultSlot › chargeHeap(ctx, SLOT_BYTES, op, []':
    'a slot of a list that is a root; the value in it is charged by its own walk',
  'setStateVar › chargeHeap(ctx, scopeNameBytes(key), op, []':
    'traced: the entry that says a text of that name was replaced; it holds a number',
  'setStateVar › chargeHeap(ctx, propertyBytes(key) + scopeNameBytes(key), op, []':
    'written already: the scope holds it',
  "traceInputOf › holdForRun(ctx, bytes, 'trace', []":
    "a copy not made yet, and passed as such; its values are the program text's",
  'trackHeapWrite › chargeHeap(ctx, SLOT_BYTES, op, []':
    'written already: the scope holds it',
  'trackHeapWrite › chargeHeap(ctx, bytes, op, []':
    'written already: the scope holds it',
}

it('every charge that names nothing pending is listed', () => {
  const source = readFileSync(join(import.meta.dir, 'runtime.ts'), 'utf8')
  const found: string[] = []
  // from one function to the next, however a call is laid out
  for (const part of source.split(/^(?=(?:export )?(?:async )?function )/m)) {
    const inside = /function (\w+)/.exec(part)?.[1] ?? ''
    const calls = part
      .replace(/\s+/g, ' ')
      .replace(/\( /g, '(')
      .matchAll(
        /\b(?:chargeHeap|holdForRun|reconcileHeap)\(ctx, (?:(?!; )[^{}])*?\[\]/g
      )
    for (const [call] of calls) found.push(`${inside} › ${call}`)
  }
  expect(found.sort()).toEqual(Object.keys(NOTHING_PENDING).sort())
})
