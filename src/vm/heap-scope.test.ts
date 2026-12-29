/**
 * The live-heap ceiling holds ACROSS SCOPES.
 *
 * `maxHeapBytes` is the run's space budget, and the space it must bound is everything the
 * guest holds LIVE — not everything the outermost scope happens to hold. The ledger that
 * enforces it was keyed by bare variable NAME and shared by reference across child scopes,
 * so a child binding `x` was accounted as a REPLACEMENT of the parent's `x`: the parent's
 * size was subtracted while the parent's value stayed perfectly alive in the parent scope
 * object.
 *
 * That turns every child-scope binder into a way to buy budget back. `map`/`filter`/
 * `find`/`reduce` all take an `as` name the guest chooses, and `callLocal` binds parameter
 * names, so the guest picks the key — no hand-built AST required. Measured against a 6MB
 * cap before the fix: RSS +672MB, 112× over the ceiling it advertises.
 *
 * The invariant, stated so it cannot be satisfied by accident: **N distinct live values,
 * each shadowed once in a child scope, must still trip the cap.** Shadowing is not freeing.
 *
 * ## Why the release half is tested too
 *
 * The fix gives each scope its own ledger, which introduces the opposite failure: a scope
 * whose entries are never released leaks accounting, and a `map` over a few thousand items
 * would trip a ceiling it is nowhere near. That direction is FAIL-CLOSED (a spurious error,
 * not a bypass) but it is still a bug, and an untested release path is how a cap ends up
 * enforcing something nobody asked for. Both directions are asserted.
 */
import { describe, it, expect } from 'bun:test'
import { AgentVM } from './vm'

const VM = new AgentVM()

/** ~16KB each: 2000 numbers at 8 bytes, plus the array header. */
const CHUNK = 2000
const chunk = () => Array.from({ length: CHUNK }, (_, i) => i)

/**
 * EIGHT DISTINCT chunks. These rows used to bind one chunk under eight names, which the
 * per-name ledger counted eight times. The ceiling now measures what is actually live, where
 * one array held by eight names is one array — so the rows hold eight real arrays, which is
 * what "eight live values" always meant.
 */
const bigs = () =>
  Object.fromEntries([
    ['big', chunk()],
    ...Array.from({ length: 8 }, (_, i) => [`big${i}`, chunk()]),
  ])

/**
 * Bind `n` distinct large values, shadowing each one inside a child scope immediately
 * after binding it. Every value stays live in the top scope for the whole run.
 */
function shadowingProgram(n: number) {
  const steps: any[] = []
  for (let i = 0; i < n; i++) {
    steps.push({
      op: 'varSet',
      key: `v${i}`,
      value: { $kind: 'arg', path: `big${i}` },
    })
    // A child scope binds the SAME name to a one-byte value. The parent's array is
    // untouched and unreachable from here — this frees nothing.
    steps.push({ op: 'map', items: [0], as: `v${i}`, steps: [] })
  }
  steps.push({ op: 'return', value: { ok: 1 } })
  return { op: 'seq', steps } as any
}

const SURVIVED = 'completed with ~128KB live under a 64KB cap'

describe('shadowing a name in a child scope does not free its budget', () => {
  it('the control trips: eight live values, no shadowing', async () => {
    // Establishes that the cap works at all on this program shape, so the attack case
    // below is measuring shadowing and not a broken apparatus.
    const steps: any[] = []
    for (let i = 0; i < 8; i++) {
      steps.push({
        op: 'varSet',
        key: `v${i}`,
        value: { $kind: 'arg', path: `big${i}` },
      })
    }
    steps.push({ op: 'return', value: { ok: 1 } })
    const res = await VM.run({ op: 'seq', steps } as any, bigs() as any, {
      fuel: 1e6,
      maxHeapBytes: 64 * 1024,
    })
    expect(res.error?.message ?? SURVIVED).toMatch(/Heap limit exceeded/)
  })

  it('trips the ceiling despite every value being shadowed once', async () => {
    // 8 × ~16KB = ~128KB live against a 64KB cap. Before the fix each `map` handed back
    // the preceding `varSet`'s accounting, so the running total never rose above one
    // chunk and the run completed cleanly with 128KB held.
    const res = await VM.run(shadowingProgram(8), bigs() as any, {
      fuel: 1e6,
      maxHeapBytes: 64 * 1024,
    })
    expect(
      res.error?.message ?? SURVIVED,
      'child-scope shadowing bought budget back'
    ).toMatch(/Heap limit exceeded/)
  })

  it('still trips when the shadow is a callLocal parameter', async () => {
    // A second, INDEPENDENT vector: `callLocal` builds its scope by hand rather than via
    // `createChildScope`, so it kept the shared ledger after that was fixed. The guest
    // names helper parameters, so it picks the key here too.
    const steps: any[] = []
    for (let i = 0; i < 8; i++) {
      steps.push({
        op: 'varSet',
        key: `v${i}`,
        value: { $kind: 'arg', path: `big${i}` },
      })
      steps.push({ op: 'callLocal', name: `h${i}`, args: [0] })
    }
    steps.push({ op: 'return', value: { ok: 1 } })

    const helpers: Record<string, any> = {}
    for (let i = 0; i < 8; i++) {
      helpers[`h${i}`] = { paramNames: [`v${i}`], steps: [] }
    }

    const res = await VM.run(
      { op: 'seq', helpers, steps } as any,
      bigs() as any,
      { fuel: 1e6, maxHeapBytes: 64 * 1024 }
    )
    expect(res.error?.message ?? SURVIVED).toMatch(/Heap limit exceeded/)
  })
})

describe('a discarded scope releases its accounting', () => {
  it('a long map over small items does not accumulate to a false positive', async () => {
    // The opposite direction. Per-scope ledgers make this the new hazard: 5000 iterations
    // each binding one item must cost ONE item's worth of headroom at a time, not 5000.
    const res = await VM.run(
      {
        op: 'seq',
        steps: [
          {
            op: 'map',
            items: Array.from({ length: 5000 }, (_, i) => i),
            as: 'item',
            steps: [],
          },
          { op: 'return', value: { ok: 1 } },
        ],
      } as any,
      {} as any,
      // 192 KB: the items literal is COPIED once (since 0.14.4 a run never gets the AST's own
      // array), about 80 KB, charged once. 5000 items' worth of headroom would be far more.
      { fuel: 1e6, maxHeapBytes: 192 * 1024 }
    )
    expect(res.error?.message ?? 'ok').toBe('ok')
  })

  it('release does not become amnesia: a value the GUEST binds still trips', async () => {
    // Guards against "release everything, account nothing". Note it binds inside the loop
    // BODY, which is where the guest actually allocates — see the note below on why the
    // loop VARIABLE is deliberately not the right probe for this.
    const res = await VM.run(
      {
        op: 'seq',
        steps: [
          {
            op: 'map',
            items: [1, 2, 3],
            as: 'item',
            steps: [
              {
                op: 'varSet',
                key: 'held',
                value: { $kind: 'arg', path: 'big' },
              },
            ],
          },
          { op: 'return', value: { ok: 1 } },
        ],
      } as any,
      bigs() as any,
      { fuel: 1e6, maxHeapBytes: 8 * 1024 }
    )
    expect(res.error?.message ?? 'completed').toMatch(/Heap limit exceeded/)
  })

  /**
   * What `maxHeapBytes` is FOR, written down because an earlier version of this file got
   * it wrong and the wrong version looked more secure.
   *
   * It bounds what the GUEST causes to be retained during a run. The AST the host parsed is
   * the host's memory, decided before the run. Until 0.14.4 the VM handed a run the AST's own
   * arrays, so a literal cost nothing, and charging it once per loop iteration was a category
   * error multiplied by N. Since 0.14.4 a run gets a COPY (a stored procedure's or a cached
   * AST's own array let one run's write reach the next: review B1), and the copy is memory the
   * run causes, so it is charged once per evaluation, as it is built (an uncharged copy let a
   * guest-built AST reach gigabytes for 13 fuel: re-review 4, S1). Never once per iteration.
   */
  it("charges a host literal's copy once per evaluation, not once per iteration", async () => {
    const res = await VM.run(
      {
        op: 'seq',
        steps: [
          {
            op: 'map',
            items: [chunk(), chunk(), chunk()],
            as: 'item',
            steps: [],
          },
          { op: 'return', value: { ok: 1 } },
        ],
      } as any,
      {} as any,
      // The copy of the three chunks is about 3 × (176 + 16 × CHUNK) bytes, 95 KB, held while the
      // loop runs, and the step that made it has 48 KB of it in flight besides. Charged again for each
      // iteration it would need 95 KB more.
      { fuel: 1e6, maxHeapBytes: 176 * 1024 }
    )
    expect(res.error?.message ?? 'ok').toBe('ok')
  })

  it('but a guest-allocated array IS accounted, then iterating it is free', async () => {
    // The other side, and the reason aliasing the loop variable is correct rather than
    // merely cheaper: when the array comes from guest state it is already on the ledger,
    // so charging again for each item is double-counting.
    const res = await VM.run(
      {
        op: 'seq',
        steps: [
          { op: 'varSet', key: 'data', value: { $kind: 'arg', path: 'big' } },
          { op: 'return', value: { ok: 1 } },
        ],
      } as any,
      bigs() as any,
      { fuel: 1e6, maxHeapBytes: 8 * 1024 }
    )
    expect(res.error?.message ?? 'completed').toMatch(/Heap limit exceeded/)
  })

  it('surfaces the error instead of swallowing it inside the child scope', async () => {
    // The other half of this defect, and not in the original report: `createChildScope`
    // spread `error` into a DETACHED slot, and none of the eight call sites copied it
    // back. Every error raised inside any child scope vanished and the run reported
    // success — verified for the heap ceiling, `Unknown Atom`, and the `__proto__`
    // security guard, all of which surface correctly at top level.
    const res = await VM.run(
      {
        op: 'seq',
        steps: [
          { op: 'map', items: [1], as: 'i', steps: [{ op: 'noSuchAtom' }] },
          { op: 'return', value: { ok: 1 } },
        ],
      } as any,
      {} as any,
      { fuel: 1e5 }
    )
    expect(res.error?.message ?? 'swallowed').toMatch(/Unknown Atom/)
  })

  it('surfaces a security-guard rejection from inside a child scope', async () => {
    const res = await VM.run(
      {
        op: 'seq',
        steps: [
          {
            op: 'map',
            items: [1],
            as: 'i',
            steps: [{ op: 'varSet', key: '__proto__', value: 1 }],
          },
          { op: 'return', value: { ok: 1 } },
        ],
      } as any,
      {} as any,
      { fuel: 1e5 }
    )
    expect(res.error?.message ?? 'swallowed').toMatch(/forbidden/)
  })
})

/**
 * A loop VARIABLE aliases the array being iterated; an ACCUMULATOR does not.
 *
 * Accounting the loop item was wrong twice: it double-counted (the array is already on the
 * ledger, and the item is part of it), and because a fresh item can never hit the identity
 * fast path, every iteration ran a full `estimateBytes` walk. That made loop cost
 * size-sensitive, which `cost-invariant.test.ts` explicitly promises it is not — measured
 * against 0.13.0-beta.1, `filter` over 5000 records went from 101.2 fuel flat to 116.2
 * shallow and 166.2 deep. Budgets tuned on an earlier release started failing on unchanged
 * code, with nothing in the CHANGELOG to explain it.
 *
 * The exemption is "already retained elsewhere", NOT "in a loop". These tests pin both
 * halves, because the second is the one an over-eager version of this fix would break.
 */
describe('iteration bindings alias, accumulators do not', () => {
  const wide = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ id: i, keep: i % 2 === 0 }))
  const deep = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      id: i,
      keep: i % 2 === 0,
      meta: { tags: ['a', 'b'], nested: { x: i, y: [1, 2, 3] } },
    }))

  // The ITERATION's cost: the run with the filter, less the same run without it. Materialising
  // the items (a copy since 0.14.4, charged by its size) costs the same in both.
  const filterFuel = async (items: unknown[]) => {
    const once = async (withFilter: boolean) => {
      const res = await VM.run(
        {
          op: 'seq',
          steps: [
            { op: 'varSet', key: 'xs', value: items },
            ...(withFilter
              ? [
                  {
                    op: 'filter',
                    items: { $expr: 'ident', name: 'xs' },
                    as: 'r',
                    condition: {
                      $expr: 'member',
                      object: { $expr: 'ident', name: 'r' },
                      property: 'keep',
                    },
                  },
                ]
              : []),
            { op: 'return', value: { ok: 1 } },
          ],
        } as any,
        {} as any,
        { fuel: 1e7 }
      )
      expect(res.error?.message ?? 'ok').toBe('ok')
      return res.fuelUsed ?? 0
    }
    return (await once(true)) - (await once(false))
  }

  it('costs the same for shallow and deep items', async () => {
    // The invariant `cost-invariant.test.ts` declares for map/filter/reduce/find.
    const [shallow, nested] = [
      await filterFuel(wide(2000)),
      await filterFuel(deep(2000)),
    ]
    expect(`${shallow.toFixed(1)} / ${nested.toFixed(1)}`).toBe(
      `${shallow.toFixed(1)} / ${shallow.toFixed(1)}`
    )
  })

  it('a value built INSIDE the loop is still accounted', async () => {
    // The exemption covers the loop variable only. Anything the body binds goes through
    // the ordinary path, so the ceiling still applies where the guest allocates.
    const res = await VM.run(
      {
        op: 'seq',
        steps: [
          {
            op: 'map',
            items: [1, 2, 3],
            as: 'i',
            steps: [
              {
                op: 'varSet',
                key: 'blob',
                value: { $kind: 'arg', path: 'big' },
              },
            ],
          },
          { op: 'return', value: { ok: 1 } },
        ],
      } as any,
      bigs() as any,
      { fuel: 1e6, maxHeapBytes: 8 * 1024 }
    )
    expect(res.error?.message ?? 'completed').toMatch(/Heap limit exceeded/)
  })

  it("reduce's ACCUMULATOR is still accounted", async () => {
    // The case that makes `alias` a rule rather than a shortcut: an accumulator is rebuilt
    // each iteration and can grow without bound. Exempting it would reopen the
    // accumulate-until-OOM attack the ceiling exists to stop.
    const res = await VM.run(
      {
        op: 'seq',
        steps: [
          {
            op: 'reduce',
            items: [1, 2, 3, 4],
            as: 'i',
            accumulator: 'acc',
            initial: [],
            steps: [
              {
                op: 'varSet',
                key: 'result',
                value: { $kind: 'arg', path: 'big' },
              },
            ],
          },
          { op: 'return', value: { ok: 1 } },
        ],
      } as any,
      bigs() as any,
      { fuel: 1e6, maxHeapBytes: 8 * 1024 }
    )
    expect(res.error?.message ?? 'completed').toMatch(/Heap limit exceeded/)
  })
})

/**
 * In-place mutation cannot outrun the ledger.
 *
 * `trackHeapWrite` gained an identity fast path — same key, same reference, skip the
 * re-measure — to kill a real quadratic: 500 rebinds of an unchanged 300k-element array
 * cost 28.8 SECONDS for 50.2 fuel before it existed.
 *
 * But "same reference" is not "same contents". `push` mutates its operand IN PLACE and
 * returns the same array, so the most ordinary agent program there is — accumulate into a
 * list in a loop — re-bound an identical reference every iteration, took the fast path,
 * and was never re-measured. The ledger froze the array at its first-bind size (empty)
 * while it grew without bound, and `maxHeapBytes`, documented as THE space budget for
 * untrusted code, did not fire.
 *
 * The tell was sharp: the same run rejected immediately once a `varSet` on a FRESH key was
 * appended, because a fresh key cannot reach the fast path. Same bytes, same ceiling,
 * opposite verdict — which is what proved the memory was genuinely live rather than
 * collected.
 *
 * Both halves are pinned below, because fixing either one alone is easy and wrong:
 * reverting the fast path reintroduces the 28.8s quadratic, and keeping it unqualified
 * reintroduces the bypass.
 */
describe('the heap ledger sees in-place mutation', () => {
  const ident = (name: string) => ({ $expr: 'ident', name })
  const lit = (value: unknown) => ({ $expr: 'literal', value })

  /** Accumulate `n` freshly-allocated ~140KB strings into one array via `push`. */
  const accumulate = (n: number) => ({
    op: 'seq',
    steps: [
      { op: 'varSet', key: 'big', value: 'x'.repeat(140_000) },
      { op: 'varSet', key: 'list', value: [] },
      { op: 'varSet', key: 'i', value: 0 },
      {
        op: 'while',
        condition: {
          $expr: 'binary',
          op: '<',
          left: ident('i'),
          right: lit(n),
        },
        body: [
          {
            op: 'push',
            list: ident('list'),
            // `big + i` allocates a FRESH string each iteration. Pushing a literal would
            // push one interned string n times and retain almost nothing — a version of
            // this test that did so passed against the broken code.
            item: {
              $expr: 'binary',
              op: '+',
              left: ident('big'),
              right: ident('i'),
            },
            result: 'list',
          },
          {
            op: 'varSet',
            key: 'i',
            value: {
              $expr: 'binary',
              op: '+',
              left: ident('i'),
              right: lit(1),
            },
          },
        ],
      },
      { op: 'return', value: { ok: 1 } },
    ],
  })

  it('a push-accumulate loop is stopped by maxHeapBytes', async () => {
    // ~107MB of live string against the documented 64MB default.
    const r = await new AgentVM().run(accumulate(400) as any, {} as any, {
      fuel: 1e8,
    })
    expect(
      r.error?.message ?? 'ACCEPTED — the ledger did not see the growth'
    ).toMatch(/Heap limit exceeded/)
  })

  it('a small accumulate loop still runs (control)', async () => {
    // Rejecting everything would satisfy the test above and break every real program.
    const r = await new AgentVM().run(accumulate(5) as any, {} as any, {
      fuel: 1e8,
    })
    expect(r.error?.message ?? 'ok').toBe('ok')
  })

  it('rebinding an UNCHANGED array stays cheap', async () => {
    // The quadratic the fast path exists to prevent: 28.8s before it, ~10ms with it.
    // Qualifying the fast path with a length witness must not cost this.
    const ast = {
      op: 'seq',
      steps: [
        { op: 'varSet', key: 'big', value: new Array(300_000).fill(1) },
        { op: 'varSet', key: 'i', value: 0 },
        {
          op: 'while',
          condition: {
            $expr: 'binary',
            op: '<',
            left: ident('i'),
            right: lit(500),
          },
          body: [
            { op: 'varSet', key: 'big', value: ident('big') },
            {
              op: 'varSet',
              key: 'i',
              value: {
                $expr: 'binary',
                op: '+',
                left: ident('i'),
                right: lit(1),
              },
            },
          ],
        },
        { op: 'return', value: { ok: 1 } },
      ],
    }
    const t0 = performance.now()
    const r = await new AgentVM().run(ast as any, {} as any, {
      fuel: 1e8,
      maxHeapBytes: 512 * 1024 * 1024,
    })
    const ms = performance.now() - t0
    expect(r.error?.message ?? 'ok').toBe('ok')
    // Generous against the measured ~10ms, so this fails on a return to O(n x rebinds)
    // (seconds) and not on a slow machine.
    expect(ms < 2000 ? 'fast' : `took ${ms.toFixed(0)}ms`).toBe('fast')
  })
})

/**
 * `trackHeapWrite` returning false ALWAYS leaves `ctx.error` set.
 *
 * That is the contract its callers document — "returns false ⇒ caller stops, and the error
 * explains why" — and `chargeHeapWalk` had a hole in it: a `before > 0` guard meant that
 * entering with the budget ALREADY at zero returned false while setting nothing. The caller
 * aborted silently and the run reported success with no error.
 *
 * The guard existed for attribution (don't blame this op for a budget an earlier one spent),
 * but `!ctx.error` already covers that case — an existing error is left alone. The guard
 * only added the failure mode.
 */
describe('a refused heap write always explains itself', () => {
  const ident = (name: string) => ({ $expr: 'ident', name })
  const lit = (value: unknown) => ({ $expr: 'literal', value })

  it('a run that cannot afford its own writes fails LOUDLY', async () => {
    // Fuel small enough that the heap walk is what runs it out.
    const r: any = await new AgentVM().run(
      {
        op: 'seq',
        steps: [
          { op: 'varSet', key: 'big', value: 'x'.repeat(200_000) },
          { op: 'varSet', key: 'list', value: [] },
          { op: 'varSet', key: 'i', value: 0 },
          {
            op: 'while',
            condition: {
              $expr: 'binary',
              op: '<',
              left: ident('i'),
              right: lit(50),
            },
            body: [
              {
                op: 'push',
                list: ident('list'),
                item: ident('big'),
                result: 'list',
              },
              {
                op: 'varSet',
                key: 'i',
                value: {
                  $expr: 'binary',
                  op: '+',
                  left: ident('i'),
                  right: lit(1),
                },
              },
            ],
          },
          { op: 'return', value: { ok: 1 } },
        ],
      } as any,
      {} as any,
      { fuel: 20, maxHeapBytes: 512 * 1024 * 1024 }
    )
    // The point: it stopped AND said why. A silent stop is the defect.
    expect(r.error).toBeDefined()
    expect(r.error.message).toBe('Out of Fuel')
    expect(r.result?.ok).toBeUndefined()
  })
})
