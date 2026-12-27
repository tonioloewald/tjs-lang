/**
 * A refused call leaves a trace in a built app (#5205).
 *
 * Emitted code reports a refusal through `globalThis.__tjs`, and nothing in a bundle installs
 * one: `Bun.build` with `tjsPlugin` does not, and neither did `configure()` from
 * `tjs-lang/runtime`, which set options no module read. So `errors()` was always empty,
 * `configure({ logTypeErrors: true })` did nothing, and an app whose dialogs were all refused
 * did nothing for a day with no sign of why.
 *
 * Every row BUILDS a bundle and runs it in a real `node`: the preload this suite runs under
 * installs a runtime, which is exactly what hides the defect.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { tjsPlugin } from '../bun-plugin/build-plugin'
import { Glob } from 'bun'

const RUNTIME = JSON.stringify(join(import.meta.dir, 'runtime.ts'))
let root = ''
let n = 0

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'tjs-unheard-'))
  writeFileSync(
    join(root, 'one.tjs'),
    `export function one(n: 0):! 0 { return n }\n`
  )
  writeFileSync(
    join(root, 'two.tjs'),
    `export function two(s: ''):! '' { return s }\n`
  )
  // A type that names something undefined, and an array handed to wasm that must be copied:
  // each is a warning the emitted code records, by a route of its own.
  writeFileSync(
    join(root, 'warns.tjs'),
    `const shapes = {}
export Type loose { example: { c: shapes.Typo } }
export wasm function total(a: Float32Array, n: i32): f64 {
  let acc = f32x4_splat(0.0)
  for (let i = 0; i < n; i += 4) {
    let off = i * 4
    acc = f32x4_add(acc, f32x4_load(a, off))
  }
  return f32x4_extract_lane(acc, 0)
}
`
  )
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

/** Bundle `body` as an app over the two modules, run it in node, and return what it printed. */
async function app(
  body: string,
  { sharedPrelude = false, imports = '', before = '' } = {}
) {
  const id = `app${n++}`
  writeFileSync(
    join(root, `${id}.ts`),
    `import { one } from './one.tjs'\nimport { two } from './two.tjs'\nimport { loose, total } from './warns.tjs'\n${
      imports && `import { ${imports} } from ${RUNTIME}\n`
    }const print = (v: unknown) => console.log(JSON.stringify(v))\n${body}\n`
  )
  const out = await Bun.build({
    entrypoints: [join(root, `${id}.ts`)],
    outdir: join(root, id),
    format: 'esm',
    target: 'node',
    plugins: [tjsPlugin({ sharedPrelude })],
  })
  expect(out.success).toBe(true)
  const p = Bun.spawnSync(
    ['node', '-e', `${before};import('./${id}/${id}.js')`],
    { cwd: root, stdout: 'pipe', stderr: 'pipe' }
  )
  const text = (b: Uint8Array) => new TextDecoder().decode(b).trim()
  return {
    out: text(p.stdout)
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line)),
    err: text(p.stderr),
    code: p.exitCode,
  }
}

for (const sharedPrelude of [false, true]) {
  const how = sharedPrelude ? 'one shared prelude' : 'inline preludes'
  describe(`a bundle nobody installed a runtime in (${how})`, () => {
    it('errors() and records() hold the refusals of every module, oldest first', async () => {
      const r = await app(
        `one('x'); two(5)
         print(errors().map((e) => e.path.split('.').pop()))
         print(records().length)
         print(getErrorCount())
         print(clearErrors().length)
         print(errors().length)`,
        {
          sharedPrelude,
          imports: 'errors, records, getErrorCount, clearErrors',
        }
      )
      expect(r.err).toBe('')
      expect(r.out).toEqual([['n', 's'], 2, 2, 2, 0])
    })

    it('configure({ logTypeErrors }) logs each one from there on', async () => {
      const r = await app(
        `one('early'); configure({ logTypeErrors: true }); one('x'); two(5)
         print(errors().length)`,
        { sharedPrelude, imports: 'configure, errors' }
      )
      expect(r.err.match(/\[TJS TypeError\]/g)?.length).toBe(2)
      expect(r.out).toEqual([3])
    })

    it('configure({ throwTypeErrors }) throws', async () => {
      const r = await app(
        `configure({ throwTypeErrors: true }); try { one('x'); print('returned') } catch { print('threw') }`,
        { sharedPrelude, imports: 'configure' }
      )
      expect(r.out).toEqual(['threw'])
    })

    it('a runtime installed late has what came before it, once', async () => {
      for (const install of [
        'installRuntime()',
        'globalThis.__tjs = createRuntime()',
      ]) {
        const r = await app(
          `one('x'); ${install}; two(5)
           print(globalThis.__tjs.errors().map((e) => e.path.split('.').pop()))
           print(globalThis.__tjs.errors().length)`,
          { sharedPrelude, imports: 'installRuntime, createRuntime' }
        )
        expect(r.out).toEqual([['n', 's'], 2])
      }
    })

    it('what is kept is bounded, and keeps the newest', async () => {
      const r = await app(
        `for (let i = 0; i < 1000; i++) one('v' + i)
         print(globalThis.__tjs_unread.length)
         print(errors().at(-1).received)`,
        { sharedPrelude, imports: 'errors' }
      )
      expect(r.out).toEqual([64, 'v999'])
    })

    it('the warnings emitted code records wait too, and are not refusals', async () => {
      const r = await app(
        `loose.check({ c: 1 }); total(new Float32Array(4), 4)
         print(records().map((r) => r.source + ' ' + r.severity))
         print(records()[0].message)
         print(errors().length)`,
        { sharedPrelude, imports: 'errors, records' }
      )
      expect(r.out[0]).toEqual(['type warning', 'wasm notice'])
      expect(r.out[1]).toContain('UNCHECKED')
      expect(r.out[2]).toBe(0)
    })

    it('recording never changes what the program does, even where it cannot record', async () => {
      const r = await app(
        `Object.freeze(globalThis); print(one('x') instanceof Error); print(one(3))`,
        { sharedPrelude }
      )
      expect(r.err).toBe('')
      expect(r.out).toEqual([true, 3])
    })
  })
}

describe('a page says so, once', () => {
  const refusals = `one('x'); two(5); one('y')`

  it('the first refusal nothing listens for is printed, with how to see the rest', async () => {
    for (const before of [
      'globalThis.document = {}',
      'globalThis.WorkerGlobalScope = class {}',
    ]) {
      const r = await app(refusals, { before })
      expect(r.err.match(/\[TJS\]/g)?.length).toBe(1)
      expect(r.err).toContain('logTypeErrors')
      expect(r.err).toContain('got string')
    }
  })

  it('not in a program run from a terminal, whose stderr is its user’s', async () => {
    expect((await app(refusals)).err).toBe('')
  })

  it('and not once a runtime is installed or configured', async () => {
    const before = 'globalThis.document = {}'
    for (const call of ['installRuntime()', 'configure({ trackErrors: true })'])
      expect(
        (
          await app(`${call}; ${refusals}`, {
            before,
            imports: 'installRuntime, configure',
          })
        ).err
      ).toBe('')
  })
})

describe('configure() reaches the runtime that is listening', () => {
  it('one installed by ANOTHER copy of tjs-lang is configured too', async () => {
    // Two bundles, each with its own copy of the runtime module: the page's first installed
    // it, the second's `configure()` used to set options only its own copy could read.
    await app(`installRuntime(); globalThis.first = one`, {
      imports: 'installRuntime',
    })
    const first = `app${n - 1}`
    const r = await app(
      `await import(${JSON.stringify(join(root, first, `${first}.js`))})
       configure({ throwTypeErrors: true })
       try { globalThis.first('x'); print('returned') } catch { print('threw') }`,
      { imports: 'configure' }
    )
    expect(r.out.at(-1)).toBe('threw')
  })

  it('an instance’s own setting still wins over the module’s (#4118)', async () => {
    const r = await app(
      `globalThis.__tjs = createRuntime()
       globalThis.__tjs.configure({ throwTypeErrors: false })
       configure({ throwTypeErrors: true })
       try { one('x'); print('returned') } catch { print('threw') }`,
      { imports: 'configure, createRuntime' }
    )
    expect(r.out).toEqual(['returned'])
  })
})

it('nothing emitted reports straight to the global runtime, which may not be there', async () => {
  const sources: string[] = []
  for await (const f of new Glob('emitters/*.ts').scan(import.meta.dir))
    if (!f.endsWith('.test.ts')) {
      const text = await Bun.file(join(import.meta.dir, f)).text()
      // Every reporter reads the installed runtime's `record`, and has an answer for none.
      for (const m of text.matchAll(/\?\.record\?\.\(/g))
        sources.push(`${f}:${text.slice(0, m.index).split('\n').length}`)
    }
  expect(sources).toEqual([])
})
