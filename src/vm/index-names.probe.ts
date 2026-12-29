/**
 * Every place the VM looks a guest's strings or numbers up, given ones that V8 hashes alike.
 * Run by `index-names.test.ts`, bundled, in a real `node`. Test apparatus, not shipped.
 */
import { AgentVM } from './vm'
import { transpile } from '../lang/core'
import { getStoreCapability } from '../batteries/store'
import { batteryAtoms } from './atoms'
import { stopwatch } from './pace-verdict.probe'

type Json = Record<string, any>
type Door = (xs: any[]) => {
  ast: any
  args: Json
  trace?: boolean
  capabilities?: Json
}

const program = (source: string): any => transpile(source).ast
const v1 = (...steps: Json[]): any => ({ op: 'seq', steps })
const arg = (path: string) => ({ $kind: 'arg', path })
const keyed = (names: string[], value: unknown = 1): Json =>
  Object.fromEntries(names.map((k) => [k, value]))
const UNION = {
  type: 'object',
  additionalProperties: { type: 'object', additionalProperties: true },
  anyOf: [{ required: ['absent'] }, { type: 'object' }],
}

/** Doors that take a list of anything: tried with strings and with numbers. */
export const DATA_DOORS: Record<string, Door> = {
  "the run's result": (xs) => ({
    ast: program(`function f({ xs }) { return { xs } }`),
    args: { xs },
  }),
  "the run's trace": (xs) => ({
    ast: program(`function f({ xs }) { let ys = xs
  let n = 1
  return { n } }`),
    args: { xs },
    trace: true,
  }),
  "a capability's input": (xs) => ({
    ast: program(`function f({ xs }) { storeSet({ key: 'a', value: xs })
  return { n: 1 } }`),
    args: { xs },
  }),
  'Set(list)': (xs) => ({
    ast: program(`function f({ xs }) { const s = Set(xs)
  return { n: s.size } }`),
    args: { xs },
  }),
  'Set.add, has and remove': (xs) => ({
    ast: program(`function f({ xs }) { const s = Set([])
  let n = 0
  for (const x of xs) { s.add(x)
    if (s.has(x)) { n = n + 1 } }
  const last = Set([xs[0]])
  last.remove(xs[0])
  return { n, m: s.size + last.size } }`),
    args: { xs },
  }),
  'Set.union, intersection and diff': (xs) => ({
    ast: program(`function f({ xs }) { const s = Set(xs)
  const a = s.intersection(s)
  const b = s.diff(a)
  const c = a.union(b)
  return { n: a.size, m: b.size, o: c.size } }`),
    args: { xs },
  }),
  'JSON.stringify and join': (xs) => ({
    ast: program(`function f({ xs }) {
  return { n: JSON.stringify(xs).length + xs.join(',').length } }`),
    args: { xs },
  }),
  'JSON.parse, a list': (xs) => ({
    ast: program(`function f({ text }) { const ys = JSON.parse(text)
  return { n: ys.length } }`),
    args: { text: JSON.stringify(xs) },
  }),
  'omit, a list of anything': (xs) => ({
    ast: v1({ op: 'omit', obj: { a: 1 }, keys: arg('xs'), result: 'r' }),
    args: { xs },
  }),
  'an enum': (xs) => ({
    ast: program(
      `function f({ sc }) { return { n: Schema.isValid('x', sc) } }`
    ),
    args: { sc: { enum: xs.slice(0, 9_000) } },
  }),
}

/** Doors that take names or text: tried with strings. */
export const NAME_DOORS: Record<string, Door> = {
  'JSON.parse, values and keys': (xs) => ({
    ast: program(`function f({ text }) { const o = JSON.parse(text)
  return { n: Object.keys(o).length } }`),
    args: { text: JSON.stringify(Object.fromEntries(xs.map((x) => [x, x]))) },
  }),
  'JSON.parse, digits written as escapes': (xs) => ({
    ast: program(`function f({ text }) { const ys = JSON.parse(text)
  return { n: ys.length } }`),
    args: {
      text: `[${xs
        .map(
          (x) => `"${x[0]}\\u00${x.charCodeAt(1).toString(16)}${x.slice(2)}"`
        )
        .join(' ,\n')}]`,
    },
  }),
  'JSON.parse, text that is not valid': (xs) => ({
    ast: program(`function f({ text }) { let n = 0
  try { const ys = JSON.parse(text) } catch (e) { n = 1 }
  return { n } }`),
    args: { text: JSON.stringify(xs) + 'x' },
  }),
  'JSON.parse, a few at a time': (xs) => ({
    ast: program(`function f({ texts }) { let n = 0
  for (const t of texts) { const ys = JSON.parse(t)
    n = n + ys.length }
  return { n } }`),
    args: {
      texts: Array.from({ length: Math.ceil(xs.length / 20) }, (_, i) =>
        JSON.stringify(xs.slice(i * 20, i * 20 + 20))
      ),
    },
  }),
  split: (xs) => ({
    ast: program(
      `function f({ text }) { return { n: text.split(',').length } }`
    ),
    args: { text: xs.join(',') },
  }),
  'split by a regex': (xs) => ({
    ast: program(
      `function f({ text }) { return { n: text.split(/,/).length } }`
    ),
    args: { text: xs.join(',') },
  }),
  'match, every one': (xs) => ({
    ast: program(
      `function f({ text }) { return { n: text.match(/[^,]+/g).length } }`
    ),
    args: { text: xs.join(',') },
  }),
  'match, a group at a time': (xs) => ({
    ast: program(`function f({ xs }) { let n = 0
  for (const x of xs) { const m = x.match(/^-(?<id>.*)$/)
    n = n + m[1].length + m.groups.id.length }
  return { n } }`),
    args: { xs: xs.map((x) => '-' + x) },
  }),
  'replace, a template of names': (xs) => ({
    ast: program(
      `function f({ t }) { return { n: 'ab'.replace(/(?<a>b)/, t).length } }`
    ),
    args: { t: xs.map((x) => `$<${x}>`).join('') },
  }),
  'replaceAll, a template of names': (xs) => ({
    ast: program(
      `function f({ t }) { return { n: 'ab'.replaceAll(/(?<a>b)/g, t).length } }`
    ),
    args: { t: xs.map((x) => `$<${x}>`).join('') },
  }),
  'the v1 split': (xs) => ({
    ast: v1({ op: 'split', str: arg('text'), sep: ',', result: 'r' }),
    args: { text: xs.join(',') },
  }),
  'slice, one at a time': (xs) => ({
    ast: program(`function f({ xs }) { let n = 0
  for (const x of xs) { const y = x.slice(1)
    n = n + y.length }
  return { n } }`),
    args: { xs: xs.map((x) => 'k' + x) },
  }),
  'Object.keys and fromEntries': (xs) => ({
    ast: program(`function f({ pairs }) { const o = Object.fromEntries(pairs)
  return { n: Object.keys(o).length } }`),
    args: { pairs: xs.map((x) => [x, 1]) },
  }),
  'an argument that is a dictionary': (xs) => ({
    ast: program(`function f({ o }) { return { n: 1 } }`),
    args: { o: keyed(xs) },
  }),
  'arguments of every name': (xs) => ({
    ast: v1({ op: 'varSet', key: 'a', value: 1 }),
    args: keyed(xs),
  }),
  'Object.values, entries and assign, and a spread': (xs) => ({
    ast: program(`function f({ o }) { const p = { a: 1, ...o }
  const q = Object.assign({}, o)
  return { n: Object.values(p).length + Object.entries(q).length } }`),
    args: { o: keyed(xs) },
  }),
  merge: (xs) => ({
    ast: v1({ op: 'merge', a: arg('o'), b: { a: 1 }, result: 'r' }),
    args: { o: keyed(xs) },
  }),
  'Schema.isValid, a dictionary': (xs) => ({
    ast: program(
      `function f({ o, sc }) { return { n: Schema.isValid(o, sc) } }`
    ),
    args: {
      o: keyed(xs),
      sc: {
        type: 'object',
        additionalProperties: { type: 'number' },
        maxProperties: 1e6,
      },
    },
  }),
  'Schema.object': (xs) => ({
    ast: program(`function f({ o }) { const sc = Schema.object(o)
  return { n: sc.required.length } }`),
    args: { o: keyed(xs.slice(0, 9_000), { type: 'number' }) },
  }),
  'filter, a dictionary beside a union': (xs) => ({
    ast: program(`function f({ v, sc }) { const r = filter(v, sc)
  return { r: 1 } }`),
    args: { v: keyed(xs, { a: 1 }), sc: UNION },
  }),
  'a v1 return schema': (xs) => ({
    ast: v1(
      { op: 'varSet', key: 'v', value: arg('v') },
      { op: 'return', schema: { type: 'object', properties: { v: UNION } } }
    ),
    args: { v: keyed(xs, { a: 1 }) },
  }),
  omit: (xs) => ({
    ast: v1({ op: 'omit', obj: arg('o'), keys: arg('xs'), result: 'r' }),
    args: { xs, o: keyed(xs) },
  }),
  pick: (xs) => ({
    ast: v1({ op: 'pick', obj: arg('o'), keys: arg('xs'), result: 'r' }),
    args: { xs, o: keyed(xs) },
  }),
  template: (xs) => ({
    ast: v1({
      op: 'template',
      tmpl: xs.map((x) => `{{${x}}}`).join(''),
      vars: keyed(xs),
      result: 'r',
    }),
    args: {},
  }),
  'the default store': (xs) => ({
    ast: program(`function f({ xs }) {
  for (const x of xs) { storeSet({ key: x, value: 1 }) }
  return { n: 1 } }`),
    args: { xs },
  }),
  "the batteries' store": (xs) => ({
    ast: program(`function f({ xs }) {
  for (const x of xs) { storeSet({ key: x, value: 1 }) }
  return { n: 1 } }`),
    args: { xs },
    capabilities: { store: getStoreCapability() },
  }),
  "the batteries' collections": (xs) => ({
    ast: v1({
      op: 'map',
      items: arg('xs'),
      as: 'x',
      steps: [
        {
          op: 'storeCreateCollection',
          collection: { $expr: 'ident', name: 'x' },
        },
      ],
      result: 'r',
    }),
    args: { xs },
    capabilities: { store: getStoreCapability() },
  }),
  memoize: (xs) => ({
    ast: v1({
      op: 'map',
      items: arg('xs'),
      as: 'x',
      steps: [
        {
          op: 'memoize',
          key: { $expr: 'ident', name: 'x' },
          steps: [],
          result: 'm',
        },
      ],
      result: 'r',
    }),
    args: { xs },
  }),
  // hand-built: the compiler cannot declare a variable named by a number
  'variables and constants': (xs) => ({
    ast: v1(...xs.map((key) => ({ op: 'constSet', key, value: 1 }))),
    args: {},
  }),
  'traced variables': (xs) => ({
    ast: v1(
      ...xs.slice(0, 200).map((key) => ({ op: 'varSet', key, value: 1 }))
    ),
    args: {},
    trace: true,
  }),
}

/** Text that makes the marking pattern read the most it can, each `n` characters. */
export const PATTERN_TEXTS: Record<string, (n: number) => string> = {
  'marks that never end': (n) => '"' + '~'.repeat(n),
  'marks written as escapes': (n) => '"' + '\\u007e'.repeat(n / 6),
  'digits that never end': (n) => '"' + '1'.repeat(n),
  quotes: (n) => '"'.repeat(n),
  'digits between quotes': (n) => '"1'.repeat(n / 2),
  'digits, then spaces': (n) => '"1"' + ' '.repeat(n),
  'digits, then spaces, again': (n) =>
    ('"1"' + ' '.repeat(997)).repeat(n / 1e3),
  'one long marked value': (n) => '"' + '~'.repeat(n) + '1"',
  'numbers, and one that is marked': (n) => `["1"${',0'.repeat(n / 2)}]`,
  'objects, and one that is marked': (n) => `["1"${',{"a":0}'.repeat(n / 8)}]`,
}

/** Microseconds of `JSON.parse` in the VM per fuel, for each. */
export async function patternPaces(n: number): Promise<Record<string, number>> {
  const ast = program(`function f({ text }) { let n = 0
  try { const v = JSON.parse(text) } catch (e) { n = 1 }
  return { n } }`)
  const idle = program(`function f({ text }) { let n = 0
  return { n } }`)
  const vm = new AgentVM()
  const out: Record<string, number> = {}
  const options = { fuel: 1e7, maxHeapBytes: 1 << 30, argsMaxBytes: 1 << 30 }
  for (const [name, make] of Object.entries(PATTERN_TEXTS)) {
    const args = { text: make(n) }
    const time = async (a: any) => {
      let ms = Infinity
      let spent = 0
      for (let i = 0; i < 3; i++) {
        const worked = stopwatch()
        const r = await vm.run(a, args, { ...options, timeoutMs: 60_000 })
        ms = Math.min(ms, worked())
        if (r.error) throw r.error
        spent = r.fuelUsed
      }
      return { ms, spent }
    }
    const base = await time(idle)
    const full = await time(ast)
    out[name] = ((full.ms - base.ms) * 1000) / (full.spent - base.spent)
  }
  return out
}

/** V8's `ComputeUnseededHash`, which places a number in a native Map or Set. */
export function v8IntegerHash(n: number): number {
  let h = n | 0
  h = (~h + (h << 15)) | 0
  h ^= h >>> 12
  h = (h + (h << 2)) | 0
  h ^= h >>> 4
  h = Math.imul(h, 2057)
  h ^= h >>> 16
  return h & 0x3fffffff
}

/** The multiplier that undoes `m`, modulo 2^32. */
function inverse(m: number): number {
  let x = m
  for (let i = 0; i < 5; i++) x = Math.imul(x, 2 - Math.imul(m, x))
  return x
}
const unshift = (h: number, by: number): number => {
  let x = h
  for (let s = by; s < 32; s += by) x = h ^ (x >>> by)
  return x
}

/** `n` positive integers that share the low 14 bits of that hash: its steps, undone in turn. */
export function collidingNumbers(n: number): number[] {
  const out: number[] = []
  for (let i = 1; out.length < n; i++) {
    let h = unshift(i << 14, 16)
    h = unshift(Math.imul(h, inverse(2057)), 4)
    h = unshift(Math.imul(h, inverse(5)), 12)
    h = Math.imul(h + 1, inverse(32767))
    if (h > 0) out.push(h)
  }
  return out
}

export interface Reading {
  door: string
  family: string
  ms: number
  plainMs: number
  fuel: number
  error: string | undefined
}

/** Each door with `n` colliding values and with as many that do not, the quickest of three. */
export async function readings(n: number): Promise<Reading[]> {
  const out: Reading[] = []
  const vm = new AgentVM(batteryAtoms as any)
  const apart = Array.from({ length: n }, (_, i) => String((i + 1) * 65_536))
  const chosen = collidingNumbers(n)
  const families: Array<[string, any[], any[], Record<string, Door>]> = [
    [
      'text, 65,536 apart',
      apart,
      apart.map((x) => 'k' + x),
      { ...DATA_DOORS, ...NAME_DOORS },
    ],
    [
      'text, chosen by the integer hash',
      chosen.map(String),
      chosen.map((_, i) => String(1e9 + i)),
      { ...DATA_DOORS, ...NAME_DOORS },
    ],
    [
      'numbers, chosen by the integer hash',
      chosen,
      chosen.map((_, i) => 1e9 + i),
      DATA_DOORS,
    ],
  ]
  for (const [family, hard, plain, doors] of families)
    for (const [door, make] of Object.entries(doors)) {
      const time = async (xs: any[]) => {
        const { ast, args, trace, capabilities } = make(xs)
        let ms = Infinity
        let r: any
        for (let i = 0; i < 3; i++) {
          const worked = stopwatch()
          r = await vm.run(ast, args, {
            fuel: 1e6,
            timeoutMs: 120_000,
            maxHeapBytes: 1 << 28,
            argsMaxBytes: 1 << 28,
            trace,
            capabilities,
          } as any)
          ms = Math.min(ms, worked())
          if (ms > 1_000) break
        }
        return { ms, r }
      }
      const a = await time(plain)
      const b = await time(hard)
      out.push({
        door,
        family,
        ms: b.ms,
        plainMs: a.ms,
        fuel: b.r.fuelUsed,
        error: b.r.error?.message ?? a.r.error?.message,
      })
    }
  return out
}

if (process.argv[2] === 'readings')
  readings(Number(process.argv[3])).then((r) => {
    console.log(JSON.stringify(r))
    process.exit(0)
  })
if (process.argv[2] === 'paces')
  patternPaces(Number(process.argv[3])).then((r) => {
    console.log(JSON.stringify(r))
    process.exit(0)
  })
