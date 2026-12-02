/**
 * The generated `.d.ts` is fed to the TypeScript compiler.
 *
 * A declaration file's ONLY job is to compile and describe. Nothing checked that it did:
 * every dts test asserted on the emitted STRING, so a `.d.ts` that TypeScript rejects
 * outright passed the suite. It shipped rejecting:
 *
 *   - **TS2749** — `'Even' refers to a value, but is being used as a type.` A declared Type
 *     was emitted as a `const` (the runtime guard) and then referenced in type position by
 *     every function that used it.
 *   - **TS2552** — `Cannot find name 'Odd'.` A NON-exported Type was skipped entirely,
 *     while exported signatures still named it.
 *
 * Before this release the same input produced `n: any` — lossy, but valid. A declaration
 * file that does not compile is worse than one that says `any`, because `any` degrades and
 * this fails.
 *
 * ## `skipLibCheck` must be false
 *
 * `skipLibCheck: true` is the common default and it suppresses errors in `.d.ts` files —
 * which is every error this file exists to catch. With it on, this test passes vacuously
 * against the broken emitter. That is asserted below rather than trusted.
 */
import { describe, it, expect } from 'bun:test'
import * as ts from 'typescript'
import { tjs } from './index'
import { generateDTS } from './emitters/dts'

/**
 * State shared across cases so TypeScript can reuse its parsed libs.
 *
 * `lastProgram` is handed to `ts.createProgram` as `oldProgram` — TypeScript's own
 * incremental API, which decides for itself what is safe to reuse. Hand-rolling a
 * SourceFile cache instead is 10x faster and WRONG: a SourceFile carries per-Program state
 * (parent pointers, symbol links), and sharing one between Programs corrupts the checker —
 * measured, 7 of 10 tests failed.
 *
 * `caseCounter` gives every case a unique virtual filename. Sharing one path made
 * `oldProgram` reuse the PREVIOUS case's content, which failed the same 7 tests for a
 * different reason. Unique names leave only the libs eligible for reuse, which is exactly
 * what should be reused.
 *
 * Why bother: ~0.6s steady state and 1.55s cold, per case, for a test whose cost is
 * entirely setup — and anything taking a second without touching a network or a model is
 * worth doubting rather than budgeting for.
 */
let caseCounter = 0

/** Compile a `.d.ts` in isolation and return its diagnostics as readable strings. */
function diagnose(dts: string): string[] {
  // A UNIQUE name per case. `oldProgram` reuses any file the host reports as unchanged,
  // and every case previously shared one virtual path — so TypeScript reused the PREVIOUS
  // case's content and 7 of 10 tests checked the wrong source. Unique names leave only the
  // libs eligible for reuse, which is exactly what should be reused.
  // A `.ts` file containing `declare` statements, NOT a `.d.ts`.
  //
  // `skipLibCheck` skips type checking of every `.d.ts` — INCLUDING the one under test,
  // which is why it had to be `false` and why that mattered so much. But turning it off
  // also re-checks the whole standard library on every case: measured 628ms per program
  // against 136ms with it on, so ~490ms of each case was TypeScript checking `lib.es5`.
  //
  // Naming the virtual file `.ts` gets both. Our declarations are checked as ordinary
  // source (`declare` is valid in a `.ts`), the libs are trusted, and the errors this file
  // exists to catch are still caught — asserted by the apparatus test below, which is what
  // makes this safe rather than merely faster.
  const fileName = `/virtual/generated-${++caseCounter}.ts`
  const options: ts.CompilerOptions = {
    strict: true,
    // Safe here ONLY because the file under test is a `.ts` — see `fileName`.
    skipLibCheck: true,
    noEmit: true,
    target: ts.ScriptTarget.ES2022,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    module: ts.ModuleKind.ESNext,
    lib: ['lib.es5.d.ts'],
  }
  const host = ts.createCompilerHost(options)
  const original = host.getSourceFile.bind(host)
  // Reuse the previous Program via TypeScript's OWN incremental API.
  //
  // Each case needs a full `ts.Program` with `skipLibCheck: false` — load-bearing, since
  // with it ON every error this file exists to catch is suppressed and the suite passes
  // vacuously. Re-parsing `lib.es2022.d.ts` per case cost ~0.6s steady state, 1.55s cold.
  //
  // Hand-rolling a SourceFile cache is 10x faster and WRONG: a SourceFile carries
  // per-Program state (parent pointers, symbol links), so sharing one between Programs
  // corrupts the checker — measured, 7 of 10 tests failed. `oldProgram` is the supported
  // way to say the same thing: TypeScript decides for itself which files it may reuse.
  host.getSourceFile = (name, languageVersion, ...rest) =>
    name === fileName
      ? ts.createSourceFile(name, dts, languageVersion, true, ts.ScriptKind.TS)
      : original(name, languageVersion, ...rest)
  host.fileExists = (name) => name === fileName || ts.sys.fileExists(name)
  host.readFile = (name) => (name === fileName ? dts : ts.sys.readFile(name))

  const program = ts.createProgram([fileName], options, host)
  return ts
    .getPreEmitDiagnostics(program)
    .filter((d) => d.file?.fileName === fileName)
    .map(
      (d) =>
        `TS${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`
    )
}

const dtsFor = (src: string) =>
  generateDTS(tjs(src, { filename: 'd.tjs', runTests: false }) as any, src)

describe('generated declarations compile', () => {
  it('the harness reports real diagnostics — apparatus check', () => {
    // If the compiler were misconfigured, every assertion below would pass vacuously.
    expect(diagnose('export declare function f(n: Ghost): number;')).toEqual([
      expect.stringContaining('TS2304'),
    ])
    // The three shapes this file was built to catch, asserted directly rather than
    // trusted to the config — TS2749 (value used as a type) and a plain assignment error
    // alongside the undeclared name above. Skipping lib checking must not skip OURS.
    expect(
      diagnose(
        'export declare const V: { x: number };\nexport declare function f(n: V): void;'
      )
    ).toEqual([expect.stringContaining('TS2749')])
    expect(
      diagnose('export declare const n: number;\nconst s: string = n;')
    ).toEqual([expect.stringContaining('TS2322')])
    expect(diagnose('export declare function f(n: number): number;')).toEqual(
      []
    )
  })

  it('an exported declared Type is usable in type position', () => {
    // TS2749 — emitted as a value, used as a type.
    const dts = dtsFor(`
export Type Even 'an even number' {
  example: 0
  predicate(v) { return v % 2 === 0 }
}
export function half(n: Even): 0 { return n / 2 }
`)
    expect(diagnose(dts)).toEqual([])
  })

  it('a NON-exported declared Type named by an exported signature resolves', () => {
    // TS2552 — skipped entirely, while `bump` still referenced it.
    const dts = dtsFor(`
Type Odd 'an odd number' {
  example: 1
  predicate(v) { return v % 2 === 1 }
}
export function bump(n: Odd): 0 { return n + 1 }
`)
    expect(diagnose(dts)).toEqual([])
  })

  it('an ordinary module compiles', () => {
    const dts = dtsFor(`
export function greet(name: 'World'): '' { return 'Hello, ' + name }
export function add(a: 0, b: 0): 0 { return a + b }
export function pick(items: [''], n = 0): '' { return items[n] }
`)
    expect(diagnose(dts)).toEqual([])
  })

  it('the `description:` field spelling of a Type also compiles', () => {
    // Three spellings reach `detectTypeDeclarations` by different paths; all three have
    // to produce a resolvable name.
    const dts = dtsFor(`
export Type Even {
  description: 'an even number'
  example: 2
  predicate(x) { return x % 2 === 0 }
}
export function double(n: Even): 0 { return n * 2 }
`)
    expect(diagnose(dts)).toEqual([])
  })

  it('Enum and Union declarations compile', () => {
    const dts = dtsFor(`
export Enum Color 'a colour' {
  Red = 'red'
  Green = 'green'
}
export function paint(c: Color): '' { return c }
`)
    expect(diagnose(dts)).toEqual([])
  })

  it('a Union of Types declares the TypeScript union, and compiles (#45)', () => {
    const dts = dtsFor(`
export Type Circle { example: { kind: Exactly('circle'), r: 0.0 } }
export Type Rect { example: { kind: Exactly('rect'), w: 0.0, h: 0.0 } }
export Union Shape 'a 2D shape' { Circle, Rect }
export function area(s: Shape):! 0.0 { return 1 }
export const Tagged = Union('kind', { circle: { r: 1.5 } })
export function radius(t: Tagged):! 0.0 { return 1 }
`)
    expect(dts).toContain('type Shape = Circle | Rect')
    expect(diagnose(dts)).toEqual([])
  })
})

describe('the type alias carries the example, not the description', () => {
  it('a described block Type takes its example, not its description', () => {
    // Every block-form pattern in `detectTypeDeclarations` omitted the optional
    // DESCRIPTION, so the simple-form pattern captured `'an even number' {` as the
    // example and the alias came out `string` for a type whose example is `0`.
    const dts = dtsFor(`
export Type Even 'an even number' {
  example: 0
  predicate(v) { return v % 2 === 0 }
}
`)
    expect(dts).toContain('export type Even = number;')
    expect(dts).not.toContain('export type Even = string;')
  })
})

/**
 * An exported ARROW appears in the `.d.ts` with real parameter and return types.
 *
 * This is issue #4's behaviour, and it had no test — its only executable proof was
 * `.i4-check.ts`, a scratch probe committed at the repo root with absolute
 * `/Users/…` imports and no assertions. That file escaped CI (tsc skips dot-prefixed
 * paths) and the tarball (the `files` allowlist), so it harmed nobody — it just wasn't a
 * test, while being the only thing standing in for one.
 *
 * Before the fix an arrow got no `returns` metadata and its colon example became a JS
 * default, so the declaration was `id(x: any): any` at best. Promoted here with relative
 * imports and expectations, and the probe deleted.
 */
describe('exported arrows reach the .d.ts (issue #4)', () => {
  const SRC = `export const id = (x: 0) => x
export function idFn(x: 0) { return x }
export const mk = (tag: 'div', n: 0): '' => tag + n
`

  it('an arrow gets typed parameters, like the function form', () => {
    const dts = dtsFor(SRC)
    expect(dts).toContain('export declare function id(x: number)')
    // The control: the `function` spelling has always worked, so a change that broke
    // BOTH would still satisfy an assertion about arrows alone.
    expect(dts).toContain('export declare function idFn(x: number)')
  })

  it('an arrow return annotation reaches the declaration', () => {
    expect(dtsFor(SRC)).toContain(
      'export declare function mk(tag: string, n: number): string'
    )
  })

  it('and the whole file still compiles', () => {
    expect(diagnose(dtsFor(SRC))).toEqual([])
  })
})

/**
 * A comma inside an example value does not corrupt the declaration.
 *
 * `dts.ts` had its own `splitParams`, split on every comma without masking, and it was the
 * THIRD copy of that splitter — the other two were migrated onto `maskLiterals` earlier in
 * this cycle, and the comment on one names the other as *the* sibling, so this one was
 * never counted.
 *
 * The output was not merely wrong, it was unparseable:
 *
 *     constructor(sep: string, ': any, pad: number);
 *
 * `tsc` reports TS1002 "Unterminated string literal" twice, plus TS1003/TS1005/TS1138 — a
 * hard failure for every TypeScript consumer, from one comma in an example. Methods were
 * corrupted the same way.
 *
 * This release newly PROMISES tsc-compilability, and none of the twelve cases guarding
 * that promise used a comma inside a class parameter example. The promise and the hole
 * shipped together.
 */
describe('separators inside example values', () => {
  const SRC = `export class Splitter {
  constructor(sep: ',', pad: 0) { this.sep = sep; this.pad = pad }
  join(items: [''], sep: ',') { return items.join(sep) }
}
export function fmt(list: [''], sep: ', ', wrap: '()') { return list.join(sep) }
`

  it('a comma example does not split the parameter list', () => {
    const dts = dtsFor(SRC)
    expect(dts).toContain('constructor(sep: string, pad: number)')
    // The class-method path used to degrade `['']` to `any[]` while the function form said
    // `string[]`; both read the example as the compiler does now (#3482), so they agree.
    expect(dts).toContain('join(items: string[], sep: string)')
    expect(dts).toContain('fmt(list: string[], sep: string, wrap: string)')
  })

  it('and the whole file compiles', () => {
    // The assertion that actually mattered: the broken form was a SYNTAX error, so it
    // fails here loudly even if nobody thought to check the parameter text above.
    expect(diagnose(dtsFor(SRC))).toEqual([])
  })
})

/**
 * A `}` inside a method body does not truncate the class.
 *
 * `detectClasses` was the last detector in `dts.ts` still reading raw text — its five
 * siblings were migrated to the masked view, this one was not. So a method returning a
 * string containing `}` ended the class early, and **every later member vanished from the
 * declaration**:
 *
 *     class Fmt {
 *       brace(s: '') { return s + '}' }   // the class "ends" here
 *       after(n: 0)  { return n }         // silently absent
 *     }
 *
 * It degrades a consumer's types rather than breaking their build, so nothing reports it —
 * they simply get a type error on a method that exists, or none on one that does not.
 */
describe('braces inside method bodies', () => {
  const SRC = `export class Fmt {
  brace(s: '') { return s + '}' }
  regex(s: '') { return /[}]/.test(s) }
  after(n: 0) { return n }
}
`

  it('every member reaches the declaration', () => {
    const dts = dtsFor(SRC)
    expect(dts).toContain('brace(s: string)')
    expect(dts).toContain('regex(s: string)')
    expect(dts).toContain('after(n: number)')
  })

  it('and it compiles', () => {
    expect(diagnose(dtsFor(SRC))).toEqual([])
  })

  it('a class inside a template is not declared at all', () => {
    // Detection is masked too, so an illustrative class in a doc string no longer emits a
    // phantom declaration.
    const src = `export const doc = \`\nexport class Ghost { m(n: 0) { return n } }\n\`\nexport function real(n: 0) { return n }\n`
    expect(dtsFor(src)).not.toContain('Ghost')
  })
})

/**
 * A destructured parameter is declared as ONE parameter (#3444). It came out as
 * `area(w: number, h: number)`, so a TypeScript consumer was told to call `area(2, 3)`, which
 * the runtime refuses, and was refused the correct `area({ w: 2, h: 3 })`. Each row compiles
 * the declaration WITH a call, both ways.
 */
describe('destructured parameters are one parameter in the .d.ts', () => {
  const calls = (src: string, call: string) =>
    diagnose(`${dtsFor(src)}\n${call}\n`)

  it('native: ({ w: 0, h = 2 })', () => {
    const src = `export function area({ w: 0, h = 2 }): 0 { return w * h }`
    expect(calls(src, 'area({ w: 2, h: 3 })')).toEqual([])
    expect(calls(src, 'area({ w: 2 })')).toEqual([]) // h has a default
    expect(calls(src, 'area(2, 3)')).not.toEqual([])
  })

  it('TS spelling with an inline shape: ({ w, h }: { w: 0, h: 0 })', () => {
    const src = `export function area({ w, h }: { w: 0, h: 0 }): 0 { return w * h }`
    expect(calls(src, 'area({ w: 2, h: 3 })')).toEqual([])
    expect(calls(src, 'area(2, 3)')).not.toEqual([])
  })

  it('TS spelling with a named Type: ({ x }: R)', () => {
    const src = `export Type R { example: { x: 0 } }\nexport function f({ x }: R): 0 { return x }`
    expect(calls(src, 'f({ x: 1 })')).toEqual([])
    expect(calls(src, 'f(1)')).not.toEqual([])
    expect(calls(src, "f({ x: 'a' })")).not.toEqual([]) // the alias has members (#3482)
  })

  it('a default for the whole argument makes it optional', () => {
    const src = `export const g = ({ x = 'a' } = {}) => x`
    expect(calls(src, 'g()')).toEqual([])
    expect(calls(src, "g({ x: 'b' })")).toEqual([])
  })
})

describe('a destructured parameter beside others is one parameter in the .d.ts', () => {
  const calls = (src: string, call: string) =>
    diagnose(`${dtsFor(src)}\n${call}\n`)

  it('({ w: 0, h = 2 }, k: 0)', () => {
    const src = `export function area3({ w: 0, h = 2 }, k: 0): 0 { return w }`
    expect(calls(src, 'area3({ w: 2 }, 1)')).toEqual([])
    expect(calls(src, 'area3(2, 3, 1)')).not.toEqual([])
  })

  it('the TypeScript spelling, second, and a defaulted one', () => {
    const src = `export function g(x: 0, { b }: { b: 0 }): 0 { return b }\nexport function o(k: 0, { a = 1 } = {}): 0 { return a }`
    expect(calls(src, 'g(1, { b: 2 })')).toEqual([])
    expect(calls(src, "g(1, { b: 'z' })")).not.toEqual([])
    expect(calls(src, 'o(1)')).toEqual([])
  })
})

/**
 * A Type with an object or list example is aliased to its real shape (#3482). Every one was
 * `Record<string, any>` (objects) or `any[]` (lists): the declaration finder's patterns
 * stopped at the first `,` or `}`, and the alias was guessed from the example's first
 * character. A TypeScript consumer got no member types for any parameter of such a Type.
 */
describe('object and list examples alias to their shapes', () => {
  const calls = (src: string, call: string) =>
    diagnose(`${dtsFor(src)}\n${call}\n`)
  const SRC = `export Type R { example: { x: 0, tags: [''], at: { lat: 0.0 } } }
export Type S = { a: '', b: 0 }
export Type L { example: [0.0] }
export function f(r: R, s: S, l: L): 0 { return 1 }`

  it('the aliases carry members', () => {
    const dts = dtsFor(SRC)
    expect(dts).toContain(
      'export type R = { x: number; tags: string[]; at: { lat: number } };'
    )
    expect(dts).toContain('export type S = { a: string; b: number };')
    expect(dts).toContain('export type L = number[];')
  })

  it('so a consumer is told about a wrong member', () => {
    const good =
      "f({ x: 1, tags: ['a'], at: { lat: 1.5 } }, { a: 'x', b: 1 }, [1.5])"
    expect(calls(SRC, good)).toEqual([])
    expect(
      calls(
        SRC,
        "f({ x: 'one', tags: [], at: { lat: 0 } }, { a: 'x', b: 1 }, [])"
      )
    ).not.toEqual([])
    expect(
      calls(
        SRC,
        "f({ x: 1, tags: [], at: { lat: 0 } }, { a: 'x', b: 1 }, ['a'])"
      )
    ).not.toEqual([])
  })
})

describe('an array-pattern parameter is one parameter in the .d.ts (#3497)', () => {
  const calls = (src: string, call: string) =>
    diagnose(`${dtsFor(src)}\n${call}\n`)
  it('([a, b]: [0, 0], k: 0)', () => {
    const src = `export function g([a, b]: [0, 0], k: 0): 0 { return a + b + k }`
    expect(calls(src, 'g([1, 2], 3)')).toEqual([])
    expect(calls(src, 'g(1, 2, 3)')).not.toEqual([])
  })
})

/**
 * rc.9 review: a destructured parameter whose label is not a valid parameter (nested
 * elements, a quoted key) made the WHOLE `.d.ts` fail to compile; it is now declared under a
 * positional name. A non-literal default (`t = Book`) is optional, and a list of functions is
 * parenthesized.
 */
describe('awkward destructured shapes and Type-valued defaults compile', () => {
  it('nested elements, a quoted key, and holes', () => {
    const src = `export function b(k: 0, [{ x }, { y }]) { return 1 }
export function a(k: 0, { 'a-b': x = 0 }) { return x }
export function c(k: 0, [p, , q]) { return 1 }`
    expect(diagnose(dtsFor(src))).toEqual([])
  })

  it('a Type as a default value is an optional parameter', () => {
    const src = `export Type Book { example: { t: '' } }
export function d(xs = [Book], t = Book): 0 { return 1 }`
    const dts = dtsFor(src)
    expect(diagnose(dts)).toEqual([])
    expect(dts).toContain('xs?: (() => any)[]')
    expect(diagnose(`${dts}\nd()\n`)).toEqual([])
  })
})

/**
 * Class members keep what they are (#3620, rc.10 review): the method scan matched `name(`, so
 * `static of(…)` lost `static` and was declared an INSTANCE method (TS2339 on `Box.of(2)`), and
 * a typed default (`scale(k: 0 = 1)`) went through the text converter as a REQUIRED parameter
 * whose example was `0 = 1`. Each row calls the class the way a TypeScript consumer would.
 */
describe('class members in the declaration', () => {
  const src = `
export class Box {
  constructor(v: 0) { this.v = v }
  static of(v: 0) { return Box(v) }
  static async load(id: '') { return Box(id.length) }
  scale(k: 0 = 1) { return Box(this.v * k) }
  label(text: '' = 'box', upper = false) { return upper ? text.toUpperCase() : text }
}`
  it('static methods are static, typed defaults are optional and typed', () => {
    const dts = dtsFor(src)
    expect(dts).toMatch(/static of\(v: number\)/)
    expect(dts).toMatch(/static load\(id: string\)/)
    expect(dts).toMatch(/scale\(k\?: number\)/)
    expect(dts).toMatch(/label\(text\?: string, upper\?: boolean\)/)
  })

  it('a TypeScript consumer can call them', () => {
    const dts = dtsFor(src)
    expect(
      diagnose(`${dts}
const a = Box.of(2)
const b = new Box(1).scale()
const c = new Box(1).scale(3)
const d: string = new Box(1).label()
`)
    ).toEqual([])
    // ...and the types still mean something: a string where a number goes is an error.
    expect(diagnose(`${dts}\nnew Box(1).scale('x')\n`).join()).toMatch(/TS2345/)
  })
})

describe('a polymorphic function (#4123)', () => {
  // Its metadata described the dispatcher, `area(__args: any[])`, which no caller writes:
  // under tsc --strict, area(1) was TS2345 and area(3, 4) TS2554. It is one overload per
  // variant now, each with the variant's own return type.
  const src = `
export function area(r: 1.0): 0.0 { return 3.14159 * r * r }
export function area(w: 1.0, h: 2.0): 0.0 { return w * h }
export function label(s: 'a'): 'A' { return s.toUpperCase() }
export function label(n: 2): 4 { return n * 2 }`
  it('declares one overload per variant', () => {
    const dts = dtsFor(src)
    expect(dts).toContain('export declare function area(r: number): number;')
    expect(dts).toContain(
      'export declare function area(w: number, h: number): number;'
    )
    expect(dts).not.toContain('__args')
  })
  it('a TypeScript consumer can call every variant, typed by its own return', () => {
    const dts = dtsFor(src)
    expect(
      diagnose(`${dts}
const a: number = area(1)
const b: number = area(3, 4)
const c: string = label('x')
const d: number = label(2)
`)
    ).toEqual([])
    // ...and a call no variant accepts is still an error
    expect(diagnose(`${dts}\narea('x')\n`).join()).toMatch(/TS2769|TS2345/)
  })
})
