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
  // modules, so in strict mode: node reads a bundle with no export as a sloppy script, where a
  // write to a frozen global is silent and the row about one could not fail
  writeFileSync(join(root, 'package.json'), '{"type":"module"}')
  writeFileSync(
    join(root, 'one.tjs'),
    `export function one(n: 0):! 0 { return n }\n`
  )
  writeFileSync(
    join(root, 'two.tjs'),
    `export function two(s: ''):! '' { return s }\n`
  )
  // A function that takes a callback of a declared shape, and two callbacks of another.
  writeFileSync(
    join(root, 'calls.tjs'),
    `export function apply(fn: (x: 0) => 0) { return fn(1) }
export function label(s: ''):! 0 { return 1 }
export function counts(n: 0):! '' { return 'one' }
`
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
    `import { one } from './one.tjs'\nimport { two } from './two.tjs'\nimport { loose, total } from './warns.tjs'\nimport { apply, label, counts } from './calls.tjs'\n${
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
         two(5)
         print(globalThis.__tjs_unread.length)
         print(errors().at(-1).path.replace(/.*:/, ''))`,
        { sharedPrelude, imports: 'errors' }
      )
      expect(r.out).toEqual([64, 'two.s'])
    })

    it('a callback refused for its shape is a refusal like any other', async () => {
      const r = await app(
        `apply(label); apply(counts)
         print(errors().map((e) => e.path.replace(/.*:/, '')))
         configure({ logTypeErrors: true }); apply(label)
         configure({ throwTypeErrors: true })
         try { apply(counts); print('returned') } catch { print('threw') }`,
        { sharedPrelude, imports: 'configure, errors' }
      )
      expect(r.out).toEqual([['apply.fn(arg0)', 'apply.fn(return)'], 'threw'])
      expect(r.err.match(/\[TJS TypeError\]/g)?.length).toBe(2)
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

describe('configure() and the readers speak of the runtime that is listening', () => {
  /** A page's first bundle, which installed its own copy of the runtime, loaded by a second. */
  const withFirst = async (body: string, imports: string) => {
    await app(
      `installRuntime(); globalThis.first = one; globalThis.wrapped = wrap(
        (x) => x, { params: { x: { type: 'number', required: true } } })`,
      {
        imports: 'installRuntime, wrap',
      }
    )
    const first = `app${n - 1}`
    return app(
      `one('before')
       await import(${JSON.stringify(join(root, first, `${first}.js`))})
       ${body}`,
      { imports }
    )
  }

  it('one installed by ANOTHER copy of tjs-lang is configured too', async () => {
    const r = await withFirst(
      `configure({ throwTypeErrors: true })
       try { globalThis.first('x'); print('returned') } catch { print('threw') }`,
      'configure'
    )
    expect(r.out.at(-1)).toBe('threw')
  })

  it('and read, with what came before it', async () => {
    const r = await withFirst(
      `globalThis.first('x'); two(5)
       print(errors().map((e) => e.path.replace(/.*:/, '')))
       print([records().length, getErrorCount(), globalThis.__tjs.errors().length])
       print(clearErrors().length)
       print([errors().length, globalThis.__tjs.errors().length])`,
      'errors, records, getErrorCount, clearErrors'
    )
    expect(r.out).toEqual([['one.n', 'one.n', 'two.s'], [3, 3, 3], 3, [0, 0]])
  })

  it("but one copy's `safety` does not switch off another's checks", async () => {
    const r = await withFirst(
      `configure({ safety: 'none' })
       print(globalThis.wrapped('x') === 'x')`,
      'configure'
    )
    expect(r.out.at(-1)).toBe(false) // refused, not run
  })

  it('a createRuntime() installed as the global is read too', async () => {
    const r = await app(
      `one('a'); print(errors().length)
       globalThis.__tjs = createRuntime()
       two(5); print([errors().length, globalThis.__tjs.errors().length])`,
      { imports: 'createRuntime, errors' }
    )
    expect(r.out).toEqual([1, [2, 2]])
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

  // This runtime under another name, or with something round it: configure() went to the
  // installed one's configure(), which was itself.
  for (const [what, install] of [
    ['a spread of it', '{ ...runtime }'],
    ['a Proxy of it', 'new Proxy(runtime, {})'],
    ['an object derived from it', 'Object.create(runtime)'],
    [
      'one that wraps its methods',
      `{ ...runtime,
         configure: (o) => runtime.configure(o),
         record: (e) => runtime.record(e),
         errors: () => runtime.errors() }`,
    ],
  ])
    it(`${what} is configured and read once`, async () => {
      const r = await app(
        `globalThis.__tjs = ${install}
         configure({ throwTypeErrors: true })
         try { one('x'); print('returned') } catch { print('threw') }
         print([errors().length, getErrorCount()])`,
        { imports: 'runtime, configure, errors, getErrorCount' }
      )
      expect(r.err).toBe('')
      expect(r.out).toEqual(['threw', [1, 1]])
    })

  it('one that wraps it is asked once, not until the stack runs out', async () => {
    const r = await app(
      `let asked = 0
       globalThis.__tjs = { ...runtime, errors: () => (asked++, errors()) }
       one('x'); print([errors().length, asked])`,
      { imports: 'runtime, errors' }
    )
    expect(r.out).toEqual([[1, 1]])
  })

  it('record() never throws, whatever it is given', async () => {
    const r = await app(
      `const long = 'm'.repeat(600)
       const given = [new Error(long), 'a thrown string', { code: 1 }, null, 5,
         new MonadicError(long), new Proxy(new Error('p'), { get() { throw new Error('no') } }),
         Object.assign(new MonadicError('m', 'p'), { path: { toString() { throw new Error('no') } } })]
       const rt = createRuntime()
       for (const error of given) {
         record({ source: 'app', severity: 'error', message: long, error })
         rt.record({ source: 'app', severity: 'error', message: long, error })
       }
       Error.prepareStackTrace = () => { throw new Error('no') }
       print(one('x') instanceof Error)
       print([records().length, rt.records().length, errors().length > 0])
       print(records()[0].error === given[0] && records()[0].message === long)
       const unreadable = new MonadicError('its message', 'p')
       Object.defineProperty(unreadable, 'stack', { get() { throw new Error('no') } })
       record({ source: 'app', severity: 'error', message: 'its message', error: unreadable })
       print(errors().at(-1).message)`,
      {
        imports: 'record, records, errors, createRuntime, MonadicError',
      }
    )
    expect(r.err).toBe('')
    // an app's own entry is kept as it gave it; only a type error is reduced to text
    expect(r.out.slice(0, 3)).toEqual([true, [9, 8, true], true])
    // and a refusal whose frames cannot be read still says what it was
    expect(r.out[3]).toBe('its message')
  })

  it("an app's own record is its own, whatever its fields are called", async () => {
    const r = await app(
      `const rt = createRuntime()
       const given = [
         ...['card declined', 5, true, null, { code: 'card_declined' }].map((refused) =>
           ({ source: 'app', severity: 'error', message: 'm', refused })),
         'some text', 7, null, undefined,
         { source: 'app', severity: 'notice', get message() { throw new Error('no') } },
         { get source() { throw new Error('no') }, severity: 'error', message: 'its own' },
         Object.defineProperty({ message: 'm' }, 'severity', { enumerable: true, get() { throw new Error('no') } }),
       ]
       for (const entry of given) {
         record(entry); rt.record(entry)
         records(); rt.records(); errors(); records({ source: 'app' })
       }
       print([records().length, errors().length, rt.records().length, rt.errors().length])
       print(records().slice(0, 7).map((x) => x.refused ?? x.message))
       print(records()[10].message)
       print([clearRecords().length, records().length, rt.clearRecords().length, rt.records().length])`,
      { imports: 'record, records, errors, clearRecords, createRuntime' }
    )
    expect(r.err).toBe('')
    expect(r.out).toEqual([
      [12, 0, 12, 0],
      [
        'card declined',
        5,
        true,
        'm',
        { code: 'card_declined' },
        'some text',
        '7',
      ],
      'its own',
      [12, 0, 12, 0],
    ])
  })

  it("a refusal an app records under its own message keeps the refusal's too", async () => {
    const r = await app(
      `configure({ callStacks: true })
       const refused = one('x')
       clearRecords()
       const mine = new MonadicError('its text', 'a.b', 'integer', 'string', ['main', 'save'], 'why')
       const rt = createRuntime()
       for (const keep of [record, rt.record])
         keep({ source: 'app', severity: 'error', message: 'order 17 was not saved', error: mine,
           stack: 'not a list', data: { order: 17 } })
       for (const read of [records, rt.records]) {
         const [x] = read()
         print([x.message, x.data, x.error.message, x.error.path, x.error.expected, x.error.actual,
           x.error.callStack, x.error.reason, x.error.stack.includes('its text')])
       }`,
      {
        imports:
          'configure, record, records, clearRecords, createRuntime, MonadicError',
      }
    )
    expect(r.err).toBe('')
    const kept = [
      'order 17 was not saved',
      { order: 17 },
      'its text',
      'a.b',
      'integer',
      'string',
      ['main', 'save'],
      'why',
      true,
    ]
    expect(r.out).toEqual([kept, kept])
  })

  it('a stand-in that knows none of it, and a frozen global, are left alone', async () => {
    for (const before of [
      'globalThis.__tjs = {}',
      'globalThis.__tjs = { record() { throw new Error("no") }, errors() { throw new Error("no") } }',
      'Object.freeze(globalThis)',
    ]) {
      const r = await app(
        `${before}; configure({ logTypeErrors: true })
         print(one('x') instanceof Error); print(Array.isArray(errors()))`,
        { imports: 'configure, errors' }
      )
      expect([before, r.err, r.out]).toEqual([before, '', [true, true]])
    }
  })
})

/**
 * Every place a type error is BUILT, in the runtime and in what the emitter writes, hands it to a
 * `refuse`, which attaches the value, records, logs and throws. One returned directly (a callback
 * of the wrong shape was) is silent, whatever is configured.
 */
it('every type error a check builds goes through refuse', async () => {
  for (const [file, refused, others] of [
    ['runtime.ts', 4, ['=']], // `shown`: the error a reader of the records is given
    ['emitters/js.ts', 3, []],
  ] as const) {
    const text = (await Bun.file(join(import.meta.dir, file)).text()).replace(
      /^\s*(\*|\/\/).*$/gm,
      ''
    )
    const before = [...text.matchAll(/new MonadicError\(/g)].map((m) =>
      text
        .slice(0, m.index)
        .match(/\S+\s*$/)![0]
        .trim()
    )
    const through = before.filter((b) => /refuse\($/i.test(b))
    expect([file, through.length]).toEqual([file, refused])
    expect(
      before.filter((b) => !/refuse\($/i.test(b)).map((b) => b.slice(-6))
    ).toEqual([...others])
  }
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
