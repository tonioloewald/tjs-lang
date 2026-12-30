/**
 * WHAT A RUN STILL HOLDS COUNTS, WHEREVER THE VM KEEPS IT.
 *
 * A measurement of the heap walks the roots, and replaces the estimate. So a value held in one of
 * the VM's own variables, in a store, a cache or a trace, or cut from a longer string, has to be a
 * root or be charged, or the program holds it for nothing.
 *
 * Each row holds far more than 1 MB if nobody counts it, and is refused; each control runs the same
 * program with room. This can't see what an engine holds beyond what is counted
 * (`engine-bytes.test.ts` measures that).
 */
import { describe, it, expect } from 'bun:test'
import { transpile } from '../lang/core'
import { AgentVM, defineAtom } from './ast'
import { allocate, CLOCK_EVERY_FUEL, CLOCK_SLICE_MS } from './runtime'

const MB = 1 << 20
const HEAP = /Heap limit exceeded/
const ANY = { type: 'object', properties: { i: { type: 'number' } } }

const compiled = (source: string) => {
  const { ast } = transpile(source) as any
  ast.inputSchema = undefined
  return ast
}
const seq = (...steps: any[]) => ({ $ajs: 2, op: 'seq', steps })
const id = (name: string) => ({ $expr: 'ident', name })
const lit = (value: unknown) => ({ $expr: 'literal', value })
const plus = (left: unknown, right: unknown) => ({
  $expr: 'binary',
  op: '+',
  left,
  right,
})
/** `body` n times over, with `i` counting. */
const times = (n: number, ...body: any[]) => [
  { op: 'varSet', key: 'i', value: lit(0) },
  {
    op: 'while',
    condition: { $expr: 'binary', op: '<', left: id('i'), right: lit(n) },
    body: [
      ...body,
      { op: 'varAssign', key: 'i', value: plus(id('i'), lit(1)) },
    ],
  },
  {
    op: 'return',
    value: { $expr: 'object', properties: [{ key: 'i', value: id('i') }] },
  },
]

async function refusedUnlessThereIsRoom(
  ast: any,
  room: number,
  opts: Record<string, unknown> = {},
  atoms: Record<string, any> = {},
  args: object = {}
) {
  const vm = new AgentVM(atoms, { coreAtoms: 'all' })
  const at = (maxHeapBytes: number) =>
    vm.run(ast, args, { fuel: 1e6, maxHeapBytes, ...opts })
  expect(String((await at(MB)).error?.message)).toMatch(HEAP)
  expect((await at(room)).error).toBeUndefined()
}

describe('a value a helper, a loop or a block still holds', () => {
  it('a return that waits for its finally', () =>
    refusedUnlessThereIsRoom(
      compiled(`function hold(n) {
  if (n <= 0) { return null }
  try {
    return Array.from({ length: 40000 }).fill(n)
  } finally {
    const rest = hold(n - 1)
  }
}
function f() {
  const r = hold(20)
  return { n: r.length }
}`),
      64 * MB
    ))

  it('an error that waits for its finally', async () => {
    const ast = compiled(`function hold(n) {
  if (n <= 0) { return null }
  try {
    Error('waiting'.repeat(20000) + n)
  } finally {
    const rest = hold(n - 1)
  }
  return null
}
function f() {
  let said = ''
  try { const r = hold(20) } catch (e) { said = e.slice(0, 7) }
  return { said }
}`)
    const said = async (maxHeapBytes: number) => {
      const r = await new AgentVM().run(ast, {}, { fuel: 1e6, maxHeapBytes })
      return r.result
    }
    // (a program may catch being refused, too)
    expect(await said(MB)).toEqual({ said: 'Heap li' })
    expect(await said(64 * MB)).toEqual({ said: 'waiting' })
  })

  it('a list an outer loop reads, after an inner loop over it has ended', () =>
    refusedUnlessThereIsRoom(
      compiled(`function hold(n) {
  if (n <= 0) { return 0 }
  let xs = [1, Array.from({ length: 40000 }).fill(n)]
  const ys = xs.map((item) => {
    if (item === 1) {
      const hit = xs.find((y) => true)
      xs = null
      const r = hold(n - 1)
      return r
    }
    return 0
  })
  return ys[0]
}
function f() {
  const r = hold(20)
  return { r }
}`),
      64 * MB
    ))

  it('and an argument the helper let go of is not held at all', async () => {
    const ast = compiled(`function hold(n, buf) {
  buf = null
  if (n <= 0) {
    probe({ i: 1 })
    return 1
  }
  const r = hold(n - 1, Array.from({ length: 40000 }).fill(n))
  return r
}
function f() {
  const r = hold(100, null)
  return { r }
}`)
    let held = 0
    let base = 0
    const used = () => {
      Bun.gc(true)
      return process.memoryUsage().heapUsed
    }
    const probe = defineAtom(
      'probe',
      ANY as any,
      undefined,
      async () => {
        held = used() - base
      },
      { cost: 0 }
    )
    const vm = new AgentVM({ probe } as any)
    base = used()
    // (room for the calls, 12 KB each)
    const r = await vm.run(ast, {}, { fuel: 1e6, maxHeapBytes: 2 * MB })
    expect(r.error).toBeUndefined()
    // 100 lists of 40,000 slots: 32 MB if each waiting call keeps its own
    expect(held).toBeLessThan(8 * MB)
  })
})

describe('what the run keeps', () => {
  const text = 'x'.repeat(50_000)

  it("a cache's entries, in the run's own store", () =>
    refusedUnlessThereIsRoom(
      seq(
        ...times(
          60,
          { op: 'constSet', key: 'k', value: plus(lit('k'), id('i')) },
          {
            op: 'cache',
            key: id('k'),
            steps: [{ op: 'return', value: plus(lit(text), id('i')) }],
          }
        )
      ),
      64 * MB
    ))

  it("a memo's keys", () =>
    refusedUnlessThereIsRoom(
      seq(
        ...times(
          300,
          // a key no name holds: only the memo keeps it
          {
            op: 'memoize',
            key: plus(lit('k'.repeat(16_000)), id('i')),
            steps: [],
          }
        )
      ),
      64 * MB
    ))

  it('what a traced step returned, though no name holds it', () =>
    refusedUnlessThereIsRoom(
      seq(...times(60, { op: 'jsonStringify', value: lit(text) })),
      64 * MB,
      { trace: true }
    ))
})

describe('what a host hands over', () => {
  const pushed = (atom: string) =>
    compiled(`function f() {
  const out = []
  let i = 0
  while (i < 40) {
    const o = ${atom}({ i })
    out.push(o)
    i = i + 1
  }
  probe({ i })
  return { n: out.length }
}`)

  it('a piece of a long string, in an object, an array and an argument', async () => {
    let held = 0
    const used = () => {
      Bun.gc(true)
      return process.memoryUsage().heapUsed
    }
    let n = 0
    const slice = () => `${n++}abcdefgh`.repeat(200_000).slice(3, 40)
    const piece = defineAtom(
      'piece',
      ANY as any,
      undefined,
      async () => ({ s: slice(), list: [slice(), { deep: slice() }] }),
      { cost: 0 }
    )
    let base = 0
    const probe = defineAtom(
      'probe',
      ANY as any,
      undefined,
      async () => {
        held = used() - base
      },
      { cost: 0 }
    )
    const vm = new AgentVM({ piece, probe } as any)
    base = used()
    const r = await vm.run(pushed('piece'), {}, { fuel: 1e5 })
    expect(r.error).toBeUndefined()
    // 120 pieces of strings of 1.8 MB each: 200 MB if they are kept
    expect(held).toBeLessThan(20 * MB)
  })

  it('what an array holds under a name', async () => {
    const named = defineAtom(
      'named',
      ANY as any,
      undefined,
      async () => Object.assign([] as any[], { big: Array(20_000).fill(1) }),
      { cost: 0 }
    )
    const probe = defineAtom('probe', ANY as any, undefined, async () => {}, {
      cost: 0,
    })
    await refusedUnlessThereIsRoom(
      pushed('named'),
      64 * MB,
      {},
      { named, probe }
    )
  })

  it('a bare call takes nothing from the host, and runs no getter for the trace', async () => {
    let ran = false
    const loud = defineAtom(
      'loud',
      ANY as any,
      undefined,
      async () => ({
        get secret() {
          ran = true
          return 1
        },
      }),
      { cost: 0 }
    )
    const r = await new AgentVM({ loud } as any).run(
      seq({ op: 'loud', i: 1 }, { op: 'return', value: lit(null) }) as any,
      {},
      { trace: true }
    )
    JSON.stringify(r.trace)
    expect(ran).toBe(false)
    expect(r.trace?.find((e) => e.op === 'loud')?.result).toBeUndefined()
  })
})

describe('built before anything holds it', () => {
  it('a list written in one expression, many times over', async () => {
    // hand-built: the parts of an AST may be shared
    const list = { $expr: 'array', elements: Array(20_000).fill(lit(0)) }
    await refusedUnlessThereIsRoom(
      seq(
        {
          op: 'evaluate',
          value: { $expr: 'array', elements: Array(20).fill(list) },
        },
        { op: 'return', value: { $expr: 'object', properties: [] } }
      ),
      64 * MB
    )
  })

  it('text given to omit counts for the key a character it spreads into', async () => {
    const omit = (obj: string) =>
      new AgentVM().run(
        seq(
          { op: 'omit', obj, keys: ['0'], result: 'o' },
          { op: 'return', value: { $expr: 'ident', name: 'o' } }
        ) as any,
        {},
        { fuel: 1e6, maxHeapBytes: MB }
      )
    expect((await omit('abc')).result).toEqual({ '1': 'b', '2': 'c' })
    // paid for before they are made: 168 bytes a character, at the price of memory
    expect((await omit('x'.repeat(4000))).fuelUsed).toBeGreaterThan(
      4000 * 168 * 0.00005
    )
    // 20,000 characters are 40 KB, and 3 MB of keys while they are made
    const r = await omit('x'.repeat(20_000))
    expect(String(r.error?.message)).toMatch(HEAP)
    expect(r.error?.op).toBe('omit')
  })

  it("a host's Date is counted at what it prints", async () => {
    const ast = compiled(`function f({ d }) {
  const leaf = Array.from({ length: 1000 }).fill(d)
  const outer = Array.from({ length: 100 }).fill(leaf)
  return { n: outer.join('+').length }
}`)
    const at = (maxHeapBytes: number) =>
      new AgentVM().run(ast, { d: new Date(0) }, { fuel: 1e6, maxHeapBytes })
    expect(String((await at(8 * MB)).error?.message)).toMatch(HEAP)
    const r = await at(64 * MB)
    expect(r.error).toBeUndefined()
    expect((r.result as any).n).toBeGreaterThan(1_000_000)
  })
})

describe('a failed step', () => {
  it('binds nothing: the name keeps what it held', async () => {
    const r = await new AgentVM().run(
      seq(
        { op: 'varSet', key: 'x', value: lit('before') },
        {
          op: 'try',
          try: [
            {
              op: 'callLocal',
              name: 'missing',
              args: [],
              result: 'x',
              resultAssign: true,
            },
          ],
          catch: [
            {
              op: 'return',
              value: {
                $expr: 'object',
                properties: [{ key: 'x', value: id('x') }],
              },
            },
          ],
          catchParam: 'e',
        }
      ) as any,
      {}
    )
    expect(r.result).toEqual({ x: 'before' })
  })

  it("an AST array's getter is not run", async () => {
    let ran = false
    const list: any[] = []
    Object.defineProperty(list, 0, {
      enumerable: true,
      get() {
        ran = true
        return 1
      },
    })
    const r = await new AgentVM().run(
      { op: 'seq', steps: [{ op: 'varSet', key: 'x', value: list }] } as any,
      {}
    )
    expect(ran).toBe(false)
    expect(r.error).toBeDefined()
  })
})

/** The program lets go of a value in one of the steps an atom runs, while the atom still has it. */
describe('what an atom keeps while its steps run', () => {
  /** A quarter of the 1 MB ceiling, as the engines hold it. */
  const TEXT = "('é中' + n).repeat(20000)"

  it('traced: the names a step started with, when one of its steps lets go of a value', () =>
    // (what a call is given is no step's change, so no event has it)
    refusedUnlessThereIsRoom(
      compiled(`function hold(n, buf) {
  if (n > 0) { buf = 0
    const q = hold(n - 1, ${TEXT}) }
  return 0
}
function f() {
  const r = hold(30, 'a')
  return { i: 1 }
}`),
      256 * MB,
      { trace: true }
    ))

  it('and a text nobody let go of is not counted again for each step around it', async () => {
    // Traced, 0.7 of the ceiling: once in the scope, once in the trace. The `while` has it a third time, in
    // its copy of the names, and enough is built inside it for the run to be measured.
    const ast = compiled(`function f({ size }) {
  const big = 'é'.repeat(size)
  let n = 0
  while (n < 20) { const m = 'é'.repeat(20000).length
    n = n + 1 }
  return { n }
}`)
    for (const trace of [false, true]) {
      const r = await new AgentVM().run(
        ast,
        { size: Math.round(0.175 * MB) },
        { fuel: 1e6, maxHeapBytes: MB, trace }
      )
      expect(r.error?.message).toBeUndefined()
      expect(r.result).toEqual({ n: 20 })
    }
  })

  /** The first letters of every text the run's roots reach, as a step inside `steps` finds them. */
  const rooted = async (steps: any[], opts: Record<string, any> = {}) => {
    let kept: string[] = []
    const look = defineAtom(
      'look',
      ANY,
      undefined,
      async (_: any, ctx: any) => {
        const texts = new Set<string>()
        const seen = new Set<object>()
        const walk = (v: any) => {
          if (typeof v === 'string') texts.add(v.slice(0, 6))
          else if (v && typeof v === 'object' && !seen.has(v)) {
            seen.add(v)
            for (const k of Object.keys(v)) walk(v[k])
          }
        }
        for (const root of ctx.heapRoots) walk(root)
        kept = [...texts]
      }
    )
    // a host's atom that runs steps of the program's
    const during = defineAtom(
      'during',
      { type: 'object', properties: { text: { type: 'string' } } } as any,
      undefined,
      async (_: any, ctx: any) => ctx.resolver('look').exec({ op: 'look' }, ctx)
    )
    const vm = new AgentVM({ look, during }, { coreAtoms: 'all' })
    const r = await vm.run(
      seq(...steps, {
        op: 'return',
        value: { $expr: 'object', properties: [] },
      }) as any,
      {},
      { fuel: 1e5, ...opts }
    )
    expect(r.error?.message).toBeUndefined()
    return kept
  }

  it("the input of a host's atom that runs steps, for as long as it runs", async () => {
    expect(await rooted([{ op: 'during', text: lit('input!') }])).toContain(
      'input!'
    )
    expect(
      await rooted([{ op: 'during', text: lit('input!') }, { op: 'look' }])
    ).not.toContain('input!')
  })

  it('and when it runs bodies at once, whichever begins or ends first', async () => {
    const TEXT_IN = {
      type: 'object',
      properties: { text: { type: 'string' } },
    } as any
    // A step waits, and then runs a step of its own or doesn't, a few times; a schedule decides all of it.
    const orders = new Set<string>()
    for (let schedule = 1; schedule <= 160; schedule++) {
      let a = Math.imul(schedule, 2654435761) >>> 0
      const random = (n: number) => {
        a = (a + 0x6d2b79f5) >>> 0
        let t = Math.imul(a ^ (a >>> 15), a | 1)
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
        return ((t ^ (t >>> 14)) >>> 0) % n
      }
      const waiting: Array<() => void> = []
      const turn = () => new Promise<void>((go) => waiting.push(go))
      const order: string[] = []
      const running = new Set<string>()
      const wrong = new Set<string>()
      /** What each has set aside for something of its own: more than all the steps here are taken to hold. */
      const ASIDE = 1_000_000
      let aside = 0
      /** What a root has now: what the step that asks was given, and nothing that one that is over was. */
      const check = (ctx: any, self: string) => {
        const texts = new Set<string>()
        for (const root of ctx.heapRoots)
          for (const v of Array.isArray(root) ? root : [])
            if (typeof v?.text === 'string') texts.add(v.text)
        if (!texts.has(self)) wrong.add(`${self} runs steps, and is in no root`)
        for (const text of texts)
          if (!running.has(text)) wrong.add(`${text} is over, and in a root`)
        if (Math.floor(ctx.heapAccount.transient / ASIDE) !== aside)
          wrong.add(`${aside} have set room aside, and it isn't so counted`)
      }
      const step = (ctx: any, op: string, more = {}) =>
        ctx.resolver(op).exec({ op, ...more }, ctx)
      const works = defineAtom(
        'works',
        TEXT_IN,
        undefined,
        async ({ text }: any, ctx: any) => {
          running.add(text)
          order.push(`${text} begins`)
          for (let i = random(3); i >= 0; i--) {
            await turn()
            if (random(2)) continue
            await step(ctx, 'seq', { steps: [] })
            check(ctx, text)
          }
          // (after a wait, when others have begun and ended)
          allocate(ctx, ASIDE, 'works')
          aside++
          await turn()
          await step(ctx, 'seq', { steps: [] })
          check(ctx, text)
          running.delete(text)
          order.push(`${text} ends`)
          aside--
          return 1
        },
        { timeoutMs: 0 }
      )
      const both = defineAtom(
        'both',
        TEXT_IN,
        undefined,
        async (_: any, ctx: any) => {
          running.add('both')
          const empty = ({ heapRoots }: any) =>
            [...heapRoots].filter((r) => Array.isArray(r) && !r.length).length
          const before = empty(ctx)
          // in some, a step finds the clock due and its slice used up: it waits, others go on, and then it is called
          const busy = () => {
            if (schedule % 8) return
            const until = performance.now() + CLOCK_SLICE_MS + 1
            while (performance.now() < until);
            ctx.fuel.current -= 2 * CLOCK_EVERY_FUEL
          }
          const body = async (name: string) => {
            busy()
            await step(ctx, 'works', { text: lit(`${name}1`) })
            busy()
            // (a bind ends what a step has in flight: its own)
            await step(ctx, 'works', { text: lit(`${name}2`), result: name })
          }
          await Promise.all(['a', 'b', 'c'].map(body))
          await step(ctx, 'seq', { steps: [] })
          check(ctx, 'both')
          // (an empty one is no memory, and each would be walked by every measurement until the run ends)
          if (empty(ctx) > before)
            wrong.add('the list of a step that is over is a root')
          running.delete('both')
        },
        { timeoutMs: 0 }
      )
      let done = false
      const run = new AgentVM({ works, both }, { coreAtoms: 'all' })
        .run(
          seq(
            // (as deep as this, a step waits for a moment before it has its input: see `STACK_BREAK_EVERY`)
            Array.from({ length: schedule % 40 }).reduce<any>(
              (inner) => ({ op: 'seq', steps: [inner] }),
              { op: 'both', text: lit('both') }
            ),
            { op: 'return', value: { $expr: 'object', properties: [] } }
          ) as any,
          {},
          { fuel: 1e5, trace: schedule % 3 === 0 }
        )
        .finally(() => (done = true))
      while (!done) {
        await new Promise((next) => setTimeout(next, 0))
        waiting.splice(random(waiting.length || 1), 1)[0]?.()
      }
      const r = await run
      expect(r.error?.message).toBeUndefined()
      expect({ schedule, wrong: [...wrong] }).toEqual({ schedule, wrong: [] })
      orders.add(order.join())
    }
    // apparatus: they are different orders
    expect(orders.size).toBeGreaterThan(40)
  }, 30_000)

  it('and what it allocates after them is let go of when it ends', async () => {
    // (one that takes its inputs unresolved, so it has the context its steps run on)
    const waits = defineAtom('waits', ANY, undefined, ({ n }: any) =>
      Array.from({ length: n }).reduce<Promise<void>>(
        (before) => before.then(() => new Promise((go) => setTimeout(go, 0))),
        Promise.resolve()
      )
    )
    let mine: any[] = []
    const both = defineAtom(
      'both',
      ANY,
      undefined,
      async (_: any, ctx: any) => {
        const wait = (n: number) =>
          ctx.resolver('waits').exec({ op: 'waits', n: lit(n) }, ctx)
        const frames = [ctx.allocFrame]
        for (const [first, second] of [
          [1, 3],
          [3, 1],
          [2, 2],
        ]) {
          await Promise.all([wait(first), wait(second)])
          frames.push(ctx.allocFrame)
        }
        mine = frames
      },
      { resolveInputs: false, timeoutMs: 0 }
    )
    const r = await new AgentVM({ waits, both }, { coreAtoms: 'all' }).run(
      seq(
        { op: 'both' },
        { op: 'return', value: { $expr: 'object', properties: [] } }
      ) as any,
      {},
      { fuel: 1e5 }
    )
    expect(r.error?.message).toBeUndefined()
    expect(mine.map((frame) => frame === mine[0])).toEqual([
      true,
      true,
      true,
      true,
    ])
  })

  const LOOK = { op: 'look' }
  /** A program with a text in it that no step reads. */
  const padded = (...steps: any[]) =>
    seq(...steps, { op: 'seq', steps: [], pad: 'padding' })
  const RUN = {
    op: 'agentRun',
    agentId: lit('proc_1'),
    input: { $expr: 'object', properties: [] },
  }
  const CODE = { op: 'runCode', code: lit('x') }
  const procedures = (get: () => any) => ({
    get,
    put: () => '',
    delete: () => {},
    sweep: () => {},
  })

  it("memoize's key, and cache's", async () => {
    for (const op of ['memoize', 'cache'])
      expect(
        (await rooted([{ op, key: lit('keykey'), steps: [LOOK] }])).filter(
          (text) => /^(keykey|cache:)$/.test(text)
        )
      ).toEqual(op === 'memoize' ? ['keykey'] : ['keykey', 'cache:'])
  })

  it('a program a store or a transpiler handed over, while it runs', async () => {
    expect(
      await rooted([RUN], {
        capabilities: { procedures: procedures(() => padded(LOOK)) },
      })
    ).toContain('paddin')
    expect(
      await rooted([CODE], {
        capabilities: { code: { transpile: () => padded(LOOK) } },
      })
    ).toContain('paddin')
  })

  it('and it is charged', async () => {
    // eight inside each other, of 100,000 characters
    for (const step of [RUN, CODE]) {
      let made = 0
      const next = () =>
        ++made % 8
          ? seq(step, { op: 'seq', steps: [], pad: `${made}`.repeat(100_000) })
          : seq()
      await refusedUnlessThereIsRoom(seq(step), 64 * MB, {
        capabilities: {
          procedures: procedures(next),
          code: { transpile: next },
        },
      })
      made = 0
    }
  })

  it("a sub-agent's program, texts and all, when the program lets go of it", () => {
    // each lets go of the only name for its own program, and starts another, as deep as they go
    const ast = compiled(`function f({ t, box, n }) {
  if (box) { box.pop() }
  if (n > 0) {
    const b = [Object.assign({}, t, { pad: ('é中' + n).repeat(50000) })]
    const r = agentRun({ agentId: b[0], input: { t, box: b, n: n - 1 } })
  }
  return { n }
}`)
    return refusedUnlessThereIsRoom(
      ast,
      64 * MB,
      {},
      {},
      { t: ast, box: 0, n: 9 }
    )
  })

  it('a caller cannot change the program its sub-agent is running', async () => {
    const ast = compiled(`function f({ t, box }) {
  if (t) {
    const b = [t]
    return agentRun({ agentId: b[0], input: { t: 0, box: b } })
  }
  const steps = box[0].steps
  while (steps.length > 0) { steps.pop() }
  return { done: steps.length }
}`)
    const r = await new AgentVM({}, { coreAtoms: 'all' }).run(
      ast,
      { t: JSON.parse(JSON.stringify(ast)), box: 0 },
      { fuel: 1e5 }
    )
    expect(r.error?.message).toBeUndefined()
    // (it took them all out, and ran to its end)
    expect(r.result).toEqual({ done: 0 })
  })
})
