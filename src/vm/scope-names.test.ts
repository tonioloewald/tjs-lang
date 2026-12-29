/**
 * A NAME IS MEMORY, WHATEVER IT HOLDS, and so is what a trace keeps of each step.
 *
 * The heap walk counts nothing for a number, because its container was charged for the slot. A scope
 * is a container too, and charged none: a run could bind names to numbers past any `maxHeapBytes`.
 * With tracing on, every event also kept its own copy of its step's fields, uncharged.
 *
 * The rows are hand-built where transpile() can't write a step with that many names or fields.
 * This can't see what an engine really holds: the bytes per name are measured beside
 * `SCOPE_NAME_BYTES`.
 */
import { describe, it, expect } from 'bun:test'
import { transpile } from '../lang/core'
import { AgentVM } from './ast'

const vm = new AgentVM({}, { coreAtoms: 'all' })
const run = (ast: any, opts: Record<string, unknown> = {}) =>
  vm.run(ast, {}, { fuel: 1e6, maxHeapBytes: 1 << 20, ...opts })
const HEAP = /Heap limit exceeded/

/** `depth` scopes, one inside the other, each binding `names` names, then `inner`. */
const nested = (depth: number, names: number, value: unknown): any => {
  let steps: any[] = []
  for (let d = depth; d > 0; d--) {
    const binds = Array.from({ length: names }, (_, i) => ({
      op: 'varSet',
      key: `n${d}_${i}`,
      value,
    }))
    steps = [{ op: 'scope', steps: [...binds, ...steps] }]
  }
  return { op: 'seq', steps }
}

describe('a bound name counts against the heap ceiling', () => {
  for (const [what, value] of [
    ['numbers', 1],
    ['booleans', true],
    ['null', null],
    ['short strings', 'x'],
  ] as const)
    it(`names bound to ${what}, in nested scopes`, async () => {
      const r = await run(nested(8, 1000, value))
      expect(String(r.error?.message)).toMatch(HEAP)
    })

  it('names in one scope', async () => {
    const r = await run(nested(1, 8000, 1))
    expect(String(r.error?.message)).toMatch(HEAP)
  })

  it('names a recursive helper holds at every level', async () => {
    const names = Array.from({ length: 200 }, (_, i) => `  const a${i} = n`)
    const src = `function down(n) {
${names.join('\n')}
  if (n > 0) {
    const r = down(n - 1)
    return r
  }
  return a0
}
function f() {
  const r = down(40)
  return { r }
}`
    const { ast } = transpile(src)
    expect(String((await run(ast)).error?.message)).toMatch(HEAP)
    // the control: the same program, with room
    const roomy = await run(ast, { maxHeapBytes: 1 << 24 })
    expect(roomy.error).toBeUndefined()
    expect(roomy.result).toEqual({ r: 0 })
  })

  it('a scope that has ended stops counting', async () => {
    // 20,000 iterations bind 60,000 names, three at a time
    const { ast } = transpile(`function f() {
  let i = 0
  let sum = 0
  while (i < 20000) {
    const a = i
    const b = a + 1
    const c = b - a
    sum = sum + c
    i = i + 1
  }
  return { sum }
}`)
    const r = await run(ast)
    expect(r.error).toBeUndefined()
    expect(r.result).toEqual({ sum: 20000 })
  })
})

describe("a sub-agent's copy of its input counts against the heap ceiling", () => {
  // `child` starts itself with the input it was given, as deep as sub-agents may nest. Each level
  // holds its own copy of the input's keys, and nothing else that is new.
  const program = (levels: number) => {
    const child: any = transpile(`function child({ box, left }) {
  if (left.length > 0) {
    left.pop()
    const r = agentRun({ agentId: box[1], input: box[2] })
  }
  return { ok: 1 }
}`).ast
    child.inputSchema = undefined
    const top: any = transpile(`function top({ prog, keys, left }) {
  const box = [0]
  const pairs = [['box', box], ['left', left]]
  let i = 0
  while (i < keys) {
    pairs.push(['k' + i, i])
    i = i + 1
  }
  const all = Object.fromEntries(pairs)
  pairs.splice(0, pairs.length)
  box.push(prog)
  box.push(all)
  const r = agentRun({ agentId: prog, input: all })
  return { ok: 1 }
}`).ast
    top.inputSchema = undefined
    return {
      ast: top,
      args: { prog: child, keys: 2000, left: Array(levels).fill(0) },
    }
  }
  const at = async (levels: number, maxHeapBytes: number) => {
    const { ast, args } = program(levels)
    return vm.run(ast, args, { fuel: 1e6, maxHeapBytes })
  }

  it('one a level: refused where they do not fit, and run where they do', async () => {
    // the input is about 150 KB, and building it takes room for its pairs too
    expect((await at(0, 1 << 20)).error).toBeUndefined()
    expect(String((await at(8, 1 << 20)).error?.message)).toMatch(HEAP)
    const roomy = await at(8, 1 << 22)
    expect(roomy.error).toBeUndefined()
    expect(roomy.result).toEqual({ ok: 1 })
  })

  it('one after another, they are not added up', async () => {
    const { args } = program(0)
    const again: any = transpile(`function again({ prog, all }) {
  let i = 0
  while (i < 50) {
    const r = agentRun({ agentId: prog, input: all })
    i = i + 1
  }
  return { i }
}`).ast
    again.inputSchema = undefined
    const all = Object.fromEntries(
      Array.from({ length: 2000 }, (_, i) => ['k' + i, i])
    )
    const r = await vm.run(
      again,
      { prog: args.prog, all: { ...all, left: [] } },
      { fuel: 1e6, maxHeapBytes: 1 << 20 }
    )
    expect(r.error).toBeUndefined()
    expect(r.result).toEqual({ i: 50 })
  })
})

describe("a trace's copies of the steps count against the heap ceiling", () => {
  const many = (fields: number) =>
    Object.fromEntries(Array.from({ length: fields }, (_, i) => ['k' + i, 0]))
  const looped = (steps: any[], turns: number) => {
    const { ast } = transpile(`function f() {
  let i = 0
  while (i < ${turns}) { i = i + 1 }
  return { i }
}`)
    const loop = (ast as any).steps.find((s: any) => s.op === 'while')
    loop.body.unshift(...steps)
    return ast
  }

  it("one step's events share one copy of its fields", async () => {
    const step = { op: 'varSet', key: 'x', value: 1, ...many(2000) }
    const r = await run(looped([step], 200), { trace: true })
    expect(r.error).toBeUndefined()
    const inputs = r
      .trace!.filter((e) => e.op === 'varSet' && 'k1999' in e.input)
      .map((e) => e.input)
    expect(inputs.length).toBe(200)
    expect(new Set(inputs).size).toBe(1)
    // the step's own fields, without the op, and not the program's object
    expect(inputs[0]).toEqual({ key: 'x', value: 1, ...many(2000) })
    expect(inputs[0]).not.toBe(step)
  })

  it('many steps with many fields are refused', async () => {
    const steps = Array.from({ length: 40 }, () => ({
      op: 'varSet',
      key: 'x',
      value: 1,
      ...many(4000),
    }))
    const r = await run(looped(steps, 1), { trace: true })
    expect(String(r.error?.message)).toMatch(HEAP)
    expect((await run(looped(steps, 1))).error).toBeUndefined()
  })

  // hand-built: transpile() gives each block a scope of its own
  const inOneScope = (depth: number, names: number): any => {
    let inner: any = { op: 'varSet', key: 'last', value: 1 }
    for (let d = 0; d < depth; d++) inner = { op: 'seq', steps: [inner] }
    const binds = Array.from({ length: names }, (_, i) => ({
      op: 'varSet',
      key: 'n' + i,
      value: 1,
    }))
    return { $ajs: 2, op: 'seq', steps: [...binds, inner] }
  }

  it('and so do the names each running step started with', async () => {
    const deep = inOneScope(300, 1000)
    // (300 steps inside each other take almost 1 MB themselves)
    const at = { maxHeapBytes: 2 << 20 }
    const traced = await run(deep, { ...at, trace: true })
    expect(String(traced.error?.message)).toMatch(HEAP)
    expect((await run(deep, at)).error).toBeUndefined()
    const roomy = await run(deep, { trace: true, maxHeapBytes: 1 << 25 })
    expect(roomy.error).toBeUndefined()
  })

  it('a name bound by a step that still runs does not release them', async () => {
    // a version 1 catch binds its parameter in the scope it is in, then runs its steps
    let inner: any = { op: 'varSet', key: 'last', value: 1 }
    for (let d = 0; d < 60; d++)
      inner = {
        op: 'try',
        try: [{ op: 'Error', args: ['x'] }],
        catchParam: 'e',
        catch: [inner],
      }
    const { steps } = inOneScope(0, 1000)
    const deep = { op: 'seq', steps: [...steps.slice(0, -1), inner] }
    // each level is two running steps, the try and its catch: 120 copies, about 8.5 MB
    const at = { maxHeapBytes: 6 << 20 }
    expect((await run(deep, at)).error).toBeUndefined()
    const traced = await run(deep, { ...at, trace: true })
    expect(String(traced.error?.message)).toMatch(HEAP)
    const roomy = await run(deep, { maxHeapBytes: 1 << 24, trace: true })
    expect(roomy.error).toBeUndefined()
  })

  it('and a run costs the same fuel traced or not', async () => {
    const ast = inOneScope(20, 500)
    const opts = { maxHeapBytes: 1 << 26 }
    const plain = await run(ast, opts)
    const traced = await run(ast, { ...opts, trace: true })
    expect(traced.error).toBeUndefined()
    expect(traced.fuelUsed).toBeCloseTo(plain.fuelUsed, 6)
  })
})

describe('a wide object counts at what it holds', () => {
  // more than 16 keys: the engines keep a table for each, at up to 68 bytes a key on Node
  const src = (n: number) =>
    Object.fromEntries(Array.from({ length: n }, (_, i) => ['k' + i, 1]))
  const holding = (build: string) => {
    const { ast } = transpile(`function f({ src, pairs, text }) {
  const all = []
  let i = 0
  while (i < 40) {
    const o = ${build}
    all.push(o)
    i = i + 1
  }
  return { n: all.length }
}`) as any
    ast.inputSchema = undefined
    return ast
  }
  const args = (n: number) => ({
    src: src(n),
    pairs: Object.entries(src(n)),
    text: JSON.stringify(src(n)),
  })
  // 40 objects of 1,000 keys hold 2 to 2.7 MB on Node, and counted as 0.7
  for (const build of [
    'Object.fromEntries(pairs)',
    'Object.assign({}, src)',
    '{ ...src }',
    'JSON.parse(text)',
  ])
    it(build, async () => {
      const at = (maxHeapBytes: number) =>
        vm.run(holding(build), args(1000), { fuel: 1e6, maxHeapBytes })
      expect(String((await at(2 << 20)).error?.message)).toMatch(HEAP)
      expect((await at(6 << 20)).error).toBeUndefined()
    })

  // Never bound: a value no name holds is never walked, so only the bound its builder states
  // counts it. Each row holds its objects in one expression.
  const small = Array.from({ length: 100 }, (_, j) =>
    Object.fromEntries(
      Array.from({ length: 10 }, (_, i) => ['k' + (j * 10 + i), 1])
    )
  )
  const spread = small.map((_, j) => `...small[${j}]`).join(', ')
  for (const [build, keys] of [
    ['Object.fromEntries(pairs)', 1000],
    ['Object.assign({}, src)', 1000],
    ['{ ...src }', 1000],
    [`{ ${spread} }`, 1000],
    ['JSON.parse(text)', 1000],
    ['Object.fromEntries(pairs)', 17],
    ['Object.assign({}, src)', 17],
    ['JSON.parse(text)', 17],
    ['Object.assign({}, tenA, tenB)', 20],
  ] as const)
    it(`held in one expression, ${keys} keys: ${build.slice(
      0,
      40
    )}`, async () => {
      const count = keys < 100 ? 400 : 40
      const { ast } =
        transpile(`function f({ src, pairs, text, small, tenA, tenB }) {
  const n = [${Array(count).fill(build).join(', ')}].length
  return { n }
}`) as any
      ast.inputSchema = undefined
      const at = (maxHeapBytes: number) =>
        vm.run(
          ast,
          { ...args(keys), small, tenA: small[0], tenB: small[1] },
          { fuel: 1e6, maxHeapBytes }
        )
      // what the arguments hold, with room to spare, and the results at 64 bytes a key
      const inputs = 40_000 + 20 * keys
      expect(
        String((await at(inputs + count * keys * 64)).error?.message)
      ).toMatch(HEAP)
      expect((await at(4 * (inputs + count * keys * 64))).error).toBeUndefined()
    })

  // version 1's atoms bind what they build, so it is one object that must fit beside its source
  for (const [op, step] of [
    ['merge', { a: 'src', b: 'tenA' }],
    ['omit', { obj: 'src', keys: [] }],
    ['pick', { obj: 'src', keys: 'names' }],
  ] as const)
    it(`${op} states what it builds before it builds it`, async () => {
      const ast: any = {
        op: 'seq',
        steps: [
          { op: 'varsImport', keys: ['src', 'tenA', 'names'] },
          { op, ...step },
        ],
      }
      const n = 4000
      const a = { src: src(n), tenA: small[0], names: Object.keys(src(n)) }
      const at = (maxHeapBytes: number) =>
        vm.run(ast, a, { fuel: 1e6, maxHeapBytes })
      // the arguments: about 74 bytes a key in `src`, 18 a name
      const inputs = 95 * n
      expect(String((await at(inputs + 60 * n)).error?.message)).toMatch(HEAP)
      expect((await at(3 * (inputs + 60 * n))).error).toBeUndefined()
    })

  it("an AST's own wide data, copied for each place it is named", async () => {
    // hand-built: an inline program a host passes may share its parts. Version 1 step data
    const wide = src(1000)
    const ast: any = {
      op: 'seq',
      steps: [{ op: 'varSet', key: 'x', value: Array(40).fill(wide) }],
    }
    const r = await run(ast, { maxHeapBytes: 2 << 20 })
    expect(r.error?.op).toBe('resolve')
    expect(String(r.error?.message)).toMatch(HEAP)
    expect((await run(ast, { maxHeapBytes: 12 << 20 })).error).toBeUndefined()
  })

  it('and small records count as before', async () => {
    // 10,000 records of four keys: about 0.8 MB with their array
    const { ast } = transpile(`function f() {
  const all = []
  let i = 0
  while (i < 10000) {
    const o = { a: i, b: i, c: i, d: i }
    all.push(o)
    i = i + 1
  }
  return { n: all.length }
}`)
    // (and 16 KB for the steps that run)
    const r = await run(ast, { maxHeapBytes: (1 << 20) + (1 << 14) })
    expect(r.error).toBeUndefined()
  })
})
