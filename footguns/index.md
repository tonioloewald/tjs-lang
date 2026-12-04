<!--{"parent": "tjs.md", "order": 4}-->

# JS Footguns That TJS Quietly Fixes

JavaScript has a small set of legendary, well-documented gotchas that no one
defends but that the spec will never change. Native TJS fixes them at the
language level so you don't have to remember which version of an idiom to
use in which context.

A runnable demo lives at [`examples/js-footguns-fixed.tjs`](../examples/js-footguns-fixed.tjs):

```bash
bun src/cli/tjs.ts run examples/js-footguns-fixed.tjs
```

All the fixes below are **always on in `.tjs`** (the default for
native TJS files). They are **off** under `TjsCompat`, in `fromTS`-emitted
code, and in AJS/VM targets — so existing JS/TS semantics are preserved
when you opt out.

---

## 1. `Boolean(new Boolean(false))` is `true` (and friends)

A boxed primitive is an `Object`, and the spec's `ToBoolean` operation
declares any `Object` truthy. The result:

<!-- tjs-doc: fragment -->

```js
Boolean(new Boolean(false))   // true   — wrong!
if (new Boolean(false)) { ... }   // enters branch — wrong!
!new Boolean(false)           // false  — wrong!
new Boolean(false) || 'x'     // Boolean { false } — wrong!
new Boolean(false) ? 'y' : 'n'  // 'y' — wrong!
```

`Symbol.toPrimitive` doesn't fire for boolean coercion, so there is no
hook to fix this in plain JS. **TJS rewrites every truthiness context**
(including `if`, `while`, `for`, `do`, `!`, `&&`, `||`, ternary, and
top-level `Boolean(x)` calls) to call `__tjs.toBool(x)`, which unwraps
boxed primitives before applying `ToBoolean`:

<!-- tjs-doc: fragment -->

```tjs
const b = Object(false)
Boolean(b)                     // false  ✓
if (b) ...                     // does not enter  ✓
!b                             // true   ✓
b || 'x'                       // 'x'    ✓
```

The `&&` / `||` rewrites preserve JS's value-returning semantics: `a && b`
still returns `a` when `a` is falsy (after unwrapping) and `b` otherwise.
Side effects fire exactly as they would in raw JS — `inc() && inc()` calls
`inc` twice. No double-evaluation.

`??` (nullish coalescing) is intentionally **not** rewritten. Its semantics
are about `null`/`undefined` specifically, not truthiness, so boxed
primitives behave correctly already (`new Boolean(false) ?? 'fallback'`
returns the wrapper, which is what you'd want).

`===` / `!==` (identity) are also not touched — that's a different
footgun, handled by the `Is` operator (see below).

> **Why fix, and ban only the constructors?** Boxed primitives have legitimate
> uses (passing primitives by reference, attaching properties for tagging), so
> TJS lets you use them and makes them work the way the name implies. What it
> refuses is `new Boolean(x)`, `new String(x)` and `new Number(x)`: almost
> always a slip for `Boolean(x)` and friends. A deliberate wrapper has a
> spelling that says so, `Object(x)`.

## 2. `==` is a coercion lottery; `NaN !== NaN`

Raw JS `==` coerces wildly across types:

<!-- prettier-ignore -->
<!-- tjs-doc: fragment -->

```js
'5' == 5     // true
'' == false  // true
0 == ''      // true
[1] == 1     // true
```

…and `NaN` is famously unequal to itself, which makes "is this a real
number?" checks awkward.

Native TJS rewrites `==` and `!=` to **honest equality** (the `Eq` /
`NotEq` runtime functions):

<!-- tjs-doc: fragment -->

```tjs
'5' == 5          // false  ✓ (different types, no coercion)
NaN == NaN        // true   ✓
null == undefined // true   (preserved — this one is actually useful)
```

Boxed primitives are unwrapped before comparison: `new Boolean(false) == false`
is `true`.

For **deep structural equality** of objects, arrays, Maps, and Sets, use
the explicit `Is` / `IsNot` operators:

<!-- tjs-doc: fragment -->

```tjs
Is({a: 1}, {a: 1})    // true   ✓
Is([1, 2], [1, 2])    // true   ✓
{a: 1} Is {a: 1}      // true   ✓ (infix form)
```

Identity comparison stays available as `===` / `!==` when you really
mean "same reference."

## 3. `typeof null === 'object'`

The original JS bug, preserved forever for backward compatibility.
In `.tjs`, `typeof` is rewritten to a runtime helper that returns
`'null'` for `null`:

```tjs
typeof null   // 'null'  ✓
typeof undefined   // 'undefined'
typeof 42     // 'number'
```

## 4. `let x` (uninitialized) silently leaves a hole

Raw JS: `let x` declares a variable bound to `undefined`. There's no
indication whether you forgot to initialize it, intend to assign it
later, or intend it to actually be undefined.

The linter's `safe-assign-let-needs-type` rule warns:

```tjs
let x                     // ⚠ let needs initializer or type annotation
let result: ''            // ✓ type annotation, no init
let count = 0             // ✓ inferable from init
let y = null              // ℹ a note, not a warning: nothing checks what it later holds
```

Once a `let` is "typed" (annotated or inferable), assigning literal
`undefined` / `null` / `void 0` to it is also flagged:

```tjs
let name = 'world'
name = undefined          // ⚠ Cannot assign undefined to typed let 'name'
```

A let that is "a value or nothing" (a timer, a lock, a pending request) says so in its
annotation, and may then be cleared. `| null` admits `null`; `| undefined` admits `undefined`
and `void 0`, the same distinction a `0 | null` parameter makes at runtime:

```tjs
let timer: 0 | null = null
timer = 1
timer = null              // ✓ the annotation allows it
```

These are lint warnings: `tjs check` reports them, and under `TjsStrict` they are errors that
fail the check. The note about `let y = null` is not counted by `--max-warnings` and `tjs check`
does not print it. From code, call `lint()` from `tjs-lang/lang`.

The annotation is checked by the linter, statically, and never at run time. After
`let count: 0 = 0`, the linter flags `count = 'x'` (`safe-assign-type-mismatch`) wherever it
can tell the assigned value's type: a literal, a parameter with an example, another annotated
`let`, a `const` with a literal value, or a call to a function in the file with a return
example. Where it cannot tell (an untyped parameter, a call to an import), it says nothing,
and the program runs whatever the value is. A `let` without an annotation is not checked this
way.

## 5. Classes that require `new`

Calling a class without `new` throws a `TypeError`. (The sloppy-mode leak to
the global object is the older `function` constructor's footgun.) TJS wraps user classes (always, in
`.tjs`) so they are CALLED — and because the two forms then produce identical
objects, `new` on a class declared in the file is an error rather than a synonym:

<!-- tjs-doc: expect-error -->

```tjs
class Point {
  constructor(x: 0, y: 0) { this.x = x; this.y = y }
}

Point(1, 2)              // ✓ the TJS way
new Point(1, 2)          // ✗ ERROR — the two forms are identical, so `new` said nothing
```

Scoped to classes declared in the file. For a built-in, `new` is **mandatory**:
`new Float32Array(4)` throws without it, so those are untouched, and nothing warns about
them.

## 6. `var` hoisting and the temporal dead zone

`var` declarations are a parse error in `.tjs`. Use
`let` and `const` exclusively, get block scoping, and avoid the entire
class of "wait, that's hoisted?" bugs.

---

## Opting out

If you have a specific file where you need raw JS semantics:

```tjs
TjsCompat // read this file as JavaScript: the .tjs rules are off
```

Code converted from TypeScript (`fromTS`) is read as JavaScript by default;
add `TjsStrict` to opt it into the `.tjs` rules, including input validation.
