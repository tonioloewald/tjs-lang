import { describe, it, expect } from 'bun:test'
import { tjs, transpile } from './index'
import { fromTS } from './emitters/from-ts'

/**
 * Guards the language subset invariants engraved in PRINCIPLES.md:
 *
 *   AJS  ⊆  TJS            — every legal AJS source is legal TJS source
 *   JS   ⊆  TJS (no modes) — every legal JS program is legal TJS
 *
 * TJS may do MORE with the same source (enforce contracts, run signature
 * tests) but must never REJECT source the subset accepts. The classic way this
 * breaks: a build-time signature test that can't *run* (it calls an AJS atom
 * that doesn't exist at build time, etc.) gets escalated into a transpile
 * error. Such tests must be *inconclusive*, never failing.
 */
describe('Language subset invariants (PRINCIPLES.md)', () => {
  // Representative AJS-shaped sources. Each must be valid AJS (transpile to a
  // VM AST) AND valid TJS (tjs() must not throw). Several carry return types
  // and call atoms — the exact shape that used to be illegal TJS.
  const ajsSnippets: Array<[string, string]> = [
    [
      'agent returning an object (no types)',
      `function main(n: 0) {\n  return { doubled: n * 2 }\n}`,
    ],
    [
      'atom call + return type',
      `function main(url: ''): { x: '' } {\n  const x = httpFetch({ url })\n  return { x }\n}`,
    ],
    [
      'helper with a typed signature',
      `function double(x: 0): 0 {\n  return x * 2\n}\nfunction main(n: 0) {\n  const d = double(n)\n  return { d }\n}`,
    ],
    [
      'helper that calls an atom + return type',
      `function fetchIt(u: ''): '' {\n  const r = httpFetch({ url: u })\n  return r\n}\nfunction main(url: '') {\n  const x = fetchIt(url)\n  return { x }\n}`,
    ],
    [
      // `Date(x)` is AJS's date factory. TJS flags it (JavaScript's Date called as a function
      // ignores its argument, #4584) but must not REFUSE it.
      'the AJS Date factory',
      `function main(iso: '') {\n  const when = Date(iso)\n  return { when }\n}`,
    ],
    [
      'consistent signature example still validates',
      `function add(a: 2, b: 3): 5 {\n  return a + b\n}\nfunction main(x: 0, y: 0) {\n  const s = add(x, y)\n  return { s }\n}`,
    ],
  ]

  describe('TJS ⊇ AJS', () => {
    for (const [label, src] of ajsSnippets) {
      it(`valid as both AJS and TJS: ${label}`, () => {
        // Valid AJS (produces a VM AST)…
        expect(() => transpile(src)).not.toThrow()
        // …and therefore must be valid TJS (never rejected).
        expect(() => tjs(src)).not.toThrow()
      })
    }
  })

  // The contrapositive, for shapes TJS REFUSES: AJS must refuse them too, or AJS-legal source
  // is TJS-illegal. `||` in a type became a TJS error in 0.14.0-rc.6 (#3148) while the AJS
  // emitter still accepted it in a parameter annotation, and silently rejected null
  // (0.14.0-rc.6 review, major).
  describe('what TJS refuses, AJS refuses', () => {
    const refused: Array<[string, string]> = [
      [
        '`||` in a parameter annotation',
        `function main(x: '' || null) {\n  return { x }\n}`,
      ],
      [
        '`||` in a destructured annotation',
        `function main({ x: '' || null }) {\n  return { x }\n}`,
      ],
    ]
    for (const [label, src] of refused) {
      it(label, () => {
        expect(() => tjs(src)).toThrow()
        expect(() => transpile(src)).toThrow(/`\|\|` is not a union in a type/)
      })
    }
  })

  it('un-runnable signature tests are inconclusive, not failures', () => {
    const r = tjs(
      `function main(url: ''): { x: '' } {\n  const x = httpFetch({ url })\n  return { x }\n}`
    )
    const sig = r.testResults?.find((t: any) => t.isSignatureTest)
    expect(sig).toBeDefined()
    expect(sig?.passed).toBe(false)
    expect(sig?.inconclusive).toBe(true)
  })

  it('still REJECTS a genuinely inconsistent signature example (validation intact)', () => {
    // 2 + 3 = 5, not 99 — the test runs cleanly and mismatches → hard failure.
    expect(() =>
      tjs(`function add(a: 2, b: 3): 99 {\n  return a + b\n}`)
    ).toThrow(/inconsistent/)
  })

  describe('TJS (no modes) ⊇ JS', () => {
    // Plain JavaScript under options-off TJS (TjsCompat disables all modes).
    const jsSnippets: Array<[string, string]> = [
      ['arithmetic fn', `function f(x) { return x + 1 }`],
      // Two ordinary local helpers that happen to share a name. The polymorphic merge
      // grouped by NAME across the whole file, with no notion of scope, so this was rejected
      // as "variants 1 and 2 have ambiguous signatures" — legal JavaScript that TJS refused.
      //
      // Five of the thirteen known compat-corpus failures were this, all filed under the
      // wrong cause because the error described the merge's internal state rather than the
      // merge being wrong to have formed a group at all.
      //
      // This corpus did not catch it because it was three snippets. That is the real lesson:
      // "JS ⊆ TJS" cannot be spot-checked, and a guard this cheap should be fed every
      // ordinary shape somebody thinks of. The rows below are the adjacent ones.
      [
        'same-named locals in sibling scopes',
        `function a() { function f(x) { return x } return f(1) }\nfunction b() { function f(x) { return x } return f(2) }`,
      ],
      [
        'a local shadowing a top-level function',
        `function f(x) { return x }\nfunction g() { function f(y) { return y * 2 } return f(2) }`,
      ],
      [
        'a name reused as function, let and const in different scopes',
        `function a() { function n() { return 1 } return n() }\nfunction b() { let n = 2; return n }\nfunction c() { const n = 3; return n }`,
      ],
      [
        'same-named helpers nested two levels deep',
        `function a() { function m() { function h() { return 1 } return h() } return m() }\nfunction b() { function m() { function h() { return 2 } return h() } return m() }`,
      ],
      [
        'control flow + array methods',
        `function f(xs) {\n  let total = 0\n  for (const x of xs) { total += x }\n  return xs.map(v => v * 2).filter(v => v > total)\n}`,
      ],
      [
        'object + destructuring',
        `function f(o) {\n  const { a, b } = o\n  return { ...o, sum: a + b }\n}`,
      ],
    ]
    for (const [label, src] of jsSnippets) {
      it(`accepts plain JS: ${label}`, () => {
        expect(() => tjs(`TjsCompat\n${src}`)).not.toThrow()
      })
    }
  })

  /**
   * The language's own keywords must not steal identifiers from JavaScript.
   *
   * `unsafe` and the `Legacy*` bridges are ordinary-looking words, and JS programs are
   * entitled to use them as names — `opts.unsafe` is a plausible option flag. Every one of
   * these shipped BROKEN in 0.13.0-beta.1: the `unsafe` marker scanner matched after a `.`
   * and could not tell an identifier followed by a word-shaped infix operator from the
   * marker, so all three threw `SyntaxError` and did so in `dialect: 'js'` too, where
   * there is no escape hatch to reach for.
   *
   * Both spellings are checked deliberately: `dialect: 'js'` is the programmatic promise,
   * and a `.tjs` file must ALSO accept these, because they are legal JavaScript and TJS is
   * a superset — the marker is a new meaning for a NEW syntactic position, not a reserved
   * word.
   */
  describe('TJS ⊇ JS — language keywords do not steal identifiers', () => {
    const identifierSnippets: Array<[string, string]> = [
      [
        'unsafe as a member, then infix',
        `const o = {}\nconst r = o.unsafe instanceof Function`,
      ],
      [
        'unsafe as an optional member',
        `const o = {}\nconst r = o?.unsafe instanceof Function`,
      ],
      [
        'unsafe as a variable, then instanceof',
        `let unsafe = Date\nconst r = unsafe instanceof Function`,
      ],
      [
        'unsafe as a variable, then in',
        `let unsafe = 'a'\nconst r = unsafe in { a: 1 }`,
      ],
      [
        'unsafe as a for-of binding',
        `let unsafe\nfor (unsafe of [1, 2]) { console.log(unsafe) }`,
      ],
      ['unsafe as an option flag', `function f(o) { return o.unsafe ? 1 : 2 }`],
      [
        'unsafe as a declared function',
        `function unsafe(x) { return x }\nconst r = unsafe(1)`,
      ],
      // `test { }` and `mock { }` blocks (#4719): the block scanner had no word boundary, so a
      // class whose name ENDS in `test` or `mock` lost its body. Behaviour, not just
      // acceptance, is pinned in `test-blocks.test.ts`.
      [
        'a class whose name ends in test',
        `class Latest { static at() { return 1 } }\nconst r = Latest.at()`,
      ],
      [
        'a class whose name ends in mock',
        `class Unmock { static at() { return 2 } }\nconst r = Unmock.at()`,
      ],
      ['a class named test', `class test { at() { return 3 } }`],
      ['a class named mock', `class mock { at() { return 4 } }`],
      [
        'extending a class named mock',
        `class mock {}\nclass A extends mock { at() { return 5 } }`,
      ],
      [
        'extending a member named test',
        `const lib = { test: class {} }\nclass A extends lib.test { at() { return 6 } }`,
      ],
      [
        'methods named test and mock',
        `const o = { test() { return 7 }, mock() { return 8 } }`,
      ],
    ]
    for (const [label, src] of identifierSnippets) {
      for (const dialect of ['js', 'tjs'] as const) {
        it(`accepts legal JS (dialect: '${dialect}'): ${label}`, () => {
          expect(() => tjs(src, { dialect, runTests: false })).not.toThrow()
        })
      }
    }
  })
})

describe('`wasm` is TJS syntax: plain JS that uses the word keeps its meaning (pre-tag review m7)', () => {
  // `return wasm` then `{ … }` on the next line is legal JavaScript (ASI: return the variable,
  // then a block). The wasm scanners ran in every dialect, so dialect js first REWROTE it into
  // a wasm dispatch and, once a wasm block that cannot compile became an error, refused it.
  it('dialect js: `return wasm` followed by a block on the next line is just JavaScript', () => {
    const js = `function f() {
  const wasm = 7
  return wasm
  { 1 + 2 }
}`
    const r = tjs(js, { dialect: 'js', runTests: false })
    expect(new Function(`${r.code}\nreturn f`)()()).toBe(7)
  })

  it('dialect js: `wasm` on its own line before a function declaration', () => {
    const js = `const wasm = 1
wasm
function g() { return 2 }`
    const r = tjs(js, { dialect: 'js', runTests: false })
    expect(new Function(`${r.code}\nreturn g`)()()).toBe(2)
  })
})

/**
 * Nested destructuring in a parameter binds what JavaScript binds (#4741).
 *
 * The rows above check that legal JS COMPILES, which this bug passed: the colon shorthand
 * rewrote `{ b: [c] }` to the default `{ b = [c] }`, the output parsed, and the function threw
 * `c is not defined` when called. So these rows call the function and compare the value.
 *
 * Three ways in: `dialect: 'js'` (a `.js` file), a `.tjs` source that says `TjsCompat`, and
 * TypeScript through `fromTS`, whose output carries the conversion annotation.
 */
describe('TJS ⊇ JS: nested destructuring in a parameter (#4741)', () => {
  const call = (code: string, args: string) =>
    new Function('f', `return f(${args})`)(new Function(`${code}\nreturn f`)())
  const ROWS: Array<[string, string, string, unknown]> = [
    [
      'an array inside an object',
      'function f({ b: [c] }) { return c }',
      '{ b: [7] }',
      7,
    ],
    [
      'an object inside an object',
      'function f({ b: { c } }) { return c }',
      '{ b: { c: 7 } }',
      7,
    ],
    [
      'a rename inside a nested object',
      'function f({ b: { c: d } }) { return d }',
      '{ b: { c: 7 } }',
      7,
    ],
    [
      'two levels deep',
      'function f({ a: { b: { c } } }) { return c }',
      '{ a: { b: { c: 7 } } }',
      7,
    ],
    [
      'a nested pattern with a default',
      'function f({ b: [c] = [7] }) { return c }',
      '{}',
      7,
    ],
    [
      'defaults inside the nested pattern',
      "function f({ b: { c = 'x', d = [1] } }) { return c + d[0] }",
      '{ b: {} }',
      'x1',
    ],
    [
      'a rest element',
      'function f({ b: [c, ...r] }) { return r.length }',
      '{ b: [1, 2, 3] }',
      2,
    ],
    ['an arrow', 'const f = ({ b: [c] }) => c', '{ b: [7] }', 7],
    [
      'the second parameter',
      'function f(x, { b: { c } }) { return x + c }',
      '1, { b: { c: 6 } }',
      7,
    ],
    [
      'a class method',
      'class K { m({ b: [c] }) { return c } }\nconst f = (o) => new K().m(o)',
      '{ b: [7] }',
      7,
    ],
    [
      'an empty nested pattern binds nothing',
      'function f({ b: {} }) { return typeof b }',
      '{ b: {} }',
      'undefined',
    ],
  ]
  for (const [label, src, args, expected] of ROWS) {
    it(`dialect js: ${label}`, () => {
      expect(call(tjs(src, { dialect: 'js' }).code, args)).toEqual(expected)
    })
    it(`TjsCompat: ${label}`, () => {
      expect(call(tjs(`TjsCompat\n${src}`).code, args)).toEqual(expected)
    })
  }

  it('an empty nested pattern still requires the member, as in JavaScript', () => {
    const { code } = tjs('function f({ b: {} }) { return 1 }', {
      dialect: 'js',
    })
    expect(() => call(code, '{}')).toThrow(TypeError)
  })

  it('TypeScript through fromTS', () => {
    for (const [ts, args] of [
      [
        'function f({ b: [c] }: { b: number[] }): number { return c }',
        '{ b: [7] }',
      ],
      [
        'function f({ b: { c } }: { b: { c: number } }): number { return c }',
        '{ b: { c: 7 } }',
      ],
      ['const f = ({ b: [c] = [7] }: { b?: number[] }): number => c', '{}'],
    ]) {
      const tjsSource = fromTS(ts, { emitTJS: true }).code
      expect(call(tjs(tjsSource).code, args)).toBe(7)
    }
  })

  // The other direction. In native `.tjs` a destructured member's value is its EXAMPLE
  // (#3432), and that reading must not move: `{ opts: { verbose: false } }` declares a
  // required member `opts`, so a call without it is refused, not destructured.
  it('native .tjs keeps reading a member value as its example', () => {
    const { code } = tjs(
      "function f({ opts: { verbose: false }, tags: [''] }) { return opts.verbose }"
    )
    expect(call(code, "{ opts: { verbose: true }, tags: ['a'] }")).toBe(true)
    expect(call(code, '{}')).toHaveProperty('expected', 'object')
  })
})
