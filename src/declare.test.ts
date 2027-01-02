/**
 * What TypeScript is told of a module, by asking TypeScript.
 */
import { describe, expect, it } from 'bun:test'
import { Glob } from 'bun'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { declare } from './declare'
import { Refused } from './read'

const ROOT = join(import.meta.dir, '..')
const libs = new Map<string, ts.SourceFile | undefined>()

/** What TypeScript says of some files, each as `file:line message`. */
function problems(
  files: Record<string, string>,
  more: ts.CompilerOptions = {}
) {
  const options: ts.CompilerOptions = {
    strict: true,
    noEmit: true,
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    types: [],
    lib: ['lib.esnext.d.ts', 'lib.dom.d.ts'],
    ...more,
  }
  const host = ts.createCompilerHost(options)
  const own = (name: string) => files[name.replace(/^\/its\//, '')]
  const { getSourceFile, fileExists, readFile } = host
  host.getCurrentDirectory = () => '/its'
  const { directoryExists } = host
  host.directoryExists = (name) =>
    name === '/its' || !!directoryExists?.call(host, name)
  host.fileExists = (name) => own(name) !== undefined || fileExists(name)
  host.readFile = (name) => own(name) ?? readFile(name)
  host.getSourceFile = (name, how) => {
    const text = own(name)
    if (text !== undefined) return ts.createSourceFile(name, text, how, true)
    // The same each time, and slow to read.
    if (!libs.has(name)) libs.set(name, getSourceFile.call(host, name, how))
    return libs.get(name)
  }
  const program = ts.createProgram(
    Object.keys(files).map((name) => `/its/${name}`),
    options,
    host
  )
  return ts.getPreEmitDiagnostics(program).map((one) => {
    const line = one.file?.getLineAndCharacterOfPosition(one.start!).line ?? -1
    return `${one.file?.fileName.slice(5)}:${
      line + 1
    } ${ts.flattenDiagnosticMessageText(one.messageText, ' ')}`
  })
}

/** The declarations of a one-line module, without what each has. */
const said = (source: string) =>
  declare(source)
    .replace(/^\/\*\*.*\*\/\n/gm, '')
    .replace(/\nexport \{\};\n$/, '')

describe('what is said of', () => {
  it.each<[string, string]>([
    // Parameters, and each kind of example.
    [
      "f(a: 'Ada', b: 3, c: true, d: -1.5)",
      'f(a: string, b: number, c: boolean, d: number): any',
    ],
    ['f(a, b = 3, ...c)', 'f(a: any, b?: number, ...c: any[]): any'],
    ["f(a = 'x', b: 3)", 'f(a: string | undefined, b: number): any'],
    ['f(a = 3 whole?)', 'f(a?: number): any'],
    [
      "f(a: 'x' | null, b: 3 | null)",
      'f(a?: string | null | undefined, b?: number | null | undefined): any',
    ],
    [
      "f(a: 'x' | null, b: 3)",
      'f(a: string | null | undefined, b: number): any',
    ],
    ["f(a: 'x' | 3 | 4)", 'f(a: string | number): any'],
    [
      "f(a: { ['x']: 3 }, b: { ['x']: 3, ['y']: 'z' | null } | null)",
      'f(a: Record<string, number>, b?: Record<string, number | string | null | undefined> | null | undefined): any',
    ],
    [
      "f(a = { ['x']: 3, ['y']: 'z' }, b = { [d]: 3, y: 4 }, c = { [d]: 1 })",
      'f(a?: Record<string, number | string>, b?: Record<string, any>, c?: Record<string, any>): any',
    ],
    ['f(a: null!!)', 'f(a: any): any'],
    ["f(...a: ['x'])", 'f(...a: string[]): any'],
    ["f(a: [3, 'x'], b: []!!)", 'f(a: (number | string)[], b: any[]): any'],
    [
      "f(a: { b: 3, 'c d': 'x' | null })",
      'f(a: { b: number; "c d"?: string | null | undefined }): any',
    ],
    [
      'f(a: [{ b: 3 | null }], c: {}!!)',
      'f(a: { b?: number | null | undefined }[], c: Record<string, any>): any',
    ],
    [
      'f({ a }: { a: 1 }, [b]: [2])',
      'f(its: { a: number }, its$: number[]): any',
    ],
    [
      'f(a = { b: 1, c: [] }, d = () => 1, e = [1, 2], g = -1, h = `x`, i = !0, j = new Date())',
      'f(a?: { b: number; c: any[] }, d?: (...given: any[]) => any, e?: number[], g?: number, h?: string, i?: boolean, j?: any): any',
    ],
    // What comes back.
    ["f(): 'x' | null", 'f(): string | null | undefined'],
    ['f(): [[1]]', 'f(): number[][]'],
    ["f(): { ['x']: { y: 1 } }", 'f(): Record<string, { y: number }>'],
    [
      "f(): { y: 1 } | { ['x']: 2 }",
      'f(): { y: number } | Record<string, number>',
    ],
  ])('%s', (line, types) => {
    const rule = line.includes('whole?') ? '\nfunction whole?(n) { }' : ''
    expect(said(`export function ${line} {}${rule}`)).toBe(
      `export declare function ${types};`
    )
  })

  it.each<[string, string]>([
    [
      'export async function f(): 3 {}',
      'export declare function f(): Promise<number>;',
    ],
    [
      'export async function* f() {}',
      'export declare function f(): AsyncGenerator<any, any, any>;',
    ],
    [
      'export const f = (a: 3): 3 => a',
      'export declare function f(a: number): number;',
    ],
    [
      'function f(a: 3) {}\nexport { f, f as g }',
      'declare function f(a: number): any;\nexport { f, f as g };',
    ],
    [
      'export default function f(a: 3) {}',
      'declare function f(a: number): any;\nexport { f as default };',
    ],
    [
      'export default (a: 3) => a',
      'declare function it(a: number): any;\nexport { it as default };',
    ],
    [
      'const it = 3\nexport default { it: 3 }',
      'declare const it$: { it: number };\nexport { it$ as default };',
    ],
    [
      "export const user: { name: 'Ada' } = JSON.parse(text)",
      'export declare const user: { name: string };',
    ],
    [
      "export const a = 3, b = ['x'], c = f(), d = null",
      'export declare const a: number;\nexport declare const b: string[];\nexport declare const c: any;\nexport declare const d: any;',
    ],
    [
      'export const { a, b: [c], ...d } = e',
      'export declare const a: any;\nexport declare const c: any;\nexport declare const d: any;',
    ],
    ['export let a', 'export declare let a: any;'],
    ['export const a = [1, f()]', 'export declare const a: any[];'],
    [
      'export const a = { b: 3, c(d: 1): 2 {}, get e(): 3 {}, f: (g) => g }',
      'export declare const a: { b: number; c: (d: number) => number; e: number; f: (g: any) => any };',
    ],
    [
      'export const a = { ...b }, c = { [d]: 1 }',
      'export declare const a: Record<string, any>;\nexport declare const c: Record<string, any>;',
    ],
    [
      "export * from './a.tjs'\nexport * as b from './b.js'\nexport { c, default as d } from 'e.tjs'",
      'export * from "./a.js";\nexport * as b from "./b.js";\nexport { c, default as d } from "e.tjs";',
    ],
    [
      "import a, { b as c } from './a.tjs'\nimport * as d from 'd'\nexport { a, c, d }",
      'import a from "./a.js";\nimport { b as c } from "./a.js";\nimport * as d from "d";\nexport { a, c, d };',
    ],
    // A rule, which TypeScript can name only in quotes.
    [
      'export function whole?(n: 3) {}',
      'declare function whole(n: number): boolean;\nexport { whole as "whole?" };',
    ],
    [
      'const whole = 3\nexport function whole?(n: 3) {}',
      'declare function whole$(n: number): boolean;\nexport { whole$ as "whole?" };',
    ],
    [
      "import { uuid? } from './a.tjs'\nexport { uuid? }\nexport function f(a: uuid?) {}",
      'import { "uuid?" as uuid } from "./a.js";\nexport { uuid as "uuid?" };\nexport declare function f(a: any): any;',
    ],
    [
      "function id?(a: 'x') {}\nexport function f(a: id?, b: 3 id?) {}",
      'export declare function f(a: string, b: number): any;',
    ],
    // Classes.
    [
      'class A {}\nexport class B extends A {}\nexport { A }',
      'declare class A {}\nexport declare class B extends A {}\nexport { A };',
    ],
    [
      'export class B extends A {}\nexport class A {}',
      'declare class A {}\nexport declare class B extends A {}\nexport { A };',
    ],
    [
      "import { A } from './a.tjs'\nexport class B extends A {}",
      'import { A as A } from "./a.js";\nexport declare class B extends A {}',
    ],
    [
      'export class B extends mixed(A) {}',
      'declare const B$base: any;\nexport declare class B extends B$base {}',
    ],
  ])('%s', (source, types) => {
    expect(said(source)).toBe(types)
  })

  it('a class: its members, and what its constructor gives it', () => {
    expect(
      said(`export class Box {
  static count = 0
  label
  #own = 1
  'a b' = 'x'
  constructor(w: 3, label) { this.w = w; this.label = label; this.w = 4; this['x'] = 1; w.h = 2; other() }
  get area(): 9 {}
  set area(to: 9) {}
  grow(by: 2): { w: 5 } {}
  #hidden() {}
  static of(w = 3) {}
  [Symbol.iterator]() {}
  [computed]() {}
}`).replace(/^ {2}\/\*\*.*\n/gm, '')
    ).toBe(`export declare class Box {
  static count: number;
  label: any;
  "a b": string;
  constructor(w: number, label: any);
  get area(): number;
  set area(to: number);
  grow(by: number): { w: number };
  static of(w?: number): any;
  [Symbol.iterator](): any;
  w: any;
}`)
  })
})

it('a first line is shown without its comments, also where a default’s rule is all it has', () => {
  expect(
    declare(
      'function whole?(n: 3) { return true }\nexport function f(a = /* why */ 3 whole?, // so\n  b = 1) { }'
    )
  ).toContain('/** `f(a = 3 whole?, b = 1)` */')
})

it('what goes out is found wherever it stands in a line', () => {
  const text = declare('const x = 1; export const y = 2; export class C { }')
  expect(text).toContain('export declare const y: number')
  expect(text).toContain('export declare class C')
})

it('a function has its comment and its first line above it', () => {
  const source = `/** The file's own. */

/**
 * How much they cost.
 *
 * @see prices
 */
export function seats(count: 3 whole?, // how many
  price: 12.5): 37.5 {}

/** not this one */

export const f = (a: '*/') => a
/** A box. */
export class Box {
  /** Its size. */
  get size(): 3 {}
  plain(a) {}
}
/* no */
export const a = 3
function whole?(n) { }`
  expect(declare(source)).toBe(`/**
 * How much they cost.
 *
 * @see prices
 *
 * \`seats(count: 3 whole?, price: 12.5): 37.5\`
 */
export declare function seats(count: number, price: number): number;
/** \`f(a: '*\\/')\` */
export declare function f(a: string): any;
/** A box. */
export declare class Box {
  /**
   * Its size.
   *
   * \`size: 3\`
   */
  get size(): number;
  plain(a: any): any;
}
export declare const a: number;
export {};
`)
})

it('what one of several records has can be asked of each, in what comes back', () => {
  const a = `
export function choices(n: 2): [{ value: 1, lang: null | 'fr' }, { value: 2 }] {
  return [{ value: 1 }, { value: 2 }].slice(0, n)
}
export function read(text: 'x'): { value: 3 } | { error: 'no' } { return { value: 3 } }
export function take(one: { a: 1 } | { b: 'x' }): true { return true }
export const known: { a: 1 } | { b: 'x' } = { a: 1 }
export const all = [{ a: 1 }, { a: 2, b: 'x' }]
`
  const b = `
import { all, choices, known, read, take } from './a'
const langs: (string | null | undefined)[] = choices(2).map((one) => one.lang)
const error: string | undefined = read('x').error
const b: (string | undefined)[] = [known.b, all[0].b]
// Which of them it is, is asked of what it holds, and not by whether the name is in it.
const it = read('x')
const its: number | string = it.error === undefined ? it.value : it.error
// @ts-expect-error
if ('error' in it) it.error.length
// One with both names is let in by TJS.
take({ a: 1, b: 5 as any as string })
const both = { a: 1, b: 5 }
take(both)
// @ts-expect-error: none of them has it
read('x').errors
`
  expect(problems({ 'a.d.ts': declare(a), 'b.ts': b })).toEqual([])
})

it('a name that is read and set is one field, and a list with a spread names nothing else', () => {
  expect(
    said(
      'export const a = { get b(): 3 { return 3 }, set b(c: 3) { }, set d(e) { }, get d(): 4 { return 4 }, set g(h) { }, i: 1, i: true }'
    )
  ).toBe(
    'export declare const a: { b: number; d: number; g: any; i: boolean };'
  )
  expect(said('export const a = [{ ...b }, { c: 1 }]')).toBe(
    'export declare const a: (Record<string, any> | { c: number })[];'
  )
})

it('TypeScript holds a caller to it', () => {
  const library = `
import { whole? } from './rules.tjs'
export { whole? }
export function seats(count: 3 whole?, price: 12.5, note: 'x' | null): 37.5 { return count * price }
export function find(all: [{ id: 'a', size: 3 | null }], options = { deep: true }): { id: 'a' } | null { return all[0] }
export async function load(id: 'a'): ['x'] { return [id] }
export class Box extends HTMLElement {
  constructor(w: 3) { super(); this.w = w }
  get area(): 9 { return 9 }
  static of(w: 3): { area: 9 } { return new Box(w) }
}
export const api = { save(text: 'a', twice = false): true { return twice } }
export default (a: 1): 'x' => 'x'
`
  const files = {
    'rules.d.ts': declare('export function whole?(n: 3) { return n % 1 == 0 }'),
    'library.d.ts': declare(library),
    'caller.ts': `
import one, { seats, find, load, Box, api, 'whole?' as whole } from './library.js'
const cost: number = seats(3, 12.5)
seats(3, 12.5, null); seats(3, 12.5, 'aisle'); seats(3, 12.5, undefined)
const id: string | undefined = find([{ id: 'a' }, { id: 'b', size: 2 }])?.id
find([], { deep: false })
interface Entry { id: string }
const entries: Entry[] = []
find(entries)
const texts: Promise<string[]> = load('a')
const box = new Box(3)
document.body.append(box)
const area: number = box.area + Box.of(3).area + box.w
const done: boolean = api.save('a') && api.save('a', true) && whole(3)
const text: string = one(1)
// @ts-expect-error
seats('3', 12.5)
// @ts-expect-error
seats(3)
// @ts-expect-error
find([{ size: 3 }])
// @ts-expect-error
find([], { deep: 'x' })
// @ts-expect-error
find([]).id
// @ts-expect-error
const wrong: number = load('a')
// @ts-expect-error
box.area = 3
// @ts-expect-error
api.save(3)
// @ts-expect-error
one('1')
export { cost, id, texts, area, done, text, wrong }
`,
  }
  expect(problems(files)).toEqual([])
  expect(
    problems({
      ...files,
      'caller.ts': files['caller.ts'].replace(
        '// @ts-expect-error\nseats(3)',
        'seats(3)'
      ),
    })
  ).toHaveLength(1)
}, 30_000)

it('is TypeScript, for the modules installed here', () => {
  const files: Record<string, string> = {}
  for (const file of [
    ...new Glob('node_modules/**/*.{js,mjs}').scanSync(ROOT),
  ].sort()) {
    const source = readFileSync(join(ROOT, file), 'utf8')
    if (source.length > 100_000 || !/^(import|export)\b/m.test(source)) continue
    try {
      files[`${Object.keys(files).length}.d.ts`] = `// ${file}\n${declare(
        source
      )}`
    } catch (error) {
      if (!(error instanceof Refused)) throw error
    }
  }
  expect(Object.keys(files).length).toBeGreaterThan(500)
  // What they import isn't there, and what they extend is a class of it.
  const own = problems(files).filter(
    (one) => !/Cannot find (module|name)/.test(one)
  )
  expect(own.slice(0, 20)).toEqual([])
}, 60_000)
