/**
 * What working out the price of a call allocates: every method of every kind, and every global, over
 * arguments made to be awkward. A probe for `pricing-memory.test.ts`, which runs it in a heap little
 * larger than the arguments: a price that keeps much ends it. It says on stderr what it is trying.
 */
import { writeSync } from 'node:fs'
import { transpile } from '../lang/core'
import { compileRegex } from './regex'
import { AgentVM } from './vm'
import { defineAtom, methodBudgets, type RuntimeContext } from './runtime'

const makeSet = methodBudgets.namespace('Set') as (items: unknown[]) => unknown
const makeDate = methodBudgets.namespace('Date') as (ms: number) => unknown

const N = 20_000
const each = <T>(f: (i: number) => T) =>
  Array.from({ length: N }, (_, i) => f(i))
const wide = Object.fromEntries(each((i) => ['k' + i, i]))
const numbered = Object.fromEntries(each((i) => [i, i]))
const scattered = Object.fromEntries(each((i) => [String(i * 7919), i]))
let deep: unknown = 1
for (let i = 0; i < 1500; i++) deep = [deep]
const VALUES: Record<string, unknown> = {
  // (what reads a text at one byte a character is told from what makes something of each)
  braces: '{'.repeat(3e6),
  'open names': '{"1":'.repeat(4 * N),
  'names in one object': '{' + '"1":1,'.repeat(3 * N),
  quotes: '"'.repeat(20 * N),
  escapes: '"' + '\\"'.repeat(10 * N),
  digits: '1'.repeat(20 * N),
  accents: '\u0130'.repeat(20 * N),
  word: 'ab',
  numbers: each((i) => i),
  texts: each((i) => 'text ' + i),
  pairs: each((i) => ['k' + i, i]),
  'one object, many times': Array(N).fill(wide),
  'one list, many times': Array(200).fill(each((i) => i)),
  holes: new Array(20 * N),
  wide,
  numbered,
  scattered,
  deep,
  'a claimed length': { length: 5 * N },
  set: makeSet(each((i) => 'm' + i)),
  date: makeDate(0),
  'a date of the host': new Date(0),
  number: 1e5,
  yes: true,
  nothing: null,
}

// A run's own context, taken by a host's atom: each price is worked out with fuel and an estimate of its own.
let real: RuntimeContext | undefined
const take = defineAtom(
  'take',
  { type: 'object', properties: {} },
  undefined,
  async (_: unknown, ctx: RuntimeContext) => void (real = ctx),
  { cost: 0 }
)
await new AgentVM({ take }).run(
  transpile('function f() { take({}) }').ast,
  {},
  { maxHeapBytes: 64 << 20 }
)
if (!real) throw new Error('the probe has no context')
const context = (fuel: number): RuntimeContext => ({
  ...real!,
  fuel: { current: fuel },
  heapAccount: { bytes: 0, transient: 0 },
  error: undefined,
})

const priced = new Set<string>()
let calls = 0

// The keys the VM lists. Fuel pays for all but a few looks at the biggest objects here, however often a
// call names them, and there are no more looks when it is gone.
let listed = 0
const { keys } = Object
Object.keys = (o: object) => {
  const names = keys(o)
  listed += names.length
  return names
}
const FUEL = 100
const FREE = 12 * N
const KEYS_PER_FUEL = 2_000
const unpaid = new Set<string>()
function countLooks(name: string, call: (ctx: RuntimeContext) => unknown) {
  const ctx = context(FUEL)
  listed = 0
  try {
    call(ctx)
  } catch {
    // refused: what it paid is still asked
  }
  const paid = Math.min(FUEL, FUEL - ctx.fuel.current)
  if (listed > FREE + paid * KEYS_PER_FUEL) unpaid.add(name)
}
let at = ''
function read(
  name: string,
  price: (ctx: RuntimeContext) => unknown,
  /** the same through the gate a program's call meets, which also pays for a refusal */
  allow: (ctx: RuntimeContext) => unknown
) {
  // said before it is tried: this process may die of it
  if (name !== at) writeSync(2, `${(at = name)}\n`)
  calls++
  countLooks(name, allow)
  try {
    price(context(1e9))
    priced.add(name)
  } catch (e) {
    // refused: by its types, or as a price would be, after working it out
    if (!/ must be |takes at most| needs /.test(String((e as Error).message)))
      priced.add(name)
  }
}

/** A few argument lists: none, each value, each with something else, and one value many times. */
const lists: unknown[][] = [[]]
for (const v of Object.values(VALUES)) {
  lists.push([v], Array(200).fill(v), ['ab', v])
  for (const other of ['word', 'number', 'wide', 'digits'])
    lists.push([v, VALUES[other]])
}
const receivers: unknown[] = [...Object.values(VALUES), compileRegex('a+', 'g')]
for (const space of [
  'Array',
  'Object',
  'JSON',
  'String',
  'Math',
  'Number',
  'Date',
  'Schema',
  'console',
])
  receivers.push(methodBudgets.namespace(space))

for (const receiver of receivers) {
  if (receiver === undefined) continue
  const kind = methodBudgets.kindOf(receiver)
  for (const method of methodBudgets.methodsOf(kind))
    for (const args of lists)
      read(
        `${kind}.${method}`,
        (ctx) => methodBudgets.bound(method, receiver, args, ctx),
        (ctx) => methodBudgets.allow(method, receiver, args, ctx)
      )
}
for (const name of methodBudgets.globals())
  for (const args of lists)
    read(
      name,
      (ctx) => methodBudgets.globalBound(name, args, ctx),
      (ctx) => methodBudgets.allowGlobal(name, args, ctx)
    )

const all = [
  ...methodBudgets
    .kinds()
    .flatMap((k) => methodBudgets.methodsOf(k).map((m) => `${k}.${m}`)),
  ...methodBudgets.globals(),
]
console.log(
  JSON.stringify({
    calls,
    unpaid: [...unpaid],
    unpriced: all.filter((n) => !priced.has(n)),
  })
)
