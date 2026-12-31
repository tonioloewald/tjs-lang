<!--{"parent": "tjs.md", "order": 6}-->

# WASM in TJS

Canonical reference for WebAssembly in TJS — what you can write, how it's
compiled, and how cross-file composition works.

For a 5-minute introduction, start with [`docs/WASM-QUICKSTART.md`](docs/WASM-QUICKSTART.md).
For the cross-file libraries design rationale, see [`wasm-library-plan.md`](wasm-library-plan.md).

---

## Two flavors

TJS supports two related ways of writing WebAssembly:

| Flavor                    | Syntax                                               | Use when                                                                              |
| ------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------- |
| **Inline block**          | `wasm { ... }` inside a regular function             | One-off acceleration of a hot inner loop in a single function; you want a JS fallback |
| **Top-level declaration** | `wasm function NAME(...): T { ... }` at module scope | Reusable kernel that other files (or this one) may want to import                     |

Both flavors compile to the same `WebAssembly.Module` per file (one module per
file, multiple exported functions), and both share one linear memory.

### Inline blocks

The original form. Captures (free variables) are auto-detected from the
enclosing scope and become wasm function parameters. Optional `fallback { ... }`
provides a JS path when SIMD or other features are unavailable.

```tjs
function double(arr: Float32Array, len: 0) {
  wasm {
    for (let i = 0; i < len; i++) {
      arr[i] = arr[i] * 2.0
    }
  } fallback {
    for (let i = 0; i < len; i++) arr[i] *= 2
  }
}
```

See `docs/WASM-QUICKSTART.md` for a thorough walkthrough.

### Runtime: readiness, failures, and the enable toggle

Inline `wasm{}` blocks instantiate **synchronously** when the file loads (`new
WebAssembly.Module`), so the first call already runs in WASM. The one exception is a browser
main thread with a module over 4KB, where the engine forbids synchronous compilation; there it
retries asynchronously and the `fallback{}` runs until it is ready.

- **A block that cannot compile is a compile error** (since 0.14), naming why: an unsupported
  construct, a `%` or bitwise operator on non-integers, a SIMD load from a plain array. Writing
  `wasm { }` is a request for WASM, so it is not quietly shipped as JavaScript. These refusals
  come from TJS's own compiler and do not depend on where you transpile. One backstop does: the
  emitted module is checked with `WebAssembly.validate`, which catches a TJS codegen bug, and a
  transpile host without `WebAssembly` (iOS Lockdown Mode) skips that check. A module that is
  invalid anyway fails to instantiate at load, runs its `fallback{}` and is recorded (below).
- **`fallback{}` is for a runtime that cannot run WASM**: no `WebAssembly` at all (iOS Lockdown
  Mode), no compiler available (an engine under memory pressure), or a refused instantiation
  (a Content Security Policy that allows neither `'wasm-unsafe-eval'` nor `'unsafe-eval'`).
  `wasmStatus()` reports each, and
  each is recorded once in `__tjs.records({ source: 'wasm' })`.
- **`await wasmReady()`** resolves once no module is still instantiating. Await it before the
  first call where the async path is possible.
- **`setWasmEnabled(false)`** forces every block to run its `fallback{}` even when the WASM is
  instantiated: an A/B switch for checking that the two paths agree, or for "WASM vs JS"
  benchmarking. `setWasmEnabled(true)` switches WASM back on.

#### The runtime API

`tjs-lang/runtime` exports four functions for the program or page that loads emitted code.
The same functions are exported from `tjs-lang/lang`, the self-contained browser bundle
`tjs-lang/browser`, and the main `tjs-lang` entry.

| Function                             | What it does |
| ------------------------------------ | ------------ |
| `wasmReady(): Promise<void>`         | Resolves once no loaded module is still instantiating, including modules loaded while it waits. Resolves at once when none is, and never rejects: a failure is reported by `wasmStatus()`. |
| `setWasmEnabled(on: boolean): void`  | `false` sends every inline `wasm {}` block to its `fallback {}` from the next call on, in modules loaded before or after. `true` switches WASM back on. Anything but a boolean throws a `TypeError`. A `wasm function` has no fallback and is not affected. |
| `isWasmEnabled(): boolean`           | The switch: `false` after `setWasmEnabled(false)`, otherwise `true`. |
| `wasmStatus(): WasmStatus`           | A copy of `{ enabled, modules }`: the switch, and one `{ ids, functions, state, reason? }` per loaded module, in load order. |

A module's `ids` are the block ids `result.wasmCompiled` reported when it was transpiled, and
`functions` are the names of the `wasm function`s compiled into it. Ids carry a hash of their
module's source, so two different modules on one page never share one. `state` is one of:

- **`ready`**: instantiated. Its inline blocks run as WebAssembly unless WASM is switched off;
  its `wasm function`s always do.
- **`pending`**: still compiling asynchronously (a browser main thread with a module over
  4KB). Its blocks run their fallback until it is ready; a `wasm function` called now throws.
- **`failed`**: it could not instantiate, and `reason` says why. Its blocks run their fallback
  for good, and a `wasm function` throws when called.

An inline block runs as WebAssembly exactly when `enabled` is true and its module is `ready`.

```typescript
import { wasmReady, wasmStatus, setWasmEnabled } from 'tjs-lang/runtime'
import { mean } from './kernels.js' // emitted by tjs

await wasmReady()
const { enabled, modules } = wasmStatus()
for (const m of modules) {
  if (m.state === 'failed') console.warn('running the JS fallback:', m.reason)
}
const allWasm = enabled && modules.every((m) => m.state === 'ready')

const xs = new Float32Array([1, 2, 3, 4, 5])
const inWasm = mean(xs, 5)
setWasmEnabled(false) // every inline block runs its fallback
const inFallback = mean(xs, 5)
setWasmEnabled(true)
console.log(allWasm, inWasm === inFallback)
```

**State is per realm.** It lives on the global object, so a page, each iframe, each worker and
each `node:vm` context has its own modules and its own switch, and calling these functions in a
host page says nothing about code running in an iframe. Each function takes another realm's
global object as an optional last argument: `setWasmEnabled(false, iframe.contentWindow)`,
`await wasmReady(iframe.contentWindow)`, `wasmStatus(vmContext)`. That reaches a same-origin
iframe or a `vm` context; a cross-origin iframe throws on access, and a worker can only be asked
from inside it. Within one realm, every emitted module and every copy of the runtime agree.

**The globals are internal.** Emitted code keeps this state in `globalThis.__tjs_wasm_pending`,
`__tjs_wasm_ready`, `__tjs_wasm_enabled` and `__tjs_wasm_modules`, and the functions read and
write exactly those, so emitted output imports nothing and stays standalone. Before 0.14.1 the
first three were the only interface, and they still work: `globalThis.__tjs_wasm_enabled =
false` in a browser console or a live example still switches WASM off.
Write new code against the functions, because the globals may be renamed. Modules emitted
before 0.14.1 are still awaited by `wasmReady()` and still obey the switch, but `wasmStatus()`
does not list them.

**The flight recorder keeps the history; `wasmStatus()` is the current state.** Each failure is
also recorded once in `__tjs.records({ source: 'wasm' })`, with the module's `ids` in its `data`,
alongside notices such as a typed array copied on every call. The status is kept separately
because the recorder records only when a runtime is installed, holds the last 64 entries, and
is emptied by `clearErrors()`.

### Top-level declarations

Declared with explicit parameters and return type, at module
scope. The function name is what consumers (in this file or other files) call.
No `fallback {}` block — these are pure wasm kernels.

```tjs
export wasm function dot(a: Float32Array, b: Float32Array, n: i32): f64 {
  let acc = f32x4_splat(0.0)
  for (let i = 0; i < n; i += 4) {
    let off = i * 4
    let av = f32x4_load(a, off)
    let bv = f32x4_load(b, off)
    acc = f32x4_add(acc, f32x4_mul(av, bv))
  }
  return f32x4_extract_lane(acc, 0)
    + f32x4_extract_lane(acc, 1)
    + f32x4_extract_lane(acc, 2)
    + f32x4_extract_lane(acc, 3)
}
```

The transpiler replaces the declaration with a regular JS wrapper that forwards
to the wasm export. Callers see a normal JavaScript function.

---

## Parameter types

`wasm function` parameters use wasm type names, **not** TJS example-based
syntax. Write a type name from this table; any other name, such as `I32`, is an
error. (An example, such as `0.0`, is an `f64`.)

| Annotation           | WASM type       | Notes                                 |
| -------------------- | --------------- | ------------------------------------- |
| `name: i32`          | `i32`           | 32-bit signed integer                 |
| `name: i64`          | `i64`           | Not supported yet: refused at transpile time (a JavaScript number cannot be passed as one) |
| `name: f32`          | `f32`           | 32-bit float                          |
| `name: f64`          | `f64`           | 64-bit float                          |
| `name: number`       | `f64`           | Alias                                 |
| `name: int`          | `i32`           | Alias                                 |
| `name: Float32Array` | `i32` (pointer) | Pointer to f32 array in linear memory |
| `name: Float64Array` | `i32` (pointer) | Pointer to f64 array                  |
| `name: Int32Array`   | `i32` (pointer) | Pointer to i32 array                  |
| `name: Uint8Array`   | `i32` (pointer) | Pointer to u8 array                   |
| `name: Int8Array`, `Uint8ClampedArray`, `Int16Array`, `Uint16Array`, `Uint32Array` | `i32` (pointer) | The same, for each |

The JS-side wrapper auto-marshals typed arrays: if you pass a regular
`Float32Array`, the wrapper copies it into wasm memory and back; if you pass a
`wasmBuffer(Float32Array, n)`, the wrapper detects the shared backing buffer
and skips the copy (zero-copy fast path).

## Return types

**Current backend limitation:** wasm functions return `f64` or void only.

`: f64` and omitted-return both work today. Other return types (`: i32`,
`: f32`, `: v128`) are parsed but not yet driving the emitted bytecode; the
backend always emits f64. This is a known limitation tracked in
`wasm-library-plan.md`.

Practically: if your function would naturally return f32 (e.g., a SIMD reduce),
return f64 and let the caller downcast. If you need integer results, return
f64 and cast on the JS side.

## SIMD intrinsics

v1 of the wasm-library plan **requires SIMD baseline**. All the f32x4
intrinsics from inline blocks work in `wasm function` bodies:

- **memory / lanes:** `f32x4_splat`, `f32x4_load`, `f32x4_store`,
  `f32x4_extract_lane`, `f32x4_replace_lane`
- **arithmetic:** `f32x4_add`, `f32x4_sub`, `f32x4_mul`, `f32x4_div`,
  `f32x4_neg`, `f32x4_sqrt`, `f32x4_min`, `f32x4_max`
- **comparisons** (return a v128 lane **mask** — all-1s where true, all-0s else):
  `f32x4_eq`, `f32x4_ne`, `f32x4_lt`, `f32x4_gt`, `f32x4_le`, `f32x4_ge`
- **branch-free blend:** `f32x4_select(mask, a, b)` — picks lane `a` where the
  mask lane is true, `b` where false (compiles to `v128.bitselect`).

The compare → mask → `select` trio is what makes **data-dependent** SIMD possible
(clamp/saturate, conditional blends, per-lane escape masking à la SIMD Mandelbrot)
— not just branchless arithmetic. Example, a branch-free clamp:

```tjs
let lo = f32x4_splat(0.0)
let hi = f32x4_splat(1.0)
let clamped = f32x4_min(f32x4_max(v, lo), hi)          // via min/max
// or, equivalently, via a mask + select:
let tooBig = f32x4_gt(v, hi)                            // → lane mask
let out = f32x4_select(tooBig, hi, clamped)            // hi where v>hi, else clamped
```

Lengths must be multiples of 4 for SIMD loops. Callers pad as needed.

---

## Memory discipline

**JS allocates every byte; wasm functions never allocate.**

This is the load-bearing invariant of the whole system. Wasm functions receive
typed-array pointers and operate on memory regions reachable from arguments.
The JS-side wrapper (or the caller, for `wasmBuffer`-backed arrays) is
responsible for allocation and lifetime.

### `wasmBuffer()`

Allocate a typed array backed by wasm linear memory:

```tjs
const xs = wasmBuffer(Float32Array, 50000)
xs[0] = 1.0  // writes directly into wasm memory
dot(xs, ys, 50000)  // zero-copy: wrapper detects the shared buffer
```

### Bump allocator caveat

`wasmBuffer` uses a bump allocator with **no free** — allocations persist for
program lifetime. This is deliberate: it eliminates lifetime/ownership
questions across library boundaries. The cost: long-running programs that
allocate per-call would leak.

The stdlib API shape follows from this: every function that would
produce a buffer takes an `out` parameter instead, so the caller allocates
once and reuses. Functions returning scalars (`dot`, `norm_sq`) are fine
as-is.

### What this eliminates

- Cross-block allocator coordination
- Lifetime / ownership across library boundaries
- Fragmentation
- Inline-vs-boundary semantic divergence

---

## Cross-file composition

A file can declare `wasm function`s; another file can import and use them.
The import is resolved **at transpile time** and the imported function's body
is composed into the consumer's wasm module as a local function — no
JS↔wasm boundary on intra-module calls.

### Library file

```tjs
// my-lib/index.tjs
export wasm function dot(a: Float32Array, b: Float32Array, n: i32): f64 {
  // ... SIMD dot product ...
}
```

### Consumer file

```tjs
// app.tjs
import { dot } from './my-lib/index.tjs'

const a = wasmBuffer(Float32Array, 128)
const b = wasmBuffer(Float32Array, 128)
// ... populate ...
const d = dot(a, b, 128)  // calls into the composed wasm module
```

The consumer's transpiled output contains the wasm bytes for `dot` as a local
function in its single `WebAssembly.Module`. No separate library bundle is
fetched at runtime.

### Enabling composition

The CLI (`tjs run`, `emit`, `check`, `test`) and both Bun plugins pass a
filesystem `ModuleLoader` for any file that mentions `wasm`, so composition
happens there without configuration. From the API it is opt-in: pass a
`ModuleLoader` to `tjs()` or `transpileToJS()`. Without one, imports are
preserved verbatim and the runtime resolves them as before.

```typescript
import { tjs, ModuleLoader } from 'tjs-lang'

const loader = new ModuleLoader({ baseDir: '/path/to/project' })
const result = tjs(appSource, {
  moduleLoader: loader,
  filename: '/path/to/project/app.tjs',
})
```

---

## Two distribution forms

Same source produces two outputs depending on how the library is consumed:

**Composed form** (tjs-to-tjs, when the consumer transpiles with a loader):

- Library's wasm functions become local exports in the consumer's module
- One `WebAssembly.compile` per consumer file
- Intra-module calls between the consumer's own wasm and the imported wasm are
  pure wasm calls (no JS↔wasm boundary)

**Boundary form** (when the library is consumed as a published `.js`):

- Library transpiles to a self-contained `.js` with embedded wasm + JS wrappers
- Consumer imports the `.js` via normal ESM
- Each call from JS into a library wrapper crosses the JS↔wasm boundary
- Per-call cost is single-digit nanoseconds for small functions — usually
  negligible after JIT warmup

Both forms compile from the same TJS source and produce identical results.

A published library typically ships both:

```
my-lib/
  src/
    index.tjs      ← TJS source, used by tjs consumers (composed form)
  dist/
    index.js       ← Transpiled, used by everyone else (boundary form)
```

`package.json` `exports`:

```json
"exports": {
  "./my-lib": {
    "bun": "./src/index.tjs",
    "default": "./dist/index.js"
  }
}
```

---

## Purity and the `(!)` unsafe marker

A `wasm function` may not call any host function. This rule is enforced by
the backend: the bytecode builder has no support for emitting host imports,
so any attempt (e.g. `Math.sin`, which would require a JS-side trampoline)
fails at compile time. Math functions with wasm intrinsics — `sqrt`, `abs`,
`floor`, `ceil`, `min`, `max` — work fine.

The `(!)` marker is **reserved syntax** for a future "unsafe wasm function"
variant that would relax purity (allow host imports, side-effecting globals).
Writing `wasm function (! name(...)` today produces a clear error directing
you to either remove the bang or wait for the unsafe variant to be implemented.

---

## tjs-lang/linalg

The first stdlib library built on this infrastructure ships two SIMD
kernels:

```tjs
import { dot, norm_sq } from 'tjs-lang/linalg'

const a = wasmBuffer(Float32Array, 128)
const b = wasmBuffer(Float32Array, 128)
// ... populate ...
const cos = dot(a, b, 128) / Math.sqrt(norm_sq(a, 128) * norm_sq(b, 128))
```

**Preconditions:** `n` must be a multiple of 4 (the SIMD lane width). Pad
shorter vectors with zeros.

**Future additions** (planned, not yet shipped): `norm`, `normalize`,
`add`, `sub`, `scale`, `lerp`, `matmul`, `transpose`, `cross`, `quat_mul`,
`look_at`, `perspective`. See `wasm-library-plan.md` § 5.

---

## Supported subset inside `wasm{}` / `wasm function`

A `wasm{}` body is a **small, typed subset** of JS, not arbitrary code. Anything
outside it is a **compile error** naming the construct: a `wasm{}` block that cannot compile
stops the transpile (since 0.14). `fallback{}` is only for a runtime that cannot run WASM (see
§ Runtime). Supported:

- **Numeric locals:** `let x = <expr>` (i32, f32 or f64, inferred from the initializer; an f32 that is later
  given more than a single can hold is an f64 from the start). With no value, `let x` is an f64 that is NaN
  each time it is reached, which is what `undefined` is to arithmetic. As in JavaScript, a `const` can't be
  changed and no name can be used before its own `let`: both are errors here when the file compiles. A `var`
  belongs to the whole function, and is refused where it may have no value yet.
- **`for` loops** with numeric bounds — `for (let i = 0; i < n; i += k) { … }` —
  including nested loops (no `break` or `continue`; put the condition in the loop test).
- **`if` / `else`**. There is no `&&` or `||`: nest the `if`s, or combine comparisons
  arithmetically.
- **Arithmetic / comparison** on i32 and f64 (see the coercion gotcha below).
- **Typed-array element access** — `arr[i]` reads/writes, where `arr` is a typed-
  array **parameter** (annotated with any typed array but the `BigInt` ones, and
  marshaled to a pointer). A plain `[0.0]` example-typed param is a
  JS array, **not** a wasm pointer — annotate it as `Float32Array`. `=`, `+=`, `-=`, `*=` and `/=` store
  what JavaScript stores; `%=` and the bitwise ones need whole numbers on both sides. The array itself is
  not a number: `arr + 1` is refused, and another `wasm function` is given the kind of array it declares.
- **Math intrinsics:** `sqrt`, `abs`, `floor`, `ceil`, `trunc`, `min`, `max` (each a
  single WASM instruction, and one for each number after the first in `min` and `max`). `Math.sin`, `cos`, `log`, `exp`, `pow` and the rest have no
  WASM instruction and would need a call out to JavaScript, so a block using one does not
  compile (see § Purity).
- **SIMD:** the full `f32x4_*` set (see § SIMD intrinsics).

Not supported (a compile error naming the construct): allocation (JS owns all memory), function
calls other than the intrinsics above, closures, objects/strings, `try`/`catch`,
`while` (use `for`).

### Numbers: what is `f64` and what is `i32`

**Inline blocks are JavaScript-exact.** Their parameters are `f64` whatever the TJS
annotation (`0`, `0.0`, `int`): `f64` holds every integer JavaScript represents exactly and
has JavaScript's arithmetic, so the block and its `fallback {}` give the same answer. A `0`
annotation is checked at the call boundary (unless `!`); nothing converts or rounds the value.
Inside a block, `let i = 0` is an `i32`, which is what loop counters and offsets want.
Assigning an `f64` to such a variable truncates toward zero, and a value an `i32` cannot hold
(`NaN`, or beyond 32 bits) traps: the call throws a `WebAssembly.RuntimeError`, as `% 0` does.
Start a variable at `0.0` when it may hold any number.

**`==` and `!=` are JavaScript's inside a block**, not TJS's: `x != x` is true for NaN, as
WebAssembly's `f64.ne` says, and the block's implicit fallback compares the same way. An
explicit `fallback {}` is ordinary TJS.

**`/` is JavaScript's division** everywhere, even with two `i32` operands: `7 / 2` is `3.5`.
For integer division write `Math.trunc(a / b)`. (Until 0.14, `i32 / i32` truncated and a lint
warned about it.)

**Two `f32`s are combined as `f32`.** `a[i] * b[i]` over two `Float32Array`s is rounded to single
precision, where JavaScript keeps double until it is stored, so a longer sum can differ in its last
digits. Put a `0.0 +` in front of one of them to work in double. An `f32` with anything else, an `i32`
included, is worked out in double, as in JavaScript.

**`>>>` gives a number from 0 to 2³² − 1**, as in JavaScript, and half of those don't fit an `i32`. So
`let h = n >>> 0` is an `f64`, and putting one in a variable that is an `i32` is refused. Start the
variable at `0.0` to have the number, or write `(n >>> 0) | 0` to have the 32 bits. By at least one
place, `x >>> 17`, it always fits, and is an `i32`. An element of a `Uint32Array` is such a number too.

**`%` and the bitwise operators (`|`, `&`, `^`, `<<`, `>>`, `>>>`) need whole numbers**: `i32`s, or
an `f64` that can only be a whole one. That is what `>>>` gives, and a variable that is given nothing but
such numbers and their sums, differences and products: `let h = n >>> 0; h = h + 1; return h % 16`. WASM
has no float remainder or bitwise instructions, so with any other `f64` the block does not compile, and
the error names the operator.

**For 32-bit integer algorithms** (hashes, checksums, xorshift random numbers, packed RGBA),
declare `i32` parameters on a `wasm function`. Their semantics are WebAssembly's, not
JavaScript's, which is the point:

| | `i32` in a `wasm function` | JavaScript |
| --- | --- | --- |
| A fractional argument | truncated at the call: `f(2.5)` sees `2` | `2.5` |
| An argument beyond 32 bits | wraps modulo 2³²: `3e9` arrives as `-1294967296` | `3e9` |
| `+`, `-`, `*` | wrap at 32 bits: `2e9 + 2e9` is `-294967296` | `4000000000` |
| `/` | JavaScript division: `7 / 2` is `3.5` | `3.5` |
| `%` | sign of the dividend: `-7 % 2` is `-1` | `-1` |
| `% 0` | **throws** (WebAssembly traps) | `NaN` |
| The return value | widened to `f64`: an ordinary number | |
| No `return` reached, in one that returns a value | `NaN` | `undefined` |

These rows are measured, and pinned by `src/lang/wasm-semantics.test.ts`.

## Current limitations (v1)

These are real constraints worth knowing about. Most are scoped follow-ups
from the wasm-library plan.

- **Return types:** `f64` and void only. `i32`, `f32`, `v128` returns are
  parsed but not yet emitted as the bytecode return type.
- **SIMD lengths:** SIMD kernels assume `n % 4 == 0`. No tail-loop yet.
- **Bump allocator:** `wasmBuffer` allocations persist forever. Use `out`
  parameters for repeated allocations; design APIs around buffer reuse.
- **Unsafe marker reserved:** `(!)` is parsed but rejected in a `wasm function`.
- **One file = one module:** the consumer's transpiled output has exactly one
  `WebAssembly.Module`, period. Cross-module wasm-to-wasm calls aren't a thing
  — they're composed at the source level into the same module.
- **Boundary form per-call cost:** when a library is consumed via its
  transpiled `.js`, each call crosses the JS↔wasm boundary. Engines inline
  small functions at JIT time, but the boundary still costs single-digit
  nanoseconds. Composed form (tjs-to-tjs) avoids this.
- **Library duplication across `.js` deps:** if two third-party libraries both
  embed `linalg` in their `.js` distribution, the consumer carries two copies.
  Matches JS ecosystem norms — a future "shared wasm module registry" could
  dedup at the cost of new infrastructure.

---

## References

- `docs/WASM-QUICKSTART.md` — 5-minute introduction (inline blocks)
- `wasm-library-plan.md` — Design rationale and phased implementation plan
- `TJS-SYNTAX.md` § "WASM Blocks" — Inline block reference
- `src/linalg/index.tjs` — First stdlib library, readable as source
