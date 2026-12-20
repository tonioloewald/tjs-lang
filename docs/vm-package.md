<!--{"parent": "ajs.md", "order": 7, "book": ["default"]}-->
<!-- TODO review -->

# The AJS VM as its own package

**Status: agreed in outline (owner, 2026-12-09), for 0.15.0. The package is `ajs-vm`, and
our IO atoms stay in it, present only when a host names them. Built so far: the pure-core
default, the export list, the VM's own validator, the source path's removal, and the Pattern
battery.**

Safe eval is what the rest stands on: `tosijs-schema`'s computed types and the whole
capability model run on the AST-executing VM. Today that VM ships inside `tjs-lang`, next to a
compiler, a TypeScript converter and a set of conveniences, and it imports its validator from
the library that is supposed to stand on it. This note says what the VM package contains, what
it must not contain, and where everything else goes.

## Why split

- **An advisory should reach the people it concerns.** npm cannot see which subpath you
  import, so a VM advisory flags every `tjs-lang` install, and a VM fix needs a `tjs-lang`
  release.
- **The dependency has to point the right way.** `tosijs-schema` is meant to run predicates on
  the VM. It cannot depend on `tjs-lang` (which depends on it), and today the VM depends on
  `tosijs-schema`.
- **"The core" needs an edge.** The hardening guide promises a small core that we review and a
  ring of conveniences that a careful host replaces. A package boundary is an edge a tool can
  check; a paragraph is not.
- **The 1.0 VM is a different artifact anyway** (Rust to wasm, `docs/ajs-native-vm.md`). The
  package is the seat it will take.

## What the VM package is

One package, published from this repository as a workspace package, with **no dependencies**.

| In the package | Notes |
| --- | --- |
| `AgentVM`, `run`, the run options and result | Takes an AST. There is no source path. |
| The AST admission and the versioned format (`$ajs`) | The wire contract; frozen by fixtures. |
| Expression evaluation and the method table | Every guest-callable method declares its cost. |
| The budgets: fuel, heap, depth, quotas, timeout | |
| The capability boundary (the membrane) | Every value in and out is a checked copy. |
| The core atoms | 32 pure, present by default; 21 effectful, present when named. |
| `defineAtom` and what an atom author needs | An explicit list (below). |
| Its own validator for the schema dialect it admits | Replaces the `tosijs-schema` import. |

| Not in the package | Where it goes |
| --- | --- |
| Any parser or transpiler | `tjs-lang/lang`, on the caller's side. |
| `Eval`, `SafeFunction`, `createAgent` | `tjs-lang` (they compile source in the host). |
| Regular expressions | Nowhere of ours. See "Text search". |
| The LM Studio batteries and their atoms | `tjs-lang/batteries`. |
| The Pattern battery | `tjs-lang/pattern` (opt-in). |
| `tosijs-schema` | A consumer of the VM, not a part of it. |

### No dependencies means its own validator

The VM uses `tosijs-schema` in four ways today, and each has a replacement:

1. **The atom schemas are written with builders** (`s.object({ … })`, about 160 builder calls). The package holds
   them as frozen JSON Schema. They are already admitted as frozen JSON copies when an atom is
   defined, so this changes how they are written, not what runs.
2. **`validate` at five sites** (atom input, atom output, guest `Schema.isValid`, the result
   contract). The VM already admits only a closed dialect of JSON Schema (`admitGuestSchema`,
   and no `pattern` or `format`). A validator for exactly that dialect is small, is charged the
   way the rest of the VM is, and cannot be surprised by a keyword it does not know.
3. **`filter` at two sites** (stripping to a schema). Same dialect, same treatment.
4. **`isBuilder` at three sites**, to unwrap a builder a host passed. The package takes JSON
   Schema. `tjs-lang`'s re-export of `defineAtom` keeps accepting builders and unwraps them
   before it calls the package, so no host changes its code.

A differential test holds the VM's validator to `tosijs-schema`'s answers over the dialect,
for as long as both exist.

Done on the 0.15 branch: `src/vm/schema-check.ts` (check and strip), `src/vm/schema-kit.ts`
(the builders the core atoms are written with), and no import of the library from the VM's
files. The battery atoms, which imported it, left for `tjs-lang/batteries` (below). What
remains: `atoms/browser.ts`, which no entry exports, and the fluent builder (`src/builder.ts`,
`vm.Agent`), which imports `isBuilder` to recognize a library builder a host passes.

### The public surface is a list

`export * from './runtime'` publishes 134 names today, some of them the VM's own internals.
The package exports a written list, and a snapshot test fails on any name added without
review. Three groups:

- **For a host:** `AgentVM`, the option and result types, `createProcedureStore` and its
  constants, `coreAtoms`, `EFFECTFUL_CORE_OPS`, `ATOM_CAPABILITY`, the system clock and random
  source, `isBlockedUrl` and `admitFetchUrl` (what a host's own fetch asks before it connects).
- **For an atom author:** `defineAtom`, `AgentError`, `storeOf`, `egressValue`, `allocate`, the
  types an atom body names, and for an atom that runs steps: `seq`, `createChildScope`,
  `releaseScope`, `resolveValue`.
- **Nothing else.** In particular not `guestStoreOf`, `admitName`, `membraneValue`,
  `newScopeState`, or the budget internals. An atom that needs one of them is a core atom.

Done on the 0.15 branch: 161 names became 54, and 53 when `batteryAtoms` left for
`tjs-lang/batteries` (`src/vm/public.ts`, held by `src/vm/export-surface.test.ts`).

`admitFetchUrl` has two forms. A fetch capability, which has no run context, passes the policy:
`admitFetchUrl(url, allowedDomains, …)`. An atom passes its run context,
`admitFetchUrl(url, ctx, op)`, and the function reads the run's allowlist and private-network
opt-in and charges each parse to the run, as the VM's own `httpFetch` does.

## The effectful core atoms stay, and are named

The 21 effectful atoms (`httpFetch`, the store atoms, `llmPredict`, `agentRun`, …) are where
about a third of the 0.14.5 review's findings were. Two shapes were weighed:

- **(a) They stay in the VM package, present only when named** (`coreAtoms: ['pure',
  'httpFetch']`). An advisory on `httpFetch` still names the VM package, though a host that
  never named it was not reachable.
- **(b) The atoms that only call a capability move out**, into an atoms entry of `tjs-lang`,
  registered like a host's own (`new AgentVM({ httpFetch })`).

**Decided: (a) for 0.15** (owner, 2026-12-09). Either way an IO atom is on a VM only when its
host asks for it, which is the property that matters. (b) is the shape the Rust VM takes, where
an atom that calls the host is a host function by construction, so it arrives with that VM.

What (b) would involve, worked out so that it is not worked out twice:

- Ten atoms could move, each only calling a capability: `httpFetch`, the five store atoms,
  `llmPredict`, `xmlParse`, `random`, `uuid`.
- Eleven could not. `agentRun`, `runCode`, `transpileCode`, `memoize` and `cache` run nested
  steps or programs; the three procedure atoms store ASTs the VM later runs from a token; the
  three console atoms write the run's own trace.
- The run's default store (what a store atom falls back to with no `store` capability) would
  go with the store atoms, since a store would then always be the host's.

## Entry points after 0.15

| Import | Is |
| --- | --- |
| `ajs-vm` | The VM. AST in, result out. |
| `tjs-lang/vm-ast` | A re-export of the VM package, for 0.15 and 0.16. |
| `tjs-lang/vm` | The same re-export. It no longer carries a transpiler. |
| `tjs-lang/eval` | `Eval`, `SafeFunction`: the transpiler plus the VM package. |
| `tjs-lang/batteries` | The LM Studio capabilities **and** their atoms. A development convenience. |
| `tjs-lang/pattern` | The Pattern battery (below). |
| `tjs-lang` | The language. It re-exports `AgentVM` and no batteries. |

`vm.run(source)` (deprecated since 0.14.0) is removed, with the internal slot that let an
entry point hand the VM a transpiler. `runCode` and `transpileCode` already take the
transpiler as a `code` capability.

The battery atoms imported nine internals (`guestStoreOf`, `admitFetchUrl`, `admitTools`, …).
They are rewritten on the atom author's list alone. That is the same work a host does to write
its own, so it shows whether the list is enough, and it puts our batteries behind the same
boundary as a host's.

Done on the 0.15 branch (`src/batteries/atoms.ts`; the entries, the bundle and the guards
followed). What the rewrite found, internal by internal:

| The atoms used | Now |
| --- | --- |
| `guestStoreOf` (a store that refuses a long name) | `storeOf(ctx)`, and the atom checks the collection name itself: the VM's limit, and it ends the run by the run's `halt` record, which is on the public `RuntimeContext` type. |
| `urlMeter`, `policyList` (to call `admitFetchUrl`) | `admitFetchUrl(url, ctx, op)`: the public function reads the policy and the meter from the run. No new name. |
| `reduceThrown`, `searchCount`, `quoted` | The battery's own: small, and about its own messages and costs. |
| `admitTools`, `admitResponseFormat` | **Not on the list, and they need what is not on it either.** Both admit a schema an agent wrote (a tool's `parameters`, a response format's `schema`) with the VM's closed dialect, and the core `llmPredict` uses them too, so they could not move. The battery carries a copy of the dialect and of the two functions (`src/batteries/guest-admission.ts`), and `guest-admission.test.ts` holds the copy to the VM's text and verdicts. |

So the list was enough for everything but one thing: **a host atom that forwards an agent's
schema to a model server has no public way to admit it.** A host writing its own LLM atom is
where our battery was. Open: whether the list gains a function for it (the copy is then
deleted), or the copy stays.

## Text search

Regular expressions left the VM in 0.15 and we ship no regex module (owner, 2026-12-09; done on the 0.15 branch, 2026-12-18).

- **In the core:** the string methods, with string arguments (`includes`, `indexOf`,
  `startsWith`, `split(',')`, `replaceAll('a', 'b')`).
- **Opt-in:** the Pattern battery, over `tosijs-pattern` (an optional peer dependency). A
  pattern reaches the VM as JSON data, which is what the boundary already carries. Pattern
  validates it, its steps are billed as fuel, and its results come back as copies. In AJS
  source a pattern is written with the builder and folded to data when the agent is compiled
  (`docs/pattern.md`).
- **A host that wants regex writes an atom.** The hardening guide carries the recipe, and the
  recipe runs the regex in a worker that the atom terminates on `ctx.signal`. Measured: a
  `RegExp` called on the VM's thread is not cut short by any timeout, because it blocks the
  timers that would end it.
- The transpiler refuses a regex literal, `regexMatch`, and the methods that read their
  argument as a pattern (`match`, `matchAll`, `search`), and names the first two alternatives.
  The VM refuses a `regex` node, a `regexMatch` step and a call of those methods in an AST
  compiled earlier, each with the reason.
- The linear engine remains for `compilePredicate`, whose source is trusted, and lives under
  `src/lang` (`regex.ts`, `regex-string-methods.ts`). Nothing under `src/vm` imports from
  `src/lang`: `regex-doors.test.ts` parses for it.

## Name and versions

- **Name: `ajs-vm`** (owner, 2026-12-09: the clearest; it says what it runs).
- **Version.** Its own line, starting at `0.15.0` so the first release reads as the same
  event. After that it moves when the VM moves. `tjs-lang` depends on it with a caret range.
- **The wire contract is the AST version (`$ajs`), not the package version.** A new AST
  version is a minor at least, and the old one keeps running.
- **Release.** Two packages to attest and publish. The attestation lanes run once for the
  repository; `publish.yml` runs per package.

## Order of work

1. **The export list** and its snapshot test. It defines the edge everything else is cut to.
2. **The VM's own validator** and JSON atom schemas, with the differential test. The largest
   piece, and the one `tosijs-schema` is waiting on.
3. **The source path out** (`vm.run(source)`, the transpiler slot); `tjs-lang/vm` becomes a
   re-export.
4. **The Pattern battery**, then **regex out**, in that order, so the upgrade note has
   something to point at.
5. **The batteries** rewritten on the author's list and moved to `tjs-lang/batteries`.
6. **The package cut:** the files move to the workspace package, the build emits it, the
   re-exports go in, both packages release.

Each step is releasable on its own in a release candidate. The cut comes last because by then
it moves files and changes nothing a test can see.

## Not in this note

- **`$predicate` as an AST** (card #4959, part 2): schemas carrying the versioned AST, run on
  this package. It is the reason `tosijs-schema` wants the package and it is designed after
  the cut, with the wire-format discipline the AST already has.
- **Past versions.** Every published `tjs-lang` contains the VM. The split helps from 0.15 on.
- **The Lean model** (`docs/ajs-lean-spec.md`). The package is what it will be a model of.
