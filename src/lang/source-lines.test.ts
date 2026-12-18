/**
 * A line number after a source-rewriting construct names the line it is about (#4564).
 *
 * Every line a user reads is acorn's `loc` in the PREPROCESSED source: a lint warning, the
 * `file:LINE:fn.param` in a runtime type error, a compile error. So a rewriting pass that drops
 * a newline moves every later line up, and one that adds a newline moves them down, and nothing
 * fails: the program still runs, it just points at the wrong code. The reporter's case was a
 * typed parameter list over four lines (Prettier wraps long signatures that way), joined onto
 * one line by the parameter rewrite, so every warning and type error below it named a line
 * three too early. The same defect was then found in a dozen more passes: return examples,
 * destructured members, `given`, `extend`, `wasm function`, inline `wasm` blocks, polymorphic
 * constructors, `let` annotations, `typeof`, type-argument hoisting, wasm import composition.
 *
 * This is the guard, in the spirit of `literal-blindness.test.ts`: each construct, in its
 * one-line and multi-line forms, is followed by a probe, and the probe's line must be EXACT in
 * every place a line is reported. A pass that keeps a construct's line count passes every row;
 * one that does not fails the rows for its construct, named.
 *
 * When you add a source-rewriting pass, add its construct here. The fix is never to adjust an
 * expected line: blank removed text in place (`blankKeepingNewlines`), pad a rebuilt span
 * (`keepLineCount` / `replaceKeepingLines`, `src/strip-comments.ts`), and keep generated code on
 * an existing line.
 */
import { describe, it, expect } from 'bun:test'
import { tjs } from './index'
import { lint } from './linter'
import { transpile } from './core'
import { fromTS } from './emitters/from-ts'
import { isMonadicError } from './runtime'
import { ModuleLoader, inMemoryFileSystem } from './module-loader'

/** The 1-based line of the first line containing `needle`. */
const lineOf = (source: string, needle: string) =>
  source.split('\n').findIndex((l) => l.includes(needle)) + 1

/**
 * Every construct a rewriting pass handles, in each form whose line count differs. Each is a
 * complete top-level program; the probes are appended after it.
 */
const CONSTRUCTS: Array<[label: string, source: string]> = [
  // The parameter rewrite (parser-params.ts), the reporter's case and its siblings.
  ['typed params, one line', `function wide(a: 0, b: '') { return a }`],
  [
    'typed params, multi-line',
    `function wide(\n  a: 0,\n  b: ''\n) {\n  return a\n}`,
  ],
  [
    'untyped params, multi-line (control)',
    `function wide(\n  a,\n  b\n) {\n  return a\n}`,
  ],
  [
    'defaults, multi-line (control)',
    `function wide(\n  a = 1,\n  b = 2\n) {\n  return a\n}`,
  ],
  [
    'unsafe params, multi-line',
    `function wide(!\n  a: 0,\n  b: ''\n) {\n  return a\n}`,
  ],
  [
    'function expression, multi-line',
    `const wide = function (\n  a: 0,\n  b: ''\n) {\n  return a\n}`,
  ],
  ['generator, multi-line', `function* wide(\n  a: 0\n) {\n  yield a\n}`],
  ['arrow, one line', `const wide = (a: 0, b: '') => a`],
  ['arrow, multi-line', `const wide = (\n  a: 0,\n  b: ''\n) => a`],
  ['async arrow, multi-line', `const wide = async (\n  a: 0,\n  b: ''\n) => a`],
  ['unsafe arrow, multi-line', `const wide = (!\n  a: 0,\n  b: ''\n) => a`],
  ['safe arrow, multi-line', `const wide = (?\n  a: 0,\n  b: ''\n) => a`],
  [
    'arrow nested in a default, multi-line',
    `function wide(\n  cb = (\n    x: 0\n  ) => x\n) {\n  return cb\n}`,
  ],
  [
    'object example param, multi-line',
    `function wide(\n  a: {\n    x: 0,\n    y: ''\n  }\n) {\n  return a\n}`,
  ],
  [
    'optional param, multi-line',
    `function wide(\n  a: 0,\n  b?: ''\n) {\n  return a\n}`,
  ],
  [
    'typed default, multi-line',
    `function wide(\n  a: 0,\n  mode: 'a' | 'b' = 'a'\n) {\n  return a\n}`,
  ],
  [
    'rest param, multi-line',
    `function wide(\n  a: 0,\n  ...xs: [0]\n) {\n  return a\n}`,
  ],
  // The rest annotation rides in a marker comment (0.14.7 review, M5), which holds its lines.
  [
    'rest param annotation, multi-line',
    `function wide(\n  a: 0,\n  ...xs: [\n    [0]\n  ]\n) {\n  return a\n}`,
  ],
  [
    'rest param annotation with a typed arrow, multi-line',
    `function wide(\n  ...xs: [\n    (\n      m: '',\n      n: 0\n    ) => 0\n  ]\n) {\n  return xs\n}`,
  ],
  [
    'rest param annotation in an arrow, multi-line',
    `const wide = (\n  a: 0,\n  ...xs: [\n    0\n  ]\n) => a`,
  ],
  [
    'rest param annotation in a class method, multi-line',
    `class Wide {\n  m(\n    ...xs: [\n      ''\n    ]\n  ) {\n    return xs\n  }\n}`,
  ],
  [
    'dictionary default, multi-line',
    `function wide(opts = {\n  x: 0,\n  y: 0\n}) {\n  return opts\n}`,
  ],
  [
    'nested dictionary default, multi-line',
    `function wide(opts = {\n  x: 0,\n  inner: {\n    y: 0\n  }\n}) {\n  return opts\n}`,
  ],
  [
    'TJS destructured members, multi-line',
    `function wide({\n  a: 0,\n  b = 1\n}) {\n  return a\n}`,
  ],
  [
    'TJS destructured nesting, multi-line',
    `function wide({\n  a: 0,\n  inner: {\n    y = 1\n  },\n  list: [\n    0\n  ]\n}) {\n  return a\n}`,
  ],
  [
    'TS destructured annotation, multi-line',
    `function wide({ a, b }: {\n  a: 0,\n  b: 0\n}) {\n  return a\n}`,
  ],
  [
    'TS destructured annotation with default',
    `function wide(\n  { a }: { a: 0 } = { a: 1 },\n  b: 0\n) {\n  return a\n}`,
  ],
  [
    'return example, one line',
    `function wide(a: 0): { x: 0 } { return { x: a } }`,
  ],
  [
    'return example, multi-line',
    `function wide(a: 0): {\n  x: 0,\n  y: ''\n} {\n  return { x: a, y: '' }\n}`,
  ],
  [
    'unsafe return example, multi-line',
    `function wide(\n  a: 0\n):! {\n  x: 0\n} {\n  return { x: a }\n}`,
  ],
  // Return examples the one example reader takes (#4578, #4586).
  [
    'return example with typed arrows, one line',
    `function wide():! { call: (m: '', n: 0) => null } {\n  return { call: (m) => null }\n}`,
  ],
  [
    'return example with typed arrows, multi-line',
    `function wide():! {\n  call: (\n    m: '',\n    n: 0\n  ) => null\n} {\n  return { call: (m) => null }\n}`,
  ],
  [
    'object-union return example, multi-line',
    `function wide(a: 0):! {\n  id: ''\n} | {\n  error: ''\n} {\n  return { id: '' }\n}`,
  ],
  ['arrow return example, one line', `const wide = (a: 0): 0 => a`],
  [
    'arrow return example, multi-line',
    `const wide = (a: 0): {\n  x: 0\n} => ({ x: a })`,
  ],
  [
    'class method, multi-line',
    `class Wide {\n  m(\n    a: 0,\n    b: ''\n  ) {\n    return a\n  }\n}`,
  ],
  [
    'class constructor, multi-line',
    `class Wide {\n  constructor(\n    a: 0,\n    b: ''\n  ) {\n    this.a = a\n  }\n}`,
  ],
  [
    'class method return example, multi-line',
    `class Wide {\n  m(\n    a: 0\n  ):! {\n    x: 0\n  } {\n    return { x: a }\n  }\n}`,
  ],
  // Type-argument hoisting (parser.ts).
  [
    'type argument, one line',
    `Type Box<T> {\n  example: { value: T }\n}\nfunction wide(b: Box<int>, c: 0) { return b }`,
  ],
  [
    'type argument, multi-line',
    `Type Box<T> {\n  example: { value: T }\n}\nfunction wide(\n  b: Box<int>,\n  c: 0\n) {\n  return b\n}`,
  ],
  [
    'type argument of a multi-line predicate',
    `Type Box<T> {\n  example: { value: T }\n  predicate(v, T) {\n    const ok = T(v.value)\n    return ok\n  }\n}\nfunction wide(\n  b: Box<int>\n) {\n  return b\n}`,
  ],
  // Declarations (#3404, kept here so the whole class is in one place).
  ['Type, one line', `Type Point { example: { x: 0, y: 0 } }`],
  [
    'Type with typed arrows, one line',
    `Type Bridge { example: { call: (method: '', args: {}) => Promise.resolve(null) } }`,
  ],
  [
    'Type with typed arrows, multi-line',
    `Type Bridge {\n  description: 'a shell'\n  example: {\n    call: (\n      method: '',\n      args: {}\n    ):! Promise.resolve(null) => null,\n    on: (event: '', listener: () => null) => () => null\n  }\n}`,
  ],
  [
    'Type with typed arrows, as a default',
    `Type Fn = {\n  f: (\n    a: 0\n  ) => ''\n}`,
  ],
  [
    'Type, multi-line',
    `Type Point {\n  description: 'a point'\n  example: { x: 0, y: 0 }\n}`,
  ],
  [
    'Type with a multi-line predicate',
    `Type Even {\n  example: 2\n  predicate(x) {\n    const ok = x % 2 === 0\n    return ok\n  }\n}`,
  ],
  [
    'Generic, multi-line',
    `Generic Box<T> {\n  description: 'a box'\n  predicate(x, T) { return true }\n}`,
  ],
  [
    'FunctionPredicate, multi-line',
    `FunctionPredicate Callback {\n  params: { x: 0 }\n  returns: ''\n}`,
  ],
  ['Union, multi-line', `Union Dir 'a direction'\n  'up'\n  | 'down'`],
  [
    'Enum, multi-line',
    `Enum Color 'a colour' {\n  Red = 'red'\n  Green = 'green'\n}`,
  ],
  // `given` (given-transform.ts).
  [
    'given, one line',
    `function wide(x: '') { given x { 'a' { return 1 } } else { return 2 } }`,
  ],
  [
    'given, multi-line',
    `function wide(x: '') {\n  given x {\n    'a', 'b' {\n      return 1\n    }\n  } else {\n    return 2\n  }\n}`,
  ],
  [
    'given without else, values over lines',
    `function wide(x: '') {\n  given x {\n    'a' {\n      return 1\n    }\n    'b',\n    'c' {\n      return 2\n    }\n  }\n  return 3\n}`,
  ],
  [
    'given nested',
    `function wide(x: '', y: '') {\n  given x {\n    'a' {\n      given y {\n        'b' {\n          return 1\n        }\n      }\n    }\n  }\n  return 2\n}`,
  ],
  // `extend` and extension calls.
  [
    'extend, one line',
    `extend String { shout() { return this.toUpperCase() } }`,
  ],
  [
    'extend, multi-line',
    `extend String {\n  shout() {\n    return this.toUpperCase()\n  }\n}`,
  ],
  [
    'extend with typed params, multi-line',
    `extend String {\n  pad(\n    n: 0,\n    c: ''\n  ) {\n    return this + c\n  }\n}`,
  ],
  [
    'extend twice, two methods',
    `extend String {\n  shout() {\n    return this.toUpperCase()\n  },\n\n  whisper(\n    n: 0\n  ) {\n    return this.toLowerCase()\n  }\n}\nextend String {\n  yell() {\n    return this + '!'\n  }\n}`,
  ],
  [
    'extension call over lines',
    `extend String {\n  shout() {\n    return this.toUpperCase()\n  }\n}\nconst s = 'abc'\n  .shout()`,
  ],
  // wasm.
  [
    'wasm function, one line',
    `wasm function add(a: 0.0, b: 0.0): 0.0 { return a + b }`,
  ],
  [
    'wasm function, multi-line',
    `wasm function add(\n  a: 0.0,\n  b: 0.0\n): 0.0 {\n  return a + b\n}`,
  ],
  [
    'inline wasm with fallback',
    `function add(! a: 0, b: 0):! 0 {\n  return wasm {\n    return a + b\n  } fallback {\n    return a + b\n  }\n}`,
  ],
  [
    'inline wasm without fallback',
    `function add(! a: 0.0, b: 0.0):! 0.0 {\n  return wasm {\n    return a + b\n  }\n}`,
  ],
  // Classes.
  ['class (wrapped callable)', `class Plain {\n  x = 1\n}`],
  [
    'polymorphic functions',
    `function poly(a: 0) {\n  return a\n}\nfunction poly(\n  a: '',\n  b: ''\n) {\n  return a\n}`,
  ],
  [
    'polymorphic functions, nested in a function',
    `function holder() {\n  function poly(a: 0) {\n    return a\n  }\n  function poly(\n    a: '',\n    b: ''\n  ) {\n    return a\n  }\n  return poly\n}`,
  ],
  [
    'polymorphic constructors',
    `class P {\n  constructor(a: 0) {\n    this.a = a\n  }\n  constructor(\n    a: '',\n    b: ''\n  ) {\n    this.a = a\n  }\n}`,
  ],
  [
    'polymorphic constructors, three, derived',
    `class Base {}\nclass P extends Base {\n  constructor(a: 0) {\n    super()\n    this.a = a\n  }\n  constructor(\n    a: '',\n    b: ''\n  ) {\n    this.a = a\n  }\n  constructor(\n    a: true\n  ) {\n    this.a = 1\n  }\n}`,
  ],
  // Statements and expressions.
  ['let annotation, one line', `let wideLet: 0 = 1\nwideLet = 2`],
  [
    'let annotation, multi-line',
    `let wideLet: {\n  a: 0,\n  b: ''\n} = { a: 1, b: '' }\nwideLet = { a: 2, b: '' }`,
  ],
  ['const!, multi-line', `const! frozen = {\n  a: 1,\n  b: [\n    2\n  ]\n}`],
  [
    'bang access over lines',
    `function wide(x: { a: { b: 0 } }) {\n  const y = x\n    !.a\n    !.b\n  return y\n}`,
  ],
  [
    'Is, multi-line operand',
    `function wide(a: [0]) {\n  const r = a Is [\n    1,\n    2\n  ]\n  return r\n}`,
  ],
  ['typeof over lines', `function wide(a: 0) {\n  return typeof\n    a\n}`],
  [
    'unsafe over lines',
    `function wide(a: 0) {\n  const r = unsafe\n    a\n  return r\n}`,
  ],
  ['== over lines', `function wide(a: 0, b: 0) {\n  return a ==\n    b\n}`],
  ['try without catch', `function wide() {\n  try {\n    return 1\n  }\n}`],
  ['test block', `test 'adds' {\n  expect(1 + 1).toBe(2)\n}`],
  ['doc comment', `/#\n  # Title\n  some doc\n#/`],
  [
    'directive TjsStrict',
    `TjsStrict\nfunction wide(\n  a: 0\n) {\n  return a\n}`,
  ],
  [
    'hashbang',
    `#!/usr/bin/env bun\nfunction wide(\n  a: 0\n) {\n  return a\n}`,
  ],
]

/** Line of the probe function's runtime type error path, `file:LINE:probe.n`. */
function runtimeLine(src: string): number | string {
  const r = tjs(src, { runTests: false, filename: 'lines.tjs' })
  const probe = new Function(`${r.code}\nreturn probe`)()
  const err = probe('not a number')
  const m = String(err?.path ?? err?.message).match(/:(\d+):probe\.n/)
  return m ? Number(m[1]) : `no path in ${JSON.stringify(err)}`
}

/** Line of every lint diagnostic about `probeLet`. */
function lintLines(src: string): number[] {
  return lint(src)
    .diagnostics.filter((d) => d.message.includes('probeLet'))
    .map((d) => d.line ?? -1)
}

/** Line of a compile error, from the `<source>:LINE:COL` in its message. */
function compileErrorLine(src: string): number | string {
  try {
    tjs(src, { runTests: false, filename: 'lines.tjs' })
  } catch (e: any) {
    const m = String(e?.message).match(/:(\d+):\d+/)
    return m ? Number(m[1]) : `no line in ${e?.message}`
  }
  return 'no error'
}

/** Line of a failing inline test, from the `(line N)` in the transpile error. */
function testFailureLine(src: string): number | string {
  try {
    tjs(src, { filename: 'lines.tjs' })
  } catch (e: any) {
    const m = String(e?.message).match(/\(line (\d+)\)/)
    return m ? Number(m[1]) : `no line in ${e?.message}`
  }
  return 'no failure'
}

describe('the line reported after a rewriting construct is exact (#4564)', () => {
  for (const [label, construct] of CONSTRUCTS) {
    describe(label, () => {
      it('in a runtime type error', () => {
        const src = `${construct}\n\nfunction probe(n: 0) {\n  return n\n}\n`
        expect(runtimeLine(src)).toBe(lineOf(src, 'function probe'))
      })

      it('in a lint warning', () => {
        const src = `${construct}\n\nfunction probe(n: 0) {\n  let probeLet = null\n  return n\n}\n`
        const lines = lintLines(src)
        expect(lines.length).toBeGreaterThan(0)
        for (const line of lines) expect(line).toBe(lineOf(src, 'probeLet'))
      })

      it('in a compile error', () => {
        const src = `${construct}\n\nfunction probe() {\n  var probeVar = 1\n  return probeVar\n}\n`
        expect(compileErrorLine(src)).toBe(lineOf(src, 'var probeVar'))
      })

      it('in a failing inline test', () => {
        const src = `${construct}\n\ntest 'probe' {\n  expect(1).toBe(2)\n}\n`
        expect(testFailureLine(src)).toBe(lineOf(src, "test 'probe'"))
      })
    })
  }
})

describe('a diagnostic about an unreadable example names its line (#4578)', () => {
  // The return position warned "Could not parse return type: …" with no line at all; the
  // Type position named the line of the `Type` keyword, not of the example.
  for (const [label, construct] of CONSTRUCTS.filter(([l]) =>
    /multi-line/.test(l)
  ).slice(0, 8)) {
    it(`a return example, after ${label}`, () => {
      const src = `${construct}\n\nfunction probe(\n  n: 0\n):! {\n  a: 1 +* 2\n} {\n  return n\n}\n`
      const d = ((tjs(src, { runTests: false }) as any).diagnostics ?? []).find(
        (x: any) =>
          x.code === 'return-example-unparsed' && x.message.includes("'probe'")
      )
      expect(d?.line).toBe(lineOf(src, 'a: 1 +* 2') - 1)
    })
  }
  for (const [label, construct] of CONSTRUCTS.filter(([l]) =>
    /multi-line/.test(l)
  ).slice(0, 8)) {
    it(`a Type example, after ${label}`, () => {
      const src = `${construct}\n\nType Probe {\n  description: 'p'\n  example: { a: 1 +* 2 }\n}\n`
      expect(compileErrorLine(src)).toBe(lineOf(src, 'example: { a: 1 +* 2 }'))
    })
  }
})

describe('a type argument of a Type with a multi-line predicate still checks', () => {
  // The hoisted `const Box_int = Box(…)` went after the first LINE BREAK past `const Box =`,
  // which for a multi-line predicate is inside the predicate: `Box_int` was declared in the
  // predicate's scope, the parameter default read an undeclared name, and nothing was checked.
  for (const [label, predicate] of [
    ['one line', `  predicate(v, T) { return T(v.value) }`],
    [
      'multi-line',
      `  predicate(v, T) {\n    const ok = T(v.value)\n    return ok\n  }`,
    ],
  ]) {
    it(label, () => {
      const src = `Type Box<T> {\n  example: { value: T }\n${predicate}\n}\nfunction unbox(b: Box<int>) {\n  return b.value\n}\n`
      const r = tjs(src, { filename: 'box.tjs' })
      const unbox = new Function(`${r.code}\nreturn unbox`)()
      expect(unbox({ value: 7 })).toBe(7)
      const err = unbox({ value: 1.5 })
      expect(isMonadicError(err)).toBe(true)
      expect(err.path).toBe(`box.tjs:${lineOf(src, 'function unbox')}:unbox.b`)
    })
  }
})

describe('a composed wasm import keeps its lines', () => {
  const LIB = `wasm function add(a: 0.0, b: 0.0): 0.0 {\n  return a + b\n}\nwasm function mul(a: 0.0, b: 0.0): 0.0 {\n  return a * b\n}\n`
  const compile = (src: string) =>
    tjs(src, {
      moduleLoader: new ModuleLoader({
        fs: inMemoryFileSystem({ '/proj/lib.tjs': LIB }),
        baseDir: '/proj',
      }),
      filename: '/proj/app.tjs',
      runTests: false,
    })
  for (const [label, imp] of [
    ['one line', `import { add } from './lib.tjs'`],
    ['two names, one line', `import { add, mul } from './lib.tjs'`],
    ['multi-line', `import {\n  add,\n  mul\n} from './lib.tjs'`],
    [
      'multi-line, one name kept',
      `import {\n  add,\n  other\n} from './lib.tjs'\n\n`,
    ],
  ]) {
    it(`${label}: a compile error below it`, () => {
      const src = `${imp}\n\nfunction probe() {\n  var probeVar = 1\n  return probeVar\n}\n`
      let line: number | string = 'no error'
      try {
        compile(src)
      } catch (e: any) {
        const m = String(e?.message).match(/:(\d+):\d+/)
        line = m ? Number(m[1]) : `no line in ${e?.message}`
      }
      expect(line).toBe(lineOf(src, 'var probeVar'))
    })

    // The wrappers now share a line. The emitter appends each function's metadata right
    // after its closing brace, so two wrappers joined by a bare space did not parse.
    it(`${label}: the output parses`, () => {
      const src = `${imp}\n\nfunction probe(n: 0) {\n  return n\n}\n`
      const code = compile(src).code.replace(/^import .*$/gm, '')
      expect(() => new Function(code)).not.toThrow()
    })
  }
})

describe('AJS reports the right line after a multi-line signature', () => {
  // AJS shares the parameter rewrite (`transformParenExpressions`) with TJS.
  for (const [label, signature] of [
    ['typed params, one line', `function agent(topic: 'cats', count: 3) {`],
    [
      'typed params, multi-line',
      `function agent(\n  topic: 'cats',\n  count: 3\n) {`,
    ],
    [
      'return example, multi-line',
      `function agent(topic: 'cats'): {\n  answer: ''\n} {`,
    ],
    [
      'both, multi-line',
      `function agent(\n  topic: 'cats',\n  count: 3\n): {\n  answer: ''\n} {`,
    ],
  ]) {
    it(label, () => {
      const src = `${signature}\n  const x = 1\n  class Nope {}\n  return { answer: '' }\n}\n`
      let line: number | string = 'no error'
      try {
        transpile(src, {})
      } catch (e: any) {
        const m = String(e?.message).match(/:(\d+):\d+/)
        line = m ? Number(m[1]) : `no line in ${e?.message}`
      }
      expect(line).toBe(lineOf(src, 'class Nope'))
    })
  }
})

describe('converted TypeScript reports the TypeScript line', () => {
  // `fromTS` reprints the file, so a runtime path takes its line from the `/* line N */`
  // annotation the converter writes, not from the converted text. Pinned so that stays true
  // after a multi-line signature and a converted declaration.
  it('after a multi-line signature and an interface', () => {
    const ts = `/* @tjs TjsStrict */\nfunction wide(\n  a: number,\n  b: string\n): {\n  x: number\n  y: string\n} {\n  return { x: a, y: b }\n}\n\ninterface Shape {\n  w: number\n  h: number\n}\n\nfunction later(n: number): number {\n  return n\n}\n`
    const tjsSource = fromTS(ts, { emitTJS: true, filename: 'w.ts' }).code
    const r = tjs(tjsSource, { filename: 'w.ts' })
    const later = new Function(`${r.code}\nreturn later`)()
    expect(later('x')?.path).toBe(
      `w.ts:${lineOf(ts, 'function later')}:later.n`
    )
  })
})
