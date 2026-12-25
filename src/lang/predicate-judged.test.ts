/**
 * NO ANSWER IS NOT "NO" (0.14.8).
 *
 * `oneOf` counts the branches that match. A schema that says "exactly one of these, and the first
 * is what we refuse" is a deny rule, and a value whose predicate gave no answer must not come out
 * valid because its branch "did not match". So whatever stops a predicate is said in
 * tosijs-schema's `PredicateScope`, which makes it the answer to the whole validation.
 *
 *   1. EVERY ROUTE by which a predicate gives no answer, at every validator, with an evaluator from
 *      the same bundle and from another, in the AJS VM, and on V8.
 *   2. A PREDICATE CANNOT HIDE THAT IT WAS STOPPED, from a `catch` or a `finally`; and seeing that
 *      CHANGES NOTHING it does. A corpus of generated predicates is held to a reference that runs
 *      the same text and knows when it was stopped, on this engine and in a real node.
 *   3. WITH A tosijs-schema THAT PASSES NO SCOPE (the real 1.12.0 and 1.14.0), every answer is
 *      0.14.7's, and we say so: there `false` is an answer, so a changed one can be the wrong way.
 */
import { afterEach, describe, it, expect, spyOn } from 'bun:test'
import { cpSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import {
  agentContract,
  filter,
  installPredicateSupport,
  s,
  setPredicateEvaluator,
  validate,
} from '../schema'
import { AgentVM, defineAtom } from '../vm/index'
import { tjs } from './index'
import { isMonadicError } from './runtime'
import {
  compilePredicate,
  compilePredicateEntry,
  createPredicateEvaluator,
  emitVerifiedPredicate,
  PredicateFuelExhausted,
  verifyPredicate,
} from './predicate'

afterEach(() => installPredicateSupport())
const all = { trustAllPredicates: true, onUnsafe: () => {} }

/** A deny rule: exactly one branch matches, unless the predicate says yes. */
const deny = (source: string) => ({
  oneOf: [{ type: 'object', $predicate: source }, { type: 'object' }],
})
const accents = 'é'.repeat(1100) // past what `normalize` takes
/** Past every engine's stack to write as a text; the second is another realm's lists. */
const DEEP = '['.repeat(50_000) + ']'.repeat(50_000)
const deep = JSON.parse(DEEP)
const otherRealm = vm.runInNewContext(`JSON.parse(${JSON.stringify(DEEP)})`)
const ROLES = "(o) => o.roles.some((r) => r.toLowerCase() === 'admin')"

/** [what stops the predicate, its source, a value the rule must not let through]. */
const ROUTES: Array<[string, string, object]> = [
  [
    'it runs out of fuel',
    '(o) => o.xs.every((x) => x > 0)',
    { xs: Array(500).fill(1) },
  ],
  [
    'it runs out of fuel, and catches',
    '(o) => { try { return o.xs.every((x) => x > 0) } catch (e) { return false } }',
    { xs: Array(500).fill(1) },
  ],
  [
    'a built-in refuses the text',
    "(o) => o.s.normalize('NFC') !== ''",
    { s: accents },
  ],
  [
    'the same, caught',
    "(o) => { try { return o.s.normalize('NFC') !== '' } catch (e) { return false } }",
    { s: accents },
  ],
  [
    'the same, caught without a name, one catch in another',
    "(o) => { try { try { return o.s.normalize('NFC') !== '' } catch { return false } } catch { return false } }",
    { s: accents },
  ],
  [
    'the same, caught in a helper',
    `function safe(f) { try { return f() } catch (e) { return '' } }
     function p(o) { return safe(() => o.s.normalize('NFC')) !== '' }`,
    { s: accents },
  ],
  [
    'the same, and its `finally` answers',
    "(o) => { try { return o.s.normalize('NFC') !== '' } finally { return false } }",
    { s: accents },
  ],
  [
    'the same, in a `catch` whose `finally` answers',
    "(o) => { try { return o.s.a.b } catch { return o.s.normalize('NFC') !== '' } finally { return false } }",
    { s: accents },
  ],
  [
    'the same, in the default of a pattern in a `catch`',
    "(o) => { try { return o.s.a.b } catch ({ x = o.s.normalize('NFC') }) { return x !== '' } finally { return false } }",
    { s: accents },
  ],
  [
    'the same, caught, and answered with a yes',
    "(o) => { try { return o.s.normalize('NFC') !== '' } catch { return true } }",
    { s: accents },
  ],
  [
    'the stack overflows, caught',
    '(o) => { try { return `${o.deep}` !== "" } catch { return false } }',
    { deep },
  ],
  [
    "the stack overflows, caught: another realm's lists throw its own errors",
    '(o) => { try { return `${o.deep}` !== "" } catch { return false } }',
    { deep: otherRealm },
  ],
  [
    'out of memory, caught (Firefox throws the text)',
    '(o) => { try { return o.x === 1 } catch { return false } }',
    {
      get x() {
        throw 'out of memory'
      },
    },
  ],
  ['it throws on a value of the wrong shape', ROLES, { roles: [1, 'admin'] }],
  ['it throws a value', '(o) => { throw o }', { banned: true }],
  ['it answers neither true nor false', '(o) => o.banned', { banned: 1 }],
  [
    'a getter of the value throws',
    '(o) => o.x === 1',
    {
      get x() {
        throw new Error('no')
      },
    },
  ],
  [
    "the engine's own limit, caught (Firefox says InternalError)",
    '(o) => { try { return o.x === 1 } catch (e) { return false } }',
    {
      get x() {
        throw new RangeError('Invalid string length')
      },
    },
  ],
  ['its source does not verify', '(o) => { while (true) {} }', {}],
]

describe('a value whose predicate gave no answer is not valid', () => {
  for (const [what, source, value] of ROUTES)
    it(what, () => {
      installPredicateSupport({ ...all, fuel: 100 })
      const schema = deny(source)
      const errors: string[] = []
      expect(validate(value, schema, (_, m) => errors.push(m))).toBe(false)
      expect(errors.length).toBe(1)
      expect(errors[0]).toMatch(/^Not judged by its \$predicate: /)
      expect(filter(value, schema)).toBeInstanceOf(Error)
      expect(
        agentContract({ app: schema }).check('app', value, {
          root: 'app',
          proposed: value,
        })
      ).toBeInstanceOf(Error)
    })

  it('its source is not trusted', () => {
    setPredicateEvaluator(createPredicateEvaluator({ onUnsafe: () => {} }))
    const errors: string[] = []
    const schema = deny('(o) => o.banned === "untrusted"')
    expect(validate({}, schema, (_, m) => errors.push(m))).toBe(false)
    expect(errors[0]).toMatch(/its source is not trusted/)
  })

  it('and one that was answered about is weighed as it was (apparatus)', () => {
    installPredicateSupport({ ...all, fuel: 100 })
    expect(validate({ roles: ['user'] }, deny(ROLES))).toBe(true)
    expect(validate({ roles: ['admin'] }, deny(ROLES))).toBe(false)
    // falsy is a no, whatever it is: `o.tags && …` on an object with no tags
    expect(validate({}, deny("(o) => o.tags && o.tags.includes('x')"))).toBe(
      true
    )
    // a no in one branch leaves the others to match
    const either = {
      anyOf: [
        { type: 'number', $predicate: '(n) => n > 5' },
        { type: 'number' },
      ],
    }
    expect(validate(1, either)).toBe(true)
    // and a branch whose `type` rules the value out does not ask its predicate at all
    const typed = {
      anyOf: [
        { type: 'object', $predicate: '(v) => v.a.b > 0' },
        { type: 'number' },
      ],
    }
    expect(validate(7, typed)).toBe(true)
  })

  it('without a scope the evaluator answers what the predicate did, as it always has', () => {
    const evaluate = createPredicateEvaluator({ ...all, fuel: 100 })
    for (const [what, source, value] of ROUTES)
      expect([what, evaluate(source, value)]).toEqual([
        what,
        what.includes('answered with a yes'),
      ])
  })

  it('the first reason stands, and a scope with none is a value that was judged', () => {
    const evaluate = createPredicateEvaluator(all)
    const scope: { refused?: string } = {}
    evaluate('(v) => v > 0', 1, scope)
    evaluate('(v) => v > 0', -1, scope)
    expect(scope).toEqual({})
    evaluate('(v) => v.a.b', 1, scope)
    evaluate('(v) => 7', 1, scope)
    expect(scope.refused).toBe('the predicate threw, and gave no answer')
  })
})

/**
 * Generated predicates (`try`, `catch` with and without a name or a pattern, `finally`, nested)
 * over operations that answer, throw a TypeError, throw a value of the predicate's own, or are
 * STOPPED: a refusal, fuel, the stack, another realm's stack, a bad argument. The reference is the
 * same text with each operation replaced by one that says when it is a limit. Self-contained: it
 * runs here, and as text in node.
 */
function corpus(api: any, vm: any, seed: number, count: number) {
  let r = seed >>> 0
  const rnd = () => {
    r = (r + 0x6d2b79f5) | 0
    let t = Math.imul(r ^ (r >>> 15), 1 | r)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const pick = <T>(a: T[]): T => a[Math.floor(rnd() * a.length)]
  let k = 0
  const text = '['.repeat(12_000) + ']'.repeat(12_000)
  const V = {
    t: true,
    f: false,
    nul: null,
    acc: 'é'.repeat(1100),
    xs: Array(500).fill(1),
    num: 1.5,
    deep: JSON.parse(text),
    other: vm.runInNewContext(`JSON.parse(${JSON.stringify(text)})`),
  }
  // Whose error is another realm's overflow? The realm of the function that ran out: engines differ.
  let ours = true
  try {
    void `${V.other}`
  } catch (e) {
    ours = e instanceof RangeError
  }
  // [its text, the error the bare predicate throws for it, whether an emitted guard says false]
  const OPS: Record<string, [string, string?, boolean?]> = {
    yes: ['v.t'],
    no: ['v.f'],
    type: ['v.nul.a.b', 'TypeError'],
    refuse: ["v.acc.normalize('NFC') === ''", 'PredicateFuelExhausted', true],
    fuel: ['v.xs.every((x) => x > 0)', 'PredicateFuelExhausted', true],
    deep: ["`${v.deep}` !== ''", 'PredicateFuelExhausted', true],
    foreign: [
      "`${v.other}` !== ''",
      ours ? 'PredicateFuelExhausted' : 'RangeError',
    ],
    arg: ["v.num.toFixed(101) !== ''", 'RangeError'],
  }
  const op = () => `@${pick(['yes', 'no', ...Object.keys(OPS)])}@`
  const statement = (d: number): string => {
    const x = rnd()
    if (d > 0 && x < 0.55) return attempt(d - 1)
    if (x < 0.65) return `if (${op()}) { ${body(d - 1)} }`
    if (x < 0.75) return `throw ${pick(['7', 'v.t', 'v.nul', 'v'])}`
    if (x < 0.85) return `const c${k++} = ${op()}`
    return `return ${op()}`
  }
  const body = (d: number): string =>
    Array.from({ length: d <= 0 ? 1 : 1 + Math.floor(rnd() * 2) }, () =>
      statement(Math.max(d, 0))
    ).join('; ')
  const attempt = (d: number): string => {
    const last = rnd() < 0.4
    const caught = !last || rnd() < 0.6
    const param = pick(['', '(e)', '({ message })', `({ x = ${op()} })`])
    return (
      `try { ${body(d)} }` +
      (caught ? ` catch ${param} { ${rnd() < 0.1 ? '' : body(d - 1)} }` : '') +
      (last
        ? ` finally { ${rnd() < 0.5 ? `const c${k++} = v.t` : body(0)} }`
        : '')
    )
  }
  const outcome = (f: () => unknown): [string, unknown] => {
    try {
      return ['answers', f()]
    } catch (e: any) {
      return ['throws', e === V ? 'the value' : e?.name ?? e]
    }
  }
  const wrong: unknown[] = []
  const tally = { stopped: 0, answered: 0, hidden: 0 }
  for (let i = 0; i < count; i++) {
    const shape = `function p(v) { ${attempt(3)}; return ${op()} }`
    const source = shape.replace(/@(\w+)@/g, (_, o) => OPS[o][0])
    let limited = false
    let says = false
    const act = (o: string) => {
      const error = OPS[o][1]
      if (!error) return o === 'yes'
      if (o !== 'type') limited = true
      says = OPS[o][2] === true
      throw Object.assign(new Error(o), { name: error, says })
    }
    const [how, what] = outcome(() =>
      new Function(
        'L',
        'v',
        `${shape.replace(/@(\w+)@/g, (_, o) => `L('${o}')`)}; return p(v)`
      )(act, V)
    )
    const same = (form: string, got: unknown, want: unknown) => {
      if (JSON.stringify(got) !== JSON.stringify(want))
        wrong.push({ form, source, got, want })
    }
    const opts = { trustAllPredicates: true, onUnsafe() {}, fuel: 100 }
    // unwatched, or with nowhere to say it: what JavaScript does with that text
    same(
      'compiled',
      outcome(() => api.compilePredicate(source, ['p'], opts).p(V)),
      [how, what]
    )
    const { code } = api.emitVerifiedPredicate(source, 'p', { fuel: 100 })
    same(
      'emitted',
      outcome(() => new Function(`return ${code}`)()(V)),
      how === 'answers'
        ? [how, !!what]
        : what === 'PredicateFuelExhausted'
        ? ['answers', false]
        : [how, what]
    )
    const yes = how === 'answers' && what === true
    same('evaluator', api.createPredicateEvaluator(opts)(source, V), yes)
    // and where it can be said, it is
    const judged = how === 'answers' && !limited && (yes || !what)
    const scope: { refused?: string } = {}
    const answer = api.createPredicateEvaluator(opts)(source, V, scope)
    same(
      'judged',
      [answer, scope.refused !== undefined],
      [judged && yes, !judged]
    )
    if (judged) tally.answered++
    else tally.stopped++
    if (limited && how === 'answers') tally.hidden++
  }
  return { ...tally, wrong: wrong.slice(0, 3) }
}

describe('a predicate cannot hide that it was stopped, and seeing it changes nothing', () => {
  const caught = (body: string) =>
    `function p(v) { try { ${body} } catch (e) { return 'caught' } }`
  const guard = (source: string, fuel = 1e6) => {
    const { code } = emitVerifiedPredicate(source, 'p', { fuel })
    return new Function(`return ${code}`)() as (v: unknown) => boolean
  }

  it('generated predicates', () => {
    const count = Number(process.env.FUZZ_N ?? 400)
    const { wrong, stopped, answered, hidden } = corpus(
      { compilePredicate, emitVerifiedPredicate, createPredicateEvaluator },
      vm,
      Number(process.env.FUZZ_SEED ?? 1),
      count
    )
    expect(wrong).toEqual([])
    // (apparatus: enough of each kind, `hidden` being the ones that answered all the same)
    expect(answered).toBeGreaterThan(count / 20)
    expect(hidden).toBeGreaterThan(count / 10)
    expect(stopped).toBeGreaterThan(hidden)
  }, 60_000)

  it('a `catch` and a `finally` see and do what they always did', () => {
    const run = (source: string, v: unknown) =>
      compilePredicate(source, ['p'], { fuel: 100 }).p(v)
    expect(run(caught('return v.every((x) => x)'), Array(500).fill(1))).toBe(
      'caught'
    )
    expect(run(caught('return v.repeat(1e6)'), 'x')).toBe('caught')
    expect(run(caught('return v.a.b'), 1)).toBe('caught')
    expect(run(caught('throw v'), 1)).toBe('caught')
    expect(run(caught('return v > 0'), 1)).toBe(true)
    const last = '(v) => { try { return v.a } finally { return true } }'
    expect(verifyPredicate(last).safe).toBe(true)
    expect(
      guard(caught('return v.every((x) => x)'), 20)(Array(50).fill(1))
    ).toBe(true)
  })

  // Each raises a RangeError for a bad ARGUMENT, as engines do for a limit of their own.
  const ARGUMENTS: Array<[string, unknown]> = [
    ['v.toFixed(101)', 1.5],
    ['v.toPrecision(101)', 1.5],
    ['v.toString(99)', 1.5],
    ["v.normalize('bad')", 'é'],
    ['v.repeat(-1)', 'x'],
    ["v.localeCompare('y', '-')", 'é'],
    ['String.fromCodePoint(v)', -1],
    ['Array(v)', -1],
  ]
  it('a bad argument, caught: only a schema that can say so counts it as no answer', () => {
    for (const [call, v] of ARGUMENTS) {
      const source = `function p(v) { try { return ${call} === 0 } catch { return true } }`
      const bare = `function p(v) { return ${call} === 0 }`
      expect(() => compilePredicateEntry(bare)(v)).toThrow(RangeError)
      expect([call, compilePredicateEntry(source)(v)]).toEqual([call, true])
      expect([call, guard(source)(v)]).toEqual([call, true])
      const evaluate = createPredicateEvaluator(all)
      expect([call, evaluate(source, v)]).toEqual([call, true])
      const scope: { refused?: string } = {}
      expect([call, evaluate(source, v, scope)]).toEqual([call, false])
      expect(scope.refused).toMatch(/was stopped, and answered from/)
    }
  })

  it('in a .tjs file: a `Type` answers as it did, and nothing throws out of a function', () => {
    const { code } = tjs(`
      Type Money {
        example: { amount: 0.0, digits: 0 }
        predicate(m) { try { return m.amount.toFixed(m.digits) !== '' } catch (e) { return false } }
      }
      Type Blocked {
        predicate(o) { try { return o.name.normalize('NFKC').toLowerCase() === 'admin' } catch (e) { return true } }
      }
      Type Sum {
        predicate(xs) { try { return xs.every((a) => xs.every((b) => a + b > 0)) } finally { } }
      }
      function show(m: Money) { return 'shown' }
    `)
    const { Money, Blocked, Sum, show } = new Function(
      `${code}; return { Money, Blocked, Sum, show }`
    )()
    expect(Money.check({ amount: 1.5, digits: 2 })).toBe(true)
    expect(Money.check({ amount: 1.5, digits: 101 })).toBe(false)
    expect(isMonadicError(show({ amount: 1.5, digits: 101 }))).toBe(true)
    expect(Blocked.check({ name: 'bob' })).toBe(false)
    expect(Blocked.check({ name: accents })).toBe(true)
    // and one with a `finally` keeps its budget
    expect(Sum.check([1, 2])).toBe(true)
    expect(Sum.check(Array(2000).fill(1))).toBe(false)
  })

  it('Firefox: its stack overflow is an InternalError', () => {
    const g = globalThis as any
    g.InternalError = class InternalError extends Error {
      name = 'InternalError'
    }
    try {
      const v = {
        get x() {
          throw new g.InternalError('too much recursion')
        },
      }
      const bare = 'function p(v) { return v.x === 1 }'
      expect(() => compilePredicateEntry(bare)(v)).toThrow(
        PredicateFuelExhausted
      )
      expect(guard(bare)(v)).toBe(false)
      const scope: { refused?: string } = {}
      createPredicateEvaluator(all)(caught('return v.x'), v, scope)
      expect(scope.refused).toMatch(/was stopped/)
    } finally {
      delete g.InternalError
    }
  })

  it('the watch is not in the source it watches', () => {
    const why = (source: string) =>
      verifyPredicate(source)
        .diagnostics.map((d) => d.message)
        .join()
    expect(why('(__watch) => true')).toMatch(/'__watch' is reserved/)
    expect(why('(v) => { __watch.n = 0; return true }')).toMatch(/is reserved/)
    // a guard written into a module, and `compilePredicate`, carry none
    expect(
      emitVerifiedPredicate(caught('return v > 0'), 'p').code
    ).not.toContain('__watch')
  })

  it('asked with the stack almost full: from every frame of the last few, at every offset', () => {
    // Where the predicate runs out of room and the validator around it does not. Telling a limit
    // from another error takes a call, which can itself run out: hence counted first.
    installPredicateSupport(all)
    const yes = "o.r.some((x) => x.toLowerCase() === 'admin')"
    for (const source of [
      `(o) => ${yes}`,
      `(o) => { try { return ${yes} } catch { return false } }`,
      `(o) => { try { try { return ${yes} } catch { return false } } catch { return false } }`,
      `function h(o) { try { return ${yes} } catch { return false } } function p(o) { return h(o) }`,
    ]) {
      const schema = deny(source)
      const value = { r: ['user', 'admin'] }
      expect(validate(value, schema)).toBe(false)
      let calls = 0
      let answers = 0
      let valid = 0
      const dive = () => {
        try {
          dive()
        } catch {
          // full: each frame of the way back has a little more room
        }
        if (calls++ < 12)
          try {
            if (validate(value, schema)) valid++
            answers++
          } catch {
            // no room for the validator either
          }
      }
      function shifted() {
        dive()
      }
      for (let k = 0; k < 300; k++) {
        calls = 0
        shifted(...(Array(k) as []))
      }
      expect([source, valid]).toEqual([source, 0])
      expect(answers).toBeGreaterThan(300)
    }
  })

  it('what it threw in one run is not its own in the next', () => {
    const e = new RangeError('Invalid string length')
    const evaluate = createPredicateEvaluator(all)
    const source =
      '(o) => { try { if (o.own) { throw o.own } return o.x === 1 } catch { return false } }'
    const scope: { refused?: string } = {}
    evaluate(source, { own: e }, scope)
    expect(scope).toEqual({})
    const engine = {
      get x() {
        throw e
      },
    }
    evaluate(source, engine, scope)
    expect(scope.refused).toMatch(/was stopped/)
  })

  it('what it threw is its own whatever it is: NaN is equal to nothing', () => {
    const evaluate = createPredicateEvaluator(all)
    const scope: { refused?: string } = {}
    const source = '(v) => { try { throw v } catch { return true } }'
    expect(evaluate(source, NaN, scope)).toBe(true)
    expect(scope).toEqual({})
  })

  it('and stays its own while a getter of the value asks the same predicate again', () => {
    const evaluate = createPredicateEvaluator(all)
    const source =
      "(o) => { try { try { throw 'mine' } finally { if (o.again) { } } } catch { return true } }"
    const scope: { refused?: string } = {}
    let asked = 0
    const value = {
      get again() {
        asked++
        return evaluate(source, {}, {})
      },
    }
    expect(evaluate(source, value, scope)).toBe(true)
    expect(asked).toBe(1)
    expect(scope).toEqual({})
  })

  it('a source first asked about with no room left is not refused for good', () => {
    const evaluate = createPredicateEvaluator(all)
    const source = '(v) => v === 1'
    let tries = 0
    const dive = () => {
      try {
        dive()
      } catch {
        // (each frame of the way back has a little more room than the last)
      }
      if (tries++ < 50)
        try {
          evaluate(source, 1, {})
        } catch {
          // out of room for the call itself
        }
    }
    dive()
    expect(evaluate(source, 1)).toBe(true)
  })
})

describe('with a tosijs-schema that passes no scope, every answer is 0.14.7’s', () => {
  // What published 0.14.7 answers, measured with these two versions of tosijs-schema.
  const admin = { role: 'admin', name: accents, xs: Array(500).fill('admin') }
  const RULES: Array<[string, boolean]> = [
    ["(o) => { try { return o.role === 'admin' } finally { } }", false],
    ["(o) => { try { return o.role === 'user' } finally { } }", true],
    [
      "(o) => { try { return o.name.normalize('NFKC') === '' } catch { return true } }",
      false,
    ],
    [
      "(o) => { try { return o.name.normalize('NFKC') === '' } catch { return false } }",
      true,
    ],
    [
      '(o) => { try { return o.xs.every((x) => x) } catch { return true } }',
      false,
    ],
    [
      '(o) => { try { return o.name.toFixed(1) } catch ({ message }) { return true } }',
      false,
    ],
    [
      '(o) => { try { return (1.5).toFixed(101) } catch { return true } }',
      false,
    ],
    ['(o) => o.role.a.b', true],
    ['(o) => 7', true],
  ]
  for (const version of ['1.12', '1.14'])
    it(version, async () => {
      const old = await import(`tosijs-schema-${version}`)
      old.setPredicateEvaluator(createPredicateEvaluator({ ...all, fuel: 100 }))
      old.setWarnings?.(false)
      try {
        for (const [source, valid] of RULES)
          expect([source, old.validate(admin, deny(source))]).toEqual([
            source,
            valid,
          ])
      } finally {
        old.setPredicateEvaluator(null)
      }
    })
})

describe('in the AJS VM', () => {
  it("an atom whose input or output schema's predicate gave no answer", async () => {
    installPredicateSupport(all)
    let calls = 0
    const props = { to: { type: 'string' }, note: { type: 'string' } }
    const rule = {
      type: 'object',
      properties: props,
      ...deny(
        "(o) => { try { return o.note.normalize('NFC') !== '' && o.to === 'admin' } catch (e) { return false } }"
      ),
    }
    const send = defineAtom('send', rule as any, s.any, async () => ++calls, {
      effects: 'io',
    })
    const load = defineAtom(
      'load',
      s.object({ note: s.string }),
      rule as any,
      async ({ note }) => ({ to: 'admin', note }),
      { effects: 'io' }
    )
    const run = (step: object) =>
      new AgentVM({ send, load }).run(
        { op: 'seq', steps: [step] } as any,
        {},
        { fuel: 1e5 }
      )
    expect(
      (await run({ op: 'send', to: 'bob', note: 'é' })).error
    ).toBeUndefined()
    expect(calls).toBe(1)
    expect(
      (await run({ op: 'send', to: 'admin', note: 'é' })).error
    ).toBeDefined()
    expect(
      (await run({ op: 'send', to: 'admin', note: accents })).error
    ).toBeDefined()
    expect(calls).toBe(1)
    expect(
      (await run({ op: 'load', note: 'é', result: 'x' })).error
    ).toBeDefined()
    expect(
      (await run({ op: 'load', note: accents, result: 'x' })).error
    ).toBeDefined()
  })
})

describe('the published bundles, in a real node', () => {
  const dist = join(import.meta.dir, '..', '..', 'dist')
  /** Runs `code` as a module in `dir`; what it logs, parsed, and what it warned. */
  const node = (dir: string, code: string) => {
    const run = Bun.spawnSync(['node', '--input-type=module', '-e', code], {
      cwd: dir,
      timeout: 60_000,
    })
    return {
      out: JSON.parse(run.stdout.toString() || '"nothing"'),
      warned: run.stderr.toString(),
    }
  }
  const RULES = `
    S.setPredicateEvaluator(E.createPredicateEvaluator({ trustAllPredicates: true, onUnsafe() {} }))
    const deny = ($predicate) => ({ oneOf: [{ type: 'object', $predicate }, { type: 'object' }] })
    let n = []; for (let i = 0; i < 7000; i++) n = [n]
    const long = Array(17900).fill(Array(20).fill('x'.repeat(5000)))
    const out = [
      ['allowed', S.validate({ banned: false }, deny('(o) => o.banned === true'))],
      ['denied', S.validate({ banned: true }, deny('(o) => o.banned === true'))],
      ['a stack overflow, caught', S.validate({ n }, deny('(o) => { try { return JSON.stringify(o.n) !== "" } catch (e) { return false } }'))],
      ['a text longer than V8 makes', S.validate({ long }, deny('(o) => \`\${o.long}\`.length > 0'))],
      ['a throw', S.validate({ roles: [1, 'admin'] }, deny(${JSON.stringify(
        ROLES
      )}))],
    ]
    console.log(JSON.stringify(out))`
  const EXPECTED = [
    ['allowed', true],
    ['denied', false],
    ['a stack overflow, caught', false],
    ['a text longer than V8 makes', false],
    ['a throw', false],
  ]

  for (const bundle of ['tjs-schema.js', 'tjs-lang.js', 'index.js'])
    it(`the evaluator of ${bundle}, the validator of tjs-schema.js`, () => {
      const { out } = node(
        dist,
        `const S = await import('./tjs-schema.js'), E = await import('./${bundle}')${RULES}`
      )
      expect(out).toEqual(EXPECTED)
    }, 90_000)

  it('generated predicates', () => {
    const { out, warned } = node(
      dist,
      `import vm from 'node:vm'
       const api = await import('./tjs-lang.js')
       const corpus = ${corpus}
       console.log(JSON.stringify(corpus(api, vm, 2, 400)))`
    )
    expect([warned, out.wrong]).toEqual(['', []])
    expect(out.hidden).toBeGreaterThan(40)
  }, 90_000)

  it('with a tosijs-schema that passes no scope: a warning', () => {
    const dir = mkdtempSync(join(tmpdir(), 'predicate-judged-'))
    try {
      const modules = join(import.meta.dir, '..', '..', 'node_modules')
      for (const name of ['acorn', 'acorn-walk', 'acorn-loose'])
        cpSync(join(modules, name), join(dir, 'node_modules', name), {
          recursive: true,
        })
      cpSync(
        join(modules, 'tosijs-schema-1.14'),
        join(dir, 'node_modules', 'tosijs-schema'),
        { recursive: true }
      )
      cpSync(join(dist, 'tjs-schema.js'), join(dir, 'tjs-schema.mjs'))
      const { out, warned } = node(
        dir,
        `const S = await import('./tjs-schema.mjs'), E = S${RULES}`
      )
      expect(warned).toMatch(/tosijs-schema 1\.15\.0 or later is needed/)
      // and a host whose `console.warn` throws is not left with the probe, which says yes to all
      const probe = node(
        dir,
        `console.warn = () => { throw new Error('strict') }
         await import('./tjs-schema.mjs').catch(() => {})
         const T = await import('tosijs-schema')
         console.log(JSON.stringify(T.getPredicateEvaluator() === null))`
      )
      expect(probe.out).toBe(true)
      expect(out.slice(0, 2)).toEqual(EXPECTED.slice(0, 2))
      expect(out[4]).toEqual(['a throw', true])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 90_000)

  it('with the one installed here: no warning, and the evaluator is left as it was', () => {
    const { out, warned } = node(
      dist,
      `const S = await import('./tjs-schema.js')
       console.log(JSON.stringify([S.predicateSupportInstalled(), S.validate(3, { $predicate: 'probe' })]))`
    )
    expect(warned).not.toMatch(/1\.15\.0/)
    // the probe is gone: 'probe' is a source like any other, and not a trusted one
    expect(out).toEqual([true, false])
  })
})

describe('installing twice asks tosijs-schema once', () => {
  it('and says nothing here', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      installPredicateSupport()
      installPredicateSupport({ fuel: 10 })
      expect(warn).not.toHaveBeenCalled()
      expect(compilePredicateEntry('(v) => v > 0')(1)).toBe(true)
    } finally {
      warn.mockRestore()
    }
  })
})
