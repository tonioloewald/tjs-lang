/**
 * The `$predicate` SOURCE FORMAT (#26), as specified in `docs/predicate-source-format.md`.
 *
 * tosijs-schema treats a `$predicate` string as opaque and documents that "the source format is
 * defined by the registered evaluator, pending a specification from tjs-lang". Its own examples
 * used a bare arrow (`'(cart) => cart.length >= 3'`), which this engine refused ("a predicate
 * source must declare at least one function"), while its tests used a function cluster. The
 * spec settles it: a source is a CLUSTER of function declarations whose last is the entry, or a
 * SINGLE ARROW, which is the entry.
 *
 * Pinning the spec also pinned three gaps in what "verified" meant:
 *   - Only top-level FUNCTION DECLARATIONS were walked. Any other top-level statement ran when the
 *     cluster compiled, unverified: `const t = Math.random()` beside the functions was certified.
 *   - An arrow written after helper functions was silently dead code, and the LAST HELPER became
 *     the entry — exactly the shape a reader of tosijs-schema's arrow examples would write.
 *   - `async` and generator functions verified (only `await` was refused), and always answered
 *     `false`, since a Promise is not `true`.
 *
 * The last block runs the doc's worked examples AS WRITTEN, so the page cannot drift from the
 * engine: every ```js fence in it is a program, and every `// →` line is checked.
 */
import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  verifyPredicate,
  compilePredicate,
  compilePredicateEntry,
  createPredicateEvaluator,
  emitVerifiedPredicate,
  suggest,
  trustPredicate,
  PredicateFuelExhausted,
} from './predicate'
import { compilePredicateSchema } from './predicate-schema'
import { canonicalizePredicate } from './predicate-canonical'

const why = (src: string) =>
  verifyPredicate(src).diagnostics.map((d) => d.message)
const evaluateAny = (opts = {}) =>
  createPredicateEvaluator({
    trustAllPredicates: true,
    onUnsafe: () => {},
    ...opts,
  })

describe('form 1: a cluster of function declarations, the LAST is the entry', () => {
  const SRC = `function isEven(n) { return n % 2 === 0 }
function allEven(xs) { return xs.every(isEven) }`

  it('names the entry', () => {
    const r = verifyPredicate(SRC)
    expect(r.safe).toBe(true)
    expect(r.entry).toBe('allEven')
  })

  it('evaluates through the entry', () => {
    const evaluate = evaluateAny()
    expect(evaluate(SRC, [2, 4])).toBe(true)
    expect(evaluate(SRC, [2, 3])).toBe(false)
  })
})

describe('form 2: a single arrow function IS the entry (#26)', () => {
  const CART = '(cart) => cart.length >= 3'

  it("tosijs-schema's documented example verifies and runs", () => {
    const r = verifyPredicate(CART)
    expect({ safe: r.safe, why: r.diagnostics.map((d) => d.message) }).toEqual({
      safe: true,
      why: [],
    })
    expect(r.entry).toBeString()
    expect(r.predicates).toContain(r.entry!)
    const evaluate = evaluateAny()
    expect(evaluate(CART, [1, 2, 3])).toBe(true)
    expect(evaluate(CART, [1])).toBe(false)
  })

  it('a block body, comments around it, and a trailing semicolon are fine', () => {
    const evaluate = evaluateAny()
    const src = `// at least one adult
(people) => {
  const adults = people.filter((p) => p.age >= 18)
  return adults.length > 0
}; /* end */`
    expect(why(src)).toEqual([])
    expect(evaluate(src, [{ age: 3 }, { age: 40 }])).toBe(true)
    expect(evaluate(src, [{ age: 3 }])).toBe(false)
  })

  it('the arrow is verified EXACTLY like a function body', () => {
    // Same body, both forms, same verdict and same reasons. The arrow is not a second dialect.
    const BODIES = [
      'return fetch(v)',
      'for (const x of v) { if (!x) return false } return true',
      'globalThis.seen = v; return true',
      'return new Date(v) > 0',
      'return Math.random() > v',
      'return /(a)\\1/.test(v)',
      'return v.match(v)',
      'return v.push(1) > 0',
      'return v > 0',
      'return [v].every((x) => x > 0)',
    ]
    for (const body of BODIES) {
      const asArrow = why(`(v) => { ${body} }`)
      const asFunction = why(`function f(v) { ${body} }`)
      expect({ body, asArrow }).toEqual({ body, asArrow: asFunction })
    }
  })

  it('async and generator arrows are refused like their function forms', () => {
    expect(verifyPredicate('async (v) => v > 0').safe).toBe(false)
    expect(why('async (v) => v > 0').join(' ')).toMatch(/async/)
  })

  it('fuel bounds an arrow: a runaway INPUT answers false, never hangs', () => {
    const src = '(xs) => xs.every((x) => x >= 0)'
    const big = Array.from({ length: 1000 }, (_, i) => i)
    expect(evaluateAny()(src, big)).toBe(true)
    expect(evaluateAny({ fuel: 50 })(src, big)).toBe(false)
    const fn = compilePredicateEntry(src, { fuel: 50 })
    expect(() => fn(big)).toThrow(PredicateFuelExhausted)
  })

  it('every predicate API accepts it', () => {
    const src = '(s) => typeof s === "string" && s.startsWith("#")'
    const { entry } = verifyPredicate(src)
    expect(entry).toBeString()

    expect(compilePredicateEntry(src)('#fff')).toBe(true)
    expect(compilePredicate(src, [entry!])[entry!]('fff')).toBe(false)

    const check = compilePredicateSchema({
      type: 'string',
      $predicate: trustPredicate(src),
    })
    expect(check('#abc').valid).toBe(true)
    expect(check('abc').valid).toBe(false)

    const emitted = emitVerifiedPredicate(src, entry!)
    expect(emitted.safe).toBe(true)
    const guard = new Function(`return ${emitted.code}`)()
    expect(guard('#1')).toBe(true)
    expect(guard('1')).toBe(false)

    const choices = suggest(`(v) => v === 'left' || v === 'right'`)
    expect(choices.map((c) => c.value).sort()).toEqual(['left', 'right'])
  })

  it('canonicalizes: parameter names are not identity, the body is', () => {
    const a = canonicalizePredicate('(cart) => cart.length >= 3')
    const b = canonicalizePredicate('(items) => items.length >= 3')
    const c = canonicalizePredicate('(items) => items.length >= 4')
    expect(a.key).toBe(b.key)
    expect(a.key).not.toBe(c.key)
    expect(a.entry).toBe(verifyPredicate('(x) => x.length >= 3').entry!)
  })

  it('the entry name it is bound to never collides with a name in the source', () => {
    const { entry } = verifyPredicate('(v) => v > 0')
    // A source that USES that name gets a different one, so its own reference stays its own.
    const shadow = `(${entry}) => ${entry} > 0`
    const r = verifyPredicate(shadow)
    expect(r.safe).toBe(true)
    expect(r.entry).not.toBe(entry)
    expect(evaluateAny()(shadow, 5)).toBe(true)
    // ...and a call to that name is an unknown reference, not a call to itself.
    expect(why(`(v) => ${entry}(v)`).join(' ')).toMatch(/unknown reference/)
  })

  it('emitVerifiedPredicate: a source ending in a line comment still emits a guard that parses', () => {
    // The IIFE appended `return …` straight after the source, so a trailing `// comment` swallowed
    // it: "Unexpected end of script", for clusters and arrows alike.
    for (const [src, entryName] of [
      ['function f(v) { return v > 0 } // positive', 'f'],
      ['(v) => v > 0 // positive', verifyPredicate('(v) => v > 0 // c').entry!],
    ]) {
      const { safe, code } = emitVerifiedPredicate(src, entryName)
      expect(safe).toBe(true)
      const guard = new Function(`return ${code}`)()
      expect([src, guard(1), guard(-1)]).toEqual([src, true, false])
    }
  })
})

describe('the top level: function declarations and constant data, nothing that RUNS', () => {
  const PURE: Array<[string, string]> = [
    [
      'a var table (the shape src/css ships)',
      `var TABLE = ['a', 'b']\nfunction f(v) { return TABLE.includes(v) }`,
    ],
    [
      'a const object',
      `const LIMITS = { max: 10 }\nfunction f(v) { return v <= LIMITS.max }`,
    ],
    [
      'a pure call in an initializer',
      `const DOUBLED = [1, 2].map((n) => n * 2)\nfunction f(v) { return DOUBLED.includes(v) }`,
    ],
    [
      'a regex constant',
      `const HEX = /^#[0-9a-f]{6}$/\nfunction f(v) { return HEX.test(v) }`,
    ],
    ['stray semicolons', `;function f(v) { return v > 0 };`],
  ]
  for (const [label, src] of PURE) {
    it(`accepts: ${label}`, () => {
      expect({ [label]: why(src) }).toEqual({ [label]: [] })
    })
  }

  const REFUSED: Array<[string, string, RegExp]> = [
    [
      'an expression statement (it runs when the cluster compiles)',
      `function p(v) { return v > 0 }\np(1)`,
      /top-level .* would run when the predicate is compiled/,
    ],
    [
      'a write to a global',
      `globalThis.hit = 1\nfunction p(v) { return true }`,
      /top-level .* would run when the predicate is compiled/,
    ],
    [
      'an if statement',
      `if (1) {}\nfunction p(v) { return true }`,
      /top-level .* would run when the predicate is compiled/,
    ],
    [
      'a class',
      `class A {}\nfunction p(v) { return true }`,
      /top-level .* would run when the predicate is compiled/,
    ],
    [
      'an effectful initializer',
      `const x = fetch('a')\nfunction p(v) { return true }`,
      /fetch.*effectful/,
    ],
    [
      'a nondeterministic initializer',
      `const t = Math.random()\nfunction p(v) { return v < t }`,
      /nondeterministic/,
    ],
    [
      'construction in an initializer',
      `const r = new Set([1])\nfunction p(v) { return true }`,
      /new/,
    ],
    [
      'a write hidden in an initializer',
      `var a = (Math.k = 1)\nfunction p(v) { return true }`,
      /side effect/,
    ],
  ]
  for (const [label, src, reason] of REFUSED) {
    it(`refuses: ${label}`, () => {
      const r = verifyPredicate(src)
      expect({ [label]: r.safe }).toEqual({ [label]: false })
      expect(r.diagnostics.map((d) => d.message).join(' | ')).toMatch(reason)
    })
  }

  it('an arrow AFTER helpers is refused, not silently ignored (the helper became the entry)', () => {
    const src = `function isEven(n) { return n % 2 === 0 }\n(xs) => xs.every(isEven)`
    const r = verifyPredicate(src)
    expect(r.safe).toBe(false)
    // The message names the form that WOULD work.
    expect(r.diagnostics.map((d) => d.message).join(' ')).toMatch(
      /function name\(value\)/
    )
    expect(evaluateAny()(src, [3])).toBe(false)
  })

  it('a top-level diagnostic says where it is', () => {
    const [d] = verifyPredicate(
      `function p(v) { return v > 0 }\np(1)`
    ).diagnostics
    expect(d.predicate).toBe('<top level>')
    expect(d.line).toBe(2)
  })
})

describe('synchronous and boolean: async and generators are refused', () => {
  const REFUSED: Array<[string, string]> = [
    ['an async function with no await', 'async function p(v) { return true }'],
    ['a generator', 'function* p(v) { yield true }'],
    [
      'a nested async callback',
      'function p(v) { return [v].some(async (x) => x) }',
    ],
  ]
  for (const [label, src] of REFUSED) {
    it(`refuses: ${label}`, () => {
      expect({ [label]: verifyPredicate(src).safe }).toEqual({ [label]: false })
    })
  }
})

describe('call shapes and context the verifier used to miss (0.14.1 review M4)', () => {
  // Each of these VERIFIED before the fix, and compiled. The first ran host code with `process`
  // reachable; `import()` ran a module's top level through a trusted evaluator; the tagged forms
  // of effectful calls passed where their parenthesised forms were refused.
  const REFUSED: Array<[string, string, RegExp]> = [
    [
      // `Function` built from a template, then CALLED by a second tag: no `(` anywhere
      'a tagged template on the constructor chain',
      '(v) => [].constructor.constructor`return process```.pid !== v',
      /'constructor' cannot be read/,
    ],
    [
      'Math.random as a tag (nondeterministic: breaks canonical identity)',
      '(v) => Math.random`` > v',
      /'Math\.random' is nondeterministic/,
    ],
    [
      'console.log as a tag',
      '(v) => !console.log`x`',
      /'console\.log' is effectful/,
    ],
    ['fetch as a tag', '(v) => !!fetch`/x`', /'fetch' is effectful/],
    [
      'a pattern method as a tag (the host engine compiles its strings array)',
      '(v) => v.match`(a+)+$` != null',
      /needs a regex literal/,
    ],
    ['import()', '(v) => !!import(v)', /`import\(\)` not allowed/],
    [
      'an arrow reading `arguments` (the factory meter and regex engine)',
      '(v) => arguments.length > 1',
      /`arguments` not allowed/,
    ],
    [
      'an arrow reading `this`',
      '(v) => this === undefined',
      /`this` not allowed/,
    ],
    [
      'new.target',
      'function f(v) { return new.target === undefined }',
      /`new\.target`/,
    ],
    [
      'super in an object method',
      '(v) => ({ m() { return super.x } }).x === v',
      /`super` not allowed/,
    ],
  ]
  for (const [label, src, reason] of REFUSED) {
    it(`refuses: ${label}`, () => {
      const r = verifyPredicate(src)
      expect({ [label]: r.safe }).toEqual({ [label]: false })
      expect(r.diagnostics.map((d) => d.message).join(' | ')).toMatch(reason)
      // and nothing downstream accepts it either
      expect(() => compilePredicateEntry(src)).toThrow(/Not predicate-safe/)
      expect(emitVerifiedPredicate(src, r.entry ?? 'f').safe).toBe(false)
      expect(() => canonicalizePredicate(src)).toThrow()
    })
  }

  it('the review repro: the tagged constructor chain no longer reaches host code', () => {
    let ran = false
    ;(globalThis as any).__m4probe = () => (ran = true)
    try {
      const src = '(v) => [].constructor.constructor`__m4probe()``` || true'
      expect(evaluateAny()(src, 1)).toBe(false)
      expect(ran).toBe(false)
    } finally {
      delete (globalThis as any).__m4probe
    }
  })

  it("an emitted guard cannot reach the enclosing module's `require` through `arguments`", () => {
    // The review's demonstration: inlined into `(exports, require) => …`, the guard's arrow saw
    // the wrapper's `arguments`, and called `require('fs')`.
    const src = '(v) => [v].map(arguments[1]).length > 0'
    expect(emitVerifiedPredicate(src, '$predicate').safe).toBe(false)
  })

  const REFUSED_SIBLINGS: Array<[string, string, RegExp]> = [
    [
      'a forbidden key by literal computed access',
      "(v) => v['constructor'] === Object",
      /'constructor' cannot be read/,
    ],
    [
      'a forbidden key by template computed access',
      '(v) => v[`__proto__`] === null',
      /'__proto__' cannot be read/,
    ],
    [
      'a forbidden key read by destructuring',
      'function f(v) { const { constructor: C } = []; return !!C }',
      /'constructor' cannot be read/,
    ],
    [
      'prototype',
      '(v) => Object.getPrototypeOf(v) === Object.prototype',
      /'prototype' cannot be read/,
    ],
    [
      'eval passed as a callback (calls eval on the input)',
      '(v) => [v].map(eval).length > 0',
      /'eval' is effectful/,
    ],
    [
      'Function passed as a callback (builds functions from the input)',
      '(v) => [v].map(Function).length > 0',
      /'Function' is effectful/,
    ],
    [
      'reading a host global without calling it',
      '(v) => globalThis.flag === v',
      /'globalThis' is effectful/,
    ],
    [
      'a destructuring write to a module binding',
      'let count = 0\nfunction f(v) { [count] = [v]; return true }',
      /'count' is not declared inside this predicate/,
    ],
    [
      'a write through a call result (a host prototype)',
      'function f(v) { Object.getPrototypeOf([]).x = v; return true }',
      /did not declare is a side effect/,
    ],
    [
      'delete through a call result',
      'function f(v) { return delete Object.getPrototypeOf([]).x }',
      /deleting/,
    ],
    [
      'Object.assign onto a module constant',
      'const DEFAULTS = { a: 1 }\nfunction f(v) { return Object.assign(DEFAULTS, v).a > 0 }',
      /'Object\.assign' mutates its argument/,
    ],
    [
      'Object.defineProperty',
      "function f(v) { return !!Object.defineProperty(Object.getPrototypeOf({}), 'p', { value: v }) }",
      /'Object\.defineProperty' mutates its argument/,
    ],
    ['with', 'function f(v) { with (v) { return x } }', /`with` not allowed/],
    ['debugger', 'function f(v) { debugger; return true }', /`debugger`/],
    [
      'a class expression (a static block runs unanalyzed code)',
      '(v) => (class { static { } }, true)',
      /classes are not allowed/,
    ],
  ]
  for (const [label, src, reason] of REFUSED_SIBLINGS) {
    it(`refuses: ${label}`, () => {
      const r = verifyPredicate(src)
      expect({ [label]: r.safe }).toEqual({ [label]: false })
      expect(r.diagnostics.map((d) => d.message).join(' | ')).toMatch(reason)
    })
  }

  // The new checks are scoped, not name lists: these stay verified.
  const STILL_PURE: Array<[string, string]> = [
    ['String.raw as a tag', '(v) => String.raw`a${v}`.length > 1'],
    [
      'a parameter named like an effectful global',
      '(document) => document.title.length > 0',
    ],
    ['instanceof a host constructor', '(v) => v instanceof Date'],
    ['Object.assign onto a literal', '(v) => Object.assign({}, v).a > 0'],
    [
      'an object-literal KEY named constructor (a key is not a read)',
      '(v) => Object.keys({ constructor: v }).length === 1',
    ],
    [
      'a destructuring write to locals',
      'function f(v) { let a, b; [a, b] = [v, 1]; return a === b }',
    ],
    ['a getter on a fresh object', '(v) => ({ get x() { return v } }).x === v'],
  ]
  for (const [label, src] of STILL_PURE) {
    it(`still verifies: ${label}`, () => {
      expect({ [label]: why(src) }).toEqual({ [label]: [] })
    })
  }
})

describe('free names, aliases and thisArg (#4621, the gap GHSA-q4jm-6mqc-w3g2 names)', () => {
  // Each of these VERIFIED in 0.14.1. The first is the advisory's example: a name the source
  // never declares reached a host function, which a pure method then called on data. A free
  // name was checked only against the effectful list, so any global nobody had listed passed.
  const REFUSED: Array<[string, string, RegExp]> = [
    [
      'a host function reached through an undeclared name, passed as a callback',
      "(v) => [['x']].map(Bun.spawnSync).length > 0",
      /'Bun' is not declared in this predicate/,
    ],
    [
      'Reflect',
      '(v) => Reflect.ownKeys(v).length > 0',
      /'Reflect' is not declared/,
    ],
    ['Deno, read as a value', '(v) => !!Deno', /'Deno' is not declared/],
    [
      'RegExp as a callback (the host regex engine on a guest string)',
      "(v) => ['(a+)+$', ''].reduce(RegExp) != null",
      /'RegExp' is not declared/,
    ],
    [
      'Math.random passed as a value',
      '(v) => [0].map(Math.random)[0] < v',
      /'Math\.random' is nondeterministic/,
    ],
    [
      'a mutating static passed as a value',
      'const T = { a: 1 }\nfunction f(v) { return [T].map(Object.freeze).length > 0 }',
      /'Object\.freeze' mutates its argument/,
    ],
    [
      'a mutating static destructured out of its namespace',
      'const T = { a: 1 }\nfunction f(v) { const { assign } = Object; return [[T, v]].map((p) => assign(...p)).length > 0 }',
      /'Object\.assign' mutates its argument/,
    ],
    [
      'a namespace member chosen at run time',
      '(v) => [v].map(Object[v]).length > 0',
      /a member of 'Object' chosen at run time/,
    ],
    [
      'changing a property of the argument',
      'function f(v) { v.seen = true; return true }',
      /'v' does not hold an object this predicate created/,
    ],
    [
      'a host prototype aliased into a local, then written through it',
      'function f(v) { const p = Object.getPrototypeOf({}); p.polluted = v; return true }',
      /'p' does not hold an object this predicate created/,
    ],
    [
      'a fresh local that was rebound before the write',
      'function f(v) { let o = {}; o = Object.getPrototypeOf({}); o.x = v; return true }',
      /'o' does not hold an object this predicate created/,
    ],
    [
      'a write two levels into a fresh literal (it lands on what the literal holds)',
      'const T = { a: {} }\nfunction f(v) { const o = { t: T.a }; o.t.x = v; return true }',
      /through a property of 'o'/,
    ],
    [
      'deleting a property of the argument',
      'function f(v) { return delete v.x }',
      /'v' does not hold an object this predicate created/,
    ],
    [
      'an array method given a thisArg',
      '(v) => [1].map(Array.of, Object).length > 0',
      /thisArg/,
    ],
    [
      'Array.from given a thisArg',
      '(v) => Array.from([1], (x) => x, v).length > 0',
      /thisArg/,
    ],
  ]
  for (const [label, src, reason] of REFUSED) {
    it(`refuses: ${label}`, () => {
      const r = verifyPredicate(src)
      expect({ [label]: r.safe }).toEqual({ [label]: false })
      expect(r.diagnostics.map((d) => d.message).join(' | ')).toMatch(reason)
      expect(() => compilePredicateEntry(src)).toThrow(/Not predicate-safe/)
      expect(emitVerifiedPredicate(src, r.entry ?? 'f').safe).toBe(false)
    })
  }

  it('the advisory repro no longer reaches a host function', () => {
    let ran = false
    ;(globalThis as any).__gapProbe = { run: () => (ran = true) }
    try {
      const src = '(v) => [[1]].map(__gapProbe.run).length > 0'
      expect(evaluateAny()(src, 1)).toBe(false)
      expect(ran).toBe(false)
    } finally {
      delete (globalThis as any).__gapProbe
    }
  })

  const STILL_PURE: Array<[string, string]> = [
    ['a pure global as a callback', '(v) => [v].map(String)[0].length > 0'],
    ['a pure static as a callback', '(v) => [v, 1].every(Number.isInteger)'],
    [
      'undefined, NaN and Infinity',
      '(v) => v !== undefined && v !== Infinity && !Number.isNaN(v) && v !== NaN',
    ],
    ['instanceof a standard constructor', '(v) => v instanceof Map'],
    [
      "the source's own constant",
      "const NAMES = ['a', 'b']\nfunction f(v) { return NAMES.includes(v) }",
    ],
    [
      'writing into an object literal the predicate made',
      'function f(v) { const o = {}; o.n = v; return o.n === v }',
    ],
    [
      'writing into an array literal by index',
      'function f(v) { const a = [0, 0]; a[0] = v; return a[0] === v }',
    ],
    ['a TJS runtime helper', '(v) => __tjs_rt.Eq(v, 1)'],
    [
      'reduce with an initial value',
      '(v) => [1, 2].reduce((a, b) => a + b, v) > 0',
    ],
  ]
  for (const [label, src] of STILL_PURE) {
    it(`still verifies: ${label}`, () => {
      expect({ [label]: why(src) }).toEqual({ [label]: [] })
    })
  }

  it('every constructor `instanceof` admits also COMPILES and answers (review 0.14.2)', () => {
    // Verifying is half the promise. `Date` and `Function` are shadowed in compiled code, so
    // `v instanceof Date` verified and then threw on every call (the evaluator turned that
    // into a silent `false` for every Date). They are bound to brand-only stand-ins now.
    const cases: Array<[string, unknown, unknown]> = [
      ['Date', new Date(0), {}],
      ['Function', () => 1, {}],
      ['Map', new Map(), {}],
      ['RegExp', /a/, 'a'],
      ['Error', new TypeError('x'), {}],
      ['Array', [], {}],
      ['Object', {}, 1],
    ]
    for (const [ctor, yes, no] of cases) {
      const src = `function isIt(v) { return v instanceof ${ctor} }`
      const { isIt } = compilePredicate(src, ['isIt'])
      expect({ [ctor]: [isIt!(yes), isIt!(no)] }).toEqual({
        [ctor]: [true, false],
      })
    }
  })

  it('a constant the host vouches for (`constants`) may be read, never called or written', () => {
    const constants = new Set(['NAMES'])
    expect(
      verifyPredicate('(v) => NAMES.includes(v)', { constants }).diagnostics
    ).toEqual([])
    expect(verifyPredicate('(v) => NAMES.includes(v)').safe).toBe(false)
    expect(verifyPredicate('(v) => NAMES(v)', { constants }).safe).toBe(false)
    expect(
      verifyPredicate('function f(v) { NAMES.x = v; return true }', {
        constants,
      }).safe
    ).toBe(false)
  })

  it('`constants` is names, for a compiler that binds them; compilePredicate refuses it (review 0.14.2)', () => {
    // Passing values threw `constants.has is not a function`; passing the Set to
    // compilePredicate verified, and the compiled predicate then read a host GLOBAL of that
    // name (or turned the ReferenceError into a silent false).
    expect(() =>
      verifyPredicate('(v) => v < LIMIT', { constants: { LIMIT: 5 } as any })
    ).toThrow(/a Set of names .* const LIMIT = 5/)
    ;(globalThis as any).LIMIT = 1
    try {
      expect(() =>
        compilePredicate('function f(v) { return v < LIMIT }', ['f'], {
          constants: new Set(['LIMIT']),
        })
      ).toThrow(/cannot be bound here/)
      class Quiet extends Set<string> {
        get size() {
          return 0
        }
      }
      expect(() =>
        compilePredicate('function f(v) { return v < LIMIT }', ['f'], {
          constants: new Quiet(['LIMIT']),
        })
      ).toThrow(/cannot be bound here/)
    } finally {
      delete (globalThis as any).LIMIT
    }
    // Declared in the source, it needs no vouching.
    const { f } = compilePredicate(
      'const LIMIT = 5\nfunction f(v) { return v < LIMIT }',
      ['f']
    )
    expect([f!(4), f!(6)]).toEqual([true, false])
  })

  it('DOCUMENTED, NOT REFUSED: a key built at run time still reaches `constructor` (the trust gate is the control)', () => {
    // The spec says a predicate reaches no NAME it was not given; property reads by a run-time
    // key are not checked. When this starts failing, the route is closed: update
    // docs/predicate-source-format.md ("The checks work on names and syntax") and the advisory.
    const src =
      "function f(v) { const k = ['constr', 'uctor'].join(''); return ({})[k][k] === v }"
    expect(verifyPredicate(src).safe).toBe(true)
    expect(compilePredicate(src, ['f']).f!(Function)).toBe(true)
  })
})

describe('a source with no function at all', () => {
  it('is refused with a message naming both forms and the spec', () => {
    let message = ''
    try {
      compilePredicateEntry('const LIMIT = 3')
    } catch (e: any) {
      message = e.message
    }
    expect(message).toMatch(/function name\(value\)/)
    expect(message).toMatch(/\(value\) =>/)
    expect(message).toMatch(/predicate-source-format/)
  })

  it('fails closed in the evaluator', () => {
    const reasons: string[] = []
    const evaluate = createPredicateEvaluator({
      trustAllPredicates: true,
      onUnsafe: (_s, e) => reasons.push(e.message),
    })
    expect(evaluate('const LIMIT = 3', 1)).toBe(false)
    expect(reasons[0]).toMatch(/predicate-source-format/)
  })
})

// ---------------------------------------------------------------------------------------------
// The spec's worked examples, run as written.

const DOC = join(
  import.meta.dir,
  '..',
  '..',
  'docs',
  'predicate-source-format.md'
)

/** Every ```js fence in the doc: each is a whole program. */
function programs(): Array<{ line: number; code: string }> {
  const text = readFileSync(DOC, 'utf8')
  return [...text.matchAll(/^```js\n([\s\S]*?)^```$/gm)].map((m) => ({
    line: text.slice(0, m.index).split('\n').length,
    code: m[1],
  }))
}

const MODULES: Record<string, () => Promise<unknown>> = {
  'tjs-lang/lang': () => import('./transpiler'),
  'tjs-lang/schema': () => import('../schema'),
}

/**
 * Run one program: `import { a, b } from 'tjs-lang/…'` becomes a destructure of the real module,
 * and every `EXPR // → VALUE` line becomes a check that EXPR deep-equals VALUE.
 */
async function run(code: string) {
  const mods: Record<string, unknown> = {}
  const checks: Array<{ line: string; got: unknown; want: unknown }> = []
  const lines = code.split('\n').map((line) => {
    const imp = line.match(/^import \{([^}]+)\} from '([^']+)'$/)
    if (imp) {
      if (!MODULES[imp[2]]) throw new Error(`unknown module ${imp[2]}`)
      return `const {${imp[1]}} = __mods[${JSON.stringify(imp[2])}]`
    }
    if (line.startsWith('import ')) throw new Error(`unhandled: ${line}`)
    const arrow = line.match(/^(.*\S)\s*\/\/ → (.+)$/)
    if (arrow)
      return `__check(${JSON.stringify(line)}, (${arrow[1]}), (${arrow[2]}))`
    return line
  })
  for (const [name, load] of Object.entries(MODULES)) mods[name] = await load()
  new Function('__mods', '__check', lines.join('\n'))(
    mods,
    (line: string, got: unknown, want: unknown) =>
      checks.push({ line, got, want })
  )
  return checks
}

describe('docs/predicate-source-format.md: the worked examples run as written', () => {
  const found = programs()

  it('finds the examples (apparatus)', () => {
    // A regex that matched nothing would make every check below vacuously green.
    expect(found.length).toBeGreaterThanOrEqual(5)
  })

  for (const { line, code } of found) {
    it(`docs/predicate-source-format.md:${line}`, async () => {
      const checks = await run(code)
      // An example with no `// →` line asserts nothing, so it could rot silently.
      expect(checks.length).toBeGreaterThan(0)
      for (const c of checks)
        expect({ line: c.line, got: c.got }).toEqual({
          line: c.line,
          got: c.want,
        })
    })
  }
})
