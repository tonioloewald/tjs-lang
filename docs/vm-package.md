<!--{"parent": "ajs.md", "order": 7, "book": ["default"]}-->
<!-- TODO review -->

# The AJS VM as its own package

**Status: agreed in outline (owner, 2026-12-09), for 0.15.0. The package is `ajs-vm`, and
the IO atoms leave it. Built so far: the pure-core default and the export list.**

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
| The core atoms | 33 pure, present by default; 11 that only the VM can run, present when named. |
| `defineAtom` and what an atom author needs | An explicit list (below). |
| Its own validator for the schema dialect it admits | Replaces the `tosijs-schema` import. |

| Not in the package | Where it goes |
| --- | --- |
| Any parser or transpiler | `tjs-lang/lang`, on the caller's side. |
| `Eval`, `SafeFunction`, `createAgent` | `tjs-lang` (they compile source in the host). |
| Regular expressions | Nowhere of ours. See "Text search". |
| The IO atoms (`httpFetch`, the store atoms, `llmPredict`, …) | `tjs-lang/atoms`, registered like a host's own. |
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

Done on the 0.15 branch: 161 names became 54 (`src/vm/public.ts`, held by
`src/vm/export-surface.test.ts`).

## The IO atoms leave the VM

Owner, 2026-12-09. About a third of what the 0.14.5 review found was in the atoms that reach
a capability. They are conveniences, and a careful host writes its own; so they are held to
what a host's own atoms are held to, and an advisory on one of them is not an advisory on the
VM.

**Ten atoms move to `tjs-lang/atoms`.** Each only calls a capability and returns what it
gives: `httpFetch`, `storeGet`, `storeSet`, `storeQuery`, `storeQueryWhere`,
`storeVectorSearch`, `llmPredict`, `xmlParse`, `random`, `uuid`. They are written on the
atom author's list alone, registered like any host atom, and cross the boundary as one does:
their inputs arrive as checked copies and their returns go back as copies.

```js
import { AgentVM } from 'ajs-vm'
import { httpFetch, storeGet } from 'tjs-lang/atoms'

const vm = new AgentVM({ httpFetch, storeGet })
```

**Eleven stay in the VM, present when named** (`coreAtoms: ['pure', 'agentRun']`), because
only the VM can run them:

- `agentRun`, `runCode`, `transpileCode`, `memoize`, `cache`: they run nested steps or a
  nested program, and holding guest values across nested execution is the VM's own business.
- `storeProcedure`, `releaseProcedure`, `clearExpiredProcedures`: the procedure store holds
  ASTs the VM later runs from a token.
- `consoleLog`, `consoleWarn`, `consoleError`: they write the run's own trace.

What follows from it:

- **The run's default store goes.** A store atom with no `store` capability used to fall back
  to a store the VM made for the run, whose memory the VM then had to account for. With the
  store atoms outside, a store is always the host's. (`cache` asks for the capability too.)
- **`Eval` and `SafeFunction` are unchanged for their callers**: the atoms still follow the
  capabilities passed. They register the IO atoms themselves.
- **The transpiler still knows these atoms** (it lives in `tjs-lang`): a call is checked
  against the atom's declared inputs, and a VM whose atoms lack it is told what to register.
- **The VM does not know them.** A run that reaches one it was not given says `Unknown Atom:
  httpFetch` and no more. The upgrade note carries the remedy.
- **The Rust VM gets this shape for free**: there, an atom that calls the host is a host
  function by construction.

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

The battery atoms import nine internals today (`guestStoreOf`, `admitFetchUrl`,
`admitTools`, …). They are rewritten on the atom author's list alone. That is the same work a
host does to write its own, so it proves the list is enough, and it puts our batteries behind
the same boundary as a host's.

## Text search

Regular expressions leave the VM in 0.15 and we ship no regex module (owner, 2026-12-09).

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
- The transpiler refuses a regex literal, `regexMatch` and a regex argument, and names the
  first two alternatives. The VM refuses a `regex` node.
- The linear engine (`src/vm/regex.ts`) remains for `compilePredicate`, whose source is
  trusted, and moves under `src/lang`.

## Name and versions

- **Name: `ajs-vm`** (owner, 2026-12-09: the clearest; it says what it runs).
- **Version.** Its own line, starting at `0.15.0` so the first release reads as the same
  event. After that it moves when the VM moves. `tjs-lang` depends on it with a caret range.
- **The wire contract is the AST version (`$ajs`), not the package version.** A new AST
  version is a minor at least, and the old one keeps running.
- **Release.** Two packages to attest and publish. The attestation lanes run once for the
  repository; `publish.yml` runs per package.

## Order of work

1. **The export list** and its snapshot test. Done: it is the edge everything else is cut to.
2. **The IO atoms out**: written again in `tjs-lang/atoms` on the public surface, then
   removed from the core with the default store. It goes before the validator because it
   takes their schemas out of the VM with them.
3. **The VM's own validator** and JSON atom schemas, with the differential test. The piece
   `tosijs-schema` is waiting on.
4. **The source path out** (`vm.run(source)`, the transpiler slot); `tjs-lang/vm` becomes a
   re-export.
5. **The Pattern battery**, then **regex out**, in that order, so the upgrade note has
   something to point at.
6. **The batteries** rewritten on the author's list and moved to `tjs-lang/batteries`.
7. **The package cut:** the files move to the workspace package, the build emits it, the
   re-exports go in, both packages release.

Each step is releasable on its own in a release candidate. The cut comes last because by then
it moves files and changes nothing a test can see.

## Not in this note

- **`$predicate` as an AST** (card #4959, part 2): schemas carrying the versioned AST, run on
  this package. It is the reason `tosijs-schema` wants the package and it is designed after
  the cut, with the wire-format discipline the AST already has.
- **Past versions.** Every published `tjs-lang` contains the VM. The split helps from 0.15 on.
- **The Lean model** (`docs/ajs-lean-spec.md`). The package is what it will be a model of.
