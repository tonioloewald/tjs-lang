/**
 * The public WASM runtime API (GitHub #11): `wasmReady`, `isWasmEnabled`, `setWasmEnabled`
 * and `wasmStatus`, exported from `tjs-lang/runtime` (and `tjs-lang/lang`, `tjs-lang/browser`).
 *
 * Until these existed the only interface was a set of `__`-prefixed globals, and the only way
 * to prove a block really ran as WebAssembly was to assert on one of them
 * (`expect(globalThis.__tjs_wasm_0).toBeTruthy()`), whose name was an index that a second
 * module on the page also claimed.
 *
 * The API wraps the bootstrap's own globals rather than replacing them: emitted output must
 * stay standalone, so it cannot import a runtime to report to. Each test therefore runs the
 * real emitted code, and the asynchronous and failing paths are reached by handing that code
 * a different `WebAssembly`, the way a browser main thread (no synchronous compile over 4KB)
 * or a runtime without WebAssembly (iOS Lockdown Mode) would.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import { createContext, runInContext } from 'node:vm'
import * as acorn from 'acorn'
import { tjs } from './index'
import {
  createRuntime,
  wasmReady,
  isWasmEnabled,
  setWasmEnabled,
  wasmStatus,
} from './runtime'
import * as lang from './transpiler'
import * as browser from './browser'
import * as langIndex from './index'

const g = globalThis as any

// The wasm slots are process-wide and other test files leave modules in them. Park whatever
// is there so each test sees only the modules it loads, and put it back afterwards rather
// than deleting another file's live bindings.
let parked: [string, unknown][] = []
beforeEach(() => {
  parked = Object.keys(g)
    .filter((k) => k.startsWith('__tjs_wasm_'))
    .map((k) => [k, g[k]])
  for (const [k] of parked) delete g[k]
})
afterEach(() => {
  for (const k of Object.keys(g)) if (k.startsWith('__tjs_wasm_')) delete g[k]
  for (const [k, v] of parked) g[k] = v
})

// Doubles as WebAssembly, answers -1 from the fallback: the result says which path ran.
const DOUBLE = `function f(x: 0.0) { return wasm { return x * 2.0 } fallback { return -1 } }`
const TRIPLE = `function f(x: 0.0) { return wasm { return x * 3.0 } fallback { return -1 } }`
// Takes a typed array, so its module needs WebAssembly memory.
const SUM = `function f(! xs: Float32Array, n: 0) {
  return wasm {
    let s = 0.0
    for (let i = 0; i < n; i++) { s += xs[i] }
    return s
  } fallback { return -1 }
}`

/** Transpile and run `src`, optionally with its own `WebAssembly`; returns `f` and the ids. */
const load = (src: string, env?: { WebAssembly: unknown }) => {
  const r = tjs(src)
  const body = `${r.code}\nreturn f`
  const fn = env
    ? new Function('WebAssembly', body)(env.WebAssembly)
    : new Function(body)()
  return { fn, ids: r.wasmCompiled!.map((w) => w.id), code: r.code }
}

/**
 * A `WebAssembly` that cannot compile synchronously, as on a browser main thread with a
 * module over 4KB, and whose asynchronous instantiation waits until `release()`.
 */
const gatedWebAssembly = () => {
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  const fake = {
    Memory: WebAssembly.Memory,
    Instance: WebAssembly.Instance,
    Module: function () {
      throw new RangeError(
        'WebAssembly.Module(): buffer over 4KB on the main thread'
      )
    },
    instantiate: (bytes: BufferSource, imports: any) =>
      gate.then(() => WebAssembly.instantiate(bytes, imports)),
  }
  return { fake, release }
}

describe('the public WASM API (#11)', () => {
  it('is one implementation, exported from runtime, lang, browser and the lang index', () => {
    for (const entry of [lang, browser, langIndex] as any[]) {
      expect(entry.wasmReady).toBe(wasmReady)
      expect(entry.isWasmEnabled).toBe(isWasmEnabled)
      expect(entry.setWasmEnabled).toBe(setWasmEnabled)
      expect(entry.wasmStatus).toBe(wasmStatus)
    }
  })

  it('emitted output still imports nothing: the API reads the globals it already writes', () => {
    const { code } = load(DOUBLE)
    const program = acorn.parse(code, {
      ecmaVersion: 'latest',
      sourceType: 'module',
    }) as any
    expect(
      program.body.filter((n: any) => n.type === 'ImportDeclaration')
    ).toEqual([])
    expect(code).not.toMatch(/\bimport\s*\(|\brequire\s*\(/)
  })

  it('wasmReady() resolves at once when nothing is loading, and never rejects', async () => {
    await wasmReady()
    expect(wasmStatus()).toEqual({ enabled: true, modules: [] })

    // The internal `__tjs_wasm_ready()` is `Promise.all`, so one rejected entry rejected it.
    // A failed instantiation is a status, not an exception.
    g.__tjs_wasm_pending = [Promise.reject(new Error('not ours'))]
    await wasmReady()
  })

  it('a module that instantiates synchronously is ready the moment it loads', () => {
    const { fn, ids } = load(DOUBLE)
    expect(wasmStatus()).toEqual({
      enabled: true,
      modules: [{ ids, functions: [], state: 'ready' }],
    })
    expect(fn(3)).toBe(6)
  })

  it('wasmReady() waits for asynchronous instantiation, including modules loaded while it waits', async () => {
    const a = gatedWebAssembly()
    const b = gatedWebAssembly()
    const A = load(DOUBLE, { WebAssembly: a.fake })
    expect(wasmStatus().modules[0].state).toBe('pending')
    expect(A.fn(3)).toBe(-1) // the fallback runs until the module is ready

    let resolved = false
    const ready = wasmReady().then(() => (resolved = true))

    const B = load(TRIPLE, { WebAssembly: b.fake })
    a.release()
    // Wait on A's own instantiation, not on a timer: a real compile has no deadline, so a
    // sleep is a race that a loaded machine loses.
    await g.__tjs_wasm_pending[0]
    // A is ready, but B was loaded after wasmReady() was called and is still pending.
    expect(wasmStatus().modules.map((m) => m.state)).toEqual([
      'ready',
      'pending',
    ])
    expect(resolved).toBe(false)

    b.release()
    await ready
    expect(resolved).toBe(true)
    expect(wasmStatus().modules.map((m) => m.state)).toEqual(['ready', 'ready'])
    expect(A.fn(3)).toBe(6)
    expect(B.fn(3)).toBe(9)
  })

  it('setWasmEnabled(false) sends every inline block to its fallback; true brings WASM back', () => {
    const { fn } = load(DOUBLE)
    expect(isWasmEnabled()).toBe(true)
    expect(fn(3)).toBe(6)

    setWasmEnabled(false)
    expect(isWasmEnabled()).toBe(false)
    expect(wasmStatus().enabled).toBe(false)
    // Still instantiated: the module is fine, the toggle is what routes around it.
    expect(wasmStatus().modules[0].state).toBe('ready')
    expect(fn(3)).toBe(-1)
    expect(g.__tjs_wasm_enabled).toBe(false) // the same switch emitted code reads

    setWasmEnabled(true)
    expect(isWasmEnabled()).toBe(true)
    expect(fn(3)).toBe(6)
  })

  it('isWasmEnabled() reads the global, so code that still sets it directly agrees', () => {
    g.__tjs_wasm_enabled = false
    expect(isWasmEnabled()).toBe(false)
    delete g.__tjs_wasm_enabled
    expect(isWasmEnabled()).toBe(true)
  })

  it('setWasmEnabled() refuses anything but a boolean', () => {
    // 'false' is truthy: coercing it would switch WASM ON when asked to switch it off.
    expect(() => setWasmEnabled('false' as any)).toThrow(TypeError)
    expect(() => setWasmEnabled(0 as any)).toThrow(TypeError)
    expect(isWasmEnabled()).toBe(true)
  })

  it('the toggle does not reach a wasm function, which has no fallback to switch to', () => {
    const r = tjs(`wasm function triple(x: f64): f64 { return x * 3.0 }`)
    const triple = new Function(`${r.code}\nreturn triple`)()
    setWasmEnabled(false)
    expect(triple(14)).toBe(42)
    expect(wasmStatus().modules[0].functions).toEqual(['triple'])
  })

  it('names a module by the ids transpile reported, and its wasm functions by name', () => {
    const src = `wasm function triple(x: f64): f64 { return x * 3.0 }
${DOUBLE}`
    const { fn, ids } = load(src)
    expect(ids).toHaveLength(2)
    expect(wasmStatus().modules).toEqual([
      { ids, functions: ['triple'], state: 'ready' },
    ])
    expect(fn(3)).toBe(6)
  })

  describe('failure', () => {
    let saved: any
    let rt: ReturnType<typeof createRuntime>
    beforeEach(() => {
      saved = g.__tjs
      rt = createRuntime()
      g.__tjs = rt
    })
    afterEach(() => {
      g.__tjs = saved
    })

    it('a module that fails to instantiate reports failed and why; its blocks run the fallback', async () => {
      const { code, ids } = load(DOUBLE)
      // Back to a clean slate, then load the same module with its bytes corrupted.
      for (const k of Object.keys(g))
        if (k.startsWith('__tjs_wasm_')) delete g[k]
      const corrupted = code.replace(
        /const __wasmModuleB64=".*?";/,
        'const __wasmModuleB64="AAAA";'
      )
      expect(corrupted).not.toBe(code)
      const fn = new Function(`${corrupted}\nreturn f`)()

      await wasmReady() // resolves: the failure is in the status, not a rejection
      const [mod] = wasmStatus().modules
      expect(mod.state).toBe('failed')
      expect(mod.ids).toEqual(ids)
      expect(mod.reason).toContain('failed to instantiate')
      expect(fn(3)).toBe(-1)

      // The flight recorder holds the same event, and its data names the module's blocks.
      const [record] = rt.records({ source: 'wasm', severity: 'warning' })
      expect(record.message).toContain('failed to instantiate')
      expect((record.data as any).ids).toEqual(ids)
    })

    it('a runtime with no WebAssembly reports failed at load (module without memory)', () => {
      const { fn } = load(DOUBLE, { WebAssembly: undefined })
      const [mod] = wasmStatus().modules
      expect(mod.state).toBe('failed')
      expect(mod.reason).toContain('failed to instantiate')
      expect(fn(3)).toBe(-1)
    })

    it('a runtime with no WebAssembly reports failed at load (module with memory)', () => {
      const { fn } = load(SUM, { WebAssembly: undefined })
      const [mod] = wasmStatus().modules
      expect(mod.state).toBe('failed')
      expect(mod.reason).toContain('WebAssembly memory is unavailable')
      expect(fn(new Float32Array([1, 2]), 2)).toBe(-1)
    })
  })

  it('state is per realm: another realm is read and switched only when it is named', async () => {
    const r = tjs(DOUBLE)
    // `atob` because a bare context has none, and the bootstrap decodes the module with it.
    const realm = createContext({ atob })
    const realmF = runInContext(`${r.code}\n;f`, realm)
    const { fn } = load(DOUBLE)

    await wasmReady(realm)
    expect(wasmStatus(realm).modules).toHaveLength(1)
    expect(wasmStatus(realm).modules[0].state).toBe('ready')
    expect(wasmStatus().modules).toHaveLength(1) // this realm's own module only

    setWasmEnabled(false, realm)
    expect(isWasmEnabled(realm)).toBe(false)
    expect(realmF(3)).toBe(-1)
    expect(isWasmEnabled()).toBe(true) // this realm is untouched
    expect(fn(3)).toBe(6)
  })

  it('wasmStatus() returns a copy: changing it changes nothing', () => {
    load(DOUBLE)
    const snapshot = wasmStatus()
    snapshot.modules[0].state = 'failed'
    snapshot.modules[0].ids.length = 0
    expect(wasmStatus().modules[0].state).toBe('ready')
    expect(wasmStatus().modules[0].ids).toHaveLength(1)
  })
})
