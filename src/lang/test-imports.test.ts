/**
 * A module's transpile-time tests can call what it imports (#40).
 *
 * The harness runs the module as a function body, where `import` cannot resolve, so every
 * imported name was unbound: a signature example calling an imported `clamp` was
 * INCONCLUSIVE ("clamp is not defined"), and a WRONG example in any module with an import
 * passed the build. Most real modules import something.
 *
 * With a loader from the host (`ModuleLoader.loadSource`), relative imports are now read,
 * transpiled with their own tests off, evaluated each in its own scope, and bound; with the
 * loader's `host` option (what the CLI and the Bun plugins use), `.ts`, `.js` and packages are
 * loaded the way Bun or Node loads them (#4583). Everything the loader cannot provide stays
 * unbound, so the tests that use it cannot run (inconclusive, never a transpile error:
 * PRINCIPLES.md, "more, never illegal"), and the message says which import and why.
 *
 * Most rows build a real `ModuleLoader` over an in-memory filesystem and go through the public
 * `tjs()` entry, which is the path the CLI and the Bun plugins take. The loader is configured as
 * `moduleLoaderFor` configures it for a source that does not mention `wasm`
 * (`composeWasm: false`): composition parses every imported module, which is its own subject.
 * The `host` rows need real files, since the host reads them itself.
 */
import { describe, it, expect, afterEach } from 'bun:test'
import { tjs } from './index'
import {
  ModuleLoader,
  inMemoryFileSystem,
  moduleLoaderFor,
} from './module-loader'
import {
  collectTestImports,
  MAX_TEST_IMPORT_BYTES,
  MAX_TEST_IMPORT_MODULES,
} from './test-imports'
import { stripModuleSyntax } from './emitters/js-tests'
import { runTestsAsync } from '../cli/async-tests'
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const CLAMP = `export function clamp(x: 5, lo: 0, hi: 10): 5 {
  return Math.min(Math.max(x, lo), hi)
}
`

type Outcome = 'pass' | 'fail' | 'inconclusive'

function run(
  files: Record<string, string>,
  root: string,
  loaderOptions: ConstructorParameters<typeof ModuleLoader>[0] = {},
  withLoader = true
) {
  const result = tjs(files[root], {
    filename: root,
    runTests: 'report',
    moduleLoader: withLoader
      ? new ModuleLoader({
          fs: inMemoryFileSystem(files),
          composeWasm: false,
          ...loaderOptions,
        })
      : undefined,
  })
  const outcomes: Record<string, Outcome> = {}
  const errors: Record<string, string | undefined> = {}
  for (const t of result.testResults ?? []) {
    outcomes[t.description] = t.passed
      ? 'pass'
      : t.inconclusive
      ? 'inconclusive'
      : 'fail'
    errors[t.description] = t.error
  }
  return { outcomes, errors, result }
}

const SENTINEL = '__TJS_TEST_IMPORTS_SENTINEL__'
afterEach(() => {
  delete (globalThis as any)[SENTINEL]
})

describe('relative imports are provided to the tests (#40)', () => {
  const files = {
    '/p/more-math.tjs': CLAMP,
    '/p/color.tjs': `import { clamp } from './more-math'

export function channel(v: 300): 255 {
  return clamp(v, 0, 255)
}

test 'channel clamps low values' {
  expect(channel(-4)).toBe(0)
}
`,
  }

  it('a signature example and a test block that call an import RUN and pass', () => {
    const { outcomes } = run(files, '/p/color.tjs')
    expect(outcomes).toEqual({
      'channel signature example': 'pass',
      'channel clamps low values': 'pass',
    })
  })

  it('a WRONG signature example now fails, where it used to pass as inconclusive', () => {
    const wrong = {
      ...files,
      '/p/color.tjs': files['/p/color.tjs'].replace('): 255', '): 300'),
    }
    const { outcomes, errors } = run(wrong, '/p/color.tjs')
    expect(outcomes['channel signature example']).toBe('fail')
    expect(errors['channel signature example']).toContain('got 255')
    // and the default runTests (true) refuses the transpile, as for any wrong example
    expect(() =>
      tjs(wrong['/p/color.tjs'], {
        filename: '/p/color.tjs',
        moduleLoader: new ModuleLoader({ fs: inMemoryFileSystem(wrong) }),
      })
    ).toThrow(/Expected 300 at 'channel', got 255/)
  })

  it('without a loader, nothing changes: the tests are inconclusive', () => {
    const { outcomes, errors } = run(files, '/p/color.tjs', {}, false)
    expect(outcomes).toEqual({
      'channel signature example': 'inconclusive',
      'channel clamps low values': 'inconclusive',
    })
    expect(errors['channel signature example']).toContain(
      'clamp is not defined'
    )
  })

  it('an explicit extension, `.js` sources and transitive imports all resolve', () => {
    const { outcomes } = run(
      {
        '/p/lib/base.js': 'export const OFFSET = 1\n',
        '/p/lib/mid.tjs': `import { OFFSET } from './base.js'
export function bump(n: 1): 2 { return n + OFFSET }
`,
        '/p/app.tjs': `import { bump } from './lib/mid.tjs'
export function twice(n: 1): 3 { return bump(bump(n)) }
`,
      },
      '/p/app.tjs'
    )
    expect(outcomes).toEqual({ 'twice signature example': 'pass' })
  })

  it('default, namespace and renamed imports bind', () => {
    const { outcomes } = run(
      {
        '/p/m.tjs': `export default function base(n: 1): 1 { return n }
export function plus(a: 1, b: 1): 2 { return a + b }
export const TEN = 10
`,
        '/p/app.tjs': `import base, { plus as add } from './m'
import * as m from './m'
export function f(n: 1): 13 { return base(n) + add(n, n) + m.TEN }
`,
      },
      '/p/app.tjs'
    )
    expect(outcomes).toEqual({ 'f signature example': 'pass' })
  })

  it('re-exports reach the importer: named, `export *` and `export * as`', () => {
    const { outcomes } = run(
      {
        '/p/m.tjs': CLAMP + 'export const ONE = 1\n',
        '/p/barrel.tjs': `export { clamp as limit } from './m'
export * from './m'
export * as all from './m'
export const ONE = 'barrel wins over export *'
`,
        '/p/app.tjs': `import { limit, clamp, all, ONE } from './barrel'
export function g(x: 50): 'barrel wins over export *' {
  return limit(x, 0, 10) + clamp(x, 0, 10) + all.ONE === 21 ? ONE : 'no'
}
`,
      },
      '/p/app.tjs'
    )
    expect(outcomes).toEqual({ 'g signature example': 'pass' })
  })

  it("an imported function's error names the file as the running program does", () => {
    const { outcomes } = run(
      {
        '/p/lib/mymath.tjs': `export function add(a: 2, b: 3): 5 { return a + b }\n`,
        '/p/main.tjs': `import { add } from './lib/mymath.tjs'
test 'the check lives in add' {
  expect(add(1.5, 2).message).toBe("Expected integer for 'mymath.tjs:1:add.a', got number")
}
`,
      },
      '/p/main.tjs'
    )
    expect(outcomes).toEqual({ 'the check lives in add': 'pass' })
  })

  it('an import cycle terminates, and a hoisted function crosses it', () => {
    const { outcomes } = run(
      {
        '/p/a.tjs': `import { isOdd } from './b'
export function isEven(n: 4): true { return n === 0 ? true : isOdd(n - 1) }
`,
        '/p/b.tjs': `import { isEven } from './a'
export function isOdd(n: 3): true { return n === 0 ? false : isEven(n - 1) }
`,
      },
      '/p/a.tjs'
    )
    expect(outcomes).toEqual({ 'isEven signature example': 'pass' })
  })

  for (const composeWasm of [false, true])
    it(`an imported module's own tests do not run, and its signature examples are not checked (composeWasm: ${composeWasm})`, () => {
      // With composition on, `ModuleLoader.load()` parses the imported module too, and that
      // parse used to RUN its test blocks, once per importer.
      const { outcomes } = run(
        {
          '/p/dep.tjs': `export function half(n: 4): 99 { return n / 2 }
test 'dep side effect' { globalThis.${SENTINEL} = true }
`,
          '/p/app.tjs': `import { half } from './dep'
export function quarter(n: 8): 2 { return half(half(n)) }
`,
        },
        '/p/app.tjs',
        { composeWasm }
      )
      expect(outcomes).toEqual({ 'quarter signature example': 'pass' })
      expect((globalThis as any)[SENTINEL]).toBeUndefined()
    })

  it('an import named `expect` or `assert` is left to the harness, as before', () => {
    const { outcomes } = run(
      {
        '/p/helpers.tjs': `export function expect(v) { return v }
export function double(n: 2): 4 { return n * 2 }
`,
        '/p/app.tjs': `import { expect, double } from './helpers'
export function quad(n: 2): 8 { return double(double(n)) }
test 'still the harness expect' { expect(quad(1)).toBe(4) }
`,
      },
      '/p/app.tjs'
    )
    expect(outcomes).toEqual({
      'quad signature example': 'pass',
      'still the harness expect': 'pass',
    })
  })

  it('`resolvedImports` still wins for its specifiers', () => {
    const files = {
      '/p/m.tjs': `export function add(a: 1, b: 1): 2 { return a + b + 1000 }\n`,
      '/p/app.tjs': `import { add } from './m'
export function three(n: 1): 3 { return add(n, 2) }
`,
    }
    const result = tjs(files['/p/app.tjs'], {
      filename: '/p/app.tjs',
      runTests: 'report',
      moduleLoader: new ModuleLoader({ fs: inMemoryFileSystem(files) }),
      resolvedImports: { './m': 'function add(a, b) { return a + b }' },
    })
    expect(result.testResults?.map((t) => t.passed)).toEqual([true])
  })
})

/**
 * The 0.14.1 review's M2: the harness bound each import as a SNAPSHOT (`const count = ns.count`),
 * so a correct test of an exported `let` that a call reassigns FAILED ("Expected 1 but got 0")
 * while `tjs run`, Bun and Node print 1. Before imports were bound it was inconclusive; a wrong
 * answer is worse than none (PRINCIPLES.md). Every row here asserts the ES module answer, and
 * fails with "Expected 1 but got 0" (or its sibling) against snapshot bindings.
 */
describe('imported bindings are LIVE, as ES module bindings are (M2)', () => {
  const COUNTER = `export let count = 0
export function inc() {
  count++
}
`
  const USES_COUNT = `import { count, inc } from './counter'
test 'an exported let a call reassigns reads its new value' {
  inc()
  expect(count).toBe(1)
}
`
  for (const ext of ['tjs', 'js'])
    it(`an exported let reassigned inside a function (.${ext})`, () => {
      const { outcomes, errors } = run(
        { [`/p/counter.${ext}`]: COUNTER, '/p/app.tjs': USES_COUNT },
        '/p/app.tjs'
      )
      expect(errors).toEqual({
        'an exported let a call reassigns reads its new value': undefined,
      })
      expect(outcomes).toEqual({
        'an exported let a call reassigns reads its new value': 'pass',
      })
    })

  it('named, renamed, default and namespace imports are all live', () => {
    const { outcomes, errors } = run(
      {
        '/p/counter.tjs': COUNTER + 'export { count as default }\n',
        '/p/app.tjs': `import n, { count as c, inc } from './counter'
import * as ns from './counter'
test 'every binding form reads the current value' {
  inc()
  inc()
  expect([n, c, ns.count]).toEqual([2, 2, 2])
}
`,
      },
      '/p/app.tjs'
    )
    expect(errors).toEqual({
      'every binding form reads the current value': undefined,
    })
    expect(outcomes['every binding form reads the current value']).toBe('pass')
  })

  it('a top-level callback that reassigns the export later is seen', () => {
    const { outcomes } = run(
      {
        '/p/state.tjs': `const listeners = []
export function on(f) { listeners.push(f) }
export function emit(v) { for (const f of listeners) f(v) }
export let last = 'none'
on((v) => { last = v })
export let total = 1
;[1, 2, 3].forEach((n) => { total += n })
`,
        '/p/app.tjs': `import { emit, last, total } from './state'
test 'a callback registered at top level' {
  expect(last).toBe('none')
  emit('ping')
  expect(last).toBe('ping')
}
test 'a callback that ran while the module loaded' {
  expect(total).toBe(7)
}
`,
      },
      '/p/app.tjs'
    )
    expect(outcomes).toEqual({
      'a callback registered at top level': 'pass',
      'a callback that ran while the module loaded': 'pass',
    })
  })

  it('re-exports, `export *` and an import re-exported by name stay live', () => {
    const { outcomes } = run(
      {
        '/p/counter.tjs': COUNTER,
        '/p/barrel.tjs': `export { count, inc } from './counter'\n`,
        '/p/star.tjs': `export * from './counter'\n`,
        '/p/relay.tjs': `import { count } from './counter'\nexport { count as relayed }\n`,
        '/p/app.tjs': `import { count, inc } from './barrel'
import { count as starred } from './star'
import { relayed } from './relay'
test 'through every re-export' {
  inc()
  expect([count, starred, relayed]).toEqual([1, 1, 1])
}
`,
      },
      '/p/app.tjs'
    )
    expect(outcomes).toEqual({ 'through every re-export': 'pass' })
  })

  it("an imported module's own imports are live too", () => {
    const { outcomes } = run(
      {
        '/p/counter.tjs': COUNTER,
        '/p/stats.tjs': `import { count } from './counter'
export function current() { return count }
`,
        '/p/app.tjs': `import { inc } from './counter'
import { current } from './stats'
test 'read inside another module' {
  inc()
  expect(current()).toBe(1)
}
`,
      },
      '/p/app.tjs'
    )
    expect(outcomes).toEqual({ 'read inside another module': 'pass' })
  })

  it('a binding is read-only, a shorthand property reads it, and a local shadows it', () => {
    const { outcomes, errors } = run(
      {
        '/p/counter.tjs': COUNTER + 'export function self() { return this }\n',
        '/p/app.tjs': `import { count, inc, self } from './counter'
export function echo(count: 5): 5 { return count }
test 'assigning to an import throws a TypeError, as in a module' {
  let threw = 'nothing'
  try {
    count = 5
  } catch (e) {
    threw = e.constructor.name
  }
  expect(threw).toBe('TypeError')
  expect(count).toBe(0)
}
test 'a shorthand property' {
  inc()
  expect({ count }).toEqual({ count: 1 })
}
test 'a local of the same name' {
  {
    const count = 42
    expect(count).toBe(42)
  }
  expect([1, 2].map((count) => count * 2)).toEqual([2, 4])
}
test 'an imported function is called with no receiver' {
  const t = self()
  expect(t === undefined || t === globalThis).toBe(true)
}
`,
      },
      '/p/app.tjs'
    )
    expect(
      errors['assigning to an import throws a TypeError, as in a module']
    ).toBe(undefined)
    expect(outcomes).toEqual({
      'echo signature example': 'pass',
      'assigning to an import throws a TypeError, as in a module': 'pass',
      'a shorthand property': 'pass',
      'a local of the same name': 'pass',
      'an imported function is called with no receiver': 'pass',
    })
  })

  it('the asynchronous runner binds them live too', async () => {
    const files = {
      '/p/counter.tjs': COUNTER,
      '/p/app.tjs': `import { count, inc } from './counter'
test 'after an await' {
  inc()
  await Promise.resolve()
  expect(count).toBe(1)
}
`,
    }
    const moduleLoader = new ModuleLoader({
      fs: inMemoryFileSystem(files),
      composeWasm: false,
    })
    const result = tjs(files['/p/app.tjs'], {
      filename: '/p/app.tjs',
      runTests: 'report',
      moduleLoader,
    })
    const rerun = await runTestsAsync(result, {
      filename: '/p/app.tjs',
      moduleLoader,
      path: '/p/app.tjs',
    })
    expect(
      rerun?.map((r) => [r.description, r.passed, r.error ?? null])
    ).toEqual([['after an await', true, null]])
  })
})

describe('what cannot be provided stays inconclusive, and costs nothing else', () => {
  it('a package import is not loaded; tests that do not use it still run', () => {
    const { outcomes, errors } = run(
      {
        '/p/node_modules/pkg/index.js': `export const v = globalThis.${SENTINEL} = 1\n`,
        '/p/m.tjs': CLAMP,
        '/p/app.tjs': `import { v } from 'pkg'
import { clamp } from './m'
export function usesPkg(n: 1): 2 { return n + v }
export function usesLocal(n: 50): 10 { return clamp(n, 0, 10) }
`,
      },
      '/p/app.tjs'
    )
    expect(outcomes).toEqual({
      'usesPkg signature example': 'inconclusive',
      'usesLocal signature example': 'pass',
    })
    expect(errors['usesPkg signature example']).toContain(
      "v is not defined — imported from 'pkg', which could not be loaded: a package"
    )
    // never evaluated: without a host loader, bare specifiers are not loaded at all
    expect((globalThis as any)[SENTINEL]).toBeUndefined()
  })

  it('`typeof` an import that was not provided is "undefined" in an imported module, as before', () => {
    // Live bindings (M2) read an import through a getter, which throws for one that was not
    // provided; `typeof` must still answer, or a module that guards an optional import fails
    // to load and every test of the importer goes inconclusive.
    const { outcomes, errors } = run(
      {
        '/p/node_modules/pkg/index.js': 'export const v = 1\n',
        '/p/lib.tjs': `import { v } from 'pkg'
export const HAS_PKG = typeof v !== 'undefined'
export function twice(n: 2): 4 { return n * 2 }
`,
        '/p/app.tjs': `import { twice, HAS_PKG } from './lib'
test 'the module loads without its package' {
  expect(HAS_PKG).toBe(false)
  expect(twice(3)).toBe(6)
}
`,
      },
      '/p/app.tjs'
    )
    expect(errors['the module loads without its package']).toBeUndefined()
    expect(outcomes).toEqual({
      'the module loads without its package': 'pass',
    })
  })

  it('a module that throws as it loads leaves only its own names unbound', () => {
    const { outcomes, errors } = run(
      {
        '/p/dom.tjs': `export const root = document.body\nexport function id(x: 1): 1 { return x }\n`,
        '/p/m.tjs': CLAMP,
        '/p/app.tjs': `import { id } from './dom'
import { clamp } from './m'
export function viaDom(n: 1): 1 { return id(n) }
export function viaMath(n: 50): 10 { return clamp(n, 0, 10) }
`,
      },
      '/p/app.tjs'
    )
    expect(outcomes).toEqual({
      'viaDom signature example': 'inconclusive',
      'viaMath signature example': 'pass',
    })
    expect(errors['viaDom signature example']).toContain(
      "id is not defined — imported from './dom', which threw while loading: "
    )
  })

  it('a module that awaits at top level, or is missing, or fails to transpile, is not provided', () => {
    const { outcomes } = run(
      {
        '/p/tla.js': `export const n = await Promise.resolve(1)\n`,
        '/p/broken.tjs': `export function oops( {\n`,
        '/p/m.tjs': CLAMP,
        '/p/app.tjs': `import { n } from './tla.js'
import { nothing } from './missing'
import { oops } from './broken'
import { clamp } from './m'
export function a(x: 1): 2 { return x + n }
export function b(x: 1): 2 { return x + nothing }
export function c(x: 1): 2 { return oops(x) }
export function d(x: 50): 10 { return clamp(x, 0, 10) }
`,
      },
      '/p/app.tjs'
    )
    expect(outcomes).toEqual({
      'a signature example': 'inconclusive',
      'b signature example': 'inconclusive',
      'c signature example': 'inconclusive',
      'd signature example': 'pass',
    })
  })

  it('an import of a name the module does not export stays unbound', () => {
    const { outcomes, errors } = run(
      {
        '/p/m.tjs': CLAMP,
        '/p/app.tjs': `import { clamp, lerp } from './m'
export function f(x: 1): 1 { return lerp(x, 0, 1) }
export function g(x: 50): 10 { return clamp(x, 0, 10) }
`,
      },
      '/p/app.tjs'
    )
    expect(outcomes).toEqual({
      'f signature example': 'inconclusive',
      'g signature example': 'pass',
    })
    expect(errors['f signature example']).toContain(
      "lerp is not defined — imported from './m', which has no export named 'lerp'"
    )
  })

  it('without a loader, the message says imports need one', () => {
    const { errors } = run(
      {
        '/p/m.tjs': CLAMP,
        '/p/app.tjs': `import { clamp } from './m'
export function g(x: 50): 10 { return clamp(x, 0, 10) }
`,
      },
      '/p/app.tjs',
      {},
      false
    )
    expect(errors['g signature example']).toContain(
      'imports are loaded only when the transpiler is given a moduleLoader'
    )
  })

  it('TypeScript is not loaded without a host loader, and says so', () => {
    const { outcomes, errors } = run(
      {
        '/p/m.ts': `export function clamp(x: number, lo: number, hi: number): number {
  return Math.min(Math.max(x, lo), hi)
}
`,
        '/p/app.tjs': `import { clamp } from './m'
export function f(x: 50): 10 { return clamp(x, 0, 10) }
`,
      },
      '/p/app.tjs'
    )
    expect(outcomes).toEqual({ 'f signature example': 'inconclusive' })
    expect(errors['f signature example']).toContain(
      "imported from './m', which could not be loaded: TypeScript"
    )
  })

  it('a file over the size cap is not provided', () => {
    const big = CLAMP + `// ${'x'.repeat(MAX_TEST_IMPORT_BYTES)}\n`
    const { outcomes } = run(
      {
        '/p/big.tjs': big,
        '/p/app.tjs': `import { clamp } from './big'
export function f(x: 50): 10 { return clamp(x, 0, 10) }
`,
      },
      '/p/app.tjs'
    )
    expect(outcomes).toEqual({ 'f signature example': 'inconclusive' })
  })

  it('the graph stops growing at the module cap', () => {
    const files: Record<string, string> = {}
    const n = MAX_TEST_IMPORT_MODULES + 5
    for (let i = 0; i < n; i++)
      files[`/p/m${i}.js`] =
        i + 1 < n
          ? `import { v } from './m${i + 1}.js'\nexport { v }\n`
          : 'export const v = 1\n'
    const graph = collectTestImports(`import { v } from './m0.js'\n`, {
      importer: '/p/app.tjs',
      loader: new ModuleLoader({
        fs: inMemoryFileSystem(files),
        composeWasm: false,
      }),
      compile: (s) => s,
    })
    expect(graph?.modules.size).toBe(MAX_TEST_IMPORT_MODULES)
  })

  it('a module with no tests never consults the loader', () => {
    let calls = 0
    const loader = {
      composeWasm: false,
      loadSource() {
        calls++
        return null
      },
    }
    tjs(
      `import { clamp } from './m'\nexport function f(x) { return clamp(x) }\n`,
      {
        moduleLoader: loader,
      }
    )
    expect(calls).toBe(0)
  })
})

describe('the loader seam', () => {
  it('loadSource reads relative and absolute specifiers, and without host never bare ones', () => {
    const loader = new ModuleLoader({
      fs: inMemoryFileSystem({
        '/p/m.tjs': CLAMP,
        '/p/node_modules/pkg/index.js': 'export const v = 1\n',
      }),
    })
    expect(loader.loadSource('./m', '/p/app.tjs')).toEqual({
      path: '/p/m.tjs',
      source: CLAMP,
      kind: 'tjs',
    })
    expect(loader.loadSource('/p/m', '/elsewhere/x.tjs')?.path).toBe('/p/m.tjs')
    expect(loader.loadSource('pkg', '/p/app.tjs')).toEqual({
      error:
        'a package, and packages are loaded only by a host loader (the tjs CLI, the Bun plugins)',
    })
    expect(loader.loadSource('./nope', '/p/app.tjs')).toEqual({
      error: 'no such file',
    })
    // the same loader still resolves the package for wasm composition
    expect(loader.resolve('pkg', '/p/app.tjs')).toBe(
      '/p/node_modules/pkg/index.js'
    )
  })

  it('load() parses an imported module without running its test blocks', () => {
    new ModuleLoader({
      fs: inMemoryFileSystem({
        '/p/dep.tjs': `export function f(x) { return x }\ntest 'x' { globalThis.${SENTINEL} = true }\n`,
      }),
    }).load('./dep', '/p/app.tjs')
    expect((globalThis as any)[SENTINEL]).toBeUndefined()
  })

  it('moduleLoaderFor composes wasm only for a source that mentions it', () => {
    expect(
      moduleLoaderFor('/p/a.tjs', 'const x = 1', 'a.tjs').composeWasm
    ).toBe(false)
    expect(
      moduleLoaderFor('/p/a.tjs', 'wasm function f() {}', 'a.tjs').composeWasm
    ).toBe(true)
  })
})

describe('stripModuleSyntax leaves an await inside a function alone (#40)', () => {
  it('the line-regex fallback no longer cuts a multi-line await out of a try block', () => {
    // `with` is legal sloppy JavaScript and illegal in a module, so this takes the fallback,
    // the only path before 0.14.0-rc.4 and the one tosijs's component.ts hit: the `await`
    // line was removed and the rest of its expression left behind, and the harness died with
    // "Try statements must have at least a catch or finally block".
    const code = `with (Math) { void PI }
async function load() {
  try {
    await new Promise((resolve) => {
      setTimeout(resolve, 1)
    })
    return 1
  } catch (e) {
    return 0
  }
}
`
    expect(() => new Function(stripModuleSyntax(code))).not.toThrow()
    expect(stripModuleSyntax(code)).toContain('await new Promise')
  })
})

describe('with `host`, .ts, .js and packages load as the host loads them (#4583)', () => {
  let dir: string
  const write = (files: Record<string, string>) => {
    dir = mkdtempSync(join(tmpdir(), 'tjs-host-imports-'))
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(join(dir, name, '..'), { recursive: true })
      writeFileSync(join(dir, name), body)
    }
  }
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true })
  })
  const runHost = (root: string) => {
    const source = readFileSync(join(dir, root), 'utf8')
    const result = tjs(source, {
      filename: root,
      runTests: 'report',
      moduleLoader: moduleLoaderFor(join(dir, root), source, root),
    })
    const outcomes: Record<string, Outcome> = {}
    const errors: Record<string, string | undefined> = {}
    for (const t of result.testResults ?? []) {
      outcomes[t.description] = t.passed
        ? 'pass'
        : t.inconclusive
        ? 'inconclusive'
        : 'fail'
      errors[t.description] = t.error
    }
    return { outcomes, errors }
  }

  it('a TypeScript helper, a package and a CommonJS default import all bind', () => {
    write({
      'host.ts': `export const fakeHost = (): { online: boolean } => ({ online: true })\n`,
      'node_modules/fakepkg/package.json':
        '{ "name": "fakepkg", "main": "index.js" }',
      'node_modules/fakepkg/index.js':
        'module.exports = { triple: (n) => n * 3 }\n',
      'lib.tjs': `export function double(n: 2): 4 { return n * 2 }\n`,
      'app.test.tjs': `import { double } from './lib.tjs'
import { fakeHost } from './host.ts'
import pkg, { triple } from 'fakepkg'
test 'host helpers' {
  expect(fakeHost().online).toBe(true)
  expect(triple(2)).toBe(6)
  expect(pkg.triple(3)).toBe(9)
  expect(double(5)).toBe(10)
}
test 'a failing case fails' { expect(double(1)).toBe(3) }
`,
    })
    expect(runHost('app.test.tjs').outcomes).toEqual({
      'host helpers': 'pass',
      'a failing case fails': 'fail',
    })
  })

  it('an exported let a host .js or .ts module reassigns is read live (M2)', () => {
    const counter = `export let count = 0
export function inc() {
  count++
}
`
    write({
      'counter.js': counter,
      'tcounter.ts': counter.replace('count = 0', 'count: number = 0'),
      'app.test.tjs': `import { count, inc } from './counter.js'
import { count as tcount, inc as tinc } from './tcounter.ts'
test 'a .js counter' {
  inc()
  expect(count).toBe(1)
}
test 'a .ts counter' {
  tinc()
  expect(tcount).toBe(1)
}
`,
    })
    const { outcomes, errors } = runHost('app.test.tjs')
    expect(errors).toEqual({
      'a .js counter': undefined,
      'a .ts counter': undefined,
    })
    expect(outcomes).toEqual({
      'a .js counter': 'pass',
      'a .ts counter': 'pass',
    })
  })

  it('a host module that cannot load says which import and why', () => {
    write({
      'boom.ts': `throw new Error('no window here')\nexport const x = 1\n`,
      'app.test.tjs': `import { x } from './boom.ts'
import { y } from 'no-such-package-for-tjs-tests'
test 'uses x' { expect(x).toBe(1) }
test 'uses y' { expect(y).toBe(1) }
`,
    })
    const { outcomes, errors } = runHost('app.test.tjs')
    expect(outcomes).toEqual({
      'uses x': 'inconclusive',
      'uses y': 'inconclusive',
    })
    expect(errors['uses x']).toContain(
      "x is not defined — imported from './boom.ts', which could not be loaded: threw while loading: no window here"
    )
    expect(errors['uses y']).toContain(
      "imported from 'no-such-package-for-tjs-tests', which could not be loaded:"
    )
  })
})
