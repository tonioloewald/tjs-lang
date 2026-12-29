/**
 * THE ESTIMATE IS NEVER BELOW WHAT A MEASUREMENT WOULD FIND.
 *
 * `maxHeapBytes` is held by an estimate that only grows, and measured only when it reaches the limit. So
 * a place that keeps a value and charges it wrong is found by nobody until a program has held many times
 * the limit: six reviews in a row each found another (the default store, a traced message, an error's
 * text). This asks the VM itself, at every place crossed with every awkward value, and for every method
 * that changes a list in place: from one turn of a loop to another, did the estimate grow by at least as
 * much as a measurement did?
 *
 * The last test is of the backstop for the next such place: `measureIfDue`.
 *
 * It can't see a place no root reaches (`held-values.test.ts`), or a price that is wrong in both
 * (`engine-bytes.test.ts`). A new place to keep a value belongs in KEEPERS.
 */
import { describe, it, expect } from 'bun:test'
import { transpile } from '../lang/core'
import { AgentVM, defineAtom } from './ast'
import { heapReading, methodBudgets } from './runtime'

/** Each a new one every turn. */
const VALUES: Record<string, string> = {
  'an empty object': '{}',
  'empty objects': '[{}, {}, {}, {}, {}, {}, {}, {}]',
  'empty lists': '[[], [], [], [], [], [], [], []]',
  'a number-like name': "{ '1000': i }",
  'number-like names': "[{ '1000': i }, { '1000': i }, { '2000': i }]",
  'short texts': "['a' + (i % 10), 'b' + (i % 10), 'c' + (i % 10)]",
  'a long text': "('text' + i).repeat(50)",
  fractions: '[i + 0.5, i + 0.25, i + 0.75]',
  'whole numbers': '[i, i, i, i, i, i]',
  'new names': "Object.fromEntries([['k' + i, 1], ['l' + i, 2]])",
  'many names': `{ ${Array.from({ length: 20 }, (_, j) => `n${j}: i`).join(
    ', '
  )} }`,
  'a list with gaps': 'holes.slice(0)',
  'a Set': 'Set([i, i + 1, i + 0.5])',
  'a Date': 'Date(i * 1000)',
  'one object many times': '[many, many, many, many]',
}

/** Where a run keeps `V`. Some are `traced`, and some take text only. */
const KEEPERS: Record<string, string> = {
  'a push': 'all.push(V)',
  'a push of a name': 'const o = V\n all.push(o)',
  'the version 1 push': 'const o = V\n push({ list: all, item: o })',
  'an unshift': 'all.unshift(V)',
  'a splice': 'all.splice(0, 0, V)',
  // (it gives a new object in 0.14)
  'an assign': "kept = Object.assign(kept, Object.fromEntries([['h' + i, V]]))",
  'a Set': 'set.add(V)',
  'a chain of objects': 'chain = { next: chain, v: V }',
  'a spread': 'chain = { ...{ next: chain, v: V } }',
  'a concat': 'all = all.concat([V])',
  'the store': "storeSet({ key: 'k' + i, value: V })",
  'the store, by a name': "const o = V\n storeSet({ key: 'k' + i, value: o })",
  'console.warn': 'consoleWarn({ message: V })',
  'traced: console.log': 'consoleLog({ message: V })',
  'traced: console.warn': 'consoleWarn({ message: V })',
  'traced: a name': 'const o = V',
  'traced: a push': 'all.push(V)',
  'traced: an error that is caught':
    'try { Error(JSON.stringify(V)) } catch (e) { i = i + 0 }',
  'traced: an error that another replaces':
    "try { try { const z = [Error(JSON.stringify(V))] } finally { Error('b') } } catch (e) { i = i + 0 }",
}

/** What only this VM keeps: its regex engine's, and what goes with a sub-program. Whole bodies. */
const OURS: Record<string, string> = {
  'a pattern': 'all.push(/a+(b)[0-9]/g)',
  'a match': "all.push(('ab' + i).match(/a(.)(\\d)/))",
  'a match with names': "all.push(('ab' + i).match(/(?<a>a)(?<n>.)/))",
  'a match of a longer text': "all.push(('ab' + i).repeat(300).match(/a(.)/))",
  'a match of a text too long to keep':
    "all.push(('ab' + i).repeat(3000).match(/a(.)/))",
  'every match': "all.push(('abcd' + i).match(/[a-d]/g))",
  'pieces, by a pattern': "all.push(('a,b,c' + i).split(/,/))",
  'text a pattern replaced': "all.push(('a,b' + i).replace(/,/g, '-'))",
  "a memo's key":
    "const z = memoize({ key: ('k' + i).repeat(1000), steps: [] })",
  "a cached entry's key":
    "const z = cache({ key: ('k' + i).repeat(1000), steps: [] })",
  'traced: a long error that another replaces':
    "try { try { const z = [Error(('text' + i).repeat(1000))] } finally { Error('b') } } catch (e) { i = i + 0 }",
  'a mapped list': 'const o = nums.map(n => { return [n + i] })\n all.push(o)',
  'a filtered list': 'const o = nums.filter(n => n > 5)\n all.push(o)',
  'a reduced list':
    'const o = nums.reduce((acc, n) => { return acc.concat([n + i]) }, [])\n all.push(o)',
}

/** What a method that changes a list in place is given, and the lists it is given to. */
const CHANGES: Record<string, string> = {
  push: "o.push('a', 0.5)",
  pop: 'o.pop()',
  shift: 'o.shift()',
  unshift: "o.unshift('a', 0.5)",
  splice: "o.splice(1, 1, 'a', 0.5, {})",
  reverse: 'o.reverse()',
  sort: 'o.sort()',
  fill: 'o.fill(0.5)',
  copyWithin: 'o.copyWithin(0, 5)',
}
const LISTS: Record<string, string> = {
  // (longer than what a turn is charged besides, so that nothing hides a missing charge)
  numbers: 'long.slice(0)',
  gaps: 'holes.slice(0)',
  nulls: 'nulls.slice(0)',
  'nulls, then fractions': 'mixed.slice(0)',
}

const FROM = 8
const TO = 40

/** The loop most rows run in, `BODY` in it. */
const LOOP = `function f({ nums, long, many, nulls, mixed, holes }) {
  let all = []
  let chain = null
  let kept = {}
  const set = Set([])
  let i = 0
  while (i <= ${TO}) {
    BODY
    LOOK
    i = i + 1
  }
  return { n: 1 }
}`
/** Programs of another shape, where nothing gives `V` a name. */
const NAMELESS: Record<string, string> = {
  "a map's return": `function f({ many, holes }) {
  let i = 0
  const all = Array.from({ length: ${TO + 1} }).map((x) => {
    LOOK
    i = i + 1
    return V
  })
  return { n: 1 }
}`,
  'a return that waits for its finally': `function hold(i, many, holes) {
  if (i > ${TO}) { return 0 }
  try { return V } finally {
    LOOK
    const r = hold(i + 1, many, holes)
  }
}
function f({ many, holes }) {
  const r = hold(0, many, holes)
  return { n: 1 }
}`,
  'an error that waits for its finally': `function hold(i, many, holes) {
  if (i > ${TO}) { return 0 }
  try { Error(JSON.stringify(V)) } finally {
    LOOK
    const r = hold(i + 1, many, holes)
  }
  return 0
}
function f({ many, holes }) {
  try { const r = hold(0, many, holes) } catch (e) { return { n: 0 } }
  return { n: 1 }
}`,
}

const growth = (body: string, traced: boolean) =>
  grown(LOOP.replace('BODY', body), traced)
async function grown(source: string, traced: boolean) {
  const at: Record<number, { estimate: number; live: number }> = {}
  const look = defineAtom(
    'look',
    undefined,
    undefined,
    async ({ i }: any, ctx: any) => void (at[i] = heapReading(ctx)),
    { effects: 'vm', cost: 0 } as any
  )
  const vm = new AgentVM({ look }, { coreAtoms: 'all' })
  const { ast } = transpile(
    source.replace('LOOK', `if (i === ${FROM} || i === ${TO}) look({ i })`),
    { atoms: vm.atoms as any }
  ) as any
  ast.inputSchema = undefined
  const nums = Array.from({ length: 60 }, (_, i) => i)
  const long = Array.from({ length: 600 }, (_, i) => i)
  const nulls = nums.map(() => null)
  const mixed = [...nulls, ...nums.map((i) => i + 0.5)]
  const many = Object.fromEntries(nums.map((i) => ['m' + i, i]))
  // (a program in 0.14 has no way to make a list with gaps, and may be given one)
  const holes: unknown[] = []
  holes[0] = 1
  holes[600] = 1
  const r = await vm.run(
    ast,
    { nums, long, many, nulls, mixed, holes },
    { fuel: 1e7, trace: traced }
  )
  expect(r.error?.message).toBeUndefined()
  return {
    estimate: at[TO].estimate - at[FROM].estimate,
    live: at[TO].live - at[FROM].live,
  }
}

describe('the estimate grows by what a run keeps', () => {
  for (const [place, keep] of Object.entries(KEEPERS))
    it(place, async () => {
      const short: string[] = []
      for (const [what, value] of Object.entries(VALUES)) {
        const { estimate, live } = await growth(
          keep.replace('V', value),
          place.startsWith('traced')
        )
        // apparatus: something was kept
        expect(live).toBeGreaterThan(0)
        if (estimate < live)
          short.push(`${what}: ${(live / estimate).toFixed(1)} times`)
      }
      expect(short).toEqual([])
    })
})

describe('and by what this VM keeps that needs no value of ours', () => {
  for (const [place, body] of Object.entries(OURS))
    it(place, async () => {
      const { estimate, live } = await growth(body, place.startsWith('traced'))
      expect(live).toBeGreaterThan(0)
      expect({ live, enough: estimate >= live }).toEqual({ live, enough: true })
    })
})

describe('and by what a program keeps that has no name for it', () => {
  for (const [place, source] of Object.entries(NAMELESS))
    it(place, async () => {
      const short: string[] = []
      for (const [what, value] of Object.entries(VALUES)) {
        const { estimate, live } = await grown(
          source.replace('V', value),
          false
        )
        expect(live).toBeGreaterThan(0)
        // (what the VM holds it in, a call: the same few hundred bytes whatever the value is)
        const inCalls = /waits/.test(place) ? 600 * (TO - FROM) : 0
        if (estimate + inCalls < live)
          short.push(`${what}: ${(live / estimate).toFixed(2)} times`)
      }
      expect(short).toEqual([])
    })
})

describe('the estimate grows by what a change adds to a list already kept', () => {
  it('every method that changes one is here', () => {
    expect(
      methodBudgets
        .mutating()
        .filter((m) => !(m in CHANGES) && !SETS.includes(m))
    ).toEqual([])
  })
  for (const [method, change] of Object.entries(CHANGES))
    it(method, async () => {
      const short: string[] = []
      for (const [what, list] of Object.entries(LISTS)) {
        const { estimate, live } = await growth(
          `const o = ${list}\n all.push(o)\n ${change}`,
          false
        )
        if (estimate < live)
          short.push(`${what}: ${(live / estimate).toFixed(2)} times`)
      }
      expect(short).toEqual([])
    })
})
const SETS = ['add', 'remove', 'clear']

it('a place that charges nothing hides about a quarter of the ceiling, not many of them', async () => {
  const LIMIT = 1 << 20
  // however much is held already: 0, or three quarters of the ceiling
  for (const already of [0, 0.75]) {
    let kept = 0
    const hoard = defineAtom(
      'hoard',
      undefined,
      undefined,
      async ({ value }: any, ctx: any) => {
        ctx.memo.set(kept, value) // a root, and no charge
        kept += value.length * 2
      },
      { effects: 'vm', cost: 0 } as any
    )
    const vm = new AgentVM({ hoard }, { coreAtoms: 'all' })
    const { ast } = transpile(
      `function f({ size }) {
  const held = 'a'.repeat(size)
  let i = 0
  while (true) { hoard({ value: ('a' + i).repeat(1000) })
    i = i + 1 }
}`,
      { atoms: vm.atoms as any }
    ) as any
    const r = await vm.run(
      ast,
      { size: (already * LIMIT) / 2 },
      { fuel: 1e5, maxHeapBytes: LIMIT }
    )
    expect(r.error?.message).toMatch(/^Heap limit exceeded/)
    // apparatus: it hoarded
    expect(kept).toBeGreaterThan(LIMIT / 8)
    // (once more than half was held, it used to be measured at half of that and not at a quarter)
    expect(kept).toBeLessThan(already ? LIMIT * 0.3 : LIMIT * 1.6)
  }
})
