/**
 * The public WASM runtime API (GitHub #11): wait for instantiation, switch WASM off and on,
 * and ask whether each module instantiated.
 *
 * Emitted code does not import this, and must not: a transpiled file runs standalone. Its
 * bootstrap keeps its state on the global object, and these functions read and write exactly
 * those slots, which are internal (the names may change; these functions will not):
 *
 *   __tjs_wasm_pending  one promise per loaded module, settled once it has instantiated or failed
 *   __tjs_wasm_ready    `() => Promise.all(__tjs_wasm_pending)`, installed by the first module
 *   __tjs_wasm_enabled  `false` sends every inline `wasm {}` block to its fallback
 *   __tjs_wasm_modules  one status record per loaded module (modules emitted by 0.14.1 or later)
 *
 * Because the state is on the global object, every emitted module and every copy of this
 * module in one realm agree on it. It is also PER REALM: an iframe, a worker and a `node:vm`
 * context each have their own. Pass another realm's global object (`iframe.contentWindow`, a
 * `vm` context) as the last argument to address it; a worker can only be asked from inside.
 *
 * Dependency-free on purpose, so `tjs-lang/runtime`, `tjs-lang/lang` and the self-contained
 * browser bundle can all carry it.
 */

/**
 * Where a module's instantiation stands.
 *
 * - `pending`: compiling asynchronously (a browser main thread will not compile a module over
 *   4KB synchronously). Its inline blocks run their fallback meanwhile; a `wasm function`
 *   called now throws.
 * - `ready`: instantiated. Its inline blocks run as WebAssembly unless WASM is switched off
 *   (`setWasmEnabled(false)`); its `wasm function`s always do.
 * - `failed`: it could not instantiate (no `WebAssembly`, no memory, a refused or invalid
 *   module), and `reason` says why. Its inline blocks run their fallback for good; a
 *   `wasm function` throws when called.
 */
export type WasmModuleState = 'pending' | 'ready' | 'failed'

/** One loaded module, as `wasmStatus()` reports it. */
export interface WasmModuleStatus {
  /** The module's block ids: the `id`s that `result.wasmCompiled` reported at transpile time. */
  ids: string[]
  /** The declared names of the `wasm function`s compiled into the module. */
  functions: string[]
  state: WasmModuleState
  /** Why the module failed, when `state` is `failed`. The flight recorder holds the same event. */
  reason?: string
}

/** Every module loaded in a realm, in load order, and whether WASM is switched on there. */
export interface WasmStatus {
  /** The switch `setWasmEnabled` sets. It routes inline blocks only. */
  enabled: boolean
  modules: WasmModuleStatus[]
}

const slots = (realm: object): Record<string, any> =>
  realm as Record<string, any>

/**
 * Resolves once no module loaded in the realm is still instantiating, including modules loaded
 * while it waits. Resolves at once when nothing is pending, and never rejects: a module that
 * fails is reported by `wasmStatus()`, and its inline blocks run their fallback.
 *
 * Instantiation is synchronous almost everywhere, so most code never needs this. Await it in a
 * browser before the first call into a large module, where it may not be.
 */
export async function wasmReady(realm: object = globalThis): Promise<void> {
  let settled = 0
  for (;;) {
    const pending = slots(realm).__tjs_wasm_pending
    const list: unknown[] = Array.isArray(pending) ? pending : []
    if (list.length <= settled) return
    const batch = list.slice(settled)
    settled = list.length
    await Promise.allSettled(batch)
  }
}

/** Whether inline `wasm {}` blocks may run as WebAssembly: false after `setWasmEnabled(false)`. */
export function isWasmEnabled(realm: object = globalThis): boolean {
  return slots(realm).__tjs_wasm_enabled !== false
}

/**
 * Switch WebAssembly off (`false`) or back on (`true`) for every inline `wasm {}` block in the
 * realm, loaded or not yet loaded, so they run their `fallback {}`: for comparing the two
 * paths or benchmarking one against the other. A `wasm function` has no fallback and is not
 * affected. Takes effect on the next call.
 */
export function setWasmEnabled(on: boolean, realm: object = globalThis): void {
  // `setWasmEnabled('false')` must not switch WASM on, which coercion would.
  if (typeof on !== 'boolean') {
    throw new TypeError(
      `setWasmEnabled expects true or false, got ${
        on === null ? 'null' : typeof on
      }`
    )
  }
  slots(realm).__tjs_wasm_enabled = on
}

/**
 * A snapshot of every module loaded in the realm and whether WASM is switched on. An inline
 * block runs as WebAssembly when `enabled` is true and its module is `ready`; otherwise it runs
 * its fallback, and `state` and `reason` say why. The result is a copy.
 *
 *   await wasmReady()
 *   const { enabled, modules } = wasmStatus()
 *   const allWasm = enabled && modules.every((m) => m.state === 'ready')
 */
export function wasmStatus(realm: object = globalThis): WasmStatus {
  const raw = slots(realm).__tjs_wasm_modules
  const modules: WasmModuleStatus[] = Array.isArray(raw)
    ? raw.map((m: any) => {
        const copy: WasmModuleStatus = {
          ids: Array.isArray(m?.ids) ? [...m.ids] : [],
          functions: Array.isArray(m?.functions) ? [...m.functions] : [],
          state:
            m?.state === 'ready' || m?.state === 'failed' ? m.state : 'pending',
        }
        if (typeof m?.reason === 'string') copy.reason = m.reason
        return copy
      })
    : []
  return { enabled: isWasmEnabled(realm), modules }
}
