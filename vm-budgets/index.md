<!--{"parent": "ajs.md", "order": 5.5, "book": ["default"]}-->
<!-- TODO review -->

# VM budgets: fuel, memory and boundary limits

AJS runs untrusted code, often code a model wrote, inside your JavaScript process. Its budgets
are therefore security promises, not tuning knobs: a run may use only the work, memory and
boundary traffic you allowed it, and when it reaches a limit it fails as a value instead of
taking the host down.

Two words recur. The **guest** is the AJS program and every value it holds: its variables, its
arguments, what its atoms return to it. The **host** is your JavaScript process: the code that
calls `vm.run`, the capabilities it passes in, and the atoms it registers.

What to read:

- **Embedding the VM:** [The budgets](#the-budgets), [When a budget
  refuses](#when-a-budget-refuses) and [Why not ask the
  runtime](#why-not-ask-the-runtime-how-much-memory-is-in-use).
- **Writing agents:** [Refused, not charged](#refused-not-charged-implicit-coercion) and [Exact
  operand types](#exact-operand-types).
- **Writing custom atoms:** [What this means for your atoms](#what-this-means-for-your-atoms).
- **How the VM keeps them:** [tosijs-vm's own page](https://vm.tosijs.net/vm-budgets/).

How to call `vm.run` and pass capabilities is covered in [Hosting the VM](/ajs-host/); this
chapter covers what the budget options mean.

## The budgets

Every option is set per run, in the third argument to `vm.run`.

| Option | Default | What it bounds |
|---|---|---|
| `fuel` | 1,000 | **Work.** Every step, expression node and allocated byte is charged (rates below). When fuel runs out the run ends with `Out of Fuel`. Fuel is the time budget for computation. |
| `timeoutMs` | 60s, or twice the slowest registered atom's timeout if that is longer | **Wall-clock time**, including time spent waiting on a capability, which costs no fuel. The default does not depend on `fuel`. Whichever of the two runs out first ends the run. A run that is computing is stopped between steps: the VM looks at the clock every 64 steps, and (0.14.7) whenever 100 fuel has been spent since it last looked, so a run of long steps stops at the next one. Two limits to that: with `fuel: Infinity` no fuel is spent, so only the 64-step look applies; and one step that is already running finishes first, where a single expression that makes many calls is ONE step, bounded by its fuel and not by the deadline. |
| `timeoutOverrides` | each atom's own `timeoutMs` (1s unless the atom says otherwise) | **One call's wall-clock time**, per atom (`{ httpFetch: 30_000 }`; `0` disables). |
| `maxHeapBytes` | 64MB | **Peak live memory**, as the VM estimates it: the bytes guest state holds at once. The engine can hold more: see [Leave headroom](#leave-headroom). |
| `membraneMaxBytes` | 4MB | **One value crossing the capability boundary**, in either direction: what an IO atom returns into the VM (the bytes copied), and what it hands out to a capability. Outbound (since 0.14.5) a value with a CYCLE is refused (JSON cannot express it), and what its shared references ADD when serialized (each shared object once per place it appears, measured as `JSON.stringify` writes it, in UTF-16 bytes) must fit this budget together with the copy, and what the fuel can pay; that excess is billed as fuel. That holds at every outbound door: a host store, `storeSet` and `cache` on the run's default store, every custom atom, a remote `agentRun`. With this and fuel both Infinity, the longest string a host can build still bounds it. (The run's result and trace do not read this budget: see the row below.) |
| (the run's result and trace) | none to set | **What goes back to the host.** Not `membraneMaxBytes`: a cycle, or nesting past `maxDepth`, is refused; what shared references add when serialized must be paid for by the remaining fuel past the first 64 KB (3 x `maxHeapBytes` when fuel is Infinity); content past 8 x `maxHeapBytes` as JSON writes it is refused; and the result and trace together stay under the longest string a host can build. The trace is measured as one value and cut, with a warning, at the first event that would break these. On failure `result` is the error. |
| `maxDepth` | 2,000 (a whole number of at least 1, or Infinity) | **How deep one value may nest**, in nested containers, at every door: a capability's input and return, the run's arguments, result and trace (0.14.5). At the exits (a capability's input, the result, the trace) a shared subtree counts at every depth it appears. The default stays under what Node 22's serializers can follow (`JSON.stringify` ~6,844 levels, `structuredClone` ~2,889). |
| `maxSchemaDepth`, `maxSchemaSize` | 32, 10,000 | **A schema the program writes or carries**: how deep it nests, and how many keys it has in all. Up to 500 and 100,000. (0.14.17) |
| (the program itself) | none to set | **How big a program may be** (0.14.17): 50,000 parts, 1,048,576 characters, 1,000 levels, 32 arguments to a call, 512 characters in a name. Checked before the run starts; past one, `vm.run` throws. (A name only the program's own steps use is checked when its step runs, and ends the run.) `checkProgram(program)`, from `tosijs-vm/ast`, says so without running it. [More](https://vm.tosijs.net/vm-budgets/#how-big-a-program-may-be). |
| `argsMaxBytes` | 4MB | **The run's arguments**, copied in before the run starts. Fuel also bounds them: one unit of fuel pays for 8,000 bytes. |
| `quotas` | none | **Calls per atom** (`{ llmPredict: 3 }`), for work outside the VM that fuel cannot see. An atom not listed is unlimited. |
| `quotaUsed` | a fresh counter per run | **The counter `quotas` counts against.** A quota counts calls within one run, so an agent that can start a nested run gets a fresh allowance there. To hold a cap across nested runs, pass the same `quotaUsed` object to each. It is trusted host state: never build it from anything a guest can write. |
| `costOverrides` | each atom's own `cost` | **The fuel price of an atom** (`{ httpFetch: 5 }`). |

`maxSourceBytes` belongs to the parser, not the run. The deprecated `vm.run(source)`, `Eval` and
`SafeFunction` apply it at 8KB by default; `transpile` applies it only when you pass it
(`transpile(source, { maxSourceBytes })`), so set it wherever the source comes from someone else.
See [Safe Eval](/safe-eval/).

What fuel costs:

- an atom call: its `cost`, 1 for most atoms;
- an expression node (an operator, a name, a member read): 0.01;
- an allocation: 1 per 20,000 bytes;
- the run's arguments: 1 per 8,000 bytes. Copying them in visits every value, and that walk is
  charged per node at the rate binding the same data costs, which works out higher than a flat
  allocation.

For sizing: one pass of a small `while` loop that updates two variables costs about half a unit,
so the default 1,000 runs about 2,000 such iterations. Measure your own agents with `fuelUsed`
(below) and set the budget with headroom.

Fuel and the heap ceiling answer different questions. Fuel bounds how much a program does over
its lifetime; it says nothing about how much it holds at any moment. A run that builds a 4MB
string pays about 200 fuel for it, well inside a generous budget, and could still be more memory
than you want one agent to hold. So the two are separate limits:

```javascript
import { transpile } from 'tjs-lang/lang'
import { AgentVM } from 'tjs-lang/vm-ast'

const { ast } = transpile(`
  function big({ n = 1000 }) {
    const s = 'x'.repeat(n)
    return { len: s.length }
  }
`)
const vm = new AgentVM()

const run = await vm.run(ast, { n: 2_000_000 }, {
  fuel: 100_000,
  maxHeapBytes: 1024 * 1024, // 1MB
})
run.error.message
// 'Heap limit exceeded: guest state holds ~4MB, limit 1MB. Fuel bounds total work;
//  this bounds peak memory. Raise it with the maxHeapBytes run option if the workload
//  genuinely needs it.'
run.error.op // 'expr.repeat'
```

The refusal happens before the string exists. `repeat` computes the size of its result from its
arguments (two million UTF-16 characters, about 4MB) and is refused at **the gate**: the check,
made before anything is built, that charges fuel for that size and tests it against the heap
ceiling. The figure in the message is what guest state would hold if the allocation went ahead:
current holdings plus the request.

Nothing is thrown into your code. `vm.run` resolves to `{ result, error, fuelUsed, … }`. On
success `error` is undefined and `result` is what the agent returned. On failure both are the error
value, `{ $error: true, message, op }`, where `op` names the operation that was refused, and
`fuelUsed` is what the run spent.

Arguments are checked before the run begins. A five-million-character string argument, against the
default `argsMaxBytes`, returns `Capability boundary rejected the run arguments: the value exceeds
the 4194304-byte membrane budget`. The **membrane** is the copier every value crossing between host
and guest goes through, and the limit in this message is `argsMaxBytes`: raise that, not
`membraneMaxBytes`. A 100,000-character argument with `fuel: 10` returns `Out of Fuel`, because the
run cannot pay to copy it.

## When a budget refuses

Some refusals are a value the agent can catch with `try`/`catch`; others end the run, even inside a
`try`. In AJS a caught error is a string (its message, capped), not an `Error` object, which is why
the examples below assign `err` directly.

| Refusal | Outcome |
|---|---|
| `fuel` runs out | ends the run (`Out of Fuel`) |
| `timeoutMs` passes | ends the run |
| one atom call passes its own timeout, and stops when told | catchable (`Atom 'x' timed out`) |
| one host call passes its own timeout, and does not stop when told | ends the run: it can no longer account for work it started |
| `maxHeapBytes` would be exceeded | catchable |
| a capability's return is over `membraneMaxBytes` or too deep | catchable: the outside world caused it, not a bug in the agent |
| a capability returns something JSON cannot express | ends the run |
| a value going out to a capability is refused (wrong shape, too large, not plain data) | ends the run: the agent built it, so it is the agent's bug |
| `argsMaxBytes`, or arguments the fuel cannot pay to copy | the run never starts |
| a `quotas` limit is reached | catchable (`Quota exceeded for 'x': 1 call allowed`) |

The first example above ends the run only because nothing caught the refusal. The language guide
explains the rule behind this split under ["Catchable, and run-ending"](/DOCS-AJS/).

## Three promises

The budgets rest on three invariants. Tests and source comments of the VM refer to them as I1, I2 and I3.

**I1. Nothing allocates before it is charged.** An operation whose allocation depends on runtime
data computes an upper bound from its inputs first, charges fuel for it, and passes the heap gate.
Only then does it allocate. A limit checked afterwards would be too late: `'x'.repeat(5e8)` is one
synchronous native call that asks for 1GB, and no timeout or memory reading can interrupt it once
it starts.

The one bounded exception is a value crossing the capability boundary. The membrane builds its
copy as it reads, so that what it checked is exactly what it forwards, which means the copy's size
is known only once it exists. Instead the copy is built inside a budget fixed in advance, and
charged when complete:

- **Inbound** (an IO atom's return coming into the VM): the budget is `membraneMaxBytes`.
- **Outbound** (an atom's input going out to a capability): `membraneMaxBytes`, or what the
  remaining fuel can pay, whichever is smaller.

So **a crossing can allocate up to `membraneMaxBytes` before it is charged, and no more.** Run
arguments are the same, capped by `argsMaxBytes` and the fuel.

**I2. Every byte that outlives its step is charged where it becomes reachable.** A step is one node
of the program the VM executes: a statement, an atom call. A byte becomes reachable at a bind
(`const x = …`), an in-place insertion (`push`, `fill`, adding to a Set), a `memoize` store, and
when an atom adds to a container it holds (the results array of the `map` atom, which runs a body
once per item).

**I3. Everything that holds guest values while guest code runs is a heap root.** To measure memory,
the VM starts from a known list of holders, the roots, and follows every reference from them;
anything held elsewhere is invisible to it. The roots are scope variables, memo caches, run
arguments, and the containers loop atoms keep while they run their bodies. A holder that is not a
root is memory the ceiling cannot see.

## Refused, not charged: implicit coercion

JavaScript converts an object to a string or a number wherever it wants a primitive: `arr < 5`,
`arr * 2`, `obj[arr]`, `'abc'.includes(arr)`, `Math.max(arr)`, a sort's default comparator. For an
array that conversion is its whole string form, built recursively, and each of those sites was an
allocation the budget did not see. AJS **refuses** them instead of estimating them. No agent
program means them, and refusing keeps the list of places that allocate short enough to check.

```ajs
function tagLine({ tags = ['red', 'green'] }) {
  let refused = ''
  try {
    const attempt = 'tags: ' + tags // refused: tags is an array
  } catch (err) {
    refused = err
  }
  return { refused, line: 'tags: ' + tags.join(', ') }
}
```

`refused` is `'+' needs a string, number, boolean or null, not an array — convert it explicitly
(e.g. arr.join(','), JSON.stringify(obj))`, and `line` is `'tags: red, green'`. This error is
catchable; uncaught, it ends the run with that message.

The rules:

- **Operators** (`+ - * / % ** < > <= >=`, unary `+` and `-`) take strings, numbers, booleans and
  null. Equality (`==`, `===`) never converts in AJS, so it may compare objects, by identity:
  `arr == arr` is true and `arr == [1, 2]` is false.
- **Computed keys** (`obj[k]`) are primitives.
- **Method arguments are primitives**, except where the method uses an argument as a value: it
  stores it, compares it by identity, or copies it. `arr.includes(obj)`, `arr.concat(other)` and
  `Object.keys(obj)` take objects; `'s'.includes(arr)` and `Math.max(arr)` do not.
- **A sort with no comparator** compares string forms, so its elements must be primitives:
  `[3, 1, 2].sort()` works, `[[3], [1]].sort()` is refused.

Say what you mean instead: `arr.join(',')`, `JSON.stringify(obj)`, `n.toString()` or `` `${n}` ``
for a number. (`String(n)` as a function call is not available in AJS; the `String` namespace,
`String.fromCharCode`, is.)

## Exact operand types

`'x'.repeat('1e8')`: as a string, the count `'1e8'` is three characters long, and `repeat` reads it
as one hundred million. A budget computed from one reading of an operand, while the method reads
it another way, is no budget. So every method declares, for each **receiver kind** (the type of the
value before the dot: string, array, object, number, Set, Date), the exact type of each argument,
and its bound is computed from those same checked values.

```ajs
function stars({ count = 3 }) {
  const ok = '*'.repeat(count)
  let asText = ''
  let extra = ''
  try {
    const bad = '*'.repeat(count.toString())
  } catch (err) {
    asText = err
  }
  try {
    const bad = 'stars'.slice(0, 1, 2)
  } catch (err) {
    extra = err
  }
  return { ok, asText, extra }
}
```

Returns `{ ok: '***', asText: "repeat()'s argument 1 must be a number", extra: 'slice() takes at
most 2 argument(s)' }`.

- A count is a number. `'x'.repeat('3')` is refused, not converted.
- Arguments past the method's signature are refused.
- A method of one kind is not callable on another: `['x'].toUpperCase()` is `'toUpperCase' is
  not a function`.
- A method the VM does not know is not callable at all.

## What the heap ceiling counts

The VM keeps a running estimate of live memory and checks it at every gated allocation.

- **Bound values.** Binds, insertions and memo stores add to the estimate. Nothing subtracts
  from it: a true measurement replaces it when it reaches the ceiling.
- **Names.** Each name a scope binds costs about 400 bytes whatever it holds, a number included:
  its place in the scope and the VM's own record of it.
- **Values, at what the engines hold for them.** An empty object is 56 bytes, an empty list 176, a slot
  8, a number 8 more or a fraction 16 more, and text 2 a character and 32 more. A list counts at the
  longest it has been.
- **An object's keys.** A key costs 8 bytes and its text, or 88 and its text in an object with more
  than 16 keys, which the engines keep as a table of its own. An operation that builds an object
  states its size at that price before it builds it. An object's keys in an order no object of the run
  has had cost 288 bytes each, once, and a new name its text once more. Number-like keys count for the
  list an engine makes of them: see [Leave headroom](#leave-headroom).
- **What the VM holds for the program.** A `return` or an error waiting for its `finally`, what a loop is
  reading and what it has made, an entry in the run's own cache, a `memoize` key, a stored program that is
  running. A program can let go of its own name for such a value while the VM still has it, so each counts
  for as long as it is held. Of an error that waits, the VM keeps the message and the `op`, not what your
  atom threw.
- **Each step while it runs.** 3 KB, until it ends. Most run one at a time, and it matters only where steps run
  inside each other: a block, or a call, is two. With little else held, 170 blocks inside each other reach 1 MB.
- **A sub-agent's input.** `agentRun` and `runCode` hand the program they start a copy of its input's
  keys, which is counted while that program runs.
- **A trace, and warnings.** The text of each `console.warn` is counted. With `trace: true`, each event is
  counted, and what `console.log` and `console.warn` were given, and so is one copy of each step's fields,
  which that step's events share. While a step runs, so is the list of names it started with.
- **In-flight values.** Each executing step has an allocation frame for the intermediates it
  builds, which no variable holds yet. The frame is released when the step ends, or cleared when
  the step binds its result. The result is then counted as bound, and counting it in flight as
  well would double it, refusing a value just over half the ceiling.
- **Measured as it builds.** Once a run has built a quarter of its ceiling since the last measurement, the VM
  measures, and raises the estimate if it was too low. So a value that was charged wrong hides about a quarter
  of the ceiling, and not many of them. It can't see what it doesn't know that it holds. The walk is charged
  as fuel.
- **Reconcile.** When the estimate plus in-flight bytes crosses the ceiling, the VM walks every
  root once, counting shared objects once, and replaces the estimate with that measurement. The
  run fails only if the measurement, plus in-flight bytes and the request, is over the ceiling,
  and the error reports that total. The walk is charged as fuel, so a program that hovers near
  the ceiling and keeps reallocating fails by fuel rather than hanging.

**What it over-counts, on purpose.** Where the VM can't tell which of two sizes is right, it takes the larger:

- A long string held under several names counts once per name. A shared string cannot be told
  apart from an equal copy, and counting by value would let distinct equal strings count once.
- A concatenation counts its result in full while its parts still count. JavaScript engines build a
  node that points at the parts, about 32 bytes for each `+`, and copy the text together when something
  reads it. The VM has it copied at once: text grown a character at a time held twelve times what it
  counted.
- Printing counts a value as a **tree**: see [the method table](https://vm.tosijs.net/vm-budgets/#the-method-table). A structure that
  shares sub-arrays is small in memory and enormous when joined, and the join's bound is the
  printed size.

**What it does not count:** garbage. A value no root reaches and no running step holds belongs to
the JavaScript collector. The promise is about peak *reachable* memory.

### Leave headroom

`maxHeapBytes` bounds an **estimate**. JavaScript can't ask the engine what a value takes, so the VM
counts what it can see: values, slots, names and text, at prices measured on Node and Bun (since 0.14.16;
earlier versions counted several kinds of value at a fraction of what they take). The engine can hold more than
the estimate, and a program can be written to make it. Garbage that hasn't been collected yet comes on top, and
so do a few megabytes of the engine's own, which can be more than the program holds under a ceiling of 4 MB or
less. So for programs you don't trust:

- Run them where running out of memory ends only them: a process, or a worker, with a memory limit of its own.
  That is the hard limit. Give it room for several times `maxHeapBytes`, whose default is 64 MB.
- Count every run that goes on at once in the same process: each has its own ceiling.
- **In a small process, set it lower.** Where there are 128 MB in all, as in a small serverless function, set about
  24 MB: `maxHeapBytes: 24 * 1024 * 1024`. Node takes 45 MB before it runs anything. A program that filled the
  default with small objects ended such a process with "JavaScript heap out of memory", as it did at 40 MB; at 24
  it was refused, with the process at 122 MB or less. (Measured 2026-12-30: Node 22 on a Mac, its heap held to 64
  and to 96 MB, three runs each. Not on a real serverless host.)
- Keep fuel near what your programs need.

**An object keyed by a small number can be large.** Engines keep number-like names as a list, with room for
every number up to the largest: on Node `{ '1000': x }` takes 12 KB, and counts for that. One object with ten
thousand ids is fine. Ten thousand objects with one each are not: write `{ id: 1000, value: x }`. This counts
against `maxHeapBytes` alone, and not against `argsMaxBytes` or `membraneMaxBytes`, which are for the value.

## What this means for your atoms

Atoms you define with `defineAtom` run host code, outside the guarantees above unless you keep
them. How to define and register atoms is in [Capabilities and Custom Atoms](/ajs-capabilities/);
these are the budget rules.

**An IO atom (the default, `effects: 'io'`) needs nothing beyond a declared input schema.** Its
input is copied out through the membrane and validated against that schema; its return is copied
in, capped by `membraneMaxBytes`, then charged at the bind like any other value. Return JSON data
plus `Date`, nothing else. `defineAtom` refuses an IO atom with no input schema (use `s.object({})`
for none), and refuses `pattern`, `patternProperties` or `format: 'uri'` in any atom's input or
output schema, IO or pure, because those would run a host regex or the URL parser on guest strings,
work the boundary cannot charge.

An oversized return is caused by the outside world, not by a bug in the agent, so the agent can
catch it. (`s` is from `tosijs-schema`, which `tjs-lang/schema` re-exports. The `atoms` option lets
the transpiler check calls to your atoms: a misspelled input name fails at transpile time instead
of in the run.)

```javascript
import { transpile } from 'tjs-lang/lang'
import { AgentVM, defineAtom } from 'tjs-lang/vm-ast'
import { s } from 'tosijs-schema'

const fetchRows = defineAtom(
  'fetchRows',
  s.object({ count: s.number }),
  s.any,
  async ({ count }, ctx) => ctx.capabilities.rows.list(count)
)
const vm = new AgentVM({ fetchRows })
const rows = {
  list: async (n) => Array.from({ length: n }, (_, i) => ({ id: i, name: `row ${i}` })),
}

const { ast } = transpile(
  `function getRows({ count = 10 }) {
    try {
      const rows = fetchRows({ count })
      return { n: rows.length }
    } catch (err) {
      return { refused: err }
    }
  }`,
  { atoms: vm.atoms }
)
const run = await vm.run(ast, { count: 100_000 }, {
  fuel: 100_000,
  capabilities: { rows },
  membraneMaxBytes: 1024 * 1024,
})
run.result.refused
// "Capability boundary rejected the return of 'fetchRows': the value exceeds the
//  1048576-byte membrane budget"
```

**An atom that builds a value from its inputs must charge first.** A custom atom's inputs and
return cross the membrane as copies whatever its `effects` tag (since 0.14.5), but its BODY runs
on the host, and what it builds there is unguarded, like `repeat`'s, until it charges or returns.
Compute an upper bound in bytes from the inputs (two bytes per string character) and pass it to
`allocate` before you build anything. `allocate` charges fuel, checks the heap ceiling, and
throws the run's error if either refuses:

```javascript
import { AgentVM, allocate, defineAtom } from 'tjs-lang/vm-ast'
import { s } from 'tosijs-schema'

const repeatText = defineAtom(
  'repeatText',
  s.object({ text: s.string, times: s.number }),
  s.string,
  async ({ text, times }, ctx) => {
    allocate(ctx, text.length * times * 2, 'repeatText') // before, not after
    return text.repeat(times)
  },
  { effects: 'pure' }
)
```

Called as `repeatText({ text: 'ab', times: 1e8 })` under `maxHeapBytes: 1024 * 1024`, the run
fails with `Heap limit exceeded: guest state holds ~381MB, limit 1MB. …` and the string is never
built. Allocate the full size of what you build. `allocate` pays for building the value (I1);
when the agent binds the result, the bind pays for keeping it (I2). Those are two different costs,
and every value pays both.

**An atom that runs guest steps must not hold guest values where the heap walk cannot see
them.** An atom that takes steps as input (a body to run, like `map`'s) runs them through
`createChildScope(ctx)` and `seq`. Anything it keeps in a JavaScript local while those steps run is
invisible to the measurement (I3). Keep it in a variable of the guest scope, or accumulate nothing
until the steps finish. Bodies that run at once (`Promise.all`) each need a `createChildScope(ctx)` of their
own: two on one context share its variables, and a call that ends in one can stop a call in the other.

## Why not ask the runtime how much memory is in use?

`process.memoryUsage()` and its browser cousins cannot do this job:

- **It is after the fact.** `'x'.repeat(5e8)` is one synchronous native call. There is no moment
  between asking for 1GB and having it when a reading could intervene. Only a bound computed from
  the inputs, before the call, can refuse it (I1).
- **It is the whole process, not this run.** A server running many agents, or a page hosting the
  VM, has one heap. A per-run budget cannot be read from it.
- **It counts garbage.** Dead objects stay in the figure until the collector runs, and forcing a
  collection stops the world.
- **It is not portable.** AJS runs in Node, Bun, Deno, workers and browsers, and browsers expose
  almost nothing (`performance.memory` is non-standard; `measureUserAgentSpecificMemory` is
  asynchronous, slow, and needs cross-origin isolation).

**The engine's own limit is the backstop beneath these budgets.** A host running untrusted code
at scale should also give each run an isolation boundary with a hard limit, such as a Node
`Worker` with `resourceLimits: { maxOldGenerationSizeMb }`. The engine enforces that limit, so it
holds even where an estimate is wrong, but it cannot fail gracefully: the worker dies.
`maxHeapBytes` fails the *run*, with an error naming the operation, and leaves the host intact.
Use both. The planned [native VM](/ajs-native-vm/) merges the two, because a wasm instance's
linear memory is a hard, synchronous, per-run cap.

## How the VM is held to this

The VM is the package [tosijs-vm](https://vm.tosijs.net) since tjs-lang 0.14.17. Its own page on
[budgets](https://vm.tosijs.net/vm-budgets/#the-doors) goes on from here: every place a program can allocate,
what guards each, and the tests that check it. Its `maxHeapBytes` is 24 MB unless you say otherwise, and here it
is 64 MB, as it has been in all of 0.14.
