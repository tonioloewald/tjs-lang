<!--{"section": "tjs", "group": "docs", "order": 1, "navTitle": "Documentation", "parent": "tjs.md"}-->

# TJS: Typed JavaScript

_Types as Examples. Zero Build. Runtime Metadata._

---

## What is TJS?

TJS is a typed superset of JavaScript where **types are concrete values**, not abstract annotations.

<!-- tjs-doc: fragment -->

```typescript
// TypeScript: abstract type annotation
function greet(name: string): string

// TJS: concrete example value
function greet(name: 'World'): 'Hello, World!' {
  return `Hello, ${name}!`
}
```

The example `'World'` tells TJS that `name` is a string. The return example is a **worked
example**: when the file is built, `greet('World')` is called and must return exactly
`'Hello, World!'`, so the signature is documentation, type and test at once. (When you want
only the return type, write `:! ''`.) Types are inferred from the examples you provide.

TJS transpiles to JavaScript with embedded `__tjs` metadata, enabling runtime type checking, autocomplete from live objects, and documentation generation.

---

## TJS is JavaScript

<!-- TODO review -->

TJS is a **superset** of JavaScript: any JavaScript file is legal TJS, and a `.js` file keeps
JavaScript's semantics exactly. A `.tjs` file opts into a small, fixed set of repairs: `==`
does not coerce, `typeof null` is `'null'`, a boxed `new Boolean(false)` is falsy, a class
is called without `new`, `var`, `eval` and raw `Date` are refused, and an object-literal
parameter default is merged member by member. Each has a named escape back to JavaScript's
behaviour (see [the syntax reference](TJS-SYNTAX.md)). Beyond those, TJS adds type
annotations, runtime validation and metadata, and leaves the rest of the language alone.

**Everything else you know about JavaScript still works:**

- **Proxies** — fully supported. TJS never intercepts property access. `__tjs` metadata is a plain property assignment on the function object; it doesn't interfere with Proxy traps. The `[tjsEquals]` symbol protocol is specifically designed for Proxy-friendly custom equality.
- **WeakMap, WeakSet, Map, Set** — all unchanged. TJS doesn't wrap or validate collection internals.
- **Closures, Promises, async/await** — work identically to JS.
- **Prototype chains** — preserved. `wrapClass()` uses a Proxy only on the class constructor (to allow calling without `new`), not on instances.
- **Module semantics** — TJS preserves ES module `import`/`export` exactly. Lazy getters, circular dependencies, and re-exports work the same as in JS.
- **`this` binding** — unchanged. Arrow functions, `.bind()`, `.call()`, `.apply()` all work normally.
- **Regular expressions, JSON, Math, Date** — all standard built-ins are available and unmodified (though raw `Date` is not allowed in `.tjs` — use `LegacyDate(x)` if you mean it, and `Timestamp`/`LegalDate` are the safer alternatives).

**What TJS adds (and when):**

| Addition               | When                                            | Overhead                      |
| ---------------------- | ----------------------------------------------- | ----------------------------- |
| Parameter validation   | Function entry (unless `!` unsafe)              | ~1.15-1.3x on that function   |
| Return type validation | Function exit (only with a `:?` return)         | ~1.15-1.3x on that function   |
| `__tjs` metadata       | Transpile time                                  | Zero runtime cost             |
| `wrapClass` Proxy      | Class declaration (on by default in native TJS) | One-time, on constructor only |
| Footgun-free equality  | `==`/`!=` (on by default in native TJS)         | Per-comparison                |

If TJS doesn't understand something in your code, it passes it through unchanged. There is no "TJS runtime" that interposes between your code and the JS engine — just the inline checks you can see in the transpiled output.

---

## The Compiler

TJS compiles in the browser. No webpack, no node_modules, no build server.

```typescript
import { tjs } from 'tjs-lang'

const { code } = tjs`
  function add(a: 0, b: 0): 0 {
    return a + b
  }
`

// tjs returns an object; `code` is the transpiled JavaScript, with __tjs metadata
```

You can also use the CLI:

```bash
bun src/cli/tjs.ts check file.tjs   # Parse and type check
bun src/cli/tjs.ts run file.tjs     # Transpile and execute
bun src/cli/tjs.ts emit file.tjs    # Output transpiled JS
bun src/cli/tjs.ts types file.tjs   # Output type metadata
```

### Diagnostics, codes and `tjs-ignore`

`tjs check` reports three kinds of finding in one pass: the compiler's warnings and errors, the
outcome of the file's tests (inline `test` blocks and signature examples), and lint warnings
(`.tjs` files only; `lint()` from `tjs-lang/lang` does the same from code). Every one has a
stable **code** and the line it is about, and the human output names the code in parentheses:

```text
⚠ src/web.tjs: line 62: 'tagsOf': its return example `{ tags: string[] }` could not be read as an example, so the return is unchecked. (return-example-unparsed)
  A return example is a value, a type name, or a union of them, as in a Type: `:! { id: '' } | null`.
⚠ src/web.tjs: line 118: 'leftover' is declared but never used (no-unused-vars)
✗ src/add.tjs
  line 3: The signature example of add failed: Expected 0 at 'add', got 5 (signature-example-failed)
```

Errors fail the check. Warnings count against `--max-warnings`. Notes are advice: never
counted, and printed only by `--json`.

When a warning is wrong for one line, silence it there and say why. Any warning code works,
a lint rule or a compiler warning alike:

```javascript
const unused = 1 // tjs-ignore no-unused-vars: kept for the next commit

// tjs-ignore no-unused-vars, safe-assign-let-needs-type: scratch state for the demo
let scratch

// tjs-ignore switch-advisory: ported from C line for line; the fallthrough is deliberate
switch (op) {
  // …
}
```

The comment applies to its own line when it follows code, or to the line directly below it
when it stands alone; a block comment (`/* tjs-ignore … */`) works the same way. The line is
the one the diagnostic names: for a parameter, the parameter's line; for a signature example,
the function's; for a `test` block, its `test` line. The reason is required. A suppression with
no reason, with a code that does not exist, or that matches no warning (a stale one, left
behind after the code changed) is itself a counted warning (`tjs-ignore`). **Errors cannot be
suppressed**: naming one (`test-failed`, `var`, or a lint rule that `TjsStrict` makes an error)
leaves the error in place and reports the attempt. Suppressed warnings are not counted, and
`tjs check` prints how many it suppressed, by code. There is no configuration file and no way
to turn a code off for a whole file. And `unsafe` is not a suppression: it is the spelling for
keeping a construct TJS refuses (deprecated in favour of the named escapes such as
`LegacyDate(x)`), and only the compiler reads it.

#### Names that are never declared: `no-undef`

A name the file never declares or imports is reported, unless some target provides it: the
browser, a worker, Node or Bun (`document`, `process`, `Bun`), or TJS itself (`Is`,
`isMonadicError`, `wasmBuffer`, `__tjs`). A misspelt local is caught, with a suggestion:

```text
⚠ src/cart.tjs: line 4: 'summ' is not defined (did you mean 'sum'?) (no-undef)
```

A name the BUILD or the PAGE supplies (a Bun `define`, a global a host page sets) is declared
where it is used, once per file, the way ESLint reads it:

```javascript
/* global TESTER, API_BASE */
export function allowed(count: 0):! true {
  return TESTER || count < 10
}
```

That is a declaration, not a suppression: a name the comment does not list is still reported,
so a flag one build forgot to define fails the check rather than the first run. `typeof X` is
never reported, since it is how code asks whether a global exists.

#### Machine-readable output: `tjs check --json`

`--json` (or `--format json`) writes [JSON Lines](https://jsonlines.org) to stdout: one record
per diagnostic as each file is checked, then one summary record. Nothing else goes to stdout:
the `✓ file` narration moves to stderr, and so does anything the checked code prints (the
`console.log` of the module, of the modules it imports and of its tests, which run during a
check). The exit code is the one the same command exits with without `--json`,
`--max-warnings` included.

```bash
tjs check src --json > diagnostics.jsonl
```

Several paths, files or directories, are one run: one summary record covering all of them,
and one exit code. A tool that hands `tjs check --json` the files it cares about (the staged
files, the files a change touched) gets every one of them checked. A path that isn't there
stops the run with exit 1 and no records, so leave out what was deleted:
`git diff --cached --name-only --diff-filter=d`.

```json
{"type":"diagnostic","file":"src/web.tjs","line":62,"column":28,"severity":"warning","code":"return-example-unparsed","message":"'tagsOf': its return example `{ tags: string[] }` could not be read as an example, so the return is unchecked.","remedy":"A return example is a value, a type name, or a union of them, as in a Type: `:! { id: '' } | null`."}
{"type":"summary","files":11,"compiled":0,"counts":{"bySeverity":{"error":0,"warning":1,"note":0},"byCode":{"return-example-unparsed":1}},"suppressed":[],"tjsVersion":"0.14.1"}
```

A diagnostic record has `type: "diagnostic"`, `file` (as the command named it), `line` and
`column` (1-based, in the file as written), `severity` (`error`, `warning` or `note`), `code`,
`message`, and `remedy` when the fix is a worked example (several lines of code, kept out of
`message`). `endLine`/`endColumn` are reserved for diagnostics that span a range. The summary
has `files` (how many were checked), `compiled` (how many it found in a directory and left out, being
JavaScript that tjs compiled), `counts.bySeverity` (every severity, zeros included),
`counts.byCode`, `suppressed` (`{ file, line, code, reason }` for each warning a `tjs-ignore`
silenced) and `tjsVersion`. JSON Lines rather than one document because a consumer can act on
each file's records as they arrive, and a run that dies part-way still leaves every complete
record readable.

#### Diagnostic codes

One table, `DIAGNOSTIC_CODES` in `src/lang/diagnostics.ts`, holds every code, and a code keeps
its meaning once published. Every **warning** code can be named by `tjs-ignore`.

| code | from | severity | means |
| ---- | ---- | -------- | ----- |
| `asi-hazard` | compiler | warning | A line starts with `(`, `[` or a backtick; JavaScript would join it to the line above, TJS keeps it a separate statement. |
| `switch-advisory` | compiler | warning | `switch` keeps JavaScript semantics (fallthrough, one shared scope); `given` is the .tjs form. |
| `given-no-arms` | compiler | warning | A `given` with no arms can never do anything. |
| `date-call` | compiler | warning | `Date(…)` called without `new` ignores its arguments and returns the current time as a string. |
| `new-function` | compiler | warning | `new Function()` evaluates source with full ambient authority (flagged, not rewritten). |
| `unsafe-deprecated` | compiler | warning | The `unsafe` marker is deprecated; use the named escape (`LegacyDate(x)`, …). |
| `return-example-unparsed` | compiler | warning | A return example could not be parsed, so the return value is unchecked. |
| `type-unresolved` | compiler | warning | A parameter annotation names nothing TJS can check at runtime, so the parameter is unchecked. |
| `union-member-unresolved` | compiler | warning | A member of a union could not be resolved, so the whole union is unchecked. |
| `destructured-type-unread` | compiler | warning | The type of a destructured parameter could not be read, so it is unchecked. |
| `typed-default-unread` | compiler | warning | The type in `name: Type = default` could not be read, so the parameter is unchecked. |
| `example-not-evaluated` | compiler | warning | An example that is an expression (a call, a member path) is not evaluated, so what it stands for is unchecked. |
| `example-ref-undeclared` | compiler | warning | A Type example names something this file neither declares nor imports, so that member is unchecked. |
| `predicate-unverified` | compiler | warning | A Type/Generic predicate could not be verified; it compiled as a plain function (not fuel-bounded). |
| `wasm-warning` | compiler | reserved | A compile-time lint from a `wasm` block. Nothing produces one since the integer-division lint was retired. |
| `test-failed` | test | error | A `test` block ran and an expectation failed. |
| `test-could-not-run` | test | warning | A `test` block could not run here: it names something only the page or host provides (or a typo), or its module could not execute. |
| `signature-example-failed` | test | error | A function was called with its parameter examples and did not return its return example. |
| `signature-example-inconclusive` | test | warning | A signature example could not be evaluated here (an async function, a module that could not execute, or a function declared inside another function, which cannot be called from outside it). |
| `syntax-error` | error | error | The source does not parse. |
| `compile-error` | error | error | TJS refuses a construct; the message names it and what to write instead. |
| `var` | error | error | `var` is refused in .tjs; use `let` or `const`. |
| `eval` | error | error | `eval()` is refused in .tjs; `Eval()` is the sandboxed evaluator. |
| `date-object` | error | error | `new Date()` is refused in .tjs; `LegacyDate(x)` keeps it deliberately. |
| `new-local-class` | error | error | `new X` on a class declared in the file is refused; a TJS class is called. |
| `boxed-constructor` | error | error | `new String/Number/Boolean(x)` is refused; `String(x)` for the value, `Object(x)` for a wrapper. |
| `internal-error` | error | error | The compiler produced output that does not parse: a compiler bug, not your code. |
| `no-unused-vars` | lint | warning | A variable or parameter that is never read (exports count as read). |
| `no-undef` | lint | warning | A name that is never declared or imported and that no target (browser, worker, Node, Bun) provides: a typo, or a global a build or page was meant to supply. Declare it, import it, or name a supplied global in a `/* global NAME */` comment. An error under TjsStrict. |
| `no-unreachable` | lint | warning | A statement after a `return` in the same block. |
| `safe-assign-let-needs-type` | lint | warning | `let x` with no value and no colon example (a note when it starts as null or undefined). |
| `safe-assign-no-nullish` | lint | warning | `null` or `undefined` assigned to a `let` whose example does not allow it. |
| `safe-assign-type-mismatch` | lint | warning | A value of another type assigned to an annotated `let` (`let n: 0 = 0` then `n = 'x'`). |
| `dict-default-excess-key` | lint | warning | A key a dictionary-default parameter does not declare (usually a typo). |
| `parse-error` | lint | error | `lint()` could not parse the source (`tjs check` reports `syntax-error` instead). |
| `tjs-ignore` | suppression | warning | A `tjs-ignore` comment with no reason, an unknown code, a code that is an error, or nothing to suppress on its line. |

Under `TjsStrict` the safe-assign rules and `dict-default-excess-key` are errors. `tjs()`
returns the compiler's warnings structured as `result.diagnostics` (code, severity, line,
column, message, remedy) beside the plain-string `result.warnings`.

---

## Syntax

### Parameter Types (Colon Syntax)

> **Not TypeScript.** TJS colon syntax looks like TypeScript but has different
> semantics. The value after `:` is normally a **concrete example**:
> `name: 'Alice'` means "a string, and here is one" — TJS infers the type from
> the example (`'Alice'` → string, `0` → integer, `true` → boolean). It is _not_
> a string-literal type; `'Alice'` widens to `string`.
>
> **Type names also work, and are real checks** (0.13.0). `string`, `number`,
> `boolean`, `bigint`, `object`, `null`, `undefined`, unions of those, and TJS's
> own `int` / `unsigned` / `uint` / `float` each validate at runtime, agreeing
> exactly with the equivalent example (`s: string` ≡ `s: ''`). Prefer an example
> where you have one — it documents and tests as well as types — but a type name
> is a first-class annotation, not a degradation. `any` / `unknown` / `void` /
> `never` stay unconstrained because that is what they mean, and an unresolvable
> type still degrades to best-effort **with a warning naming what was dropped**.

Required parameters use colon syntax with an example value:

```typescript
function greet(name: 'Alice') {} // name is required, type: string
function calculate(value: 0) {}  // value is required, type: integer
function measure(rate: 0.0) {}   // rate is required, type: number (float)
function count(n: +0) {}         // n is required, type: non-negative integer
function toggle(flag: true) {}   // flag is required, type: boolean
```

### Numeric Types

TJS distinguishes three numeric types, and gives you two ways to say each — an
example value (valid JavaScript syntax), or a name:

```typescript
function process(
  rate: 3.14,    // number (float) -- has a decimal point
  count: 42,     // integer -- whole number, no decimal
  index: +0      // non-negative integer -- prefixed with +
) {}

function process(
  rate: float,      // ≡ 3.14  (float is an explicit spelling of number)
  count: int,       // ≡ 42
  index: unsigned   // ≡ +0    (alias: uint)
) {}
```

**These extend TypeScript rather than narrowing it.** TS has a single numeric
type, so "this is a count / an index / an id" is inexpressible and ends up
policed by comments or hand-written asserts. `number` still means `number`, so
pasted TypeScript is unaffected — `int` and `unsigned` are additions, not
redefinitions.

The two spellings are the same type; the example form carries a worked value
too. That equivalence is pinned by a test, because two spellings of one type
that disagreed would mean one of them was lying to the reader.

| You Write | Type Inferred          | Runtime Validation              |
| --------- | ---------------------- | ------------------------------- |
| `3.14`    | `number` (float)       | `typeof x === 'number'`         |
| `0.0`     | `number` (float)       | `typeof x === 'number'`         |
| `42`      | `integer`              | `Number.isInteger(x)`           |
| `0`       | `integer`              | `Number.isInteger(x)`           |
| `+20`     | `non-negative integer` | `Number.isInteger(x) && x >= 0` |
| `+0`      | `non-negative integer` | `Number.isInteger(x) && x >= 0` |
| `-5`      | `integer`              | `Number.isInteger(x)`           |
| `-3.5`    | `number` (float)       | `typeof x === 'number'`         |

All of these are valid JavaScript expressions. TJS reads the syntax more
carefully to give you finer-grained type checking than JS or TypeScript
provide natively.

### Optional Parameters (Default Values)

Optional parameters use `=` with a default value:

```typescript
function greet(name = 'World') {} // name is optional, defaults to 'World'
function calculate(value = 0) {} // value is optional, defaults to 0 (integer)
```

### TypeScript-Style Optional (`?:`)

TJS supports `?:` for compatibility, but consider it a migration aid rather than idiomatic TJS:

```typescript
function greet(name?: '') {} // same as name = ''
```

**Why `?:` is an antipattern.** In TypeScript, `?:` creates a three-state parameter
(`value | undefined | missing`) that forces every function body to handle the absent case:

```typescript
// TypeScript — every caller and callee must reason about undefined
function greet(name?: string) {
  const safeName = name ?? 'World' // defensive check required
  return `Hello, ${safeName}!`
}
```

TJS offers two better alternatives:

**1. Safe defaults** — the parameter always has a value, no branching needed:

```typescript
function greet(name = 'World') {
  return `Hello, ${name}!` // name is always a string
}
```

**2. Polymorphic functions** — separate signatures for separate behavior:

```typescript
function greet() {
  return 'Hello, World!'
}
function greet(name: '') {
  return `Hello, ${name}!`
}
```

Both approaches eliminate the `undefined` state entirely. The function body
never needs a null check because the type system guarantees a valid value
at every call site. This is simpler to write, simpler to read, and produces
tighter runtime validation.

### Object Parameters

Object shapes are defined by example:

<!-- tjs-doc: fragment -->

```typescript
function createUser(user: { name: '', age: 0 }) {}
// user must be an object with a string name and an integer age
```

### Nullable Types

Use `|` for union with null:

```typescript
function find(id: 0 | null) {} // integer or null
```

### Rest Parameters

Rest params use `:` with an array example. The annotation is stripped from
the JS output (JS doesn't allow defaults on rest params) but captured in
`__tjs` metadata:

```typescript
function sum(...nums: [1, 2, 3]): 6 {
  return nums.reduce((a = 0, b: 0) => a + b, 0)
}

function mean(...values: [1.0, 2.0, 3.0, 2.0]): 2.0 {
  return values.length
    ? values.reduce((sum = 0.0, x: 1.0) => sum + x) / values.length
    : 0.0
}
```

Signature tests work with rest params — the example array elements are
spread as individual arguments. `mean(1.0, 2.0, 3.0, 2.0)` is called
and the result is checked against the `: 2.0` expected return using
exact value comparison (deepEqual).

The array example tells TJS the element type. `[0]` means "array of
integers", `[1.0, 2.0]` means "array of numbers (floats)".

**Heterogeneous arrays** infer a union item type:

```typescript
function log(...args: ['info', 42, true]) {}
// args type: array<string | integer | boolean>
```

### Return Types (Colon Syntax)

Return types use `:`:

```typescript
function add(a: 0, b: 0): 0 {
  return a + b
}

function getUser(id: 0): { name: 'Alice', age: 30 } {
  return { name: 'Alice', age: 30 }
}

function getUserType(id: 0):! { name: '', age: 0 } {
  return { name: 'Alice', age: 30 }
}
```

A return annotation is a **worked example**, compared by deep equality: `add(0, 0)` must be
`0` and `getUser(0)` must be exactly `{ name: 'Alice', age: 30 }`. Use `:!` for the return
TYPE alone (nothing runs), and `:?` for the worked example plus a runtime check of every
result.

### Array Types

Arrays use bracket syntax with an example element:

```typescript
function sum(numbers: [0]): 0 {
  // array of integers
  return numbers.reduce((a, b) => a + b, 0)
}

function names(users: [{ name: '' }]) {
  // array of objects
  return users.map((u) => u.name)
}
```

---

## Safety Markers

### Unsafe Functions

Skip validation for hot paths:

```typescript
function fastAdd(! a: 0, b: 0) { return a + b }
```

The `!` marker at the start of the parameter list skips input validation for that function.

### Safe Functions

Explicit validation (for emphasis):

```typescript
function safeAdd(? a: 0, b: 0) { return a + b }
```

### There Is No `unsafe { }` Block

`unsafe` is a deprecated expression PREFIX, never a block. A wrapper decision is made at transpile
time, so a block could not skip anything a marker does not already skip — the form was
removed because it exempted nothing.

To skip validation, mark the FUNCTION with `!`:

```typescript
function fastPath(! data: [0]) {
  let total = 0
  for (let i = 0; i < data.length; i++) total += data[i]
  return total
}
```

To keep a real `Date` deliberately, use the named escape:

```typescript
const d = LegacyDate(0)
```

`new Date(…)` (also as `new globalThis.Date(…)`) is refused. `Date(…)` called without `new`
is a warning, which `--max-warnings 0` counts: JavaScript's `Date` called as a function
ignores its arguments and returns the current time as a string, so `Date(0)` is not the
epoch. It is a warning rather than a refusal because in AJS `Date(x)` is the date factory,
and AJS source must stay legal TJS. `LegacyDate(x)` is the Date object; `LegacyDate().toString()`
is the string `Date()` returns. The check reads the source, so it does not follow an alias:
`const D = Date; D(0)` is not caught. `Date.now()`, `Date.parse()` and `Date.UTC()` return
numbers and are allowed without comment.

### Module Safety Directive

Set the default validation level for an entire file:

<!-- tjs-doc: fragment -->

```typescript
safety none     // No validation (metadata only)
safety inputs   // Validate function inputs (default)
safety all      // Validate results too (debug mode)
```

`safety all` checks every result that has a return example, as if it were written `:?`. A function marked
`:!`, or `(! …)`, still isn't checked. Without it, only a `:?` result is checked at run time.

---

## Type System

### Type()

Define named types with predicates:

```typescript
// Simple type from example
Type Name = 'Alice'

// Type with description
Type User {
  description: 'a user object'
  example: { name: '', age: 0 }
}

// Type with predicate
Type PositiveNumber {
  description: 'a positive number'
  example: 1
  predicate(x) { return x > 0 }
}
```

Types can be used in function signatures:

```typescript
function greet(name: Name):! '' {
  return `Hello, ${name}!`
}
```

A `Type` in a `.tjs` file checks every item of a list. The library's own `Type(…)`, called from
JavaScript, checks every item up to 193, and about a hundred of a longer list or dictionary, evenly
spread, the first and the last among them. Its `.strip` looks at every item. To check every item of
a long list from JavaScript, use `validate(value, MyType.toJSONSchema())` from `tjs-lang/schema`
with tosijs-schema 1.16.0 or later.

### Generic()

Runtime-checkable generics:

```typescript
Generic Box<T> {
  description: 'a boxed value'
  predicate(x, T) {
    return typeof x === 'object' && x !== null && 'value' in x && T(x.value)
  }
}

// With default type parameter
Generic Container<T, U = ''> {
  description: 'container with label'
  predicate(obj, T, U) {
    return T(obj.item) && U(obj.label)
  }
}
```

#### Declaration Blocks (for TypeScript Consumers)

Generics can include an optional `declaration` block that specifies the
TypeScript interface to emit in `.d.ts` output. This is metadata for TS
consumers — it has no effect on runtime behavior.

```typescript
Generic BoxedProxy<T> {
  description: 'typed reactive proxy'
  predicate(x, T) {
    return typeof x === 'object' && 'value' in x && T(x.value)
  }
  declaration {
    value: T
    path: string
    observe(cb: (path: string) => void): void
    touch(): void
  }
}
```

When emitting `.d.ts` via `tjs emit --dts`, this produces:

<!-- tjs-doc: fragment -->

```typescript
export interface BoxedProxy<T> {
  value: T
  path: string
  observe(cb: (path: string) => void): void
  touch(): void
}
```

The declaration content is raw TypeScript syntax — it's emitted verbatim
into the `.d.ts` file. This lets TJS libraries provide proper TypeScript
interfaces while keeping the TJS source as the single source of truth.

Without a `declaration` block, Generics emit an `any`-based factory stub
that provides basic IDE hints without false type errors.

<!-- TODO review -->

### Union and Enum

A `Union` is a closed set of literals or Types; an `Enum` names its members, so the set can
be enumerated and reverse-looked-up. Both are declarations, and both can be used as
parameter types:

```tjs:inline
Union Direction 'cardinal direction' 'up' | 'down' | 'left' | 'right'

Enum Status 'task status' {
  Pending = 'pending'
  Active = 'active'
  Completed = 'completed'
}

function move(dir: Direction) { return dir }
function setStatus(status: Status) { return status }

console.log(move('up'))                     // up
console.log(move('sideways')?.message)      // Expected Direction for '…move.dir', got string
console.log(setStatus('active'))            // active
console.log(Status.names['active'])         // Active
console.log(Status.values)                  // ['pending', 'active', 'completed']
```

A literal union written straight into a parameter (`dir: 'up' | 'down'`) is the same closed
set without a name.

For a **discriminated union** of shapes, declare each shape as a `Type` and union the Types:

```tjs:inline
Type Circle { example: { kind: 'circle', radius: 1.0 } }
Type Rect { example: { kind: 'rect', width: 1.0, height: 1.0 } }

function area(shape: Circle | Rect):! 0.0 {
  if (shape.kind == 'circle') {
    return Math.PI * shape.radius ** 2
  }
  return shape.width * shape.height
}

console.log(area({ kind: 'rect', width: 2, height: 3 }))  // 6
console.log(area({ kind: 'square' })?.message)            // Expected Circle | Rect for '…area.shape', got object
```

The example's `kind: 'circle'` is an example like any other, so it means "a string": the
shape check tells a circle from a rectangle by its members, and the code branches on `kind`.
To make `kind` a tag, write `kind: Exactly('circle')`.

To give the set a **name**, list the Types in a `Union`. A member that names a Type is
checked with that Type's own check; a literal member is compared with `==`, so a union can
mix the two:

```tjs:inline
Type Circle { example: { kind: Exactly('circle'), radius: 1.0 } }
Type Rect { example: { kind: Exactly('rect'), width: 1.0, height: 1.0 } }

Union Shape 'a 2D shape' { Circle, Rect }
Union MaybeShape 'a shape, or none' { Circle | Rect | 'none' }

function area(shape: Shape):! 0.0 {
  return shape.kind == 'circle' ? Math.PI * shape.radius ** 2 : shape.width * shape.height
}

console.log(area({ kind: 'rect', width: 2, height: 3 }))  // 6
console.log(area({ kind: 'tri', a: 1 })?.message)        // Expected Shape for '…area.shape', got object
console.log(isMonadicError(area(null)))                   // true
console.log(MaybeShape('none'), Shape.values.length)      // true 2
```

Members are separated by `|`, commas or newlines. A member may name a Type declared later in
the file, or one imported from another module (checked with its own `.check`, or compared as
a value if it turns out not to be a runtime type). A bare name the file neither declares nor
imports is a compile error. `Shape.toJSONSchema()` is the `anyOf` of the members' schemas.

The function form `Union('kind', { … })` builds a union **discriminated** by one key: the
value must be an object whose `kind` names one of the variants, and must match that
variant, which is an example shape or a Type:

```tjs:inline
const Tagged = Union('kind', {
  circle: { radius: 1.5 },
  rectangle: { width: 1.5, height: 1.5 },
})

function size(t: Tagged):! 0.0 {
  return t.kind == 'circle' ? t.radius : t.width * t.height
}

console.log(size({ kind: 'rectangle', width: 2, height: 3 }))  // 6
console.log(isMonadicError(size({ kind: 'circle' })))          // true: no radius
console.log(isMonadicError(size({ kind: 'tri' })))             // true: not a variant
console.log(Tagged.toJSONSchema().oneOf[0].properties.kind)    // { const: 'circle' }
```

Inline variant shapes are ordinary values, so `0.0` in one is the integer 0. Write `1.5` for
"any number", or make each variant a Type (`Union('kind', { circle: Circle })`), where an
example means what it says. `Tagged.discriminant` and `Tagged.variants` describe it.

Polymorphic functions dispatch on named Types too (`function area(s: Circle)` and
`function area(s: Rect)` merge into one function), and a value that matches neither returns a
`MonadicError`. There is no compile-time check yet that a set of variants covers every
member of a union.

---

## Structural Equality: Is / IsNot

JavaScript's `==` is broken (type coercion) and `===` is identity-only. For
deep structural comparison, TJS provides `Is` / `IsNot`:

> Note: TJS's `==` / `!=` are **not** structural — they are footgun-free `===`
> (no coercion, unwraps boxed primitives, `null == undefined`). Distinct objects
> are genuinely distinct: `{ a: 1 } == { a: 1 }` is `false`. Use `Is` (below)
> for deep structural comparison.

<!-- TODO review -->

```tjs:inline
// Structural comparison, no coercion
console.log(Is([1, 2], [1, 2]))              // true
console.log(Is(5, '5'))                      // false (different types)
console.log(Is({ a: 1 }, { a: 1 }))          // true
console.log(Is([1, [2, 3]], [1, [2, 3]]))    // true (element by element, recursively)
console.log(IsNot(5, '5'))                   // true

// The infix form works between simple operands, in a statement of its own
const a = { a: 1 }
const b = { a: 1 }
const same = a Is b
console.log(same)                            // true
```

Prefer the call form. The infix `a Is b` is rewritten by a source transform that only
recognises simple operands (names, dotted paths, literals); an object or array literal, a
call with spaces in it, or an `Is` inside another call's arguments is misread or fails to
parse.

### Custom Equality

Objects can define custom equality in two ways:

**1. `[tjsEquals]` symbol protocol** (preferred for Proxies and advanced use):

<!-- tjs-doc: fragment -->

```typescript
import { tjsEquals } from 'tjs-lang/runtime'

// A proxy that delegates equality to its target
const target = { x: 1, y: 2 }
const proxy = new Proxy({
  [tjsEquals](other) { return Is(target, other) }
}, {})

Is(proxy, { x: 1, y: 2 })  // true — delegates to target
```

**2. `.Equals` method** (simple, works on any object or class):

```tjs:inline
class Point {
  constructor(x: 0, y: 0) { this.x = x; this.y = y }
  Equals(other) { return this.x === other.x && this.y === other.y }
}

console.log(Is(Point(1, 2), Point(1, 2)))  // true (uses .Equals)
```

**Priority:** `[tjsEquals]` symbol > `.Equals` method > structural comparison.

The symbol is `Symbol.for('tjs.equals')`, so it works across realms. Access it
via `import { tjsEquals } from 'tjs-lang/runtime'` or `__tjs.tjsEquals` at runtime.

---

## Classes

### Callable Without `new`

In native TJS, classes are automatically wrapped so they can be called
without `new`. TS-originated code keeps JS semantics by default; add `TjsStrict`
to opt it into full TJS:

```typescript
class User {
  constructor(name: '') {
    this.name = name
  }
}

const u1 = User('Alice') // the TJS way
```

The wrapping uses a Proxy on the constructor that intercepts bare calls
and forwards them to `Reflect.construct`, so `User('Alice')` and
`new User('Alice')` produce the same result — an instance.

<!-- TODO review -->

**Methods and constructors validate their typed parameters**, as functions do: `User(42)`
returns a `MonadicError` instead of building a `User` whose `name` is a number. Setters are
not checked (their return value is discarded, so a refusal would silently drop the write).
A method the platform calls and whose result nobody reads, such as
`attributeChangedCallback`, must declare what the platform really passes, or a refused call
silently skips the body; see [Classes in the syntax reference](TJS-SYNTAX.md).

**Which is exactly why `new` on a class declared in this file is an ERROR.** The two
forms are indistinguishable, so the keyword was decoration with the look of
significance. There is no escape, because none is needed: drop the `new`. Built-ins are
untouched — `new Float32Array(4)` is mandatory and still required.

Nothing warns about `new` anywhere else: not on a built-in (`Map()`, `Set()`, `Promise()` and
the typed arrays throw without it), and not on a class imported from another module, which
the compiler cannot see. (The `no-explicit-new` lint rule that did warn was retired in
0.14.1: every case it could still reach was one of these.)

**What gets wrapped:** Only `class` declarations in your `.tjs` file.
Specifically:

- `class Foo { }` in native TJS → wrapped
- Built-in globals (`Boolean`, `Number`, `String`, `Array`) → **never touched**
- Old-style constructor functions (`function Foo() { }` with `Foo.prototype`) → **never touched**

**Why not built-ins:** JavaScript's built-in constructors have dual
behavior — `Boolean(0)` returns the primitive `false` (type coercion),
while `new Boolean(0)` returns a `Boolean` object wrapping `false`
(which is truthy!). If TJS wrapped `Boolean`, then `Boolean(0)` would
silently become `new Boolean(0)` — a truthy object instead of `false`.
The same applies to `Number()`, `String()`, and `Array()`.

**Why not old-style constructors:** If you're using `function` +
`prototype` to build a class manually, you may intentionally want
`Foo(x)` to behave differently from `new Foo(x)` — the same dual
behavior pattern as the built-ins. TJS respects this by only wrapping
the `class` keyword, where calling without `new` has no existing
meaning in JavaScript (it throws `TypeError`).

### Private Fields

Use `#` for private fields:

```typescript
class Counter {
  #count = 0

  increment() {
    this.#count++
  }
  get value() {
    return this.#count
  }
}
```

When converting from TypeScript, `private foo` keeps its name (TypeScript's `private` is
compile-time only); under `/* @tjs TjsStrict */` it becomes a real `#foo`.

### Getters and Setters

Asymmetric types are captured:

```typescript
// A wrapper around Date. `new Date(…)` is rejected in TJS (mutable, time-dependent), so
// each construction uses the named escape `LegacyDate` — see the shipped
// Timestamp module (`import { Timestamp } from 'tjs-lang'`).
class Timestamp {
  #value

  constructor(initial: '' | 0 | null) {
    this.#value =
      initial === null ? LegacyDate() : LegacyDate(initial)
  }

  set value(v: '' | 0 | null) {
    this.#value = v === null ? LegacyDate() : LegacyDate(v)
  }

  get value() {
    return this.#value
  }
}

const ts = Timestamp('2024-01-15')
ts.value = 0 // SET accepts: string | number | null
ts.value // GET returns: Date
```

---

## Polymorphic Functions

Multiple function declarations with the same name are automatically merged into a dispatcher that routes by argument count and type:

```typescript
function describe(value: 0) {
  return 'number: ' + value
}
function describe(value: '') {
  return 'string: ' + value
}
function describe(value: { name: '' }) {
  return 'object: ' + value.name
}

describe(42) // 'number: 42'
describe('hello') // 'string: hello'
describe({ name: 'world' }) // 'object: world'
describe(true) // MonadicError: no matching overload
```

### Dispatch Order

1. **Arity** first (number of arguments)
2. **Type specificity** within same arity: `integer` > `number` > `any`; objects before primitives
3. **Declaration order** as tiebreaker

### Polymorphic Constructors

Classes can have multiple constructor signatures. The first becomes the real JS constructor; additional variants become factory functions:

<!-- tjs-doc: fragment -->

```typescript
class Point {
  constructor(x: 0.0, y: 0.0) {
    this.x = x
    this.y = y
  }
  constructor(coords: { x: 0.0, y: 0.0 }) {
    this.x = coords.x
    this.y = coords.y
  }
}

Point(3, 4) // variant 1: two numbers
Point({ x: 10, y: 20 }) // variant 2: object
```

All variants produce correct `instanceof` results.

### Compile-Time Validation

TJS catches these errors at transpile time:

- **Ambiguous signatures**: Two variants with identical types at every position
- **Rest parameters**: `...args` not supported in polymorphic functions
- **Mixed async/sync**: All variants must agree

---

## Local Class Extensions

Add methods to built-in types without polluting prototypes:

```typescript
extend String {
  capitalize() {
    return this[0].toUpperCase() + this.slice(1)
  }
  words() {
    return this.split(/\s+/)
  }
}

'hello world'.capitalize()  // 'Hello world'
'foo bar baz'.words()       // ['foo', 'bar', 'baz']
```

### How It Works

For known-type receivers (literals, typed variables), calls are rewritten at transpile time to `.call()` — zero runtime overhead:

```javascript
// TJS source:
'hello'.capitalize()

// Generated JS:
__ext_String.capitalize.call('hello')
```

For unknown types, a runtime registry (`registerExtension` / `resolveExtension`) provides fallback dispatch.

### Supported Types

Extensions work on any type: `String`, `Number`, `Array`, `Boolean`, custom classes, and DOM classes like `HTMLElement`. Multiple `extend` blocks for the same type merge left-to-right (later declarations can override earlier methods).

### Rules

- Arrow functions are **not allowed** in extend blocks (they don't bind `this`)
- Extensions are **file-local** — they don't leak across modules
- Prototypes are **never modified** — `String.prototype.capitalize` remains `undefined`

---

## Runtime Features

### `__tjs` Metadata

Every TJS function carries its type information:

<!-- tjs-doc: fragment -->

```typescript
function createUser(input: { name: '', age: 0 }):! { id: 0 } {
  return { id: 123 }
}

console.log(createUser.__tjs)
// {
//   params: {
//     input: {
//       type: { kind: 'object', shape: { name: { kind: 'string' }, age: { kind: 'integer' } } },
//       required: true,
//       …
//     }
//   },
//   returns: { type: { kind: 'object', shape: { id: { kind: 'integer' } } } },
//   …
// }
```

This enables:

- Autocomplete from live objects
- Runtime type validation
- Automatic documentation generation
- JSON Schema generation (see below)

### JSON Schema

TJS types and function signatures can be exported as standard JSON Schema. Instead of writing schemas and inferring types (Zod), you write typed functions and get schemas out.

#### From Types

```typescript
Type User {
  example: { name: '', age: 0, email: '' }
}

User.toJSONSchema()
// {
//   type: 'object',
//   properties: {
//     name: { type: 'string' },
//     age: { type: 'integer' },
//     email: { type: 'string' }
//   },
//   required: ['name', 'age', 'email'],
//   additionalProperties: false
// }

User.check({ name: 'Alice', age: 30, email: 'a@b.com' })  // true
User.strip({ name: 'Alice', age: 30, secret: 'pw' })
// { name: 'Alice', age: 30 } — extra fields removed
```

#### From Function Signatures

```typescript
import { functionMetaToJSONSchema } from 'tjs-lang/lang'

function createUser(name: '', age: 0):! { id: 0, name: '' } {
  return { id: 1, name }
}

const { input, output } = functionMetaToJSONSchema(createUser.__tjs)
// input:  { type: 'object', properties: { name: { type: 'string' }, age: { type: 'integer' } }, required: ['name', 'age'] }
// output: { type: 'object', properties: { id: { type: 'integer' }, name: { type: 'string' } }, ... }
```

A function passed through the runtime's `wrap()` also carries `.schema()` on its metadata
(`wrap` accepts the metadata the transpiler emitted):

```typescript
import { wrap } from 'tjs-lang/runtime'

const checked = wrap(createUser, createUser.__tjs)
checked.__tjs.schema() // same { input, output } result
```

#### Unions and Enums

```typescript
const Direction = Union('direction', ['up', 'down', 'left', 'right'])
Direction.toJSONSchema() // { type: 'string', enum: ['up', 'down', 'left', 'right'] }

const Status = Enum('status', { Active: 1, Inactive: 0 })
Status.toJSONSchema() // { type: 'number', enum: [1, 0] }
```

This gives you OpenAPI-ready API contracts from your function signatures — no extra schema definitions needed.

### Monadic Errors

Type validation failures return `MonadicError` instances (extends `Error`),
not thrown exceptions:

```typescript
import { isMonadicError } from 'tjs-lang/runtime'

const result = createUser(123, 30) // wrong type for name
// MonadicError: Expected string for 'users.tjs:1:createUser.name', got number

if (isMonadicError(result)) {
  console.log(result.message) // "Expected string for 'users.tjs:1:createUser.name', got number"
  console.log(result.path) // "users.tjs:1:createUser.name" (file and line, then the parameter)
  console.log(result.expected) // "string"
  console.log(result.actual) // "number"
}
```

**`received` is the argument the check refused**, as it arrived, so the receiver of a type
error can see what it got and not just its type. When a member fails, it is the whole
argument, not the member: `area(r: { width: 0, height: 0 })` called with `{ width: 3 }` gives
an error whose `path` names `r.height` and whose `received` is `{ width: 3 }`, because the
mistake is that this is not a rectangle. It is not enumerable: logging the error or
`JSON.stringify(result)` never walks it, however large or cyclic it is.

No try/catch gambling. The host survives invalid inputs.

**Propagation.** A `MonadicError` passed where it does not fit a parameter's type is returned
unchanged, without running the body — so an error travels down a call chain to the one place
you check it. It is decided AT the type check, which means a function that declares it takes
any value receives one: `log(detail: any)` and `isErr(x: unknown)` run. (Not `e: Error`:
`Error` is not a runtime type, so that parameter warns and checks nothing.)
A plain `Error` where something else is expected is an ordinary type error, and that `Error`
is its `received`.

For general-purpose error values (not type errors), the runtime's `error()` helper returns
a plain `{ $error: true, message }` object, checkable with `isError()`. Prefer a
`MonadicError` and `isMonadicError()`; `isError()` is deprecated.

### Error History

Since monadic errors don't throw, they can silently vanish if nobody checks the return value. TJS tracks recent type errors in a ring buffer so you can catch these:

(A record is text: the message, the path and, with a runtime installed, where the call came from.
It never holds what was refused, so it is not the error object your call returned. That one has the
value, as `received`; a recorded one has it only for a number, a boolean or a short text, and not
for a call refused before a runtime was installed.)

```typescript
// Errors are tracked automatically (on by default, zero cost on happy path)
greet(42) // returns MonadicError, caller ignores it
processOrder('bad') // same

// Check what failed recently
const recent = __tjs.errors() // → recent MonadicErrors (newest last, max 64)
for (const err of recent) {
  console.log(err.message, err.path)
}

// Testing workflow: clear → run → check for surprises
__tjs.clearErrors()
runMyCode()
expect(__tjs.errors()).toEqual([]) // no unexpected type errors

// Total count survives ring buffer wrapping
__tjs.getErrorCount() // → total since last clear
```

### Runtime Configuration

```typescript
import { configure } from 'tjs-lang/runtime'

// Log type errors to console when they occur
configure({ logTypeErrors: true })

// Throw type errors instead of returning them (for debugging)
configure({ throwTypeErrors: true })

// Enable call stack tracking (off by default — ~2x overhead)
// Useful for server-side logging and agent debugging without devtools
configure({ callStacks: true })

// Disable error history tracking (on by default, zero cost on happy path)
configure({ trackErrors: false })
```

Both `logTypeErrors` and `throwTypeErrors` work on the shared runtime and isolated `createRuntime()` instances.
In a built app, `configure()` is all you need: it installs the shared runtime if nothing has.

### Inline Tests

Tests live next to code:

```typescript
function double(x: 0): 0 { return x * 2 }

test 'doubles numbers' {
  expect(double(5)).toBe(10)
  expect(double(-3)).toBe(-6)
}
```

Tests are extracted at compile time and can be:

- Run during transpilation
- Stripped in production builds
- Used for documentation generation

### WASM Blocks

Drop into WebAssembly for compute-heavy code:

```typescript
function vectorDot(! a: Float32Array, b: Float32Array, len: 0):! 0.0 {
  return wasm {
    let sum = 0.0
    for (let i = 0; i < len; i++) {
      sum = sum + a[i] * b[i]
    }
    return sum
  } fallback {
    let sum = 0
    for (let i = 0; i < len; i++) sum += a[i] * b[i]
    return sum
  }
}
```

The enclosing function's parameters are captured automatically. A block returns its result
with `return`; it cannot assign to the function's own variables. `fallback { }` runs where
WebAssembly is unavailable. A block that cannot compile is a compile error, naming why. The
[WASM Quick Start](docs/WASM-QUICKSTART.md) walks through it; [WASM in TJS](DOCS-WASM.md) is
the reference.

#### SIMD Intrinsics (f32x4)

For compute-heavy workloads, use f32x4 SIMD intrinsics to process 4 float32 values per instruction:

```typescript
function scale(! arr: Float32Array, len: 0, factor: 0.0) {
  wasm {
    let s = f32x4_splat(factor)
    for (let i = 0; i < len; i += 4) {
      let off = i * 4
      let v = f32x4_load(arr, off)
      f32x4_store(arr, off, f32x4_mul(v, s))
    }
  } fallback {
    for (let i = 0; i < len; i++) arr[i] *= factor
  }
}
```

Available intrinsics:

| Intrinsic                           | Description                          |
| ----------------------------------- | ------------------------------------ |
| `f32x4_load(ptr, byteOffset)`       | Load 4 floats from memory into v128  |
| `f32x4_store(ptr, byteOffset, vec)` | Store v128 as 4 floats to memory     |
| `f32x4_splat(scalar)`               | Fill all 4 lanes with a scalar value |
| `f32x4_extract_lane(vec, N)`        | Extract float from lane 0-3          |
| `f32x4_replace_lane(vec, N, val)`   | Replace one lane, return new v128    |
| `f32x4_add(a, b)`                   | Lane-wise addition                   |
| `f32x4_sub(a, b)`                   | Lane-wise subtraction                |
| `f32x4_mul(a, b)`                   | Lane-wise multiplication             |
| `f32x4_div(a, b)`                   | Lane-wise division                   |
| `f32x4_neg(v)`                      | Negate all lanes                     |
| `f32x4_sqrt(v)`                     | Square root of all lanes             |

Also `f32x4_min`/`f32x4_max`, the lane-wise comparisons and `f32x4_select`: see the
[WASM Quick Start](docs/WASM-QUICKSTART.md) for the full list.

This mirrors C/C++ SIMD intrinsics (`_mm_add_ps`, etc.) — explicit, predictable, no auto-vectorization magic.

#### Zero-Copy Arrays: `wasmBuffer()`

By default, typed arrays passed to WASM blocks are copied into WASM memory before the call and copied back out after. For large arrays called frequently, this overhead can negate WASM's speed advantage.

`wasmBuffer(Constructor, length)` allocates typed arrays directly in WASM linear memory. These arrays work like normal typed arrays from JavaScript, but when passed to a `wasm {}` block, they're zero-copy — the data is already there.

```typescript
// Allocate particle positions in WASM memory
const starX = wasmBuffer(Float32Array, 50000)
const starY = wasmBuffer(Float32Array, 50000)

// Use from JS like normal arrays
for (let i = 0; i < 50000; i++) {
  starX[i] = (Math.random() - 0.5) * 2000
  starY[i] = (Math.random() - 0.5) * 2000
}

// Zero-copy SIMD processing
function moveParticles(! xs: Float32Array, ys: Float32Array, len: 0, dx: 0.0, dy: 0.0) {
  wasm {
    let vdx = f32x4_splat(dx)
    let vdy = f32x4_splat(dy)
    for (let i = 0; i < len; i += 4) {
      let off = i * 4
      f32x4_store(xs, off, f32x4_add(f32x4_load(xs, off), vdx))
      f32x4_store(ys, off, f32x4_add(f32x4_load(ys, off), vdy))
    }
  } fallback {
    for (let i = 0; i < len; i++) { xs[i] += dx; ys[i] += dy }
  }
}

// After WASM runs, JS sees the mutations immediately
moveParticles(starX, starY, 50000, 1.0, 0.5)
console.log(starX[0]) // updated in place, no copy
```

Key points:

- Supported constructors: `Float32Array`, `Float64Array`, `Int32Array`, `Uint8Array`
- Uses a bump allocator — allocations persist for program lifetime
- All WASM blocks in a file share one 64MB memory
- Regular typed arrays still work (copy in/out as before)
- Use `!` (unsafe) on hot-path functions to skip runtime type checks

---

## Module System

TJS preserves standard ES module semantics exactly. `import` and `export` statements pass through to the output unchanged — TJS does not have its own module resolver.

### Importing .tjs Files

In **Bun**, preload the TJS plugin (`preload = ["tjs-lang/bun-plugin"]` in `bunfig.toml`):

```typescript
// .tjs files are transpiled automatically on import
import { processOrder } from './orders.tjs'
import { validateUser } from './users.ts' // TS files also work
```

<!-- TODO review -->

That preload is a runtime registration, which `Bun.build` ignores. To **bundle** a `.tjs`
graph, pass the build plugin:

```typescript
import { tjsPlugin } from 'tjs-lang/bun-build-plugin'

await Bun.build({
  entrypoints: ['src/index.tjs'],
  outdir: 'dist',
  plugins: [tjsPlugin()],
})
```

Two options, both off by default:

- `runTests: true` runs each file's signature examples and `test` blocks as it loads, so a
  wrong return example fails the build instead of passing until someone runs `tjs check`
  (with the preload, set `TJS_RUN_TESTS=1` for the same effect). It costs a test run per file.
- `sharedPrelude: true` makes every module import one shared copy of the small runtime that
  emitted code carries (from `tjs-lang/prelude`) instead of inlining its own. A bundle of N
  modules then parses that code once instead of N times; gzip already folds the copies, so
  the saving is parse size rather than transfer. The programmatic spelling is
  `tjs(source, { prelude: 'import' })`. Use it only for a bundle built by the same tjs-lang
  version: the prelude is matched by content hash, and a module compiled by a different
  version is refused at load. Default output stays standalone.

In the **browser playground**, local modules are resolved from the playground's module store. Relative imports are looked up by name:

```typescript
import { formatDate } from './date-utils' // resolves from saved modules
```

In **production builds** (`tjs emit`), TJS transpiles `.tjs` → `.js`, and rewrites relative
`./x.tjs` imports to `./x.js` (in the `.d.ts` too), so the output runs in plain Node or a
browser with no `.tjs` loader. Your bundler (esbuild, Rollup, etc.) handles resolution of the
output `.js` files normally.

### Importing JS/TS Libraries

TJS files can import any JavaScript or TypeScript library. The imported code runs without TJS validation — it's just normal JS. Add a TJS wrapper at the boundary if you want type safety:

```typescript
import { rawGeocode } from 'legacy-geo-pkg'

// Wrap at the boundary: rawGeocode is unchecked, and `:?` makes geocode check every result.
// (`:?` also runs the worked example, so it has to be true: Null Island is at 0, 0.)
function geocode(addr: 'Null Island'):? { lat: 0.0, lon: 0.0 } {
  return rawGeocode(addr)
}
```

### CDN Imports

URL imports work with any ESM CDN:

```typescript
import lodash from 'https://esm.sh/lodash@4.17.21'
```

### Circular Dependencies

TJS doesn't interfere with JS module loading. Circular imports work the same way as in standard ES modules — use lazy getters or late binding if you need to break cycles, exactly as you would in plain JS.

### TypeScript Declaration Files (.d.ts)

TJS can generate `.d.ts` files so TypeScript consumers can use TJS-authored libraries with autocomplete and tooltips:

```bash
bun src/cli/tjs.ts emit --dts src/lib.tjs -o dist/lib.js
# Generates dist/lib.js + dist/lib.d.ts
```

From code:

```typescript
import { tjs, generateDTS } from 'tjs-lang'

const result = tjs(source)
const dts = generateDTS(result, source)
```

Functions get full type declarations. Classes, generics, and predicate-based types get `any`-based stubs that provide IDE hints (parameter names, object shapes) without generating false lint errors for types that TJS validates at runtime.

---

## TypeScript Compatibility

### TS → TJS Converter

Convert existing TypeScript:

```bash
bun src/cli/tjs.ts convert file.ts --emit-tjs   # TJS source; without the flag, JavaScript
```

<!-- TODO review -->

<!-- tjs-doc: fragment -->

```typescript
// TypeScript
function greet(name: string, age?: number): string { ... }

// Converts to TJS
function greet(name: string, age: number | undefined):! string { ... }
```

The converter keeps TypeScript's sound type names (`string`, `number`, `boolean`), which TJS
checks at runtime exactly as it would the equivalent examples, and marks a return type `:!`
(type only), because TypeScript gives no worked result to test against.

### What Gets Converted

| TypeScript                 | TJS                                              |
| -------------------------- | ------------------------------------------------ |
| `name: string`             | `name: string`                                   |
| `age: number`              | `age: number`                                    |
| `flag: boolean`            | `flag: boolean`                                  |
| `items: string[]`          | `items: [string]`                                |
| `age?: number`             | `age: number \| undefined`                       |
| `): string {`              | `):! string {`                                   |
| `private foo`              | `foo` (`#foo` under `/* @tjs TjsStrict */`)      |
| `interface User`           | `Type User { example: { … } }`                   |
| `type Status = 'a' \| 'b'` | `Union Status 'Status' 'a' \| 'b'`                |
| `enum Color`               | `Enum Color 'Color' { … }`                       |
| `new Date(x)`              | `LegacyDate(x)`                                  |
| a coercing `v == 0`        | `DangerousLegacyEquals(v, 0)`                    |

> **Optional params:** TypeScript `x?: boolean` becomes TJS `x: boolean | undefined`.
> This preserves the three-state semantics (`true` / `false` / `undefined`)
> using a union type. The param is required but explicitly accepts `undefined`.

Converted output carries a `/* tjs <- file.ts */` annotation, which means "JavaScript
semantics": that is why the converter writes each place the code relies on JavaScript's
behaviour as a named escape (`LegacyDate`, `DangerousLegacyEquals`, `LegacyTypeOf`,
`LegacyDefault`). Those spellings mean the same under both rule sets, so when you
**graduate** the file to native TJS (removing the annotation, `graduate()` in
`tjs-lang/lang`), it keeps doing what it did. `graduate()` refuses a file that uses `eval` or
`new Function`, which nothing can preserve.

---

## Performance

| Mode            | Overhead       | Use Case                     |
| --------------- | -------------- | ---------------------------- |
| `safety none`   | **1.0x**       | Metadata only, no validation |
| `safety inputs` | **~1.15-1.3x** | Production                   |
| `(!) unsafe`    | **1.0x**       | Hot paths                    |
| `wasm {}`       | **<1.0x**      | Compute-heavy code           |

### Why ~1.15x, Not 25x

Most validators interpret schemas at runtime (~25x overhead). TJS generates inline checks at transpile time:

<!-- tjs-doc: fragment -->

```typescript
// Generated for `input: { name: '', age: 0 }` (simplified; JIT-friendly)
if (typeof input !== 'object' || input === null || Array.isArray(input))
  return __tjs.typeError('fn.input', 'object', input)
if (typeof input.name !== 'string')
  return __tjs.typeError('fn.input.name', 'string', input.name)
if (typeof input.age !== 'number' || !Number.isInteger(input.age))
  return __tjs.typeError('fn.input.age', 'integer', input.age)
```

No schema interpretation. No object iteration. The JIT inlines these completely.

---

## Bare Assignments

Uppercase identifiers automatically get `const`:

```typescript
Foo = Type('test', 'example') // becomes: const Foo = Type(...)
MyConfig = { debug: true } // becomes: const MyConfig = { ... }
```

This is a **native-TJS** convenience. It's **off** for
plain JS (`dialect: 'js'`), TS-originated, and VM code — those are left exactly
as written. And it only fires on the **first assignment of an undeclared**
uppercase name; a reassignment of a binding you already declared
(`let B = null; … B = 2`) is untouched.

> **Footgun:** the first assignment becomes a `const`, so a later `Foo = …` in
> the same file will throw. If a value needs to change, declare it with `let`
> (`let Foo = …`) rather than relying on the bare-assignment shorthand.

---

## Limitations

### What TJS Doesn't Do

- **No complex type inference** — you provide examples, not constraints
- **No type-level computation** — no conditional types, mapped types, etc.

### What TJS Intentionally Avoids

- Build steps beyond transpilation
- External type checkers
- Complex tooling configuration
- Separation of types from runtime

---

## Troubleshooting

### Common Transpilation Errors

**"Unexpected token"** — Usually means TJS-specific syntax (`:` params, `:` returns, `Type`, `Generic`) wasn't recognized. Check:

- Is the file being parsed as TJS (not plain JS)?
- Are `Type`/`Generic`/`Union` declarations at the top level (not inside functions)?
- Is the `: returnType` before the function body `{`?

**"Type is not defined" / "Generic is not defined"** — `Type Name …` becomes a call to `Type(…)` from the small runtime that every emitted file carries inline, so emitted code needs no setup. If you see this at runtime, the file was not transpiled through TJS (for example, a `.tjs` file loaded as plain JavaScript without the Bun plugin).

**Signature test failures** — TJS runs your function with its example values at transpile time. If the function fails with its own examples, transpilation reports an error. Fix the function or choose better examples:

<!-- tjs-doc: fragment -->

```typescript
// BAD: inverse(0) is Infinity, and the return example claims 0.0
function inverse(x: 0): 0.0 {
  return 1 / x
}

// GOOD: inverse(2) really is 0.5
function inverse(x: 2): 0.5 {
  return 1 / x
}
```

**Monadic errors instead of exceptions** — TJS validation returns `MonadicError` objects (a subclass of `Error`), it doesn't throw. Check with `isMonadicError(result)`, not `try/catch`:

```typescript
import { isMonadicError } from 'tjs-lang/runtime'

const result = myFunction(badInput)
if (isMonadicError(result)) {
  console.log(result.message) // "Expected string for 'file.tjs:3:myFunction.name', got number"
}
```

### Debugging Type Checks

Every transpiled function has `.__tjs` metadata you can inspect:

```typescript
console.log(myFunction.__tjs)
// { params: { name: { type: { kind: 'string' }, required: true, … } },
//   returns: { type: { kind: 'string' } }, … }
```

The transpiled JS is readable — look at the generated code to see exactly what checks run:

```bash
bun src/cli/tjs.ts emit myfile.tjs  # see the generated JS
```

### When to Use `!` (Unsafe)

Mark functions unsafe when:

- The data source is already validated (e.g., internal helper called only from a validated wrapper)
- You're in a hot loop and profiling shows the checks matter
- You're calling a function millions of times with known-good data

Don't use `!` at system boundaries (API handlers, user input, external data).

---

## Learn More

- [AJS Documentation](DOCS-AJS.md) — The agent runtime
- [Builder's Manifesto](MANIFESTO-BUILDER.md) — Why TJS is fun
- [Enterprise Guide](MANIFESTO-ENTERPRISE.md) — Why TJS is safe
- [Technical Context](CONTEXT.md) — Architecture deep dive
