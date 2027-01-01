<!--{"section": "home", "order": 6, "navTitle": "Review lenses", "hidden": true}-->

# Project-specific review lenses

The standard nine-lens pre-release review (correctness, efficiency, DRYness, docs, coverage,
DX, ecosystem health, practices) is generic. These five are **this repo's** failure modes,
each derived from a defect that actually shipped here — not from a checklist.

Run them **in addition** to the nine.

Where a lens names a test of the VM's (`membrane-doors.test.ts` and the like), it is in tosijs-vm since 0.14.17.

---

## 0. What tjs-lang IS — the standing obligations

Lens 0 in the shared practices asks what *kind* of thing a project is, because the answer
tunes every other lens. tjs-lang is three kinds at once, and the obligations compose:

**A language.** Everything written in TJS inherits its bugs. A codegen defect ships into
every consumer's output without them changing a line — which is why emitted-code correctness
outranks almost everything, and why `examples.test.ts` (which RUNS its files) and the
dogfood corpus (which compiles its files) exist.

**Its semantics are a contract.** Quietly changing what `==` means rewrites programs that
already work. This is the whole reason an escape must exist *before* a rule tightens —
`unsafe`, the `Legacy*` bridges, `LegacyDefault` — and why "make stupid stuff stand out"
is a principle rather than a preference.

**A sandbox VM.** Adversarial input is the normal case, not an edge case. "Would a hostile
caller…" belongs in every pass, not only the security one.

**It compiles itself.** A defect can hide behind itself, which is why the dogfood corpus is
enforced rather than treated as a dashboard. The two stages are enforced _differently_, and
the difference is the point: **stage 2 (converted output compiles) is pinned at 100%** — it
is the floor the whole TS on-ramp rests on, and every point of slack there is a file
somebody cannot convert. **Stage 3 (graduation) is a RATCHET** with a floor that may only
rise, currently 97, because pinning an aspiration as a gate means any language change that
outpaces the converter blocks every release until it is chased down, which is how a gate
stops being read.

Either way, remember what those stages prove: that the converted code **builds**, not that
it still behaves the same. (Ten out of ten semantics-breaking mutations pass them.)
`examples.test.ts` is the one that runs its files.

**A published library.** A breaking change multiplies by its consumers — and the ones who
notice last are the ones who trusted us most.

## 1. "Where else?" — the sibling-site lens

**The dominant defect class in this codebase.** A fix lands in one copy and its structural
twin keeps the bug.

Instances in a single day (2026-08-02/03): comment stripping, embedded-test extraction,
paren matching, declaration scanning, the mode validators, and — twice — the capability
membrane, where the object branch was fixed in the morning and the **array branch** was
still executing accessors that afternoon.

> **For every behavioural fix in the diff, enumerate every other site that does the same
> kind of thing, and state explicitly whether each was checked.** "Fixed in X" is not an
> answer; "fixed in X, and Y/Z do not have this shape because…" is.

Highest-value single lens here. It has never come up empty.

## 2. Comment-vs-code — is the claim a property or a wish?

This repo is full of load-bearing prose, and prose does not execute.

`validateNoVar` carried the comment *"Match var declarations at statement level (not inside
strings/comments)"*. The regex did no such thing, so `var` inside a template literal made a
legal file unbuildable. The claim was in the comment, not in the code.

> **Find comments asserting a property — "not inside", "always", "never", "only" — and
> verify the code actually has it.** Where it does not, either fix the code or delete the
> claim. A false comment is worse than none: it stops the next reader from checking.

## 3. Generated-artifact freshness

Several build outputs are **committed**, so a source fix does not reach users until they are
regenerated — and nothing fails in the meantime.

`demo/docs.json` was still teaching all nine abolished mode directives in the live
playground, days after the source markdown was rewritten.

> **For every committed generated artifact (`demo/docs.json`, `editors/**/*.js`, `dist/`),
> confirm it was regenerated if its sources changed in this diff.**

## 4. Adversarial — what attacks have we NOT thought of?

Distinct from correctness: correctness asks whether the code does what it says, this asks
what an adversary does with what it says.

Asking it directly found, within minutes, that the per-atom quota shipped the same afternoon
was **bypassable via re-entrancy** — a capability calling back into `vm.run` got a fresh
counter, so a cap of one permitted two.

Enumerate rather than free-associate. Known classes to walk:

- **Accessors** at every traversal site — object keys, array indices, `Map`/`Set` entries,
  `Symbol`-keyed properties
- **Coercion hooks** — `Symbol.toPrimitive`, `valueOf`, `toString` reached during expression
  evaluation
- **Re-entrancy** — a capability calling back into the VM: shared or fresh fuel, state,
  quota counters
- **Proxies** returned by a capability
- **Error paths** built from guest-supplied data (the shape of vm2's `Error.prepareStackTrace`
  kill)

> **AJS is an AST interpreter, not a sandboxed realm — most published escapes have no direct
> analogue, because there is no `Function` to reach. The value is in the TRANSLATION:
> "what is the AJS equivalent of this?" is the question that surfaces undefended classes.**

## 5. "Prove it" — which claims are enforced, and which are merely true today?

This repo has a strong habit of turning claims into tests — bundle sizes, the assumptions
ledger, dogfood conversion, remedy compilability. The lens asks where that habit lapsed.

> **For each behavioural claim in the diff, ask: what test fails if this stops being true?
> If the answer is "none", either add one or move the claim to a place that does not read as
> a guarantee.**

Particularly for invariants that are currently held by *remembering*, e.g. "the membrane
never reads a value directly". That one could be mechanised — a test asserting the membrane
walk contains no `v[k]`-style reads would convert a habit into a property, and would have
caught the array-index case before it was written.

Two prompts from the 0.14.0 admission cycle, where five re-reviews blocked on one class:

> **Any list of names that decides what gets checked: is it closed by the TYPE SYSTEM, or by
> memory?** A `Record<keyof Options, Kind>` fails to compile when an option is missing; a
> list of budget names silently omits the next one (`quotaUsed`, re-review 13).
>
> **Does the check walk the same set the read resolves?** `Object.entries` sees own
> enumerable keys; `table[op]` also sees inherited ones, non-enumerable ones and getters, and
> sees the value at the time of the READ, not the check (re-review 14). Snapshot what you
> checked, or check at the read.

---

## 6. Every resource dimension — "by construction" in which dimension?

When a change claims a budget holds "by construction", check it in **every** dimension, not the
one the change was about:

- **work per step** (fuel),
- **retained bytes** (what outlives the step, and whether the heap walk can see it),
- **setup cost per source** (compile/verify/transpile work before any run has a budget),
- **transient → retained moves** (an optimisation that caches per-call state on a long-lived
  object turns temporary memory into held memory),
- **what outlives the RUN** (state at module scope, or in a host object the VM keeps, is shared
  by every run and every VM in the process: 0.14.4's #4897 was a procedure map any guest wrote,
  and the batteries' store was one map per process. tosijs-vm's `module-state.test.ts` lists
  every module-scope container of the VM with its reason; ours, `src/batteries` included, is not
  covered, so look),
- **what the run keeps for the HOST** (a default store, warnings, a trace: held until the run
  ends, so they are heap roots charged as they grow; 0.14.4's review found all three outside
  the ceiling, the store at 2.6 GB under 8 MB),
- **text built from untrusted input before any budget** (a refusal or error message derived
  from the source is output amplification: 0.14.4's B2 turned 8 KB of source into a 16 MB
  message; bound such text by a constant).

The regex engine blocked three review rounds in a row this way (0.14.0-rc.2 rereviews 7–9):
each fix metered one dimension and the next review found another. Round 8 charged every step;
its cache of the matching table on the compiled regex then retained ~690MB for 1000 regexes
under an 8MB ceiling, and compiling literals before any run had a budget cost seconds per few
KB. The design answer is to make cost a function of a few quantities you charge once — for a
regex, its program size (at creation) and its input (per match) — so there is no fourth
dimension to find. `docs/pattern.md` takes that further: one engine step is one charge.

## 7. Where is the class PRODUCED? — enforcing an invariant

A fix that states an invariant for a class ("a method is never a value", "a guest schema cannot
reach the host's regex engine") must be enforced where values of that class are PRODUCED, not at
the read site where one instance was observed. Before accepting "closes the general class", list
every producer of the value and check each one. In 0.14.0-rc.2, rounds 9 and 10 each closed one
read site of a general claim and the next review found its siblings (idents, namespace copies,
`toJSON`, dot-paths, method shadowing); round 11 moved the check to `evaluateExpr`, the one place
every expression's value comes from. This is lens 1 (sibling sites) applied to invariants.

## 8. Same value, every egress — when a value's representation changes

When a change gives a value a new shape or a special serialization, list every place that value
LEAVES: the guest's own builtins, every host serializer (`jsonOf`, `stringifyInput`), capability
inputs, `structuredClone` at a worker boundary, and the run result. Then check that they agree. In
0.14.0-rc.2 round 13, a guest Date became data, with a special ISO form in guest
`JSON.stringify` only. Every other egress wrote the object, in the host's local time, so the same
program returned different bytes on a UTC server and a laptop. The structural answer was not to
fix each serializer. It was to remove the special form, so there is nothing to keep in sync. Also
run a test under a non-UTC `TZ` whenever dates are involved.

## 9. A refusal must not catch the empty case — and one rule has one definition

When a change adds a refusal, test the empty input, the all-defaults input and the zero-argument
call, not only the shape it targets. In rc.2 round 14 the positional-call refusal also caught
`random()`, because the emitter writes `args: []` for every call with no arguments. When a rule
is enforced at more than one door, it must have one definition that every door calls. In the
same round, the method table admitted a guest Date that the `Date()` factory then rejected,
because each decided separately what a date is (`timestampOf` is now the single definition).

## 10. A new choke point states its cost — and is metered before it works

A gate added for safety is also a door: if it does work proportional to guest data, it is an
amplifier until it is charged. Ask of every new membrane, check or copy: what does one crossing
cost, who pays, and is it charged BEFORE the work, including when it refuses? In rc.2 round 30
the outbound membrane deep-copied every IO atom's input before the base cost and charged
nothing, so a `storeSet` loop over a large value ran 100× the CPU for the same fuel, and a
refused call (caught and retried) was free. The review that found it had approved the gate for
WHAT it checked; nobody had asked what it cost. The rule the VM already had applies: size it
against what the run can pay, charge it, then do it (`egressValue`, `vm.run`'s argument
admission).

And the bill for a REFUSED crossing must not depend on the refusal's reason or outcome. Round 31
billed only a refusal whose message said "byte budget"; round 32 overcorrected and billed the
whole budget on top of what had already been charged, so fuel used could exceed fuel granted.
Bill the work done, reported on every exit, and make reporting it impossible to skip (round 33
made `walked` a required field of every membrane refusal, so the compiler checks it).

Better still, ask first: **can the guest catch the refusal and retry it?** If so, any imprecision
in the bill repeats in a loop, and exactness has to hold on every path forever. Rounds 31–34 each
found one more path. Prefer refusals that END THE RUN (`RuntimeContext.halt`), and state such a
rule about the boundary in the functions that cross it, held by a parse (`membrane-doors.test.ts`).
Round 34 stated it about the boundary and implemented it at the outbound sites, so the inbound
refusal stayed catchable (cumulative review 9).

**A ratchet that matches by SPELLING needs an apparatus row and a stale check.** The parse-based
guards of this cycle (regex doors, guest key writes, egress doors, membrane doors) matched names,
and review 12 found the error-field one missing `(error as any)?.message` and `cause?.message`,
with deduplicated keys that let one allowance cover any future read in the same function. A guard
earns trust only if (a) a planted instance of every shape it is meant to catch fails it, (b) an
allowance with nothing behind it fails it, and (c) an allowance covers a COUNT, not a name.

**A module must load in every host it ships to.** Round 40 read `SharedArrayBuffer.prototype` at
module scope; browsers leave it undefined unless the page is cross-origin isolated, so the VM
threw on import in an ordinary page, and no lane noticed because Bun and Node always define it.
Every package that ships to browsers needs a load test with the optional globals deleted
(`src/module-globals.test.ts`). This lesson belongs in the shared practices too (tosijs-ui ships
to browsers on the same toolchain).

**A walk that copies must read only through descriptors, and nothing it reads may reach a
constructor unchecked.** Review 17 found `v.length`, an ordinary read in a helper, handed to
`new Array(...)`, which turns a non-number into `[x]`: a live host object in the copy. The guard
now scans the walk's helpers too, casts included.

**State the threat a rule answers before applying it somewhere new.** Round 37 reduced errors
with "never run a getter", a rule written against TOCTOU in the capability-return walk. An error
message is read once and kept, so that threat does not exist there, and the rule erased every
native error message instead (cumulative review 12).

**A fix that changes a value in place says whose value it is; a fix at the holder misses routes.**
0.14.4's first fix for a stored procedure keeping state froze every literal's value as it was
evaluated. A literal can hold the guest's own live value or a host's object, neither the VM's to
change: the freeze let a frozen guest Set slip the heap ceiling (re-review R1, R2). The next fixes
froze, then JSON-normalised, the STORE's copy, and each missed a route (a Date's `setTime`, a bare
container in an expression). What held: enforce at the door values LEAVE by (`astData`,
`resolveValue`), pin every position as a generated closed set (`ast-data-doors.test.ts`), and
charge the copy in the units the heap counts (re-review 4: a bound proposed in the printers' units
undercounted 2×). A review that proposes a bound names its units.

## 11. A remediation closes a CLASS — by enumeration, not by the sites it was shown

When a review reports N sites of one defect, the fix that patches those N leaves the class open:
the next review finds site N+1, and the one after that N+2. 0.14.5's first remediation fixed the
string conversions a hand-written list named, and the pre-release review found five more; it
priced the scanning builtins the security review named, and missed one more that scanned without
allocating. Neither list could be complete, because each was written from what had already been
found.

What closed them was an enumeration the code cannot drift from, and the first attempt at one
shows how to get it wrong. The string-conversion scan enumerated a SYNTAX (`String()` and
templates), and the re-review found `cache` comparing a stored value with `<`: the same host
operation (ToPrimitive) by another operator. **Enumerate by the host operation, not by one way of
writing it.** The scan now covers the implicit conversions in every operator form it lists
(`implicit-conversions.test.ts`), with its files found by readdir. **And enumerate every
DIRECTION a value crosses**: the second re-review found the same expansion on the way out, where
the outbound copy kept shared references and a capability serialized them. The doors from the VM
to the host are a capability's input, the run's result and its trace (`host-doors.test.ts`
enumerates them from `RunResult`), and they share ONE measure (`JsonMeasure`). And when a measure keeps sprouting holes, look at what it is asked to support: six re-reviews of 0.14.5's exits all traced back to re-walking CYCLES and to a fixed sharing ratio doing a work bound's job; refusing cycles at the exits (JSON cannot express them) made the measure one memoized linear pass, and billing what sharing adds made the ratio unnecessary. **Check the
precedent before copying it**: the outbound fix copied the result door's rule, and the result
door counted values, not bytes (re-review 3). **And a guard's oracle must not be the code under
test**: the spies measured with `expandedBytes`, so they could not see it undercount a cycle;
they now use an independent oracle (`expansion-oracle.probe.ts`), and its verdict is SIZE,
because a time-only verdict passed a fast 125 MB serialization. **A static scan sees declared
types, and guest data does not honour them** (the battery store's `embedding: number[]`), so it
needs a runtime twin that puts hostile values where guest data actually ARRIVES: every AST slot,
every capability return, every input of every capability we ship (`dag-slots.test.ts`). And a
runtime matrix must prove it REACHES the code: placeholder inputs failed validation first, and
the matrix passed on a tree where the sink was live. Build inputs that pass each atom's own
checks, and confirm each new row fails with the fix reverted. Likewise `Sig.work`, a field the
type REQUIRES on every method signature, read back from the table by `method-work.test.ts`
because `Object.fromEntries` is `any` to the checker. Ask of every fix for a reported class: what
enumerates the class, and does it fail on the sites nobody reported?

And a guard's scope must cover where the defect LIVED. The module-state scan read `src/vm`, and the
process-wide store it existed to catch was in `src/batteries`. A guard is scoped by the defect,
not by the directory its author was working in.

Two prompts this release paid for twice. **A bounded walk's limit is ONE running total across
the open stack, not a per-frame check**: twice (re-reviews 4 and 7) a measure compared one frame's
subtotal with its limit, ancestors' bytes joined only when their frame closed, and a deep chain
made the work depth × limit. Route every byte through one `add` that checks, so no path can skip
it. **Every native collection keyed by guest strings, measured on NODE**: V8 hashes a string over
16,383 characters by its length alone, and Bun does not, so the hazard is invisible to a Bun
suite (ASSUMPTIONS.md S7). A guard for it runs `node` against `dist/`.

## 12. Host code on hostile content — bound its input, and keep measuring

Derived from 0.14.7, where three review rounds each found one more call in which the VM handed
a guest's text to code it does not own (the engines' string search, ICU normalization and
collation, the URL parser's IDNA step, a pattern of our own) for a price that did not see what
the code does on text chosen against it. Four prices and bounds for the Unicode library were
written from a model of its algorithm, and each was wrong.

- **Does this hand a guest's value to a host built-in, a host constructor, or a dependency?**
  String methods, `new URL`, `new Date`, `JSON.parse`, a regex literal of ours, a library's
  validator. Each of those is a door, and the question is asked of what the VM calls on a
  guest's behalf as well as what a guest may call: the sweeps that found the first defects went
  down the method table and missed the VM's own calls twice.
- **Is the cost stated from a MODEL of the host's code?** A formula for its algorithm and a
  class of "the slow characters" are the same guess. Bound the input by LENGTH, small enough
  that the worst measured is milliseconds, and charge the worst for that length. Content may
  lower a charge only on a fact that is not about the library (ASCII is its own normal form).
- **Is there a standing measurement, derived from the host?** Every code point, on both
  engines, at the limit; every callable, on text chosen against algorithms, at two sizes. A
  one-off sweep by hand finds today's defect and guards nothing.
- **Does the measurement compare TIME with FUEL, on ordinary content too?** The regex engine
  was priced at a fifth of what its work takes for the whole 0.14 line. It was never
  superlinear, so no hostile-input probe saw it; the first test that divided marginal time by
  marginal fuel for every callable did, on its first run.
- **Sweep the deployed tree too.** The pattern removed from the VM's URL check was also in
  `functions/`, on a path that runs before any check of who is calling.
- **A price fails in two directions, and a pace test sees one.** A charge that is too LOW runs
  ahead of fuel and a clock catches it. A charge that is too HIGH reads green on every clock:
  the surcharge for strings that are slow to copy took any newline, tab or emoji, tripled what
  a slice of ordinary text cost, and passed every lane until a reviewer chunked a document on
  the default fuel. Every new charge gets a COUNTED row beside its pace row: ordinary input
  costs what it did, and only the input the charge is for pays it.

## 13. A check that only needs to KNOW must not change what it watches

0.14.8 had one question to answer: was this predicate stopped before it answered? Its fifth design
answered it by changing the predicate (limits were thrown past the author's `catch`, `finally` was
refused), and every caller got the changed one. The callers with a place to say "not judged" were
right. The ones without, where `false` is an answer, gave some values the opposite answer, and a
caught error came out of the caller's own function. Two blockers, and three majors, from one rule.

- **Is this a question of bookkeeping or of behaviour?** If a caller needs to know something, record
  it and hand it over. Change what runs only when every caller needs it to run differently.
- **List who else gets the changed thing.** One shared function (`injectFuel`) fed the evaluator,
  the direct API and the guard emitted into users' modules. Only the first had been thought about.
- **Run the new version against every OLDER dependency the range still admits**, and compare with
  the last release's answers. "With an older one nothing changes" was in the changelog, the spec and
  a test's title, and was false: the test used a stand-in, and three rows that happened to agree.
- **Hold an unchanged behaviour to a reference, not to examples.** The defect was in what the change
  was not about. Generated programs against the last release found it in seconds.
- **`JSON.stringify` writes a function as `null`.** A row that expects `[null]` passes for anything
  that cannot be serialized. Compare before you serialize.

---

## Why "anything you'd like to double-check?" works

Recorded because it has been repeatedly productive, and it is not obvious why.

Executing a plan and auditing a plan use different frames. While executing you are asking
"what is next?"; the question flips you to "what did the plan not cover?" — which is exactly
where the misses live, because a plan cannot contain its own blind spots.

It is most productive when there is nothing obvious left to do. That is the signal the
obvious work is finished, and the remaining defects are the ones no task named.
