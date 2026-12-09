/**
 * Each rule at each door from the VM to the host, in a row where no other rule can mask it
 * (0.14.5 re-review 7: B1, B2, M1, M2, M3, m1, m8). Every row here was checked to fail with its
 * own rule reverted; keep it that way when adding one.
 *
 * Re-review 7 found the door code correct in every probe and four of its rules invisible to the
 * suite (M3): replacing the egress budget check with `false`, dropping the egress excess bill,
 * removing the longest-string cap, or measuring the trace per event left it green, because each
 * row ran where some other rule refused first. So each row here isolates one rule by its options:
 * fuel 1e6 or Infinity for the budget and cap rows, a single reference per trace event for the
 * trace row.
 */
import { describe, it, expect } from 'bun:test'
import { readFileSync, readdirSync } from 'fs'
import { join } from 'path'
import { transpile } from '../lang/index'
import { AgentVM } from './vm'
import { FUEL_PER_ALLOCATED_BYTE, JsonMeasure, JSON_TOO_DEEP } from './runtime'

const ast = (src: string) => transpile(src).ast

/** A host store that records what it is handed. */
function spyStore() {
  const got: unknown[] = []
  return {
    got,
    store: {
      get: async () => undefined,
      set: async (_k: string, v: unknown) => {
        got.push(v)
      },
    },
  }
}

const DAG = (levels: number) => `
  let d = ['xxxxxxxx']
  let i = 0
  while (i < ${levels}) { d = [d, d]; i = i + 1 }`

describe('JsonMeasure: ONE running total across the open stack (re-review 7, B1)', () => {
  /** A chain of `depth` arrays, each holding its own distinct long string BEFORE its child. */
  const chain = (depth: number, len: number) => {
    const top: unknown[] = []
    let cur = top
    for (let i = 0; i < depth; i++) {
      const next: unknown[] = []
      cur.push(String(i).padStart(8, '0') + 'x'.repeat(len - 8), next)
      cur = next
    }
    return top
  }
  it('scanning stops at the limit, flat in depth', () => {
    const limit = 5_000_000 // bytes: two 1M-character strings fit, a third does not
    for (const depth of [60, 120]) {
      const m = new JsonMeasure(limit)
      expect(m.measure(chain(depth, 1_000_000))).toBe(Infinity)
      // per-frame checking scanned every frame's string (60M, then 120M characters)
      expect(m.scanned).toBeLessThanOrEqual(2_000_000)
    }
  })
  it('a string past the limit on its own is refused before it is scanned', () => {
    const m = new JsonMeasure(1000)
    expect(m.measure(['x'.repeat(10_000)])).toBe(Infinity)
    expect(m.scanned).toBe(0)
  })
  it("through Eval, the reviewers' shape (a 60-level chain of filled arrays) ends promptly", async () => {
    const { Eval } = await import('../lang/eval')
    const t = performance.now()
    const out: any = await Eval({
      code: `
  const s = 'x'.repeat(250000)
  const top = []
  let cur = top
  let i = 0
  while (i < 60) {
    const next = Array.from({ length: 1000 })
    cur.push(next)
    next.fill(s, 0, 999)
    cur = next
    i = i + 1
  }
  return { r: top }`,
      fuel: 10_000,
      timeoutMs: 30_000,
    })
    expect(performance.now() - t).toBeLessThan(3000) // was 8.4 to 12.9 s
    expect(String(out?.error?.message ?? out?.error)).not.toBe('undefined')
  }, 30_000)
})

describe('a long string repeated is scanned once (re-review 7, M1)', () => {
  it('[s x 250], s of 1M characters: one scan', () => {
    const s = 'x'.repeat(1_000_000)
    const m = new JsonMeasure()
    expect(m.measure(new Array(250).fill(s))).toBe(
      2 * (250 * (1_000_002 + 1) - 1 + 2)
    )
    expect(m.scanned).toBe(1_000_000)
  })
  it('distinct long strings of one length (re-review 6, V2) are each scanned once, linearly', () => {
    const xs = Array.from(
      { length: 300 },
      (_, i) => 'y'.repeat(16392) + String(i).padStart(8, '0')
    )
    const m = new JsonMeasure()
    m.measure([...xs, ...xs])
    // the second occurrence of each is a different string than the last of its length
    expect(m.scanned).toBeLessThanOrEqual(2 * 300 * 16400)
  })
})

describe('depth is bounded at the result and trace doors (re-review 7, m8)', () => {
  it('JsonMeasure reports nesting past 10,000 levels', () => {
    let a: unknown = []
    for (let i = 0; i < 12_001; i++) a = [a]
    expect(new JsonMeasure().measure(a)).toBe(JSON_TOO_DEEP)
  })
  // Building the chain is ~1.7 s locally (each bind re-measures it, quadratic and charged: 15 to
  // 25 µs a fuel from 1,500 to 24,000 levels), past bun's 5 s default on GitHub's runner.
  it('a 12,001-level result is refused, not handed to a serializer that overflows', async () => {
    const r = await new AgentVM({}, { coreAtoms: 'all' }).run(
      ast(`function f() {
  let a = []
  let i = 0
  while (i < 12001) { a = [a]; i = i + 1 }
  return { a }
}`),
      {},
      { fuel: 1e6 }
    )
    expect(String(r.error?.message)).toMatch(/nests deeper/)
    expect(r.result).toBe(r.error)
  }, 30_000)
})

describe('on failure the result IS the error (re-review 7, B2)', () => {
  const programs = {
    cyclic: `function f() {
  const pad = Array.from({ length: 200 })
  const xs = [pad]
  xs.push(xs)
  return { xs }
}`,
    'a 40-level DAG': `function f() {${DAG(40)}
  return { d }
}`,
  }
  for (const [name, src] of Object.entries(programs))
    it(`${name}, traced, every maxHeapBytes from 4 KB to 80 KB`, async () => {
      const program = ast(src)
      const wrong: string[] = []
      for (let heap = 4096; heap <= 81_920; heap += 256) {
        const r = await new AgentVM({}, { coreAtoms: 'all' }).run(
          program,
          {},
          { fuel: 1e5, trace: true, maxHeapBytes: heap }
        )
        if (!r.error) wrong.push(`${heap}: no error`)
        else if (r.result !== r.error)
          wrong.push(`${heap}: result is not the error`)
      }
      expect(wrong.slice(0, 5)).toEqual([])
    }, 60_000)
})

describe('fill and copyWithin charge every string they place (re-review 7, M2)', () => {
  for (const [name, body] of [
    ['fill', `a.fill(s)`],
    [
      'copyWithin',
      `a.fill(s, 0, 1)
  let n = 1
  while (n < 256) { a.copyWithin(n, 0, n); n = n * 2 }`,
    ],
  ])
    for (const trace of [false, true])
      it(`${name}${
        trace ? ', traced' : ''
      }: 256 copies of a 1M-character string are refused at fuel 1,000`, async () => {
        const r = await new AgentVM({}, { coreAtoms: 'all' }).run(
          ast(`function f() {
  const s = 'x'.repeat(1000000)
  const a = Array.from({ length: 256 })
  ${body}
  return { a }
}`),
          {},
          { fuel: 1000, trace }
        )
        // 512 MB of string as JSON writes it, held under a 64 MB heap ceiling
        expect(String(r.error?.message)).toMatch(/[Hh]eap/)
        expect(r.result).toBe(r.error)
      })
})

describe('each door rule, isolated (re-review 7, M3)', () => {
  it('E1: the egress budget refuses what sharing adds past membraneMaxBytes, at fuel 1e6', async () => {
    const { got, store } = spyStore()
    const r = await new AgentVM({}, { coreAtoms: 'all' }).run(
      ast(`function f() {${DAG(20)}
  storeSet({ key: 'k', value: d })
  return { ok: 1 }
}`),
      {},
      { fuel: 1e6, capabilities: { store } }
    )
    // ~42 MB serialized: 1e6 fuel could pay for it, the 4 MB budget cannot
    expect(String(r.error?.message)).toMatch(/shares values whose copies/)
    expect(got).toEqual([])
  })

  it('E2: what sharing adds at egress is billed as fuel', async () => {
    const program = (value: string) =>
      ast(`function f() {${DAG(16)}
  storeSet({ key: 'k', value: ${value} })
  return { ok: 1 }
}`)
    const opts = (store: any) => ({
      fuel: 1e6,
      membraneMaxBytes: 1e9,
      capabilities: { store },
    })
    const shared = await new AgentVM({}, { coreAtoms: 'all' }).run(
      program('d'),
      {},
      opts(spyStore().store)
    )
    const plain = await new AgentVM({}, { coreAtoms: 'all' }).run(
      program("'x'"),
      {},
      opts(spyStore().store)
    )
    expect(shared.error?.message).toBeUndefined()
    let d: unknown = ['xxxxxxxx']
    for (let i = 0; i < 16; i++) d = [d, d]
    const m = new JsonMeasure()
    const excess = m.measure(d) - m.distinct
    expect(shared.fuelUsed - plain.fuelUsed).toBeGreaterThanOrEqual(
      0.99 * excess * FUEL_PER_ALLOCATED_BYTE
    )
  })

  it('R2 (result): with fuel and heap Infinity, the longest host string still bounds it', async () => {
    const r = await new AgentVM({}, { coreAtoms: 'all' }).run(
      ast(`function f() {${DAG(27)}
  return { d }
}`),
      {},
      { fuel: Infinity, maxHeapBytes: Infinity, timeoutMs: 60_000 }
    )
    expect(String(r.error?.message)).toMatch(
      /longer than any string a host can build/
    )
    expect(r.result).toBe(r.error)
  })

  it('R2 (trace): the same bound cuts the trace', async () => {
    const r = await new AgentVM({}, { coreAtoms: 'all' }).run(
      ast(`function f() {${DAG(27)}
  const w = d
  return { ok: 1 }
}`),
      {},
      {
        fuel: Infinity,
        maxHeapBytes: Infinity,
        timeoutMs: 60_000,
        trace: true,
      }
    )
    expect(
      r.warnings?.some((w) => /longer than any string a host can build/.test(w))
    ).toBe(true)
  })

  it('the trace is measured as ONE value: one reference per event is billed past the free part', async () => {
    const r = await new AgentVM({}, { coreAtoms: 'all' }).run(
      ast(`function f() {
  const v = { s: 'q'.repeat(200000) }
  let i = 0
  while (i < 600) { const w = v; i = i + 1 }
  return { ok: 1 }
}`),
      {},
      // heap Infinity: otherwise the per-event heap charge ends the run first and the trace door
      // never decides (the row passed with the per-event mutant)
      { fuel: 2000, trace: true, maxHeapBytes: Infinity }
    )
    // measured per event, every event holds v once and nothing is shared: 600 x 400 KB kept
    expect(r.trace!.length).toBeLessThan(600)
    expect(r.warnings?.some((w) => /trace truncated/.test(w))).toBe(true)
  })

  it('m1: with fuel and membraneMaxBytes both Infinity, egress is still bounded', async () => {
    const { got, store } = spyStore()
    const r = await new AgentVM({}, { coreAtoms: 'all' }).run(
      ast(`function f() {${DAG(60)}
  storeSet({ key: 'k', value: d })
  return { ok: 1 }
}`),
      {},
      {
        fuel: Infinity,
        membraneMaxBytes: Infinity,
        capabilities: { store },
      }
    )
    expect(String(r.error?.message)).toMatch(
      /the longest string a host can build/
    )
    expect(got).toEqual([])
  })
})

describe('what the egress rule counts, and what the docs say (re-review 7, m2, m3)', () => {
  it('a value that shares nothing is held to its copy, not its JSON size', async () => {
    const { got, store } = spyStore()
    // 300,000 control characters: a 600 KB copy, 3.6 MB as JSON writes it
    const r = await new AgentVM({}, { coreAtoms: 'all' }).run(
      ast(`function f() {
  const s = String.fromCharCode(1).repeat(300000)
  storeSet({ key: 'k', value: { s } })
  return { ok: 1 }
}`),
      {},
      { fuel: 1e6, membraneMaxBytes: 1_000_000, capabilities: { store } }
    )
    expect(r.error?.message).toBeUndefined()
    expect(JSON.stringify(got[0]).length * 2).toBeGreaterThan(1_000_000)
  })
  it('no published page says cycles cross on the way out', () => {
    const root = join(import.meta.dir, '..', '..')
    const pages = [
      ...['DOCS-AJS.md', 'README.md', 'CLAUDE.md'],
      ...(readdirSync(join(root, 'guides'), { recursive: true }) as string[])
        .filter((f) => f.endsWith('.md'))
        .map((f) => join('guides', f)),
      ...(readdirSync(join(root, 'docs')) as string[])
        .filter((f) => f.endsWith('.md'))
        .map((f) => join('docs', f)),
    ]
    const claims = pages.filter((p) =>
      /cycles (are )?preserved(?! (INBOUND|on the way in))|never handed more than `?membraneMaxBytes`? EXPANDED|caps? any value crossing between\s+host and agent|crossing between (the )?host and (the )?agent is capped/i.test(
        readFileSync(join(root, p), 'utf8')
      )
    )
    expect(claims).toEqual([])
  })
})

describe('maxDepth: how deep a value may nest at every door (owner, 2026-12-08: 2,000, configurable)', () => {
  const nested = (n: number) => `function f() {
  let a = []
  let i = 1
  while (i < ${n}) { a = [a]; i = i + 1 }
  return { a }
}`
  // the result { a } adds one level to a's n
  it('a result at exactly the default bound is returned; one level more is refused', async () => {
    const at = await new AgentVM({}, { coreAtoms: 'all' }).run(
      ast(nested(1999)),
      {},
      { fuel: 1e6 }
    )
    expect(at.error?.message).toBeUndefined()
    const over = await new AgentVM({}, { coreAtoms: 'all' }).run(
      ast(nested(2000)),
      {},
      { fuel: 1e6 }
    )
    expect(String(over.error?.message)).toMatch(/nests deeper/)
  })
  it('a host may raise it, or lower it', async () => {
    const raised = await new AgentVM({}, { coreAtoms: 'all' }).run(
      ast(nested(2500)),
      {},
      {
        fuel: 1e6,
        maxDepth: 3000,
      }
    )
    expect(raised.error?.message).toBeUndefined()
    const lowered = await new AgentVM({}, { coreAtoms: 'all' }).run(
      ast(nested(20)),
      {},
      {
        fuel: 1e6,
        maxDepth: 10,
      }
    )
    expect(String(lowered.error?.message)).toMatch(/nests deeper/)
  })
  it('the same bound holds going out to a capability and coming back in', async () => {
    const { got, store } = spyStore()
    const out = await new AgentVM({}, { coreAtoms: 'all' }).run(
      ast(`function f() {
  let a = []
  let i = 0
  while (i < 30) { a = [a]; i = i + 1 }
  storeSet({ key: 'k', value: a })
  return { ok: 1 }
}`),
      {},
      { fuel: 1e6, maxDepth: 10, capabilities: { store } }
    )
    expect(out.error?.message).toBeTruthy()
    expect(got).toEqual([])
    let deep: unknown = 1
    for (let i = 0; i < 30; i++) deep = [deep]
    const back = await new AgentVM({}, { coreAtoms: 'all' }).run(
      ast(`function f() {
  try { const v = storeGet({ key: 'k' }) } catch (e) { return { caught: true } }
  return { caught: false }
}`),
      {},
      {
        fuel: 1e6,
        maxDepth: 10,
        capabilities: { store: { get: async () => deep, set: async () => {} } },
      }
    )
    expect(back.result).toEqual({ caught: true }) // a deep return is the world's, catchable
  })
  it('the run arguments, the trace, and a capability return exactly at the bound and one past it', async () => {
    let deep: unknown = 1
    for (let i = 0; i < 11; i++) deep = [deep] // 11 levels
    const args = await new AgentVM({}, { coreAtoms: 'all' }).run(
      ast(nested(2)),
      { d: deep } as any,
      {
        fuel: 1e5,
        maxDepth: 10,
      }
    )
    expect(String(args.error?.message)).toMatch(/depth/)
    const traced = await new AgentVM({}, { coreAtoms: 'all' }).run(
      ast(`function f() {
  let a = []
  let i = 1
  while (i < 11) { a = [a]; i = i + 1 }
  const w = a
  return { ok: 1 }
}`),
      {},
      { fuel: 1e5, maxDepth: 10, trace: true }
    )
    expect(
      traced.warnings?.some((w) => /trace truncated.*nests deeper/.test(w))
    ).toBe(true)
    // a capability return: at the bound it crosses, one level past it is refused (catchable)
    const levels = (n: number) => {
      let v: unknown = []
      for (let i = 1; i < n; i++) v = [v]
      return v
    }
    const back = async (n: number) =>
      (
        await new AgentVM({}, { coreAtoms: 'all' }).run(
          ast(`function f() {
  try { const v = storeGet({ key: 'k' }) } catch (e) { return { refused: true } }
  return { refused: false }
}`),
          {},
          {
            fuel: 1e5,
            maxDepth: 10,
            capabilities: {
              store: { get: async () => levels(n), set: async () => {} },
            },
          }
        )
      ).result
    expect(await back(10)).toEqual({ refused: false })
    expect(await back(11)).toEqual({ refused: true })
  })
  it('Eval and SafeFunction pass maxDepth on (re-review 10, m3)', async () => {
    const { Eval, SafeFunction } = await import('../lang/eval')
    let deep: unknown = 1
    for (let i = 0; i < 6; i++) deep = [deep]
    // Eval passes only the context names its code uses, so the code reads `d`
    const code = 'return { n: d.length }'
    const viaEval: any = await Eval({ code, context: { d: deep }, maxDepth: 3 })
    expect(String(viaEval?.error?.message)).toMatch(/depth/)
    const fn = await SafeFunction({ body: code, params: ['d'], maxDepth: 3 })
    const viaFn: any = await fn(deep)
    expect(String(viaFn?.error?.message)).toMatch(/depth/)
    const ok: any = await Eval({ code, context: { d: deep } })
    expect(ok?.error).toBeUndefined()
  })
  it('an invalid maxDepth is refused before the run', async () => {
    for (const maxDepth of [-1, 'x', NaN, 0, 1.5]) {
      const r = await new AgentVM({}, { coreAtoms: 'all' }).run(
        ast(nested(2)),
        {},
        {
          maxDepth: maxDepth as any,
        }
      )
      expect(String(r.error?.message)).toMatch(/maxDepth/)
    }
  })
  it('under Node, a result at the default bound serializes, and one past it never leaves', async () => {
    const root = join(import.meta.dir, '..', '..')
    const dist = join(root, 'dist', 'tjs-vm-ast.js')
    const lang = join(root, 'dist', 'tjs-lang.js')
    if (!(await Bun.file(dist).exists())) {
      expect(process.env.CI).toBeUndefined()
      return
    }
    const script = `
      const { transpile } = await import(${JSON.stringify(lang)})
      const { AgentVM } = await import(${JSON.stringify(dist)})
      const run = (n) => new AgentVM({}, { coreAtoms: 'all' }).run(transpile(${JSON.stringify(
        nested(0)
      )}.replace('i < 0', 'i < ' + n)).ast, {}, { fuel: 1e6 })
      const at = await run(1999)
      const over = await run(2000)
      let json = 'ok', clone = 'ok'
      try { JSON.stringify(at) } catch (e) { json = String(e) }
      try { structuredClone(at) } catch (e) { clone = String(e) }
      console.log(JSON.stringify({ atError: at.error?.message, overError: over.error?.message, json, clone }))
    `
    const proc = Bun.spawn(['node', '--input-type=module', '-e', script], {
      cwd: root,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 300_000,
      killSignal: 'SIGKILL',
    })
    const out = await new Response(proc.stdout).text()
    await proc.exited
    const r = JSON.parse(out.trim().split('\n').pop() ?? '{}')
    expect(r.atError).toBeUndefined()
    expect(String(r.overError)).toMatch(/nests deeper/)
    expect([r.json, r.clone]).toEqual(['ok', 'ok'])
  }, 60_000)
})
