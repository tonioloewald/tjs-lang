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
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { spawnSync } from 'child_process'
import { tjs } from './index'
import { generateDTS } from './emitters/dts'

const CLI = join(import.meta.dir, '..', 'cli', 'tjs.ts')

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
function diagnose(
  dts: string,
  /** Extra compiler options, e.g. `exactOptionalPropertyTypes` (#4591). */
  extra: ts.CompilerOptions = {}
): string[] {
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
    ...extra,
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

/**
 * Compile several declaration files that IMPORT one another (#4568), each as the `.ts` of the
 * same name for the reason `diagnose` gives, in a directory of their own so `./shapes.js`
 * resolves to the virtual `shapes.ts` (TypeScript maps `.js` specifiers to `.ts` sources).
 * Keys are `.d.ts` names, as `tjs emit --dts` writes them; diagnostics carry the file name.
 */
function diagnoseModules(files: Record<string, string>): string[] {
  const dir = `/virtual/modules-${++caseCounter}`
  const virtual = new Map(
    Object.entries(files).map(([name, text]) => [
      `${dir}/${name.replace(/\.d\.ts$/, '.ts')}`,
      text,
    ])
  )
  const options: ts.CompilerOptions = {
    strict: true,
    skipLibCheck: true,
    noEmit: true,
    target: ts.ScriptTarget.ES2022,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    module: ts.ModuleKind.ESNext,
    lib: ['lib.es5.d.ts'],
  }
  const host = ts.createCompilerHost(options)
  const original = host.getSourceFile.bind(host)
  host.getSourceFile = (name, languageVersion, ...rest) =>
    virtual.has(name)
      ? ts.createSourceFile(
          name,
          virtual.get(name)!,
          languageVersion,
          true,
          ts.ScriptKind.TS
        )
      : original(name, languageVersion, ...rest)
  host.fileExists = (name) => virtual.has(name) || ts.sys.fileExists(name)
  host.readFile = (name) => virtual.get(name) ?? ts.sys.readFile(name)
  host.directoryExists = (name) =>
    name === dir || name.startsWith('/virtual')
      ? true
      : ts.sys.directoryExists?.(name) ?? false
  const program = ts.createProgram([...virtual.keys()], options, host)
  return ts
    .getPreEmitDiagnostics(program)
    .filter((d) => d.file && virtual.has(d.file.fileName))
    .map(
      (d) =>
        `${d.file!.fileName.slice(dir.length + 1)}: TS${
          d.code
        }: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`
    )
}

/** `generateDTS` for several `.tjs` sources, keyed by the `.d.ts` name `tjs emit` writes. */
const dtsForModules = (sources: Record<string, string>) =>
  Object.fromEntries(
    Object.entries(sources).map(([name, src]) => [
      name.replace(/\.tjs$/, '.d.ts'),
      generateDTS(tjs(src, { filename: name, runTests: false }) as any, src),
    ])
  )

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

/**
 * A declaration another file imports is declared (#4568).
 *
 * `use.d.ts` imports every name its signatures use (#3588), so a form the emitter does not
 * declare breaks the CONSUMER's build: `Module './shapes.js' has no exported member 'Handle'`.
 * tosijs-native hit it with a Type that has only a predicate, which no detector matched. A
 * described one was worse: the description was read as its example, so `type Handle = string`
 * rejected every object a caller passed. The inline `Union` form, a `Generic` named in type
 * position, and an applied generic (`Box<int>`, lowered to a hoisted `Box_int`) failed the same
 * way. Every row compiles the declarations TOGETHER, with a consumer that calls them.
 */
describe('declarations imported across files compile (#4568)', () => {
  it("the card's repro: a predicate-only Type imported by another file", () => {
    const dts = dtsForModules({
      'shapes.tjs': `export Type Handle {
  description: 'anything with a close method'
  predicate(x) { return x != null && typeof x.close == 'function' }
}`,
      'use.tjs': `import { Handle } from './shapes.tjs'
export function closeIt(handle: Handle) { handle.close() }`,
    })
    expect(dts['use.d.ts']).toContain(
      "import type { Handle } from './shapes.js'"
    )
    expect(dts['shapes.d.ts']).toContain('export type Handle = unknown;')
    expect(
      diagnoseModules({
        ...dts,
        'consumer.d.ts': `import { closeIt } from './use.js'
import { Handle } from './shapes.js'
closeIt({ close() {} })
const ok: boolean = Handle({ close() {} }) && Handle.check(null)`,
      })
    ).toEqual([])
  })

  it('a DESCRIBED predicate-only Type is unknown, not its description', () => {
    // `Type Handle 'closeable' { predicate … }` was declared `type Handle = string`, read from
    // the description, so passing an object failed a consumer's build.
    const dts = dtsFor(`export Type Handle 'anything closeable' {
  predicate(x) { return x != null && typeof x.close == 'function' }
}
export function closeIt(handle: Handle) { return 1 }`)
    expect(dts).toContain('export type Handle = unknown;')
    expect(diagnose(`${dts}\ncloseIt({ close() {} })\n`)).toEqual([])
  })

  it("a described Type's alias comes from its value, not its description", () => {
    const dts = dtsFor(`export Type Count 'a count' = 0
export function twice(n: Count) { return n * 2 }`)
    expect(dts).toContain('export type Count = number;')
    expect(diagnose(`${dts}\ntwice(2)\n`)).toEqual([])
  })

  it('a predicate written before the example still yields the example', () => {
    const dts = dtsFor(`export Type Late {
  predicate(x) { return typeof x === 'number' }
  example: 3
}
export function f(n: Late) { return n }`)
    expect(dts).toContain('export type Late = number;')
    expect(diagnose(`${dts}\nf(2)\n`)).toEqual([])
  })

  // Every exported declaration form, named in another file's signatures and used as a value
  // by a consumer: each is a runtime check AND a type.
  const SHAPES = `export Type Point {
  description: 'a point'
  example: { x: 0, y: 0 }
}
export Type Handle {
  predicate(x) { return x != null && typeof x.close == 'function' }
}
export Type Box<T> {
  example: { value: T }
}
export Generic Boxed<T> {
  predicate(x, T) { return typeof x === 'object' && T(x.value) }
}
export Generic Tagged<T> {
  predicate(x, T) { return typeof x === 'object' && T(x.value) }
  declaration {
    value: T
    label: string
  }
}
export Enum Status 'request status' {
  Pending = 'pending'
  Done = 'done'
}
export Union Direction 'a direction' 'north' | 'south'
export Union Turn 'a turn' {
  'left' | 'right'
}
export FunctionPredicate Formatter {
  params: { input: '' }
  returns: ''
}
export FunctionPredicate Mapper<T> {
  params: { x: T }
  returns: T
}
Type Inner {
  predicate(x) { return x === 1 }
}
export { Inner }
export function unbox(b: Box<int>) { return b.value }
export function unboxed(b: Boxed<int>) { return b.value }
export function untag(b: Tagged<int>) { return b.label }
`
  // A generic is named APPLIED (`Box<int>`): a bare `b: Box` is not a check at run time
  // (the factory has no `.check`), so it is not a declaration this has to describe.
  const USE = `import { Point, Handle, Status, Direction, Turn, Formatter, Inner } from './shapes.tjs'
export function a(p: Point, h: Handle, s: Status) { return 1 }
export function b(d: Direction, t: Turn, f: Formatter, i: Inner) { return 1 }
`
  // The values a consumer calls are the runtime checks the `.d.ts` declares as values: a
  // Type, an Enum, a Union and a declaration-less Generic. A FunctionPredicate and a Generic
  // with a `declaration` block are declared as types only (#4569 territory).
  const CONSUMER = `import { a, b } from './use.js'
import { Point, Handle, Box, Boxed, Status, Direction, Turn, Inner, unbox, unboxed, untag } from './shapes.js'
a({ x: 1, y: 2 }, { close() {} }, 'done')
b('north', 'left', (s: string) => s, 1)
unbox({ value: 1 })
unboxed({ value: 1 })
untag({ value: 1, label: 'l' })
const checks: boolean[] = [
  Point({ x: 1, y: 2 }), Handle(null), Status.check('done'), Direction.check('east'),
  Turn.check('left'), Inner(1), Box(0)({ value: 1 }), Boxed(0)({ value: 1 }),
]`

  it('every declaration form, imported across files, in-process', () => {
    const dts = dtsForModules({ 'shapes.tjs': SHAPES, 'use.tjs': USE })
    expect(diagnoseModules({ ...dts, 'consumer.d.ts': CONSUMER })).toEqual([])
  })

  it('every declaration form, imported across files, through `tjs emit --dts`', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tjs-dts-imports-'))
    try {
      writeFileSync(join(dir, 'shapes.tjs'), SHAPES)
      writeFileSync(join(dir, 'use.tjs'), USE)
      const r = spawnSync(
        'bun',
        [CLI, 'emit', dir, '--dts', '-o', join(dir, 'out')],
        { encoding: 'utf8', cwd: tmpdir() }
      )
      expect(r.status).toBe(0)
      const read = (f: string) => readFileSync(join(dir, 'out', f), 'utf8')
      expect(
        diagnoseModules({
          'shapes.d.ts': read('shapes.d.ts'),
          'use.d.ts': read('use.d.ts'),
          'consumer.d.ts': CONSUMER,
        })
      ).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)

  it('an applied generic resolves, exported or not', () => {
    // `b: Box<int>` arrives as the hoisted alias `Box_int`; it is declared `Box<any>`, and a
    // non-exported generic gets its (unexported) type so the signature can name it.
    const dts = dtsFor(`Type Box<T> {
  example: { value: T }
}
Generic Tag<T> {
  predicate(x, T) { return typeof x === 'object' && T(x.value) }
  declaration {
    value: T
  }
}
export function unbox(b: Box<int>, t: Tag<int>) { return 1 }`)
    expect(dts).toContain(
      'export declare function unbox(b: Box<any>, t: Tag<any>)'
    )
    expect(dts).not.toContain('Box_int')
    expect(diagnose(`${dts}\nunbox({ value: 1 }, { value: 2 })\n`)).toEqual([])
  })

  it('the harness resolves imports and reports a missing export — apparatus check', () => {
    // If `./shapes.js` did not resolve, every row above would pass on an `any` import.
    expect(
      diagnoseModules({
        'shapes.d.ts': 'export type A = number;',
        'use.d.ts': `import type { A, B } from './shapes.js'
export declare function f(a: A, b: B): void;
const n: string = 1 as A`,
      })
    ).toEqual([
      expect.stringContaining(
        "TS2305: Module '\"./shapes.js\"' has no exported member 'B'"
      ),
      expect.stringContaining('TS2322'),
    ])
  })
})

/**
 * An async function returns a Promise (#4590). The declared return type was the resolved
 * value's, so `export async function current(): Fix | null` was `current(): Fix | null`: a
 * TypeScript caller writing `await current()` got the right type by accident, and
 * `current().latitude` compiled. Async arrows and async methods the same. A return type that
 * is already a Promise is not wrapped twice, and an async GENERATOR is not a Promise at all.
 */
describe('async functions return a Promise in the .d.ts (#4590)', () => {
  const FIX = `export Type Fix {
  description: 'one position'
  example: { latitude: 0.0, longitude: 0.0, at: 0 }
}
export async function current(): Fix | null { return null }`

  it("the card's repro: Promise<Fix | null>", () => {
    const dts = dtsFor(FIX)
    expect(dts).toContain(
      'export declare function current(): Promise<Fix | null>;'
    )
    expect(
      diagnose(`${dts}
const lat: Promise<number | undefined> = current().then((f) => f?.latitude)
`)
    ).toEqual([])
    // The mistake the old declaration allowed must not compile.
    expect(diagnose(`${dts}\nconst bad = current().latitude\n`).join()).toMatch(
      /TS2339/
    )
  })

  it('async arrows, async methods and an unannotated async function', () => {
    const dts = dtsFor(`export const arrow = async (x: 0): '' => 'a'
export async function bare(x: 0) { return x }
export function plain(x: 0): 0 { return x }
export class Svc {
  async load(id: ''): 0 { return 1 }
  static async make(): '' { return 'a' }
}`)
    expect(dts).toContain(
      'export declare function arrow(x: number): Promise<string>;'
    )
    expect(dts).toContain(
      'export declare function bare(x: number): Promise<any>;'
    )
    expect(dts).toContain('export declare function plain(x: number): number;')
    expect(dts).toContain('load(id: string): Promise<number>;')
    expect(dts).toContain('static make(): Promise<string>;')
    expect(
      diagnose(`${dts}
const a: Promise<string> = arrow(1)
const b: Promise<number> = new Svc().load('x')
const c: Promise<string> = Svc.make()
const d: number = plain(1)
`)
    ).toEqual([])
    expect(
      diagnose(`${dts}\nconst n: number = new Svc().load('x')\n`)
    ).not.toEqual([])
  })

  it('a return type that is already a Promise is not wrapped again', () => {
    // `fromTS` writes `type Pending = Promise<string>` as a `// TS:` Type, and an async
    // function returning it as `:! Pending`: Promise<Pending> would be Promise<Promise<…>>.
    const dts = dtsFor(`export Type Pending {
  // TS: Promise<string>
}
export async function wait():! Pending { return 'x' }`)
    expect(dts).toContain('export declare function wait(): Pending;')
    expect(
      diagnose(
        `${dts}\nconst n: Promise<number> = wait().then((s) => s.length)\n`
      )
    ).toEqual([])
  })

  it('an async generator is not declared as a Promise', () => {
    const dts = dtsFor(`export async function* ticks(n: 0) { yield n }`)
    expect(dts).not.toContain('Promise<')
    expect(diagnose(dts)).toEqual([])
  })
})

/**
 * A member that admits `undefined` is OPTIONAL (#4591). `{ background: false | undefined }`
 * accepts an object without `background` at run time (example-kinds.test.ts: "T | undefined
 * optional"), but was declared `background: boolean | undefined`, a REQUIRED key, so a
 * TypeScript caller passing `{ reason: 'x' }` failed to compile. It is
 * `background?: boolean | undefined`: the `| undefined` stays because the runtime also accepts
 * an EXPLICIT `undefined`, which `?: boolean` alone refuses under
 * `exactOptionalPropertyTypes`. A `null` member is NOT optional (the runtime refuses a missing
 * one), and a member typed by a local Type that admits `undefined` is.
 */
describe('members that admit undefined are optional in the .d.ts (#4591)', () => {
  const LOC = `export Type LocationDeclaration {
  description: 'location, with the reason the player is shown'
  example: { reason: 'To record your walk', background: false | undefined, approximate: false | undefined }
}
export function show(loc: LocationDeclaration) { return 1 }`

  it("the card's repro: background?: boolean | undefined", () => {
    const dts = dtsFor(LOC)
    expect(dts).toContain(
      'export type LocationDeclaration = { reason: string; background?: boolean | undefined; approximate?: boolean | undefined };'
    )
    const ok = `show({ reason: 'x' })
show({ reason: 'x', background: true })
show({ reason: 'x', background: undefined })
const l: LocationDeclaration = { reason: 'x' }`
    expect(diagnose(`${dts}\n${ok}\n`)).toEqual([])
    // ...and under exactOptionalPropertyTypes, an explicit undefined (which the runtime
    // accepts) still compiles.
    expect(
      diagnose(`${dts}\n${ok}\n`, { exactOptionalPropertyTypes: true })
    ).toEqual([])
    // The required member is still required, and the member types still mean something.
    expect(diagnose(`${dts}\nshow({})\n`)).not.toEqual([])
    expect(
      diagnose(`${dts}\nshow({ reason: 'x', background: 1 })\n`)
    ).not.toEqual([])
  })

  it('inline object parameters, destructured members and list items', () => {
    const dts =
      dtsFor(`export function h(o: { x: 0, y: 0 | undefined }) { return 1 }
export function d({ a: 0, b: 0 | undefined }) { return 1 }
export function arr(xs: [{ v: 0 | undefined }]) { return 1 }`)
    expect(
      diagnose(`${dts}
h({ x: 1 })
d({ a: 1 })
arr([{}, { v: 2 }])
`)
    ).toEqual([])
    expect(diagnose(`${dts}\nh({ y: 1 })\n`)).not.toEqual([])
  })

  it('a member typed by a local Type that admits undefined is optional; a null one is not', () => {
    const dts = dtsFor(`Type Opt = '' | undefined
export Type T2 { example: { o: Opt, n: 0 } }
export Type N { example: { a: 0 | null } }`)
    expect(diagnose(`${dts}\nconst t: T2 = { n: 1 }\n`)).toEqual([])
    expect(diagnose(`${dts}\nconst n: N = {}\n`).join()).toMatch(/TS2741/)
  })

  it('dictionary-default members stay optional (pinned)', () => {
    const dts = dtsFor(
      `export function g(opts = { x: 0, y: { z: 0 } }) { return 1 }`
    )
    expect(diagnose(`${dts}\ng({})\ng({ y: {} })\ng()\n`)).toEqual([])
  })
})

/**
 * Documentation reaches the `.d.ts` (#4592). A Type's, Enum's, Union's, Generic's or
 * FunctionPredicate's description, and a function's `/*# … *\/` or `/** … *\/` block, became
 * nothing, so a TypeScript consumer's editor showed every declaration unexplained. Each is a
 * `/** … *\/` comment now, markdown and `@param` tags kept, and a `*\/` in the text is escaped:
 * unescaped, it would end the comment and leave the rest of the text as declarations.
 */
describe('documentation reaches the .d.ts as doc comments (#4592)', () => {
  const SRC = `export Type Point {
  description: 'a point on the plane'
  example: { x: 0, y: 0 }
}
export Type Even 'an even number' {
  example: 2
  predicate(x) { return x % 2 === 0 }
}
export Type Glob {
  description: 'a pattern like src/*/index.ts, whose */ must not end the comment'
  example: ''
}
export Enum Status 'request status' {
  Pending = 'pending'
  Done = 'done'
}
export Union Dir 'a compass direction' 'n' | 's'
export Type Count 'a count' = 0
export Type Greeting 'Hello'
export Generic Box<T> {
  description: 'a boxed value'
  predicate(x, T) { return T(x.value) }
}
export FunctionPredicate Fmt {
  description: 'formats a number'
  params: { n: 0 }
  returns: ''
}

/**
 * Adds two numbers.
 *
 * @param a - the first
 */
export function add(a: 0, b: 0): 0 { return a + b }

/*#
## Greets
Says hello to **name**.
*/
export function greet(name: 'x'): 'hi x' { return 'hi ' + name }

/** Doubles. */
export const double = (n: 0): 0 => n * 2

// a line comment is not documentation
export function plain(x: 0) { return x }
`

  it('every description and doc block becomes a doc comment', () => {
    const dts = dtsFor(SRC)
    for (const expected of [
      '/** a point on the plane */\nexport type Point =',
      '/** a point on the plane */\nexport declare const Point:',
      '/** an even number */\nexport type Even =',
      '/** request status */\nexport type Status =',
      '/** a compass direction */\nexport type Dir =',
      '/** a count */\nexport type Count = number;',
      '/** a boxed value */\nexport type Box<T> =',
      '/** formats a number */\nexport type Fmt =',
      '/**\n * Adds two numbers.\n *\n * @param a - the first\n */\nexport declare function add(',
      '/**\n * ## Greets\n * Says hello to **name**.\n */\nexport declare function greet(',
      '/** Doubles. */\nexport declare function double(',
    ])
      expect(dts).toContain(expected)
    expect(dts).toContain('whose *\\/ must not end the comment */')
    expect(dts).not.toMatch(/\*\/\nexport declare function plain/)
    // `Type Greeting 'Hello'` is the older example form: the string is its EXAMPLE.
    expect(dts).not.toContain('/** Hello */')
    expect(dts).toContain('export type Greeting = string;')
  })

  it('the file compiles, and TypeScript reads each comment as ONE doc comment', () => {
    const dts = dtsFor(SRC)
    expect(
      diagnose(
        `${dts}\nadd(1, 2)\ngreet('y')\ndouble(2)\nconst g: Glob = 'a'\n`
      )
    ).toEqual([])
    const file = ts.createSourceFile('d.ts', dts, ts.ScriptTarget.ES2022, true)
    const docOf = (name: string) => {
      const node = file.statements.find(
        (s: any) => s.name?.text === name
      ) as ts.Node
      return ts
        .getJSDocCommentsAndTags(node)
        .map((d) => ts.getTextOfJSDocComment((d as any).comment) ?? '')
        .join('\n')
    }
    expect(docOf('Glob')).toContain('must not end the comment')
    expect(docOf('add')).toContain('Adds two numbers.')
    expect(docOf('greet')).toContain('Says hello to **name**.')
  })
})

describe('functions in an example reach the .d.ts with their parameters (#4586)', () => {
  // tosijs-native's bridge, as #4586 asks to write it: the arrows' parameter examples and
  // return (the body, a `:!` return example, `Promise.resolve`, `async`) are recorded in the
  // transpile result's `typeExamples`, and the declaration states them. Before, a typed
  // arrow was refused, and an untyped one came out `(method: any, args: any) => null`.
  const src = `
export Type Bridge {
  description: 'a shell: call(method, args) and on(event, listener)'
  example: { call: (method: '', args: {}) => Promise.resolve(null), on: (event: '', listener: () => null) => () => null }
}
export function memoryStorage():! { getItem: (key: '') => null, setItem: (key: '', value: '') => null } {
  return { getItem: (k) => null, setItem: (k, v) => null }
}
export function makeApi():! { load: async (id: '') => ({ id: '' }), label: (n: 0):! '' => '' } {
  return { load: async (id) => ({ id }), label: (n) => String(n) }
}
export function use(b: Bridge):! 0 { return 1 }`

  it('declares the parameters and the return', () => {
    const dts = dtsFor(src)
    expect(dts).toContain(
      'call: (method: string, args: Record<string, any>) => Promise<null>'
    )
    expect(dts).toContain(
      'on: (event: string, listener: () => null) => () => null'
    )
    expect(dts).toContain(
      'memoryStorage(): { getItem: (key: string) => null; setItem: (key: string, value: string) => null }'
    )
    expect(dts).toContain('load: (id: string) => Promise<{ id: string }>')
    expect(dts).toContain('label: (n: number) => string')
  })

  it('compiles, and a TypeScript consumer is told about a wrong call', () => {
    const dts = dtsFor(src)
    expect(
      diagnose(`${dts}
declare const b: Bridge
const p: Promise<null> = b.call('open', { path: '/' })
const off: () => null = b.on('ready', () => null)
use({ call: () => Promise.resolve(null), on: () => () => null })
const s: null = memoryStorage().getItem('k')
const n: Promise<{ id: string }> = makeApi().load('x')
`)
    ).toEqual([])
    expect(
      diagnose(`${dts}\ndeclare const b: Bridge\nb.call(1, {})\n`).join()
    ).toMatch(/TS2345/)
    expect(diagnose(`${dts}\nmakeApi().label('x')\n`).join()).toMatch(/TS2345/)
  })
})

describe("a Type's alias is its example as the transpiler read it (#4586)", () => {
  // The alias used to come from re-reading the example in the source, a reader of its own:
  // it could not read an arrow with typed parameters, and an all-literal union, a closed set
  // at run time, was aliased `string`. A described default is pinned beside it: the re-read
  // once captured the DESCRIPTION, so `Quantity` was `string`.
  const src = `export Type Size = 'S' | 'M' | 'L'
export Type Quantity 'how many, never negative' = +0
export function pick(s: Size, q: Quantity):! '' { return s }`

  it('a literal union is a literal union, and a described default is its value', () => {
    const dts = dtsFor(src)
    expect(dts).toContain('export type Size = "S" | "M" | "L";')
    expect(dts).toContain('export type Quantity = number;')
    expect(diagnose(`${dts}\npick('M', 2)\n`)).toEqual([])
    expect(diagnose(`${dts}\npick('XL', 2)\n`).join()).toMatch(/TS2345/)
  })
})
