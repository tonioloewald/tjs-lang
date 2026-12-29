/**
 * TypeScript 6 begins everything it writes with `"use strict"`, and the converter has it write
 * fragments: each function body, getter and field came back with one, in the middle of the module,
 * and the file did not parse (#4024, from tosijs-ui, which was held at TypeScript 5.9 by it).
 *
 * The installed compiler is 5.x, which does the same when `alwaysStrict` is on, so that is made its
 * default here. Checked by hand against 6.0.3 on 2026-12-29. (TypeScript 7's package has no
 * `transpileModule`: the converter can't run on it at all.)
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { pathToFileURL } from 'url'
import { fromTS } from './emitters/from-ts'
import { tjs } from './index'

type Convert = (source: string) => string
const convert: Convert = (source) => fromTS(source, { emitTJS: true }).code

const dir = mkdtempSync(join(tmpdir(), 'from-ts-strict-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

/** The converter, built from this source over a `typescript` that writes as version 6 does. */
let with6: Convert
/** What that compiler writes for a fragment. */
let written: (text: string) => string
beforeAll(async () => {
  const stand = join(dir, 'typescript.ts')
  writeFileSync(
    stand,
    `import real from ${JSON.stringify(require.resolve('typescript'))}
export default { ...real, transpileModule: (text, options) => real.transpileModule(text, {
  ...options, compilerOptions: { alwaysStrict: true, ...options.compilerOptions } }) }`
  )
  const built = await Bun.build({
    entrypoints: [join(import.meta.dir, 'emitters', 'from-ts.ts'), stand],
    target: 'bun',
    outdir: join(dir, 'out'),
    naming: '[name].[ext]',
    plugins: [
      {
        name: 'typescript-6',
        setup: (b) =>
          void b.onResolve({ filter: /^typescript$/ }, () => ({ path: stand })),
      },
    ],
  })
  expect(built.success).toBe(true)
  const load = (name: string) =>
    import(pathToFileURL(join(dir, 'out', name)).href)
  const converter = await load('from-ts.js')
  const compiler = (await load('typescript.js')).default
  with6 = (source) => converter.fromTS(source, { emitTJS: true }).code
  written = (text) =>
    compiler.transpileModule(text, { compilerOptions: {} }).outputText
}, 60_000)

const SOURCE = `interface P { x: number }
const add = (a: number, b: number): number => a + b
class C { private n = 1; private s = 'a'; get v(): number { return this.n } m(k: number): string { return this.s + k } }
// a comment first
function f(a: number): number { /* and here */ return a as number }
export const r: P = { x: add(1, 2) }
export const got = [r.x, new C().v, new C().m(2), f(3)]`

describe('a compiler that writes "use strict" before everything', () => {
  it('converts to the same TJS, which runs', () => {
    // apparatus: it does write it
    expect(written('1')).toMatch(/^"use strict";/)
    const after = with6(SOURCE)
    expect(after).toBe(convert(SOURCE))
    expect(after).not.toContain('use strict')
    const { code } = tjs(after, { runTests: false })
    expect(
      new Function(`${code.replace(/^export /gm, '')}\nreturn got`)()
    ).toEqual([3, 1, 'a2', 3])
  })

  it("keeps the source's own, once", () => {
    for (const source of [
      `function own(a: any) { 'use strict'; return a as number }`,
      `function own(a: any) { "use strict"\n return a as number }`,
      `function own(a: any) { /* why */ 'use strict'; return a as number }`,
    ]) {
      expect(convert(source).match(/use strict/g)).toHaveLength(1)
      expect(with6(source)).toBe(convert(source))
    }
  })

  it('and text that only mentions it is left alone', () => {
    const source = `const say = (a: string): string => 'use strict' + a\nexport const got = say('!')`
    expect(with6(source)).toBe(convert(source))
  })
})
