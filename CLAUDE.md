<!--{"hidden": true}-->

# CLAUDE.md

> **Shared engineering practices** live at
> **https://github.com/tonioloewald/tosijs-coding-practices** — and, when checked out beside
> this repo, at [`../tosijs-coding-practices`](../tosijs-coding-practices/README.md). Read that
> index first for the cross-project defaults (development, testing, code quality, performance,
> review, releasing, deployment, and the **observant** tosijs/tjs stack). This file records only
> what is **specific to or divergent from** those defaults — when they conflict, this file wins.
>
> Those docs are **living, not graven in stone.** Don't rewrite them unprompted, but do speak up:
> voice concerns, flag inconsistencies, and suggest improvements as you work. Continuous
> improvement is the goal — see the repo's `CONTRIBUTING.md`.

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

**tjs-lang** (npm: `tjs-lang`) is a typed JavaScript platform — a language, runtime, and toolchain that transpiles TypeScript and TJS to JavaScript with runtime type validation, inline WASM, monadic errors, and safe eval. It also includes AJS, a gas-metered VM for executing untrusted agent code in any JavaScript environment.

**Three pillars:**

- **TJS** — TypeScript-like syntax where types are examples that survive to runtime as contracts, documentation, and tests. Transpiles TS → TJS → JS in a single fast pass.
- **AJS** — Agent language that compiles to JSON AST for safe, sandboxed execution with fuel limits and injected capabilities. Code travels to data.
- **Toolchain** — Compresses transpilation, linting, testing, and documentation generation into one pass. Includes inline WASM with SIMD, polymorphic dispatch, local class extensions, and a browser-based playground.

> **TJS syntax is NOT TypeScript.** Full reference: [`TJS-SYNTAX.md`](TJS-SYNTAX.md). The single most common LLM mistake is treating `function foo(x: 'default')` as a TypeScript string-literal type. It is _not_ — the colon value is an **example**, and `'default'` widens to `string`. See the syntax doc before writing or modifying TJS source.

## Common Commands

```bash
# Development
bun run format              # ESLint fix + Prettier
bun run format:check        # Same checks, no writes (CI / verification)
                            #   A pre-commit hook (.githooks/pre-commit, the practices'
                            #   template, wired up by the `prepare` script) runs the fast
                            #   gates on the WORKING TREE before every commit: typecheck,
                            #   lint, Prettier and test:functions, about 15 s. A red gate
                            #   refuses the commit. Not test:fast (five minutes): push CI
                            #   and the attested lanes run that. Never bypass it with
                            #   --no-verify: fix what fails.
bun run test:fast           # Core tests (skips LLM & benchmarks)
bun run make                # Full build (clean, format, docs, grammars, editors, tsc, esbuild)
                            #   Named `make`, NOT `build`, on purpose: `bun build` is a Bun
                            #   builtin (the bundler). If a `build` script existed, `bun build`
                            #   would silently run the builtin instead of the script while
                            #   `bun run build` ran the script — an ever-present footgun where
                            #   the two commands diverge. Don't add a `build` script.
bun run build:editors       # Bundle editors/*.ts → published *.js, then emit *.d.ts
                            #   (tsc -p tsconfig.editors.json). Both are committed, so
                            #   `npm publish` ships them without a build. monaco/ace are
                            #   NOT typed: that needs monaco-editor + ace-builds (~127MB)
                            #   installed to check two thin adapters.
bun run dev                 # Development server with file watcher. Listens on 127.0.0.1 only
                            #   (0.14.5); TJS_DEV_HOST=0.0.0.0 opts into every interface.
                            #   `tjs-playground` takes --host the same way.
bun run start               # Build demo + start dev server
bun run latest              # Clean reinstall (rm node_modules + bun install)

# Testing (framework: bun:test — describe/it/expect)
bun test                    # Full test suite
bun test src/path/to/file.test.ts  # Single test file
bun test --test-name-pattern "pattern"  # Run tests matching pattern
SKIP_LLM_TESTS=1 bun test   # Skip LLM integration tests
SKIP_AUDIT=1 bun test       # Skip the `bun audit` dependency gate (needs network)
bun test --coverage         # With coverage report

# Dependency-audit gate: src/dependency-audit.test.ts fails on any high/critical
# `bun audit` advisory not covered by a live entry in `audit-exemptions.ts`.
# Audits BOTH trees — the repo root AND `functions/`, which is a separate npm tree
# (own package.json + package-lock.json, no `workspaces` link) and is DEPLOYED.
# It used to audit only the root, so an ecosystem sweep found 3 criticals in
# functions/ while this gate reported the project green. A gate that does not look
# where the code is deployed is not a gate.
# Exemptions are time-gated — each has a `reason` + `until` date and LAPSES on that
# date (forcing a re-fix/renew). Runs in the full `bun test`; test:fast sets SKIP_AUDIT=1.
# When a high+ advisory appears with no clean fix (dev/deploy-only transitive), add a
# dated exemption; when upstream fixes it, the gate warns to delete the dead entry.

# Efficient test debugging - capture once, query multiple times
bun test 2>&1 | tee /tmp/test-results.txt | tail -20  # Run and save
grep -E "^\(fail\)" /tmp/test-results.txt             # List failures
grep -A10 "test name" /tmp/test-results.txt           # See specific error

# CLI tools
bun src/cli/tjs.ts check <path>... # Type check TJS files, or every .tjs/.js in each dir
                                   #   (every path, one report and one exit code; #4620)
                                   #   --json (or --format json): JSON Lines, one record per
                                   #   diagnostic + a summary; every diagnostic has a code
                                   #   (DOCS-TJS.md "Diagnostic codes") and a line
                                   #   --preload <module>: imported first (cwd-resolved), e.g.
                                   #   a happy-dom DOM for imports that need one at load
                                   #   (#4920); `tjs test` takes it too
bun src/cli/tjs.ts run <file> [args...]  # Transpile and execute; everything after the
                                   #   file is the program's (process.argv, untouched)
bun src/cli/tjs.ts types <file>    # Output type metadata as JSON
bun src/cli/tjs.ts emit <file>     # Output transpiled JavaScript
bun src/cli/tjs.ts convert <file>  # Convert TypeScript to TJS (--emit-tjs) or JS
bun src/cli/tjs.ts test <file>     # Run inline tests in a TJS file

# Type checking & other
bun run typecheck           # tsc --noEmit (type check without emitting)
bun run lint                # ESLint, no --fix (format does the fixing)
                            #   Runs with `--max-warnings 0`, so a warning fails the
                            #   lane. Prefix an intentionally unused binding with `_`
                            #   rather than reaching for a disable comment.
bun run release:ready       # `make`, then ATTEST (../tosijs-coding-practices/tools/attest.ts):
                            #   runs EVERY test lane locally — `test:full` (plain `bun test`:
                            #   live LLM + benchmarks + audit), fast, dogfood, functions, llm,
                            #   compat, compat-scan (package.json releaseDoctor.attestedLanes) —
                            #   on the CLEAN tree and writes release-attestation.json. Commit
                            #   that file ALONE, then tag it. Needs the LLM server up.
                            #   The suite does NOT run in the PUBLISH workflow (Tonio,
                            #   2026-09-26): the attestation vouches for the locally tested
                            #   tree; publish.yml only builds, packs, smoke-tests and runs
                            #   `test:release`. Push CI (ci.yml) still runs the fast lane,
                            #   dogfood and the audit (see "What CI actually runs").
                            #   (Until 2026-09-26 this wrote the `.release-gate` stamp for a
                            #   manual `npm publish`; prepublishOnly still guards that path.)
bun run test:release        # The publish PRECONDITIONS as a lane (prepublish-check --lane):
                            #   no conflicting tag, every published version tagged, tosijs-ui's
                            #   peer range admits this version, tarball == committed tree +
                            #   dist/, every `exports` path resolves. A lane because the
                            #   workflow stages a packed tarball, which runs NO lifecycle
                            #   scripts — prepublishOnly would silently not fire in CI.
bun run test:dogfood        # The two dogfood ratchets, in their own lane (~3 min, measured
                            #   2026-12-03; it was ~50s when this entry was written).
                            #   NOT in test:fast: both gate on SKIP_BENCHMARKS, which
                            #   test:fast sets — so for months neither ran in CI, and a
                            #   known-failure list sat at eleven when nine of the
                            #   entries were one already-fixed defect. Kept separate
                            #   rather than un-gated because tripling the inner loop is
                            #   how a fast lane stops being used.
bun run test:functions      # Cloud Functions lane (`functions/**/*.test.ts`).
                            #   Also runs inside `test:fast` — the root runner globs it and
                            #   it costs <1s — so this script is for running it alone.
                            #   Tests import the `.tjs` SOURCE, not the built `.js`: the
                            #   transpile step used to fail silently (`>` truncates the
                            #   target before the command runs), so a stale or EMPTY module
                            #   could be what shipped. The build now exits non-zero on a
                            #   failed transpile; the tests avoid the artifact entirely.
bun run test:llm            # LM Studio live smoke (audit + predict + embed)
bun run test:grok           # AJS grokkability vs a pinned small model (advisory,
                            #   never blocks; reports a success rate). Needs
                            #   gemma-4-e2b loaded — override with GROK_MODEL.
bun run bench               # Regenerates benchmarks.md (CLI cold start, safe-vs-unsafe,
                            #   dictionary defaults). NOT vector search — that is
                            #   src/linalg/vector-search.bench.test.ts. This overwrites a
                            #   committed, npm-shipped artifact, so commit the diff.
bun run docs                # Generate documentation
bun run build:icons         # PNG icons from tjs-lang.svg into demo/static/ (apple-touch-icon.png,
                            #   tjs-lang-512.png, the share image). Committed; re-run after the icon changes.
bun run build:prelude       # Regenerate src/lang/prelude.generated.js (`tjs-lang/prelude`) from the
                            #   emitter's inline runtime with every feature on. Run it after ANY
                            #   change to the inline runtime; prelude.test.ts fails until you do.
bun run build:regex-folds   # Regenerate src/lang/regex-folds.ts (our regex engine's case-fold
                            #   classes) from the HOST engine. Not part of `make`: it depends on
                            #   the host's Unicode data, not on our sources; regex-folds.test.ts
                            #   fails when the two disagree.
bun run build:emoji-ranges  # Regenerate src/vm/emoji-ranges.ts (the code points the VM's `emoji`
                            #   format accepts) from the HOST engine's Extended_Pictographic.
                            #   Not part of `make`, like build:regex-folds; emoji-ranges.test.ts
                            #   fails when the host's Unicode data moves.
bun run build:css-properties  # Regenerate src/css/property-names.ts — the CLOSED set of CSS
                            #   property names `isCssProperty` checks (GitHub #5) — from the W3C
                            #   property index (every status, ED included) plus mdn-data's
                            #   unprefixed names (SVG 2, touch-action, legacy aliases the W3C index
                            #   lacks). NETWORK; not part of `make`, like build:regex-folds: the
                            #   inputs move on their own schedule. The file records its source URLs
                            #   and date. Re-run when a property ships or a false rejection is
                            #   reported, and review the diff; css-property.test.ts pins the file
                            #   to the script's render(), so never hand-edit it.
bun run build:globals       # Regenerate src/lang/known-globals.ts — the CLOSED set of global
                            #   names `no-undef` accepts (#4735): the union of TypeScript's
                            #   lib.esnext.full (ES + DOM + worker), @types/node and bun-types,
                            #   VALUES only (`declare var/function/class`, namespaces holding a
                            #   value; not interfaces, not `NodeJS`, not bun's test globals).
                            #   Not part of `make`: the inputs move when those packages are
                            #   upgraded. known-globals.test.ts re-renders it and fails on a
                            #   difference, so an upgrade that adds a global says so.
bun run docs:differences    # Regenerate docs/tjs-vs-typescript.md from
                            #   src/lang/differences.ts. Part of `make`. The page is a
                            #   BUILD ARTIFACT — never hand-edit it.

# Partial builds (all subsumed by `make`; useful when iterating on one target)
bun run build:bundles       # esbuild only — scripts/build.ts → dist/*.js
bun run build:grammars      # editors/build-grammars.ts → the VSCode/TextMate grammars
bun run build:demo          # Playground/demo → .demo/ (Firebase hosting root)
bun run build:cli           # Standalone binaries: tjs + tjsx → dist/
                            #   NOT part of `make` — the binaries aren't published.

bun run test:compat-scan    # RATCHET over the whole compat corpus: does every file convert
                            #   AND parse. Names the exact failing files with causes, and
                            #   fails BOTH ways — a new failure, or a listed one that starts
                            #   passing. Complements `test:compat`, which runs each project's
                            #   own suite (behaviour) but only reports pass/fail per target.
                            #   Skips files >400KB and SAYS SO: `preprocess` is quadratic in
                            #   file size, so a 2MB generated file hangs rather than fails.
                            #   `--list` prints a ready-to-paste KNOWN block.
bun run test:compat         # REAL TypeScript projects through the converter: clones zod,
                            #   effect, kysely, radash, superstruct and ts-pattern, transpiles
                            #   each with `fromTS`, and runs THAT PROJECT'S OWN test suite
                            #   against the result. The most honest evidence the converter
                            #   works that this repo has — nobody wrote those tests to make us
                            #   look good.
                            #   Network + several minutes, so it is a deliberate lane rather
                            #   than part of `test:fast`; clones are cached under
                            #   `.compat-tests/` and each script takes `--clean`.
                            #   Run it when `fromTS` or the emitters change, and before a
                            #   minor release. `src/compat-lane.test.ts` guards MEMBERSHIP —
                            #   a seventh compat script that nobody wires in fails there —
                            #   because these six previously sat in no script, no CI lane and
                            #   no gate, which is how the dogfood ratchets rotted unseen.
                            #   Runs via `scripts/compat-all.ts`, which runs ALL of them and
                            #   prints a table. It used to be `&&`-chained, so the first
                            #   attempt ever made died on zod needing `pnpm` and five healthy
                            #   suites reported nothing. An unmet PREREQUISITE is a skip, not
                            #   a failure — it says nothing about the converter. zod needs
                            #   `corepack enable pnpm`.
                            #   Last full run 2026-09-25 (after Type examples + fromTS fixes):
                            #     zod 1959/1959 — its FIRST real run; before, 105 suites
                            #     failed to load and the harness counted that as a pass,
                            #     because a suite that cannot load has no failed TESTS. All
                            #     vitest harnesses now fail on a failed SUITE.
                            #     ts-pattern 453/453, superstruct 225/225, radash 340/340
                            #     (+47 upstream fake-timer failures, excluded), effect ok.
                            #     kysely only TRANSPILES (395/395 files) — it never runs
                            #     kysely's tests; see TODO.

# Deployment (Firebase)
bun run deploy              # Build demo + deploy functions + hosting
bun run deploy:hosting      # Hosting only (serves from .demo/)
bun run deploy:site         # The tosijs-ui DOC SITE → GitHub Pages (gh-pages) at
                            #   https://tjs.tosijs.net. Builds a COMMIT (HEAD, or pass a ref) in
                            #   a throwaway worktree: `buildSite()` deletes `dist/`, which here is
                            #   the attested release artifact — never build the site in this
                            #   checkout. The old playground is still `deploy:hosting` (Firebase).
                            #   Pages load OUR bundle, `site/entry.ts` (config `bundleEntry`): it
                            #   registers the doc system AND the `ajs` dialect (tosijs-ui 1.16.1's
                            #   `registerDialect`), so ```ajs examples RUN — AST VM, fetch limited
                            #   to the examples' domains, no LLM (those say so).
bun scripts/check-site-examples.ts  # With preview:site running: HEADLESS Chrome loads every page
                            #   and reports each live example's output, failures and page
                            #   errors (--only a,b; --base https://tjs.tosijs.net for the live
                            #   site). Headless because a backgrounded window is throttled and
                            #   its examples never finish. Opens the code panel for examples
                            #   whose output is their Console or inline tests.
bun run preview:site        # The SAME build as deploy:site (a commit, in a worktree), served on
                            #   http://localhost:8797 and NOT pushed. Test the site here: what
                            #   passes in the preview is what deploys. Pass a ref to preview
                            #   another commit; it needs no remote. SITE_PREVIEW_PORT overrides.
                            #   Its pages carry the TEST CHECKLIST (tosijs-checklist post/wait;
                            #   see "Handing Work Over" below): the server mounts tosijs-ui's
                            #   checklistHandler and marks each page, as the dev server does.
bun run functions:deploy    # Cloud functions only. WORKS on the global firebase CLI as of
                            #   2026-09-04 (15.28.2) — verified by a real deploy of all five
                            #   functions. This entry used to prescribe
                            #   `npx --yes firebase-tools@latest …` because the global CLI was
                            #   10.1.0 (early 2022) and failed with `Cannot deploy function
                            #   with runtime nodejs22`. That is fixed; the npx workaround is
                            #   no longer needed, and the note is kept only so the next person
                            #   who hits a runtime error knows what it looked like and that a
                            #   stale global CLI is the likely cause.
                            #   The build runs `build:version` FIRST, generating
                            #   `functions/src/version.js` so `/health` reports the tjs-lang
                            #   the bundle was actually built against. ALWAYS read it back —
                            #   publishing and deploying are separate acts and a deploy runs
                            #   `npm ci` against the lockfile, so the running service can stay
                            #   on an old version while the registry has a new one:
                            #     curl https://health-ldh7npl2bq-uc.a.run.app
                            #     → {"status":"ok",…,"tjsLang":"0.13.11"}
                            #   Bumping tjs-lang here to a new PATCH is a LOCKFILE refresh
                            #   (`npm install` in functions/) — the caret range permits it. A new
                            #   0.x MINOR is not: `^0.13.11` EXCLUDES 0.14.0, so edit
                            #   functions/package.json first, then install, deploy, read /health.
bun run deploy:rules        # firestore.rules only (`firebase deploy --only firestore:rules`).
                            #   Part of `deploy`, FIRST: a rule that closes a hole goes live before
                            #   the code that relies on it. Read it back after deploying:
                            #   the Firebase console's Firestore → Rules tab shows the live text
                            #   and its publish time; diff it against firestore.rules.
                            #   `functions/src/containment.test.ts` checks the file, not the
                            #   deployed rules.
bun run functions:serve     # Local functions emulator
```

## Architecture

### Two-Layer Design

1. **Builder Layer** (`src/builder.ts`): Fluent API that constructs AST nodes. Contains no execution logic.
2. **Runtime Layer** (`src/vm/runtime.ts`): Executes AST nodes. Contains all atom implementations. **The security-critical file** — the membrane, fuel charging, the heap ceiling and the forbidden-key guards all live here.

### Key Source Files

- `src/index.ts` - Main entry, re-exports everything
- `src/vm/runtime.ts` - All atom implementations, expression evaluation, fuel charging (security-critical)
- `src/vm/vm.ts` - AgentVM class (`coreAtoms` option: `'pure'` (the default since 0.15), `['pure', 'httpFetch', …]`, an exact list, or `'all'`)
- `src/vm/procedure-store.ts` - The `procedures` capability: the `ProcedureStore` interface and `createProcedureStore` (in-memory, host ceilings). Leaf, re-exported through `runtime.ts`
- `src/batteries/atoms.ts` - Battery atoms (vector search, LLM, store operations). HOST atoms since 0.15, written on the VM's public surface (`tjs-lang/vm-ast`, by its package name, so the bundle keeps the VM external) and exported only by `tjs-lang/batteries`. What the surface does not carry they do themselves: a collection name is checked in the atom (`collectionName`: the VM's limit, and it ends the run through `ctx.halt`), an image URL goes through `admitFetchUrl(url, ctx, op)`
- `src/batteries/guest-admission.ts` - The battery's COPY of the VM's rule for what a model server may be sent: the closed guest-schema dialect, `admitTools`, `admitResponseFormat`, `quoted`. The public surface has no function that admits a schema an agent wrote, so the battery carries the VM's text; `guest-admission.test.ts` fails when a copied declaration differs from `runtime.ts`. Never edit a copy: change the VM and copy it again
- `src/vm/guest-key-map.ts` - `GuestKeySet`: the guest Set's membership index, safe from V8's long-string hashing (a string over 16,383 characters is hashed by its LENGTH alone on V8, so equal-length long keys share one chain; Bun does not). A long member is keyed by `sha256Utf16Hex` (src/sha256.ts), a streaming SHA-256 over its UTF-16 code units: lossless, a fixed block (no copy of the key), nothing kept after delete, each entry charged in the heap walk. Refuted before it: a SHA-256 over UTF-8 (merged lone surrogates and U+FFFD; re-review 8) and a trie keyed by slices (kept removed members alive; re-review 9). NAMES a guest uses as keys are capped at that length instead (`admitName`; for stores, `guestStoreOf`, the funnel every core atom goes through, held by a parsed guard; the battery atoms, host atoms since 0.15, check a collection name themselves, held by the same guard). `storeOf(ctx)` is the host's own store for custom atoms and checks nothing. Every native Map/Set in src/vm and src/batteries is listed by `native-collections.test.ts` (ASSUMPTIONS.md S7)
- `src/builder.ts` - TypedBuilder fluent API (~754 lines / ~19KB)
- `src/lang/parser.ts` - **TJS's** parser: colon shorthand, unsafe markers, return type extraction, and ~30 source transforms. AJS does not come here
- `src/lang/parser-agent.ts` - **AJS's** parser (`parseAgentSource` / `preprocessAgentSource`). Four steps — hashbang, line comments, colon shorthand, param markers — because that is what AJS is: a JavaScript subset plus typed signatures. It exists as a separate function rather than a `vmTarget` flag on `parse()` because a flag failed OPEN: ~28 of the ~30 transforms never checked it, seven TJS constructs leaked onto the AJS path, and one of them (`test` blocks) called `new Function(body)()` on submitted source upstream of fuel, timeout, capabilities and the membrane. **Adding a TJS transform to `parser.ts` cannot reach AJS, so there is nothing to remember.** The bar for adding a step _here_ is "does AJS have this construct" — never "is it harmless", which is what all seven leaks were until one wasn't. Pinned in both directions by `eval-no-transpile-execution.test.ts` (an acorn-parsed pin on this file's imports — every form, including namespace and default; plus a behavioural ratchet whose known-leak list is empty). **One honest caveat:** `parser-params.ts` is SHARED with TJS's parser, so "absent by construction" is true of the transform LIST, not of every behaviour reachable through it — TJS safety markers (`!`/`?` on params, `:!`/`:?` on returns) were accepted and silently discarded on the AJS path until 0.14.0 (0.13.10 review, m-1; now refused via `refuseSafetyMarkers`, #2262). **It happened again in rc.10**: `name: Type = default` (#3596) reached AJS through the same shared code and dropped the type, so a declared input contract checked nothing. The rule since: **every new `parser-params.ts` branch states its AJS behaviour** (refused via an option `parseAgentSource` passes, as `refuseTypedDefaults`, `refuseShapeAnnotations` (a typed destructured parameter, 0.14.7) and `refuseRestAnnotations` (a typed rest parameter, 0.14.7) do, or carried into the AST) **and adds a row to the AJS construct ratchet** in `eval-no-transpile-execution.test.ts`
- `src/lang/builders.ts` - compile-time builders (0.15): with `transpile(source, { builders: { pattern } })`, a call chain on a builder whose arguments are all WRITTEN OUT (`pattern.text('$').number().as('amount')`) is RUN by the AJS transpiler and its `toJSON()` is compiled as an ordinary literal; a `const` built this way can be a piece of a later chain (`ctx.built`), a `let` cannot. A run-time value in a chain is refused with the line; names like `constructor` are never methods; one value is at most 64 KB of JSON and one source makes at most 5,000 builder calls. General, not Pattern-specific. It runs the HOST's builder on what the source says, so a host transpiling source it does not trust hands it only builders that are safe on such input. Hooked in once at each of the emitter's three expression entries (`foldBuilt` in `emitters/ast.ts`)
- `src/pattern/index.ts` - `tjs-lang/pattern`, the Pattern battery (0.15): `patternMatches`, `patternOccursIn`, `patternFind`, `patternFindAll`, `patternReplaceAll`, `patternSplit`, `patternParse` over tosijs-pattern. Written the way a HOST writes atoms: it imports the VM by its package name (`tjs-lang/vm-ast`, kept EXTERNAL in the bundle so the atoms are defined by the host's one VM) and nothing from inside it. tosijs-pattern validates the pattern; every engine step is billed (`FUEL_PER_PATTERN_STEP`, 250 steps a fuel, set by measurement to the VM's 100 µs-a-fuel ceiling); a call takes no more steps than the fuel left pays for, and at most `MAX_STEPS_PER_CALL`
- `src/vm/schema-check.ts` - THE VM's own schema check and strip (0.15): `checkSchema` and `stripToSchema`, for the dialect the VM admits. Every element is checked (it has no way to sample), and no format goes through the host's regex engine or URL parser. It answers as tosijs-schema does when told `strict` (verdict, first error and path, stripped value), held by a differential over generated schemas and values (`schema-check.test.ts`). The VM does NOT import tosijs-schema: the library is meant to stand on the VM (`docs/vm-package.md`)
- `src/vm/schema-kit.ts` - the few schema builders the VM's own atoms are written with (`s.object`, `s.string`, `.optional`, …), writing the same JSON Schema as tosijs-schema's, and `isSchemaBuilder` (a builder, ours or the library's, is known by its brand: a registered symbol, no import). Not offered to hosts
- `src/vm/emoji-ranges.ts` - GENERATED (`bun run build:emoji-ranges`): the Extended_Pictographic code points, derived from the host engine, for the `emoji` format; `emoji-ranges.test.ts` recomputes it
- `src/vm/public.ts` - THE VM's public surface, a written list (0.15, #5021): what `tjs-lang/vm`, `tjs-lang/vm-ast` and the main entry export from the VM (54 names; it was `export * from './runtime'`, 161). Three groups: for a host, for an atom author, the AST's types. Adding a name is a decision, made here AND in `export-surface.test.ts`. Code inside `src/` still imports internals from `./runtime` directly
- `src/vm/atom-capabilities.ts` - `ATOM_CAPABILITY`: the capability each effectful core atom reads (`null` for none). A leaf; `Eval`/`SafeFunction` read it to give code the atoms of the capabilities passed
- `src/vm/core-atom-inputs.ts` - GENERATED table of every core atom's declared inputs (names, required), dependency-free so the AJS TRANSPILER checks atom calls without importing the VM. `core-atom-inputs.test.ts` derives it from `coreAtoms` and fails on drift (`UPDATE_CORE_ATOM_INPUTS=1` regenerates). Host atoms are checked via `transpile(src, { atoms })`
- `src/lang/parser-transforms.ts` - Type, Generic, and FunctionPredicate block/function form transforms
- `src/lang/transpiler.ts` - The `tjs-lang/lang` entry point. Imports the source files directly (never `./index`, which reaches `from-ts` and drags in the TS compiler)
- `src/lang/core.ts` - Transpiler core **without** the TypeScript dependency; import from here (not `./index`) to avoid pulling in the TS compiler
- `src/lang/dialect.ts` - `dialect` resolution + the canonical extension→dialect helpers (`dialectForFilename` / `sourceKindForFilename`); the modes-on/off decision lives here
- `src/lang/tests.ts` - Inline `test '…' { }` block extraction and runner generation
- `src/lang/test-blocks.ts` - THE recognizer for `test` and `mock` blocks (`findTestBlocks`, plus `findEmbeddedTests` for `/*test '…' { }*/`). A leaf, used by `tests.ts` (`tjs()`) and the parser's `extractAndRunTests` (`parse()`, the linter, the module loader). They had a scanner each and disagreed: `tjs check` refused `mock { }` while `tjs test` ran it, and with no word boundary `class Latest { }` lost its body in plain JS (#4719)
- `src/lang/docs.ts` - Doc generation (walk source in order, signature IS the docs)
- `src/lang/schema.ts` - `Schema(x)` — infer-by-example over tosijs-schema, plus fixed `typeof` (`null` → `'null'`)
- `src/lang/metadata-cache.ts` - IndexedDB cache of transpile results (playground/autocomplete fast path)
- `src/lang/emitters/ast.ts` - Emits Agent99 AST from parsed source
- `src/lang/emitters/js.ts` - Emits JavaScript with `__tjs` metadata
- `src/lang/emitters/from-ts.ts` - TypeScript to TJS/JS transpiler with class metadata extraction
- `src/lang/emitters/dts.ts` - .d.ts declaration file generator from TJS transpilation results
- `src/lang/inference.ts` - Type inference from example values
- `src/lang/example-reader.ts` - THE reader for an example expression (#4578): `readExample` (value to emit, acorn node, `key = value` defaults) and `readExampleAt` (the extent rule). Type, Generic and Union examples, return examples, signature tests and the linter all go through it, so a return example accepts what a Type example accepts. AJS's `extractReturnTypeValue` stays separate on purpose (linear and charged; this reader runs acorn per candidate end), held to the same extent by a differential test
- `src/lang/json-schema.ts` - JSON Schema generation from TypeDescriptors and example values
- `src/lang/linter.ts` - Static analysis over the USER's source (0.14.1): scope-correct unused vars, undeclared names (`no-undef`, #4735; `/* global NAME */` declares a name the build or page supplies), unreachable code, safe-assign (annotated `let`s are checked statically, never at run time), dict-default-excess-key, calls to functions that are not top-level (`call-argument-mismatch`, `call-argument-missing`; #5183, the owner's rule: a function inside a function is checked statically, and at run time only where its author marks it), and `// tjs-ignore <rule>: <reason>` suppression (`LINT_RULES`). `no-explicit-new` is retired: its advice broke code
- `src/lang/known-globals.ts` - GENERATED (`bun run build:globals`): the global names `no-undef` accepts. TJS's own names, `TJS_AMBIENT_NAMES` (`Is`, `isMonadicError`, `wasmBuffer`, `__tjs`, …), live in the leaf `src/lang/ambient-names.ts`, read by the linter (accepted) AND the emitter (provided wherever the file references one, called or not). `no-undef.test.ts` holds the list to the emitter's preamble both directions and runs a value use of every name (0.14.3 review, M1: helpers were provided only for a CALL, so `xs.map(TypeOf)` passed `tjs check` and threw)
- `src/lang/source-align.ts` - Aligns the user's source with the preprocessed source token by token, so a lint diagnostic found in generated code is dropped and the rest report the line the user wrote
- `src/lang/diagnostics.ts` - `DIAGNOSTIC_CODES`: the ONE table of diagnostic codes (compiler warnings, test outcomes, errors, lint rules), and the structured `Diagnostic` (code, severity, the user's 1-based line/column, message, remedy) every warning site builds. `tjs()` returns them as `result.diagnostics`; `result.warnings` is the same list as strings. A new warning gets a code here, and `src/cli/diagnostic-codes.test.ts` fails on a code nothing reaches (unless `reserved`) and on a DOCS-TJS.md table that disagrees (#4585)
- `src/lang/tjs-ignore.ts` - `// tjs-ignore <code>: <reason>`: any warning code, never an error; bad and stale suppressions are counted warnings. `lint()` judges only its rules; `tjs check` judges every code
- `src/sha256.ts` - Synchronous, dependency-free SHA-256 (`sha256Hex`) for `predicateKey` (#4622): `crypto.subtle.digest` is async and the key API is not. `sha256.test.ts` is a differential against `node:crypto`
- `src/redos.ts` - Dependency-free ReDoS star-height detector (`reDoSRisk`). Since 0.14.0 it guards only OUR OWN regexes (`self-redos.test.ts`) — a predicate's regexes run on the linear engine, because shape recognition is never complete (`/a*a*c/` passed it), and an agent has no regex at all (0.15)
- `src/lang/regex.ts` - Our own regex engine (Pike VM), for `compilePredicate`'s regex literals: linear in input × pattern and METERED BY CONSTRUCTION — every closure visit, capture copy (∝ width), class probe (binary search over merged ranges) and compiled instruction goes through the caller's `charge`; counts, depth, program, compile work, slots and closure states are capped. Closure dedup is keyed on (pc, which enclosing optional quantifiers began at this position) — pc alone diverged from JavaScript. `threadBytes(re)` is the worst-case thread memory, charged once per operation. A unit of the engine's work is charged 10 steps of the caller's meter matching and 20 compiling (0.14.7: it was one, a fifth of what the work takes), applied where a caller hands over its meter (`matchCharge`, `compileCharge`), never inside the engine. **It lived in `src/vm` and ran guest regexes until 0.15**, when regular expressions left the VM (owner, 2026-12-09); nothing under `src/vm` imports it, or anything else from `src/lang` (`regex-doors.test.ts`)
- `src/lang/regex-folds.ts` - GENERATED (`bun run build:regex-folds`) case-insensitive equivalence classes for `i`/`iu`, DERIVED from the host engine (hand-written Canonicalize rules missed ǅ, ᲀ, ΐ, ı). `regex-folds.test.ts` recomputes it, so a host Unicode change fails a test
- `src/lang/regex-string-methods.ts` - `replace`/`match`/`matchAll`/`search`/`split` over that engine (the regex half of what was `src/vm/string-methods.ts`): the match loop, the match array, and the replacement template with groups and names, each substitution charged at its exact length before it is built. What a predicate's regex literal answers with, through `predicate-regex.ts`
- `src/vm/string-methods.ts` - The VM's own string methods, on TEXT (no patterns since 0.15). `replace`/`replaceAll`/`split` with a string argument, the replacement a template as JavaScript has it for a string pattern (`$$`, `$&`, the two context forms; `$1` and `$<name>` are the text they are), each substitution charged at its exact length before it is built. Every string SEARCH (`searcher`: the engine's for a needle of at most 64 characters, Knuth-Morris-Pratt past that; `indexOf`, `includes`, `lastIndexOf`), and `normalize` and `localeCompare`, which are bounded by LENGTH and not by any model of the Unicode library (`UNICODE_TEXT_MAX`, 1,024 characters: `normalize` on text that is not plain ASCII, charged the square of its length, with ASCII answered by the VM; `localeCompare` on each side, which also refuses a run of more than 30 marks). Also the unit of the run's step meter (`FUEL_PER_METER_STEP`, 2 ns a step; `stepFuel` in `runtime.ts`). Imports nothing
- `src/lang/predicate-regex.ts` - RegExp-protocol adapter over the linear engine (`test`, `exec`, `lastIndex`, `Symbol.match`/`replace`/`search`/`split`/`matchAll`), so `compilePredicate`'s lowered regex literals work with native string methods
- `src/forbidden-keys.ts` - Canonical prototype-pollution key list (`FORBIDDEN_KEYS`); single source for the VM member/scope guards, the linter, and the dict-default emitter
- `src/strip-comments.ts` - **The** literal/comment scanner, and the single most-imported leaf in the repo (12 non-test consumers). `scanLiterals` (memoized) is the primitive; three views are derived from it — `maskLiterals` (literals AND comments blanked, offsets preserved), `maskLiteralsKeepComments` (literals blanked, comments INTACT — the view for finding `/* unsafe */`), `stripComments` (comments removed, literals intact). Also `matchingBrace(masked, open)`, the one balanced-brace matcher, plus `splitTopLevel(src, sep)` and `splitTopLevelTrimmed(src, sep)` — the one depth-aware splitter and the trimmed view nearly every caller wants. Reach for the trimmed one; the raw form exists for the single caller that re-emits the whitespace it split on. Picking the wrong view is a live failure mode: `maskLiterals` erases the very marker an `/* unsafe */` scan is looking for. See the literal-blindness note below `blankDocComments(source)` (memoized; free when the text has no `/#`) is THE FIRST THING a reader of a file's raw text does: a `/# … #/` doc comment is prose, and a reader that hands it to the JavaScript lexer, to acorn or to a regex reads an apostrophe in it as a string (0.14.7: fixing the compiler's own scan left fourteen other readers wrong, `tjs()` among them; `src/doc-comment-readers.test.ts`).
- `src/unwrap-boxed.ts` - Single source for boxed-primitive unwrapping: `unwrapBoxed()` plus `UNWRAP_BOXED_SOURCE`, the same logic as an emittable string. Two artefacts because emitted `.js` must stand alone; kept honest by a differential test rather than by care
- `src/lang/declared-classes.ts` - One rule for `new X` on a locally declared class (`declaredClassNames`, `newExpressionPattern`, `dropRedundantNew`), shared by the converter and the validator
- `src/lang/differences.ts` - The TJS-vs-TypeScript difference TABLE, as data. Every row is executed against `tsc --strict` and TJS by `differences.test.ts`, so a documented claim cannot drift from the language without a test going red
- `scripts/build-differences.ts` - Renders that table to `docs/tjs-vs-typescript.md`. Exports a pure `render()`; the write is guarded by `import.meta.main`, so importing it cannot touch the repo (the freshness test used to spawn it and thereby REPAIR the file it was checking)
- `src/cli/port.ts` - Safe port reclaim: listeners only (`-sTCP:LISTEN`), identity by COMMAND LINE (`OUR_SERVERS`) never by executable name, refuses to signal `process.pid`, SIGTERM before SIGKILL, and refuses by default without `--force`
- `src/cli/args.ts` - THE `tjs` command line as a table (#4619): every flag once (`FLAGS`), every command once (`COMMANDS`: its flags, how many paths). `parseArgs` refuses an unknown or another command's flag with exit 2 and the nearest spelling; the dispatch in `tjs.ts` is typed by the table, and `cli-args-wiring.test.ts` fails on a declared flag a command does not read. `run` is `passthrough`: its file ENDS tjs's arguments, and everything after it (flags, `--`, `-v`) is the program's, read from `process.argv`, which is left exactly as typed (0.14.1's behaviour; #4619 refused it until the 0.14.2 review, M2). `-v`/`--version` counts only alone or before the command; after one it is refused as a likely `-V` (`--verbose`), because honoured anywhere it let a typo exit 0 past a gate. `--help` works before or after the command
- `src/cli/warnings.ts` - Shared warning formatting for `emit`/`run`/`convert` (`line N: message (code)`)
- `src/cli/check-report.ts` - `tjs check`'s findings for one file as DATA (`checkFile` → diagnostics with codes and lines, suppressions applied over lint + compiler + tests together); `commands/check.ts` renders it human or `--json` (JSON Lines), so the two cannot disagree
- `src/lang/predicate.ts` - Predicate-safety verifier: certifies a cluster of pure, synchronous, composable predicates (reads the atom `effects` tag via `effectfulFromAtoms`); verified predicates compile to native JS. Also `suggest()` — mines a cluster for autocomplete completions (keyword sets → `value`s, `startsWith` guards → open-ended `stub`s like `var(--`; mined values run through the compiled predicate so they're guaranteed valid). Exported from `tjs-lang/lang`. See `experiments/predicates/` (CSS torture set + perf + suggest demo). **Trusted source only on the `$predicate` paths** (0.14.0): verified predicates compile to native JS, which no syntactic verifier makes safe against HOSTILE code, so `createPredicateEvaluator`/`compilePredicateSchema` run a source only if the host registered it (`trustPredicate`, a cross-bundle global slot) or opted in (`trustAllPredicates`); untrusted sources fail closed. "Verified" is a promise to an author about their own code, not a sandbox. Untrusted predicates on the AJS VM is the planned lift. **Names and writes** (0.14.2, #4621): every name a predicate uses is declared in its source, vouched for by the caller (`knownPredicates`, `constants`), or a pure built-in (`FREE_NAMES`); a property write lands only on an object or array literal the predicate created, and an ARRAY only at a literal index (0.14.7: a computed index, a `length` write and `Object.assign` onto an array let a number in the value set the array's length; `predicate-builtins.test.ts`); a `thisArg` is refused
- `src/lang/module-constants.ts` - `moduleConstants`: the module constants a TJS Type/Generic predicate may read, passed to the verifier as `constants` (#4621), each with its literal on one line. **The vouch is made true by a COPY, not by the scan**: the verified guard binds each constant it mentions to its own copy of the literal (`verifiedGuardExpr`), so no write in the module can change what it reads (0.14.2 review M1 and its re-check: two text scans for writes each missed forms). Vouched: a top-level `const`, declared once, holding a FLAT JSON literal, for a Type/Generic declared at the TOP LEVEL (`atTopLevel`; there the name cannot be another binding). The scan that remains only keeps the copy from silently differing: a constant the module visibly changes or hands on is refused, with the line (`refused`), reads keep it. Any backslash outside literals or any `eval` vouches nothing. Linear
- `src/lang/predicate-strings.ts` - The BOUNDED built-ins of a verified predicate (0.14.7). A predicate pays fuel per function call, and several built-ins do not cost in proportion to what they are handed, so each call of one is LOWERED to `__sr(receiver, 'name').name(…)`: `includes`, `indexOf`, `lastIndexOf`, `split` (own Knuth-Morris-Pratt search past a 64-character needle), `normalize` and `localeCompare` (at most `UNICODE_TEXT_MAX` characters, the worst case paid first, ASCII answered without the library; a locale tag or option of at most 64 characters), and everything that BUILDS (`repeat`, `padStart`, `padEnd`, `join`, `replace`, `replaceAll`, `Array(n)`, `Array.from`), which pays fuel for the size of its result before building it through `__pay` (one unit per 32 characters or 8 slots: the owner's rule, 2026-12-13, bound by predicted output and not by a multiple of the input). The guard is SOURCE TEXT (`stringGuardSource`), assembled per predicate, injected by `compilePredicate` and inlined by `emitVerifiedPredicate`, because emitted output must stand alone. Limits and prices come from `src/vm/string-methods.ts` by value. One call shape cannot be lowered exactly and is refused by the verifier, naming the fix: `a?.b.split(',')` (write `a?.b?.split(',')`). Known limits, stated on the spec page: a built-in read as a VALUE and handed to the engine to call is not bounded; and a predicate that feeds what it builds back into itself (`s + s` in a recursion) doubles per call
- `src/lang/predicate-schema.ts` - Predicate-aware JSON-Schema: the `$predicate` keyword (computational types). `compilePredicateSchema`/`validatePredicateSchema` — structure for naive validators, `$predicate` for aware ones (progressive enhancement). The serializable-into-JSON-Schema endgame; exported from `tjs-lang/lang`. The source FORMAT (arrow or cluster, entry, what verifies) is specified in `docs/predicate-source-format.md`
- `src/lang/given-transform.ts` - `given` — the fixed dispatch construct (`given x { 'a','b' { … } } else { … }`). Lowers to a C `switch` with EXPLICIT breaks **before** acorn (its syntax isn't valid JS), native `.tjs` only, and to a **fixpoint** so a nested `given` inside an arm is reached (arm bodies are sliced as text, not re-scanned). `switch` keeps C semantics exactly and gets a warning pointing here — see `docs/case-study-switch.md` for why the name and the shape had to move together
- `src/lang/switch-to-given.ts` - rewrites a C `switch` to `given` **only where it provably means the same thing** (every non-empty arm terminates); declines with a note at the site where an arm genuinely cascades, and carries every comment across
- `src/lang/graduate.ts` - **graduation**: converted file → native TJS. Strips the `/* tjs <- … */` annotation (whose presence means JS SEMANTICS) and then applies the rewrites that are only correct once it is gone — `dropRedundantNew`, then `switchToGiven`. Doing either at CONVERSION time ships files that cannot be imported or cannot be parsed (#37). It REFUSES, naming it, what no spelling preserves: `eval`, and a nested destructuring pattern in a parameter (`{ b: [c] }` binds `c` in JavaScript and is an example in native TJS; the parser reports each one as `nestedParamPatterns`)
- `src/lang/runtime.ts` - TJS runtime (monadic errors, type checking, wrapClass)
- `src/lang/wasm.ts` - WASM compiler (opcodes, disassembler, bytecode generation; multi-function module composition; wasm-to-wasm `call <index>` resolution)
- `src/lang/emitters/js-wasm.ts` - JS bootstrap emitter for compiled wasm modules (one `WebAssembly.compile` per file, name→export-index table, type-aware wrappers)
- `src/lang/module-loader.ts` - Transpile-time `.tjs`/`.ts`/`.js` module loader (Phase 0.75); used by cross-file `wasm function` composition and, since 0.14.1, by the test runner (`moduleLoaderFor` always returns a loader; `host: true` loads `.ts`/`.js`/packages the way Bun/Node does)
- `src/lang/test-imports.ts` - Loads a module's imports before its signature examples and `test` blocks run (#40, #4583). Pure (acorn only); the host supplies the loader, so the browser bundle never reaches the filesystem
- `src/bun-plugin/transpile-file.ts` - THE function that compiles a `.tjs` file for Bun: `tjsPlugin`'s onLoad and `tjs run`'s entry both call it (#4567), so the CLI and the plugin cannot give one file two meanings
- `src/lang/wasm-runtime.ts` - The public WASM API (`wasmReady`, `setWasmEnabled`, `isWasmEnabled`, `wasmStatus`; #11), dependency-free, over the bootstrap's own globals
- `src/linalg/` - `tjs-lang/linalg` stdlib subpath (f32x4 SIMD vector kernels)
- `src/schema/` - `tjs-lang/schema` subpath: **tosijs-schema pre-wired with `$predicate` support**. Re-exports the whole tosijs-schema surface and auto-registers `createPredicateEvaluator()` on import (batteries-included), so JSON-Schema validation is predicate-aware with zero wiring. Lives here (not in tosijs-schema) because tjs-lang depends on tosijs-schema — the reverse would be circular. `tosijs-schema` is externalized in the bundle (single instance → single global evaluator). Requires `tosijs-schema@^1.12.0` — the floor is a SEMANTIC one, not a feature one: 1.12 brands builders (`isBuilder`), and tjs-lang now unwraps only branded builders, so a value that merely has a `schema` key (a Type example with a field named `schema`, or a JSON Schema with a stray `schema` key) is never mistaken for one (tjs-lang#58). A `^1.5.1` range floated consumers onto 1.12 while our code still duck-typed, so the floor has to name the version whose behaviour the code assumes. `.open` (1.7) replaced the batteries' `s.record(s.any)` workaround. We publish schemas as consumer-facing artifacts (`toJSONSchema`, `functionMetaToJSONSchema`, `$predicate`).
- `src/import-resolver/` - `tjs-lang/import-resolver` subpath (#20): bundler-free bare imports in the browser. `resolve.ts` = the PURE routing single-source-of-truth (`parseTfsPath`/`buildCdnUrl`/`rewriteImports`/config codec — shared by the worker, the demo worker, and `bin/dev.ts`'s fallback, which used to be three diverged copies); `worker-core.ts` = the SW fetch/cache pipeline; `worker.ts` → esbuild IIFE → `dist/import-resolver-worker.js` (raw-asset export `./import-resolver/worker`); `index.ts` = client (`registerImportResolver` — config reaches the worker as a query string on its script URL, so client rewrite and worker routing can't disagree). The playground's `/iframe/` protocol stays in `demo/src/tfs-worker.ts`, composed on top — it is NOT part of the export.
- `src/css/` - `tjs-lang/css` subpath: CSS validators built from verified-safe predicates. `predicates.ts` (colors), `dimensions.ts` (lengths/numbers/angles/times/keywords), `shorthands.ts` (order-flexible `animation`/`transition` — paren-aware tokenize + classify), `style.ts` (recursive style-object structure + the `$predicate` JSON-Schema builders `cssStyleSchema`/`cssColorSchema`; `isCssProperty` checks a key against the CLOSED name set in `property-names.ts`, GENERATED by `bun run build:css-properties`, with `--custom` and vendor prefixes as grammars, dashed or camelCase); `index.ts` = compiled validators + `suggestColor` + `verifyCss` (verifies all clusters). The predicate-types thesis made real — phases 1/2/3(animation+transition)/4 done; font/background shorthands + perf (phase 5) remain (TODO #4)
- `src/types/` - Runtime type system: `Type.ts` (`Type`, `Union`, `Generic`, `Enum`, `FunctionPredicate`), `Timestamp.ts`, `LegalDate.ts`
- `src/transpiler/` - AJS transpiler (source → AST)
- `src/batteries/` - LM Studio integration (lazy init, model audit, vector search)
- `src/store/` - Store implementations for persistence
- `src/rbac/` - Role-based access control
- `src/use-cases/` - Integration tests and real-world examples (30 test files)
- `src/cli/tjs.ts` - CLI tool for check/run/types/emit/convert/test commands
- `src/cli/tjsx.ts` - JSX/component runner
- `src/cli/playground.ts` - Local playground server
- `src/cli/create-app.ts` - Project scaffolding tool

### Core APIs

```typescript
// Language
ajs`...`                    // Parse AJS to AST
tjs`...`                    // Parse TypeScript variant with type metadata
transpile(source, options)  // Full transpilation with signature extraction
createAgent(source, vm)     // Creates callable agent

// VM (the pure core + your atoms; name ours to add them: { coreAtoms: ['pure', 'httpFetch'] })
const vm = new AgentVM(customAtoms)
await vm.run(ast, args, {
  fuel, capabilities, timeoutMs, trace,
  costOverrides: { atomOp: 5 },             // per-atom fuel cost override
  timeoutOverrides: { atomOp: 60_000 },     // per-atom wall-clock override (ms; 0 disables)
  membraneMaxBytes: 4 * 1024 * 1024,        // cap on a value crossing the capability boundary (default 4MB): inbound the bytes copied, outbound the bytes it EXPANDS to (shared references once per path; 0.14.5)
  argsMaxBytes: 4 * 1024 * 1024,            // ceiling on run ARGUMENTS (default 4MB); fuel bounds them too (~8KB/fuel)
  maxDepth: 2000,                           // nested containers allowed in a value at EVERY door: capability input/return, args, result, trace (default 2,000; 0.14.5)
  maxHeapBytes: 64 * 1024 * 1024,           // ceiling on bytes held LIVE in guest scope (default 64MB)
  quotas: { llmPredict: 3, httpFetch: 10 }, // per-atom CALL caps; absent op ⇒ unlimited; `llm` caps every model op together (QUOTA_GROUPS)
  quotaUsed,                                // share one counter across nested runs (see below)
})

// Builder
Agent.take(schema).varSet(...).httpFetch(...).return(schema)
vm.Agent  // Builder with custom atoms included

// JSON Schema
Type('user', { name: '', age: 0 }).toJSONSchema()  // → JSON Schema object
Type('user', { name: '', age: 0 }).strip(value)     // → strip extra fields
functionMetaToJSONSchema(fn.__tjs)                   // → { input, output } schemas

// Flight Recorder (on by default, zero cost on happy path)
__tjs.errors()          // → recent MonadicErrors — TYPE ERRORS ONLY (assert on this)
__tjs.clearErrors()     // → returns and clears
__tjs.getErrorCount()   // → total type errors since last clear

__tjs.records(filter?)  // → EVERYTHING the runtime noticed: type errors, plus
                        //   wasm fallbacks, buffer-copy penalties, VM AgentErrors…
                        //   filter: { source?: 'type'|'vm'|'wasm'|'app'|…,
                        //             severity?: 'error'|'warning'|'notice' }
__tjs.record(entry)     // → record your own; never throws, never changes behavior
__tjs.clearRecords()    // → returns and clears the whole ring
__tjs.getRecordCount()  // → total records of every severity
__tjs.getDroppedCount() // → records lost to ring wrap (evidence loss, made legible)
```

### Package Entry Points

```typescript
import { Agent, AgentVM, ajs, tjs } from 'tjs-lang' // Main entry
import { Eval, SafeFunction } from 'tjs-lang/eval' // Safe eval utilities
import { tjs, transpile } from 'tjs-lang/lang' // Language tools only
import { fromTS } from 'tjs-lang/lang/from-ts' // TypeScript transpilation
// THE VM: takes an AST (or a procedure token), never source, and has NO PARSER in the bundle
// (no acorn). Transpile on the caller's side. A sandbox that cannot parse has no parser defect
// to reach, and a host that transpiles in a separate step can lose only that step to a bad
// payload. The 0.14.0 reviews spent nine rounds on parse-time DoS shapes.
import { AgentVM } from 'tjs-lang/vm-ast'
// The same VM under its older name. Until 0.15 this entry wired a transpiler in and
// `vm.run(source)` worked here; that path is REMOVED (the two bundles are now the same size).
import { AgentVM as SameVM } from 'tjs-lang/vm'
import { batteryAtoms, getBatteries } from 'tjs-lang/batteries' // the LM Studio battery ATOMS and the capabilities they call: this entry ONLY (0.15; they were on 'tjs-lang' and 'tjs-lang/vm')
// The Pattern battery (0.15): text search for agents on a VM with no regex. Seven atoms over
// tosijs-pattern (an OPTIONAL peer dependency: install it to use this entry), registered like
// any host atoms: new AgentVM(patternAtoms). A pattern reaches the agent as JSON.
import { patternAtoms } from 'tjs-lang/pattern'
import { dot, norm_sq } from 'tjs-lang/linalg' // SIMD linear-algebra kernels
import { isColor, suggestColor } from 'tjs-lang/css' // CSS validators (verified predicates)
import { s, validate } from 'tjs-lang/schema' // tosijs-schema pre-wired with $predicate support
// RBAC rule primitives — `interpretRuleResult` and the role/shortcut helpers. The RULE layer
// only: `src/rbac/index.ts` imports `tosijs/rbac` + `tosijs/store` (a devDependency here) and
// is deliberately NOT exported. `rules.tjs` is self-contained, so it is publishable — and it
// had no built output at all until 0.13.13, which is how #54 arrived as a defect in a
// reference implementation nobody could import (and so nobody could receive the fix by
// upgrading). A non-boolean rule result DENIES; it is never coerced.
import { interpretRuleResult } from 'tjs-lang/rbac'
// Bundler-free bare imports in the browser (#20) — rewrite specifiers to a
// same-origin prefix; a service worker resolves them to a CDN and caches.
// The worker ships as the raw asset 'tjs-lang/import-resolver/worker'
// (dist/import-resolver-worker.js): copy it to your public ROOT (SWs are
// origin-scoped) and call registerImportResolver({ prefix, workerUrl, scope }).
import { registerImportResolver, rewriteImports } from 'tjs-lang/import-resolver'
import { createRuntime, Eq, isMonadicError } from 'tjs-lang/runtime' // TJS runtime (for emitted .tjs / integrations)
// The INLINE runtime as one shared factory (#3594), for output emitted with `prelude: 'import'`
// or `tjsPlugin({ sharedPrelude: true })`: one copy per bundle, an instance per module. NOT
// the runtime above (the inline stubs are the contract for emitted code). GENERATED by
// `bun run build:prelude`; `src/lang/prelude.test.ts` fails on drift.
import { createPrelude } from 'tjs-lang/prelude'
// Bun: enable native .tjs imports — `preload = ["tjs-lang/bun-plugin"]` in bunfig.toml, or:
import 'tjs-lang/bun-plugin' // registers the .tjs onLoad plugin + installs __tjs (bun-only)
//   TJS_RUN_TESTS=1 runs each file's signature examples + test blocks on import (opt-in, #3599)
// Bun.build: the preload is a runtime registration Bun.build ignores, so bundles use this:
import { tjsPlugin } from 'tjs-lang/bun-build-plugin' // Bun.build({ plugins: [tjsPlugin({ runTests?, convertTs? })] })
//   convertTs (opt-in; TJS_CONVERT_TS=1 for the preload): .ts loads through fromTS — needs `typescript`
// Editor integrations: 'tjs-lang/editors/monaco', '/codemirror', '/ace'
// Prism language definitions (GENERATED from editors/tjs-syntax.ts by
// `bun run build:grammars`): 'tjs-lang/editors/prism/tjs', '/prism/ajs'. These render
// non-executable fences in doc systems and bake into printed/ePub output — which is why a
// colon example gets its own `example-value` token aliased to `string`, NOT a type colour:
// in `greet(name: 'Alice')` the `'Alice'` is a value, and colouring it as a type argues in
// print for the exact misreading the docs correct.
// Framework-free editor primitives (acorn only — no CodeMirror/Monaco/Ace):
import {
  collectScopeSymbols, // AST scope extraction (destructuring included; carries `origin`)
  introspectValue, // live value → members
  scopeCaptureEpilogue, // capture a run's top-level bindings IN-RUN (no re-execution)
} from 'tjs-lang/editors'

// Self-contained BROWSER bundles — drop-in via import() from any CDN, no
// import-map/config (acorn + tosijs-schema inlined):
const { tjs } = await import(
  'https://cdn.jsdelivr.net/npm/tjs-lang/dist/tjs-browser.js'
)
// TS→TJS in the browser: lazy-loads the TypeScript compiler from a CDN on first call:
const { fromTS } = await import(
  'https://cdn.jsdelivr.net/npm/tjs-lang/dist/tjs-browser-from-ts.js'
)
// → exports: 'tjs-lang/browser' (TJS/AJS) and 'tjs-lang/browser/from-ts' (TS).
```

**Browser bundles + CDN reality** (build targets `tjs-browser` / `tjs-browser-from-ts`
in `scripts/build.ts`; `src/lang/browser.ts`, `browser-from-ts.ts`, `ts-cdn-shim.ts`):
the TJS/AJS bundle is fully self-contained → loads from **any** CDN (jsDelivr,
unpkg, esm.sh). The TS path lazy-loads the `typescript` compiler from a CDN on
demand (Proxy shim aliased over `from-ts`'s `typescript` import; no source change).
**Verified in a real browser: esm.sh is the ONLY CDN that reliably serves
`typescript`** (~700ms) — jsDelivr `+esm` / esm.run time out on its ~10MB CJS,
skypack is dead. So `DEFAULT_TYPESCRIPT_URL = https://esm.sh/typescript@${TYPESCRIPT_VERSION}`,
**pinned to the EXACT compiler this repo type-checks and tests with** (#55 — it was the
range `typescript@5`, fetched at runtime and so in no consumer's lockfile or audit). Bumping
the `typescript` devDependency fails `browser-bundle.test.ts` until `TYPESCRIPT_VERSION`
matches; `curl -sI` the new URL before committing. Both are exported. The self-hosting seam
is `fromTS(src, { typescriptUrl })` or preloading `globalThis.__TJS_TS__` (first load wins),
documented in `guides/sections/ts-build-and-tooling.md`. Self-containment guarded by
`src/lang/browser-bundle.test.ts`.

### Transpiler Chain (TS → TJS → JS)

TJS supports transpiling TypeScript to JavaScript with runtime type validation. The pipeline has two distinct, independently testable steps:

**Step 1: TypeScript → TJS** (`fromTS`)

```typescript
import { fromTS } from 'tjs-lang/lang/from-ts'

const tsSource = `
function greet(name: string): string {
  return \`Hello, \${name}!\`
}
`

const result = fromTS(tsSource, { emitTJS: true })
// result.code contains TJS:
// function greet(name: ''): '' {
//   return \`Hello, \${name}!\`
// }
```

**Step 2: TJS → JavaScript** (`tjs`)

```typescript
import { tjs } from 'tjs-lang/lang'

const tjsSource = `
function greet(name: ''): '' {
  return \`Hello, \${name}!\`
}
`

const jsResult = tjs(tjsSource)
// jsResult.code contains JavaScript with __tjs metadata for runtime validation
```

**Full Chain Example:**

```typescript
import { fromTS } from 'tjs-lang/lang/from-ts'
import { tjs } from 'tjs-lang/lang'

// TypeScript source with type annotations
const tsSource = `
function add(a: number, b: number): number {
  return a + b
}
`

// Step 1: TS → TJS
const tjsResult = fromTS(tsSource, { emitTJS: true })

// Step 2: TJS → JS (with runtime validation)
const jsCode = tjs(tjsResult.code)

// Execute the result
const fn = new Function('__tjs', jsCode + '; return add')(__tjs_runtime)
fn(1, 2) // Returns 3
fn('a', 'b') // Returns { error: 'type mismatch', ... }
```

**Design Notes:**

- The two steps are intentionally separate for tree-shaking (TS support is optional)
- `fromTS` lives in a separate entry point (`tjs-lang/lang/from-ts`)
- Import only what you need to keep bundle size minimal
- Each step is independently testable (see `src/lang/codegen.test.ts`)
- Constrained generics (`<T extends { id: number }>`) use the constraint as the example value instead of `any`
- Generic defaults (`<T = string>`) use the default as the example value
- Unconstrained generics (`<T>`) degrade to `any` — there's no information to use

### Security Model

- **The VM is correct and safe; AJS is friendly** (Tonio, 2026-10-03). The VM runs an AST as written and owes nobody a helpful message; it must never be unsafe or wrong about what it runs. Preventing bad code — bad parameters, positional atom calls, undeclared inputs — and explaining the fix is the transpiler's job. Do not add parameter checks or teaching errors to the VM; put them in `src/lang/emitters/ast.ts`
- **Capability-based**: VM has zero IO by default; inject `fetch`, `store`, `llm` via capabilities
- **The pure core is the default** (0.15, #5018): `new AgentVM()` has only the core atoms that touch no capability (33 of 54; the others are `EFFECTFUL_CORE_OPS`). A host names the IO atoms of ours it grants, `coreAtoms: ['pure', 'httpFetch']`, or takes `'all'`; a capability does not bring its atom. `Eval`/`SafeFunction` DERIVE their atoms from the capabilities they are passed (owner, 2026-12-09: the capability is the whole grant; `fetch` brings `httpFetch`, the default random source brings `random`/`uuid`; `fetchPolicy.domains` brings `httpFetch` too), and take `coreAtoms` as the whole list when passed. The table is `ATOM_CAPABILITY` (`src/vm/atom-capabilities.ts`), keyed by `EFFECTFUL_CORE_OPS` at the type level and held to what each atom really reads by `src/vm/atom-capabilities.test.ts` (a recording capabilities object). A missing core atom is refused by the transpiler when it is given the VM's atoms (`atoms: vm.atoms`, a whole set because it has `seq`), and at run time as `Unknown Atom: x (a core atom this VM was built without…)`. Tests that need IO atoms build their VM with `{ coreAtoms: 'all' }`
- **No process-wide guest state** (0.14.4, #4897): the procedure store is the `procedures` capability (`createProcedureStore()`, `src/vm/procedure-store.ts`), with the host's ceilings on count, bytes, AST size and lifetime; a guest's `ttl`/`maxSize` only lower them. Until then it was a module-level map any guest wrote with no capability, under limits it chose, shared by every VM in the process — memory outside `maxHeapBytes`, and tokens that crossed tenants. A new atom that keeps anything beyond the run keeps it in a capability. `new AgentVM(atoms, { coreAtoms: 'pure' | [...] })` lets a host leave out the core atoms it does not grant
- **The VM admits ASTs; front ends run outside it** (0.14.0, Tonio). Every front end — `tjs-lang/lang`'s `transpile`, or any third-party language compiled to the AST — runs outside the VM host's trust boundary (the caller's machine, a worker, a separate process) or behind an admission cap (`transpile(source, { maxSourceBytes })`). Parsing is the one step whose worst case is caller-controlled and pre-budget; nine 0.14.0 review rounds found super-linear shapes in the AJS preprocessor and acorn. `vm.run(source)` was deprecated in 0.14.0 and REMOVED in 0.15 (no entry hands the VM a transpiler; `src/vm/ast-entry.test.ts` holds both entries to "no parser")
- **Run arguments cross the same membrane** (0.14.0): `vm.run` args (and so `Eval` context and `SafeFunction` arguments) are copied through it on entry — budgeted by the run's fuel and `argsMaxBytes`, and charged — so a host object never reaches the guest live. A class instance is REFUSED, not thinned: its prototype getters and private fields would silently read as `undefined`
- **Capability-boundary membrane**: every value crossing the boundary (an `effects: 'io'` atom's return, an IO atom's input, run arguments) is a COPY the membrane builds itself from exactly what it read, one pass, own data descriptors only (a getter is never run): JSON data plus `Date` (by brand), with shared references and cycles preserved INBOUND. Outbound (a capability's input), a CYCLE is refused and the copy plus what sharing ADDS when serialized must fit `membraneMaxBytes` and what the fuel can pay (never past the longest host string); at the run's result and trace, a cycle is refused and what sharing adds must be payable by the remaining fuel, under 8 x `maxHeapBytes` of content and, together, the longest host string (owner, 2026-12-07; `JsonMeasure`). On failure `result` IS the error. No `structuredClone` (Tonio, 2026-10-04: it copied internal slots the check never saw, so a disguised SharedArrayBuffer crossed live and a small view over 50MB was charged 43 bytes). Anything JSON cannot express is refused as `'shape'`. The copy is built inside a budget (`membraneMaxBytes`, and remaining fuel outbound), so an oversized payload is refused before it is copied (the OOM guard)
- **The method table** (0.14.0): a guest may call a method only if `METHOD_TABLE` (`src/vm/runtime.ts`) has an entry for it, and every entry BOUNDS what a call allocates from its inputs, charged through `allocate()` before the call. No entry, not callable — the old allowlist ("every method on these prototypes") admitted amplifiers, iterators and `Function.prototype.toString` (host source). The names live in `src/vm/guest-methods.ts`, shared with the transpiler, so what compiles to `methodCall` and what the VM allows are one list. Bounds are checked by probing (`src/vm/vm-budgets.test.ts`). Read `docs/vm-budgets.md` before adding a method or an atom
- **Host code gets a bounded input, never a price from a model of it** (0.14.7, after three review rounds): where the VM hands a guest's text to code it does not own (the engines' string search, the Unicode library, the URL and date parsers), the input is bounded by LENGTH and charged the worst measured for that length (`UNICODE_TEXT_MAX` 1,024, `URL_MAX` 2,048, `DATE_TEXT_MAX` 256; search goes through the VM's own algorithm past a 64-character needle). Every such call is on a parsed list (`string-natives.test.ts`), and every call a guest can make is timed against its fuel (`hostile-pace.test.ts`). Read `docs/review-lenses.md` §12 before adding one
- **Fuel metering**: Every atom has a cost; execution stops when fuel exhausted. Fuel meters _work_, so it is the **time** budget
- **Live-heap ceiling**: `maxHeapBytes` (default 64MB) is the **space** budget. Fuel bounds how much a program allocates over its lifetime but says nothing about how much it holds at once; a run that exhausts host memory has taken the process down however honestly it paid. **How it measures** (0.14.0): the estimate only grows (binds, in-place insertions, `memoize` stores) and nothing refunds; before a run fails, `reconcileHeap` walks every registered root (scope states via `newScopeState`, memo caches, args) once, deduplicating objects, and fails only if THAT is over. Per-name refunds were unsound both ways for four review rounds — memory belongs to values, not names. Allocation is charged BEFORE it happens (`allocate()`, in-flight bytes per executing step, released when it ends or binds). Soundness rests on the ROOT SET: anything holding guest values across nested guest execution is a root (atom-local accumulators via `holdRoot`; a ratchet in `rc2-rereview-4.test.ts` lists every atom that runs nested steps), every slot costs a pointer (null and repeat references included), and a bind writes before it is measured so the value it replaces is not counted
- **Per-atom call quotas**: `quotas: { llmPredict: 3 }` caps how many times an op may run — fuel is denominated in VM work and cannot express "at most 3 model calls". Absent op ⇒ unlimited. **A quota counts calls within ONE run**: a capability that starts a _new_ `vm.run` gets a fresh counter, so an agent able to trigger re-entrancy can multiply its allowance. To hold a cap across nested runs, pass the **same `quotaUsed` object** to each. That object is **trusted host state**: it is checked at every read (own data property, finite, non-negative) and refused up front if frozen or read-only and a run never counts below its own tally, but a nested run believes it — so do not build it from anything a guest or a remote party can write. All other run options are read ONCE by `admitRunOptions` into a frozen record; an accessor on the options object is refused. (`Eval`, `SafeFunction` and `createAgent` destructure their own options — also one read — and forward plain values to `vm.run`.) Across a process or network boundary no such enforcement is possible — budget does not travel, only tokens and data do
- **Abandonment ends the run** (owner, 2026-12-07): a host call (an io atom, or any custom atom) gets its own `AbortSignal`, aborted when it times out or the run ends. One that stops within `ABANDON_GRACE_MS` makes an ordinary, catchable timeout; one still running ends the run (`haltRun`), because the run started work it can no longer account for. Turn a resource a guest could abandon into a reason to end the run, not a counter (0.14.4 review M6; `src/vm/abandoned-calls.test.ts`)
- **Timeout enforcement**: Default `max(60s, slowest atom's timeoutMs × 2)` (`defaultRunTimeout` in `vm.ts`); explicit `timeoutMs` overrides. Every exit path aborts outbound work, so a timed-out run never leaves a live `fetch` behind. **The deadline is enforced at the step boundary, not only by the timer** (#3986): a compute-only run never yields, so the timer and the caller's AbortSignal could not fire; `RuntimeContext.clock` is read every `CLOCK_EVERY_STEPS` steps, and whenever `CLOCK_EVERY_FUEL` fuel has been spent since the last read (0.14.7: 64 long steps went by between two reads, so a run of them outlived its deadline); with `fuel: Infinity` only the step count applies, and ONE step that makes many calls (a single expression) is bounded by its fuel, not by the deadline, and every `CLOCK_SLICE_MS` the run yields one macrotask so the host's other work runs too (`src/vm/timeout-compute.test.ts`, `src/vm/string-search.test.ts`)
- **Monadic errors**: Errors wrapped in `AgentError` (VM) / `MonadicError` (TJS), not thrown (prevents exception exploits). Use `isMonadicError()` to check — `isError()` is deprecated
- **A capability-boundary refusal that is a BUG ENDS THE RUN** (Tonio, 2026-10-04): every OUTBOUND refusal (an input not matching the atom's admitted schema; a copy refused for size, depth, non-data, heap, fuel), and an INBOUND `'shape'` refusal (the host returned something JSON cannot express). An inbound `'limit'` refusal (too large or too deep: JSON can do that) and an IO atom's output-schema mismatch are the WORLD's doing and stay catchable. The criterion is one question, "could plain JSON have done this?", pinned by a generated-JSON row; every inbound walk is billed so a retry loop pays. The split is by the refusal's typed `kind` (required on every `MembraneResult` failure), never its message. An error reaches guest scope only as capped strings, reduced WHERE IT ENTERS (the `try` bind: `reduceThrown`/`reduceOp`, own data properties only, never a getter or `toString`); `membrane-doors.test.ts` parses for raw reads of an error's `message`/`op`. The boundary is a CLOSED set of crossings (`egressValue`, `ingressValue`, `vm.run`'s argument admission), each halting on refusal; `src/vm/membrane-doors.test.ts` parses for any other caller of the walk. It is recorded in the run's shared `halt` record (`RuntimeContext.halt`, created by `vm.run`, required, shared by every derived context) and every step checks it at the one point all steps pass, so no catch block, later step or parent/sub-agent step runs. Run state, not a flag on the error, because errors are re-wrapped across sub-agents. Why: rc.2 rounds 31–34 each blocked on billing a refusal exactly, because a guest that could CATCH a refusal could loop on it. Pinned both ways by `src/vm/membrane-halt.test.ts` (ordinary failures stay catchable)
- **Expression sandboxing**: ExprNode AST evaluation, blocked prototype access

### Expression Evaluation

Expressions use AST nodes (`$expr`), not strings:

```typescript
{ $expr: 'binary', op: '+', left: {...}, right: {...} }
{ $expr: 'ident', name: 'varName' }
{ $expr: 'member', object: {...}, property: 'foo' }
```

Each node costs 0.01 fuel. Forbidden: function calls, `new`, `this`, `__proto__`, `constructor`.

## AJS Expression Gotchas

AJS expressions behave differently from JavaScript in several important ways:

- **Null member access is safe by default**: `null.foo.bar` returns `undefined` silently (uses `?.` semantics internally). This differs from JavaScript which would throw `TypeError`.
- **Computed member access works**: `items[i]`, `obj[key]` and literal indices all compile to member nodes. (This entry used to say `items[i]` fails at transpile time; that was stale — board #2074. It is pinned in `src/vm/ast-v2.test.ts` and the golden fixtures, because the first v2 emitter briefly broke exactly this and no other test noticed.)
- **Methods take exactly-typed arguments, and a search argument is text** (0.14.0; no regex since 0.15): the method table (`SIGS` in `runtime.ts`) declares, per receiver kind, the type of every argument position, and refuses anything else — a count is a number, not `'1e8'`. AJS has NO regular expressions: a regex literal, `regexMatch`, and `match`/`matchAll`/`search` (which JavaScript defines as compiling their argument) are refused by the transpiler with what to write (`REGEX_GONE` in `emitters/ast.ts`), and an AST compiled before 0.15 that holds one is refused by the VM with the reason (`REGEX_LEFT`). `replace`/`replaceAll`/`split` and the searches are VM-implemented on text (`string-methods.ts`), held to native behaviour by differential tests (`string-methods.test.ts`, `string-search.test.ts`). A shape is searched with the pattern atoms a host opts in to (`tjs-lang/pattern`).
- **`Schema` is data, and a method is not a value** (0.14.0): guest `Schema.*` returns plain JSON schemas (no builder objects, no chaining — write keywords), validated only through `Schema.isValid`/`filter` against the admitted copy; reading a method as a value (`const f = s.trim`) is refused. A guest schema is a closed dialect (`admitGuestSchema`; DOCS-AJS lists the keywords). See `src/vm/guest-schema.test.ts`.
- **Operators, computed keys and most methods take primitives** (0.14.0): `arr < 5`, `'x' + arr`, `${arr}`, `obj[arr]`, `'s'.includes(arr)`, `Math.max(arr)` are REFUSED, not coerced — JavaScript's ToString of an array is an unbudgeted allocation, and refusing keeps the VM's allocation doors enumerable (`docs/vm-budgets.md`). Write `arr.join(',')` / `JSON.stringify(obj)`. Equality compares objects by identity. Methods that use an argument as a value are listed per receiver kind in `STRUCTURAL_ARGS`.
- **Assignment is JavaScript's** (0.14.0, #59): every compound operator, `++`/`--` as statements, and assignment to an outer variable from inside a loop body (`varAssign` writes the owning scope). `++` used as a VALUE is refused, as is any expression AJS does not support — never compiled to `null`.
- **Unknown atom errors**: When an atom doesn't exist, the error is `"Unknown Atom: <name>"` with no listing of available atoms.
- **TJS parameter syntax is NOT TypeScript**: `function foo(x: 'default')` means "required param, example value 'default'" — not a TypeScript string literal type. The colon value is an _example_, not a _type annotation_. **But `function foo(x: string)` is NOT an error** — bare type names (`string`, `number`, `boolean`, …) resolve through `TYPE_NAMES` (`src/lang/inference.ts`) and validate correctly, on the TJS _and_ AJS paths. This entry used to say that spelling "is wrong", and it was stale: the language absorbed the most common LLM mistake instead of diagnosing it. Pinned by `src/lang/ajs-type-annotations.test.ts`, which exists because the only record of this behaviour used to be two silent regex repairs in the grokkability harness — so the fix never showed up in the number meant to measure it.

## Testing Strategy

- Unit tests alongside source files (`*.test.ts`)
- Integration tests in `src/use-cases/` (RAG, orchestration, malicious actors)
- Security tests in `src/use-cases/malicious-actor.test.ts`
- Language tests split across 18 files in `src/lang/` (lang.test.ts, features.test.ts, codegen.test.ts, parser.test.ts, from-ts.test.ts, wasm.test.ts, etc.)

### How anything touching a model is tested (three lanes)

The rule: **test our code deterministically, use a real model only for what only a real model can prove.** "LLM tests" used to be one slow bucket (~82s in two files); it's now three lanes by _what they prove_:

1. **Deterministic plumbing (`test:fast`, always runs).** Our LM Studio HTTP client — request shape, response parsing, error mapping — is covered by `src/batteries/llm-transport.test.ts` against an in-process fixture server (real localhost socket, no external network), ~40ms. This is the code we own; it should never depend on a model being up. (Historically it did — it was only exercised live, which is backwards.)
2. **Live smoke (`bun test`, gated by `SKIP_LLM_TESTS`).** `src/batteries/models.integration.test.ts` — the irreducible "our client still works against a real LM Studio": audit once, then predict + embed. Asserts _shape_ (a string, a vector), never content. Needs a chat + embedding model loaded. In the pre-tag gate; ~4s.
3. **AJS grokkability (`bun run test:grok`, advisory, NOT in the gate).** `src/use-cases/ajs-grokkability.test.ts` measures whether a **small pinned model** (gemma-4-e2b) can write valid AJS — a load-bearing premise of AJS, and un-mockable (a mock would just re-test the transpiler). Runs N samples/task, reports a success rate vs a bar, and **never fails on the rate** (a bad model run is variance, not a code regression). Behind `RUN_GROK_TESTS`, so a plain `bun test` never runs it. Run it deliberately when the AJS format or `guides/ajs-llm-prompt.md` changes, or on a cadence. Tunable: `GROK_MODEL`, `GROK_SAMPLES`, `GROK_THRESHOLD`.

**Environment variables the batteries read.** `TJS_LLM_BASE_URL` picks the server;
**`TJS_CACHE_DIR`** relocates the model-audit cache. The cache defaults to an OS cache
directory (`~/Library/Caches/tjs-lang`, `$XDG_CACHE_HOME/tjs-lang`, `%LOCALAPPDATA%`), never
the working directory — importing `tjs-lang/batteries` used to drop `.models.cache.json`
into whatever repo you ran from. With no home directory at all it falls back to the OS temp
dir. Resolution is a pure function (`resolveCacheDir`) table-tested in
`src/batteries/cache-dir.test.ts`; the property it pins is _always absolute, never cwd_.

**The backend is a config choice, not code.** The batteries speak plain OpenAI-compatible HTTP, so any local server works — point at one with `TJS_LLM_BASE_URL` (`src/batteries/config.ts`). **MLX (`mlx-omni-server`) is the intended backend going forward** — see [`docs/mlx-setup.md`](docs/mlx-setup.md). LM Studio setup and its hard-won gotchas (model load failures, leaked-VRAM stray `node` worker, CORS, the audit-cache parallel race) remain in [`docs/lm-studio-setup.md`](docs/lm-studio-setup.md).

Coverage targets: 98% lines on `src/vm/runtime.ts` (security-critical), 80%+ overall.

### Full run before tagging (project-specific gate)

`test:fast` sets both `SKIP_LLM_TESTS=1` and `SKIP_BENCHMARKS=1` — fine for the
inner loop, but it skips exactly the two categories most likely to rot unseen.
**Before tagging or publishing a version, run the full suite: plain `bun test`,
nothing skipped.** tjs-lang is foundational; a skipped-in-CI benchmark or an LLM
regression that ships is expensive to trace back. This is the shared
`releasing.md` step 3 rule — **"name every lane and run every lane… no
exceptions"** — made a hard, enforced gate, not a divergence from it. The
vector-search benchmark drifting to a 27× flake unnoticed (it measured a single
sub-millisecond call) is exactly the "a lane not in CI rots silently" failure that
rule exists to prevent — this repo just moved the enforcement from convention to a
pre-push hook.)

- Requires **LM Studio** up with a chat + embedding model (see the setup doc
  above). A cold server fails the first run on model load — warm it, then judge.
- Green = 0 fail. Vision tests self-skip without a vision model loaded; that's
  expected, not a failure. Full run is ~3 min (benchmarks dominate; the live LLM
  smoke is ~4s).
- The gate runs the deterministic set + the live smoke + benchmarks. It does **not**
  run AJS grokkability — that lane is advisory and behind `RUN_GROK_TESTS`, so a
  plain `bun test` skips it (see the three lanes above). Keeping a non-deterministic
  model-behavior measurement out of a hard blocker is deliberate: a small model's
  bad run must never block a release.

**Publishing goes through `.github/workflows/publish.yml` (adopted 2026-09-26)** — the shared
template from tosijs-coding-practices, copied UNCHANGED (fixes land there;
`practices/publishing-via-oidc.md`). OIDC trusted publishing; the workflow can only STAGE, and
Tonio's 2FA approval on npmjs.com is the go. The flow, tag FIRST because the workflow publishes
from the tag:

1. Release commit (version, CHANGELOG), pushed.
2. `bun run release:ready` on the clean tree → commit `release-attestation.json` ALONE.
3. `gh workflow run publish.yml -f tag=main -f dry_run=true` (every check, no staging).
4. `git tag -a vX.Y.Z` on the attestation commit, push the tag. The pre-push hook accepts
   the attestation (`scripts/attested.ts <sha>`: that commit changes only the attestation,
   its parent is the tested tree, `test:full` passed) and skips the suite. It used to re-run
   ~8 minutes of suite, long enough for GitHub to drop git's idle connection, so a green hook
   ended in exit 141 and a second push (#3445). A tag on an UNattested commit still runs the
   full suite.
5. `gh workflow run publish.yml -f tag=vX.Y.Z`, then **do not tell Tonio yet**. Start
   `bun ../tosijs-coding-practices/tools/publish-watch.ts --tag vX.Y.Z --project tjs-lang` in the
   background: it files the one card asking for the approval when npm can take it (the stage
   job's "Ready for approval" step), and closes it when the run has verified. When it prints
   `asked the owner: #N`, send a push notification too. A request sent at dispatch arrives
   while the checks and npm's validation are still running, and is forgotten (Tonio,
   2026-12-25). The window is about 5½ hours; a green run means published and verified, and one not
   approved in time ends red. After a late approval, run
   `gh workflow run publish.yml -f tag=vX.Y.Z -f verify_only=true`. Then the functions/
   lockfile refresh + deploy, and last the advisory, if there is one.

**The suite runs locally, never in GitHub.** Every test lane but `test:release` (seconds; the
publish preconditions) and the advisory `test:grok` is attested, so in CI release-doctor accepts
release-attestation.json for this exact tree instead of running them. Without a verifying
attestation an attested lane RUNS (and fails, with no LLM) — it never silently passes. `.bun-version` pins Bun because `editors/**` is committed build
output the CI build must reproduce byte for byte; `make` refuses another Bun
(`scripts/check-bun-version.ts`).

**The manual path below is the fallback** (it still works, and prepublishOnly still guards it):

**The order is PUBLISH, then tag** (2026-09-13), and that decides where the gate lives.

**This gate is enforced, not just documented.** `scripts/release-gate.ts` runs the full
suite inside `prepublishOnly`, so it fires **before `npm publish`** — the one step that
cannot be taken back. It refuses early with a clear message if no LLM server is reachable
(`TJS_LLM_BASE_URL`, not a hardcoded port), and on success stamps `.release-gate` with the
verified SHA.

It used to live **only** in `.githooks/pre-push`, firing on a tag ref. That was right while
the order was tag-then-publish: the tag was a prerequisite, so gating the tag gated the
release. Under the new order the same hook fires _after_ the release is already public — a
gate downstream of the irreversible act is decoration, not a gate. Moving it was not
optional once the order changed.

`.githooks/pre-push` is now a **backstop** for the case the new order does not cover: a tag
pushed by someone who did not just publish (a retroactive tag, another machine, a version
published with `--ignore-scripts`). It skips its run when `.release-gate` names the exact
SHA being tagged — same SHA or it runs, since only identical code makes a re-run redundant.
Without that the suite would run twice per release, and a hook that wastes your time gets
`--no-verify`d.

The order flip opens one hole and `scripts/prepublish-check.ts` closes it: publish-then-tag
makes "published but untagged" merely a step you might not reach, and nothing fails if you
stop there. So before publishing N it asserts **N-1 got tagged** — one release late, which
is the only place it can be checked without being the thing it checks, and still cheap to
fix. That file no longer requires a tag at HEAD (under this order it cannot exist yet); it
requires the tree clean, the history pushed, no _conflicting_ tag, and every path `exports`
names to resolve.

**The suite must pass BEFORE the publish, not DURING it** (2026-09-24). On the manual path,
`bun scripts/release-gate.ts --prepare` (what `release:ready` ran until the workflow was
adopted) runs the build and the full suite unattended — an agent can do it — and writes the stamp;
`npm publish` then finds a stamp that covers exactly what it is about to pack and skips
straight to packing. "Covers" is checked, not assumed (`scripts/release-stamp.ts`, tested
against a scratch repo in `release-stamp.test.ts`): the stamp's SHA is HEAD, the tree is
clean, and `dist/` hashes the same as when the suite passed. That last one matters because
`dist/` is gitignored and is most of what npm packs, so a SHA alone cannot see a rebuild
after the stamp. Without a covering stamp the publish runs the build and suite itself, as it
always did.

`prepublishOnly` is now: `prerelease-tag` (refuses a prerelease on `latest` — seconds, first)
→ `release-gate` (the stamp check, or the full build + suite) → `prepublish-check`.

`prepublish-check` also refuses a FINAL release that tosijs-ui's published `peerDependencies`
range excludes (`DOWNSTREAM_PEERS`) — npm consumers of both would hard-fail with ERESOLVE, while
`bun install` hides it. It shipped twice (tosijs-ui#98, #182); a 0.x caret range expires at
every minor, so **before 0.15.0, get tosijs-ui to widen first** (an rc lets it verify).

Escape hatch: `npm publish --ignore-scripts`, or `git push --no-verify` for a tag whose
suite you have already run green by hand — never to dodge a real failure.

### What CI actually runs (`.github/workflows/ci.yml`)

The pre-push hook is not the only enforcement, and this file used to imply it was —
`ci.yml` cross-references CLAUDE.md but nothing pointed back, so "which lanes does CI
run?" was unanswerable from the doc agents read first. In order, every step `if: always()`
so one run reports several failures:

1. **Typecheck**, **Lint** (`--max-warnings 0`), **Format** (`format:check`)
2. **Build** (`bun run make`) — **before** the tests, deliberately. Three guards are gated
   on `dist/` existing, and when the tests ran first they silently SKIPPED on a fresh
   clone: 25 pass / 3 skip where a local run gets 28. A guard that skips reports exactly
   the same green as a guard that passes. `bundle-size.test.ts` now asserts `dist/` exists
   when `process.env.CI` is set, so putting the tests back in front fails by name.
3. **Build demo** (`bun run build:demo`) — NOT part of `make`, so `.demo/` never existed in
   CI and `demo-bundle.test.ts` skipped itself on every pull request. That guard exists
   because a drifted install tree took the whole site down while the build reported success.
4. **Test (fast lane)** — `test:fast`, i.e. `SKIP_LLM_TESTS` + `SKIP_BENCHMARKS` +
   `SKIP_AUDIT`. **The pace is not judged there** (2026-12-25): the rows that hold a clock to
   a ceiling measured on the release machine still run on GitHub's runner, with "pace not
   judged on GitHub's runner" in their titles, and `hostile-pace.test.ts` is skipped by name
   (`src/vm/pace-verdict.probe.ts`). The runner is about two and a half times slower and its
   speed moves, so those rows failed at random. `test:fast` judges the pace everywhere else,
   the attested release lanes included.
5. **Dogfood ratchets** — `bun run test:dogfood`, its own lane precisely because
   `test:fast` sets `SKIP_BENCHMARKS` and would skip them. They had never run in CI.
6. **Dependency audit** — `bun test src/dependency-audit.test.ts`. In CI since 2026-09-12
   because **Dependabot structurally cannot cover the main tree**: the root has `bun.lock`
   and no `package-lock.json`, so GitHub's dependency graph is built entirely from
   `functions/` (measured — 307 packages, and not one of the root's own devDependencies).
   At that moment `bun audit` found 9 root advisories, 3 high, that Dependabot reported as 0. Previously reachable only via the pre-tag lane, since `test:fast` sets `SKIP_AUDIT=1`
   — so between tags nothing checked.
7. **Generated artifacts are current** — `git diff --exit-code` over `demo/docs.json`,
   `docs/tjs-vs-typescript.md` and the committed `editors/**` output. `make` REGENERATES
   these, so running it without looking at the result proves only that the build doesn't
   crash.

Not in CI: the live LLM smoke, the benchmarks, and AJS grokkability. The first two run in
the pre-tag lane above; grokkability is advisory and behind `RUN_GROK_TESTS`.

**Prefer an `overrides` entry to an exemption.** An override FIXES an advisory; an
exemption only agrees to ignore it until a date. `AUDIT_EXEMPTIONS` is currently **empty**:
all seven entries were cleared on 2026-09-12 and six had had a published fix available for
months, because a dated exemption reads as "handled" and the gate stays green. Both
`package.json` files now carry an annotated `overrides` block instead. Reach for an
exemption only when no published fix exists.

**Bug fix rule:** Always create a reproduction test case before fixing a bug.

**VM test rows are built from `transpile()` output** wherever the transpiler can express the
program. A hand-built step can take a shape the transpiler never emits, and then it pins a fix
nothing reaches. That happened to the old push heap test, and twice in 0.14.0-rc.2 round 13 (an
agentRun row passed while v2 behaviour regressed). Hand-build only a v1 AST, which is a persisted
format, or a shape the transpiler cannot produce, and say which in the row.

### Guardrail Tests (don't "fix" these by editing the test)

A handful of tests encode promises rather than behavior. If one goes red, the
change broke an invariant — reason about the invariant first; updating the
expectation is almost always the wrong move.

- `src/lang/subset-invariant.test.ts` — JS ⊆ TJS (modes off) and AJS ⊆ TJS (`PRINCIPLES.md`). A richer layer may do _more_ with the same source, never reject subset-legal source.
- `src/vm/atom-effects.test.ts` — every atom touching `ctx.capabilities` / nondeterminism / side effects is tagged `effects: 'io'`. Predicate-safety verification reads this tag, so a mis-tagged atom silently certifies an impure predicate.
- `src/lang/redos-lint.test.ts` — a certified predicate written by a TRUSTED author cannot hang on hostile INPUT, whatever its regex. (It is not a sandbox for hostile SOURCE: native JavaScript has routes to the host regex engine no syntactic verifier closes, which is why the `$predicate` paths run only `trustPredicate`-registered source.) Kept by construction since 0.14.0: `compilePredicate` runs regex literals on the linear engine, charged to the predicate's fuel (every backtracking shape, including the polynomial `/a*a*c/` the old star-height screen missed, must answer or exhaust fuel promptly); the verifier refuses what that engine refuses; and `emitVerifiedPredicate` — self-contained output that cannot carry the engine — certifies NO regex literal.
- `src/lang/predicate-judged.test.ts` — NO ANSWER IS NOT "NO" (0.14.8). `oneOf` counts answers, so a predicate that was stopped (fuel, a refusal, an engine's limit, any throw, an untrusted or unverifiable source, a truthy answer that is not `true`) and answered `false` made a refused value VALID. The evaluator sets `scope.refused` on tosijs-schema's `PredicateScope` (1.15.0), which makes it the answer to the whole validation. Every route is a row, at `validate`, `filter` and `agentContract`, in the AJS VM, and in a real `node` with the evaluator of one bundle and the validator of another. A `catch` or a `finally` can answer over a stop, so the evaluator compiles a predicate WATCHED (`injectWatch`): each place that could swallow an error counts it first and passes on the same one. **It records and never interferes**: the draft that threw limits past the author's `catch` and refused `finally` changed every caller, and with an older tosijs-schema, where `false` is an answer, made refused values VALID. A generated corpus holds the compiled, emitted, scopeless and judged forms to a reference on both engines, and the scopeless answers to 0.14.7's with the real tosijs-schema 1.12.0 and 1.14.0 (dev aliases `tosijs-schema-1.12`, `-1.14`). The tosijs-schema RANGE stays `^1.12.0` on purpose: a raised floor can leave an app with two copies, each with its own evaluator, and `installPredicateSupport` warns when the copy it uses passes no scope. A new way for a predicate to end without an answer is a row in `ROUTES`
- `src/lang/predicate-strings.test.ts` + `src/lang/predicate-builtins.test.ts` — a certified predicate cannot be held, or made to build without limit, by one value (0.14.7 reviews, M2 and R2-M2). The bounded methods are held to JavaScript's own answers over generated corpora, in both compile paths and in a real `node` against `dist/`, with refusals decided by an oracle that knows only the documented limits; the shapes the reviews measured (`normalize` on 80,000 marks and on 100,000 U+16D67, a 10,001-character needle, `repeat` to 268M, `replaceAll('', '$&'.repeat(n))`) return, refuse or run out of fuel at once; and what a refusal MEANS is pinned per caller (never "valid"). `predicate-builtins.test.ts` is the CLOSED TABLE: every pure method, global and namespace function a predicate may call is classified by what bounds its time and what it builds, each class is checked (timed at n and 4n, peak memory on Bun and Node, every code point for the Unicode pair, a differential against the VM's limits), and an unclassified or stale name fails. **Do not add a pure method, global or namespace to the verifier without classifying it there.**
- `src/vm/guest-values.test.ts` — the guest value domain is CLOSED: every route by which a host function or builtin namespace could become a guest value (ident, member, dot-path, enumeration/copy of namespaces and wrappers, `toJSON`, `join`, method shadowing, atom input, return) is tried, and none may reach guest state, a capability, or the host's result. Enforced where values are produced (`evaluateExpr` → `guestValue`), not per read site — four review rounds closed read sites one at a time. Add a row for any new route.
- `src/vm/regex-doors-behaviour.test.ts` — the BEHAVIOURAL half: a GENERATED corpus (how a pattern is supplied × where a schema hides it × which door, plus `inputSchema`, a `return` schema and the string methods that take text; a nonce per row defeats a schema library's pattern cache) runs on both `vm` and `vm-ast` with `globalThis.RegExp` and the String pattern methods instrumented; any guest-chosen string reaching the host engine fails. What handed the VM a regex before 0.15 (a regex node, a string to `match`/`search`, a `regexMatch` step) is there as HAND-BUILT ASTs, each refused with the reason. Programs are built inside tests. The static scan cannot see a library compiling internally; this can.
- `src/vm/regex-doors.test.ts` — **the VM has no regex door** (0.15). Parsed: no shipped file of `src/vm` imports the engine or anything else from `src/lang`, calls `compileRegex`/`execRegex`, or constructs a host `RegExp`; the engine's remaining callers are in `src/lang`, each passing its meters; the predicate surface constructs no `RegExp` either. By the tables: `match`/`matchAll`/`search` are not guest methods and there is no `regexMatch` atom. By behaviour: a persisted AST with a `regex` node, a `regexMatch` step or a call of those methods is refused with `REGEX_LEFT` on both entries, and a host's own `regexMatch` atom still runs. (Until 0.15 this file LISTED the doors to the VM's engine: four review rounds each found one more unmetered door, and 0.14.7 found the engine itself under-priced.) Do not import anything from `src/lang` into `src/vm`.
- `src/lang/regex-folds.test.ts` — the generated case-fold table equals a fresh derivation from the host engine. Red means the host's Unicode data moved: run `bun run build:regex-folds`, never edit the table.
- `src/lang/browser-bundle.test.ts` — the browser bundle stays self-contained (no external imports), which is what lets it load from any CDN.
- `src/docs-index.test.ts` — `llms.txt` indexes every top-level/`docs/` markdown file and every `package.json` entry point, and all its links resolve. Enforces the "update both" rule below. To exempt something, add it to the allowlist in that file **with a reason** — an unexplained exemption is a silent hole.
- `src/cli/cli-tsfree.test.ts` — the shipped `tjs` BINARY runs without the TypeScript compiler, including `--help`/`--version`. The library guard below covers the library entry; the CLI had the same defect and no equivalent guard.
- `src/cli/walk.test.ts` — the shared directory walk does not follow symlinks out of the tree, does not abort on a dangling one, and terminates on a cycle.
- `src/cli/check.test.ts` — `tjs check`'s three shipped behaviours (`.ts` excluded, `#!` accepted, narration gating). All three shipped with no test; review 6 confirmed by mutation that reverting them left the suite green.
- `src/no-ts-emitter.test.ts` — **TypeScript may READ TypeScript; it may never WRITE our JavaScript.** `fromTS` does TS → TJS, `tjs` does TJS → JS, and callers compose them; `emitTJS: false` throws. This is a guardrail because for seven months `fromTS` emitted JS via `ts.transpileModule`, and the two lanes we cited as evidence — the compat suite and the "True self-hosting" canary — both called it, so they measured `tsc`. The remaining sites, where `tsc` still strips types from function BODIES, are a ratchet that may only go DOWN. Full story and lessons: `docs/postmortem-ts-emitter.md`.
- `src/index-tsfree.test.ts` — the TypeScript compiler is reachable **only** via the explicit `tjs-lang/lang/from-ts` subpath, never through the main entry. `typescript` is a devDependency, so a static re-export of `fromTS` anywhere in the main graph makes `import 'tjs-lang'` hard-fail for Node consumers who don't have it installed (it shipped that way once — snowfox found it in production).
- `src/package-exports.test.ts` — every package the shipped files import is declared in `package.json`. A hoisted `node_modules` resolves undeclared imports fine locally and breaks in a consumer's isolated install; this reads what the published files actually import and demands it be declared (`editors/codemirror` shipped importing five `@codemirror/*` packages with no `peerDependencies` block at all — #16).
- `editors/editors-build.test.ts` — the committed `editors/**/*.js` are byte-identical to a fresh bundle of the adjacent `.ts`. They're build artifacts that are committed (so `npm publish` ships them without a build), which means editing the `.ts` without running `bun run build:editors` would otherwise silently ship months-old code.
- `src/lang/features.test.ts` → **"signature test canaries — exact value matching"** — a return example is a **worked example**, compared by _deep equality_, not a type pattern. `function add(a: 2, b: 3): 0` **must fail** — `add(2,3)` is 5, not 0. It is tempting to "fix" this into a type match (`''` = any string), because the colon value is an example everywhere else; don't. `:!` is the opt-out for a type-only return example (it's what `fromTS` emits for TS's `: string`), and `:?` runs the test _and_ runtime validation.
- `src/examples.test.ts` — every file in `examples/` still type-checks (`tjs check`, signature tests on) **and** runs (`tjs run`). They're the first thing anyone tries, and five of seven were broken at once before this existed.
- `src/lang/source-lines.test.ts` — the twin of the next entry for POSITIONS (#4564): after every source-rewriting construct, one-line and multi-line, a probe's line must be exact in runtime type-error paths, lint warnings, compile errors and failing tests. A pass that drops or adds a newline moves every line below it. Add a row when you add a rewriting pass.
- `src/lang/emit-parse-guard.test.ts` — `tjs()` parses its own output as an ES module and throws a `tjs internal error` if it does not (#4238): a compiler defect fails the transpile instead of shipping a module that fails wherever it loads. Its first run found an empty-body `try`/`finally` inversion.
- `src/lang/bool-elision.test.ts` — DIFFERENTIAL: the truthiness rewrite with and without `toBool` elision, the inline and shared runtimes, and a reference interpreter agree over generated expressions × contexts × values (boxed primitives, tosijs proxies, `asCompared`). Elision of a validated PARAMETER is wrong (a tosijs boxed value passes a primitive check and is still an object); do not add it without changing that.
- `src/lang/literal-blindness.test.ts` — the repo's **dominant defect class**, pinned. A pass that mis-reads code _mentioning_ the syntax it scans for. Rows assert the literal comes out **byte-identical**, because `not.toThrow()` cannot see silent rewriting — every template case passed it while being corrupted. Add a row when you add a source-rewriting pass.
- `src/doc-comment-readers.test.ts` — NO reader of a file reads a doc comment's text as code (0.14.7 review, M4). Every function exported by the language entry points and the reader modules is classified by name (an unclassified or stale name fails), and each that takes raw source runs on six hostile variants of a `/# … #/` comment (odd and even apostrophes, a backtick, a block-comment opener, a line-comment opener, quoted syntax): its output must equal what it gives for harmless text of the same length. An apparatus row proves the raw lexer really reads each variant differently. `collectScopeSymbols` (`tjs-lang/editors`, whose build cannot import the scanner) is held in `KNOWN_BLIND`, which fails when it is fixed. A new reader of source text calls `blankDocComments` first and gets a row here.
- `src/self-redos.test.ts` — our own regexes meet the bar we set for user predicates. A CEILING that may only go DOWN, with a promote-check. The two directive patterns it flagged turned out to be 90 seconds of a 116-second transpile.
- `src/vm/membrane-invariant.test.ts` / `src/vm/membrane-budget.test.ts` — the capability boundary never reads a host value directly, and bills what CROSSES rather than what the walk had to name. The budget file opens with an apparatus check: if the membrane is not engaged, it fails rather than passing vacuously.
- `src/vm/state-writes.test.ts`, `src/vm/heap-scope.test.ts`, `src/vm/cost-invariant.test.ts` — scope writes, the live-heap ceiling, and "every evaluation step charges fuel ≥ c×(work performed)". That last docstring is worth reading: _fuel that doesn't track work isn't a budget, it's decoration._
- `src/vm/atom-effects-scan.test.ts` — the source-level twin of `atom-effects.test.ts`.
- `src/vm/vm-budgets.test.ts` — the method table's bounds hold against real results: every guest-callable method, on every receiver kind, across an argument pool with the amplifying dimensions (>5000 calls). Plus I1 rows (each refused BEFORE it allocates, by host RSS or by the attributed operation), the atom ratchet (every core atom has an allocation story; "gated" ones must reach the gate), v1 data-atom rows, and the loop-holder rows. Do not widen a bound to make it pass without asking what the probe found — it found nine real under-bounds and a host-source leak on its first run.
- `src/vm/heap-reconcile.test.ts` / `src/vm/heap-roots.test.ts` — the heap ceiling measures what is LIVE: no escape (bytes reachable from an outer binding still count after the inner scope ends), no false rejection (gone bytes stop counting), memo caches are roots, and every scope opened is released. `heap-roots` PARSES `src/vm/**` and fails on a scope `state` not built by `newScopeState` — an unregistered root is memory the measurement cannot see. All rows run `transpile()` output.
- `src/vm/heap-mutation.test.ts` — the mutator list behind in-place heap accounting is checked against BEHAVIOUR: every guest-callable method is called on every receiver kind, and one that mutates without being listed fails. The list it replaced was a comment ("`push` is the only atom that mutates in place") that was false. Paired with `src/vm/rc2-rereview-2.test.ts`, whose heap rows run `transpile()` output — the previous push test built a step shape the transpiler never emits.
- `src/vm/guest-key-writes.test.ts` — every computed-key write (`obj[k] = v`) in `src/vm/**` goes through `setGuestKey` (which refuses `__proto__`) or is allowlisted with the reason its key is the host's. Parsed with TypeScript's parser, apparatus-checked, stale entries fail. `obj['__proto__'] = v` replaces the prototype and hides the payload from the heap walk; the site-by-site fix missed six siblings across two review rounds, so it is a rule now. Do not allowlist a site whose key the guest can choose — route it. Since 0.15 it also scans the regex engine where it now lives, four NAMED files of `src/lang` (`regex.ts`, `regex-folds.ts`, `regex-string-methods.ts`, `predicate-regex.ts`): a predicate's input reaches them, and it is the same kind of data as a guest's. Not the rest of `src/lang`, which is the compiler.
- `src/budget-funnel.test.ts` + `RUN_OPTION_KINDS` (`src/vm/admission.ts`) — budgets are read through the admission funnel. The PRIMARY control is the type: `RUN_OPTION_KINDS` is keyed by `keyof RunOptions`, so a `vm.run` option added without being classified (`budget` / `budgetTable` / `counterTable` / `opaque`) fails to compile — four 0.14.0 re-reviews blocked on budgets missing from a NAME list, last `quotaUsed`. The test is the second line: it PARSES `src/**/*.ts` (not `.tjs`, `bin/`, `scripts/`) and fails on a budget-named read that does not reach a funnel by dominance (a preceding funnel statement in an enclosing block — not a sibling branch, closure or `try`), a forward into a budget-named key, or a `RuntimeContext`. It opens with an apparatus of the shapes it must catch; its header lists what it cannot see (reassignment after validation, computed keys, names outside `BUDGET_NAMES`). `ALLOWED` carries a reason per entry and fails when stale.
- `src/vm/guest-fuzz.test.ts` — the guest-program INVARIANTS over random programs (round 13, after seventeen review rounds each found one more route): `vm.run` never throws, no function reaches a result or a capability input, a clean result survives `structuredClone` unchanged, wall time tracks fuel. Seeded; a failure prints `FUZZ_SEED=… FUZZ_N=1` to replay it; `FUZZ_STATS=1` prints where programs were refused. 300 programs in `test:fast`, 3000 in the full suite. Its apparatus row fails if the generator stops producing programs that transpile, and it requires some programs to run clean — invariants checked only on refusals prove little.
- `src/vm/call-shape.test.ts` — the whole atom-call table: named, empty, positional (refused), spread (refused), undeclared and missing inputs (refused, core and host atoms), and that the VM runs a hand-built AST as written. Rounds 14–17 of the rc.2 reviews each fixed one cell of this in the VM and broke another; the rule now lives in the transpiler, on syntax and declared contracts.
- `src/docs-ajs-calls.test.ts` — the AsyncJS docs never teach a POSITIONAL call to an atom with named inputs (`storeSet('k', v)`), which the VM refuses. It scans the docs as text, so `fragment` blocks cannot escape it, and computes the atom list from `coreAtoms`. `guides/patterns.md` taught the refused shape in fragments nothing compiled.
- `src/vm/run-teardown.test.ts` — a REJECTED run cleans up as thoroughly as one that executes. Instrumenting `setTimeout` is the only way to see it: the leak has no effect on the return value, which is why it shipped.
- `src/lang/equality-invariants.test.ts`, `src/lang/type-identity.test.ts` — the equality rules, and the map of every mechanism answering "does `v` satisfy `T`". Do NOT widen a KNOWN_DISAGREEMENTS list to make red go away; that reserves slack a future regression can occupy silently.
- `src/unwrap-boxed.test.ts`, `src/lang/inline-stack.test.ts` — DIFFERENTIAL tests: the shared runtime and the emitted inline copy run the same corpus and must agree. This is the only thing that keeps two copies honest, and it is how the emitted call-stack leak and two ordering divergences were found. See "The inline runtime is NOT the real runtime" below.
- `src/lang/schema-differential.test.ts` — DIFFERENTIAL: every JSON Schema renderer (`functionMetaToJSONSchema`, the AJS contract the VM validates, `getToolDefinitions`, `Union`/`Enum.toJSONSchema`, the inline `__setjs`) accepts exactly what the runtime check it describes accepts, over one corpus of unions (sets, `| undefined`, `| null`, every position) and probes (members, outsiders, null, undefined, a missing key), on both VM entries. There used to be five renderers and they drifted (0.14.2 review); `typeDescriptorToJSONSchema` in `json-schema.ts` is now the one, with per-contract options.
- `src/lang/test-harness-parity.test.ts` — every matcher `docs.ts` documents is implemented AND every implemented matcher is documented, exercised through the public transpile-and-run path. Two `expect` harnesses had drifted in opposite directions.
- `src/lang/builtin-return-examples.test.ts` — every builtin in the `fromTS` example table produces TJS that PARSES, at all three emission sites. Adding `Foo: 'Foo.of()'` fails here instead of shipping.
- `src/batteries/guest-admission.test.ts` — the battery's copy of the VM's admission rule IS the VM's (0.15). The battery atoms are host atoms on the public surface, which has no function that admits a schema an agent wrote, so `src/batteries/guest-admission.ts` carries the VM's closed schema dialect, `admitTools`, `admitResponseFormat` and `quoted`. Three checks: every copied declaration is the same TEXT in `runtime.ts` and in the copy (parsed); nothing a copy names is declared outside the file but the VM's `AgentError`; and the core `llmPredict` (the VM's functions) and `llmPredictBattery` (the copies) give one verdict and one message over 86 tool and response-format shapes. A change to the VM's rule goes red here until it is copied. Do not edit the copy to make it pass; if the public surface gains the function, delete the copy.
- `src/batteries/atoms.test.ts` — what the VM did for the battery atoms and they now do themselves: a collection name past the VM's limit (`COLLECTION_NAME_MAX` equals `V8_HASHED_LENGTH`) ENDS THE RUN from inside a `try`, in the VM's own words; an image URL is admitted by the run's allowlist and paid for; no file of `src/batteries` imports a file of the VM (the VM is `tjs-lang/vm-ast`, by name); and in real `node` against `dist/` the atoms run on an `AgentVM` from either entry name, with no battery on the VM or main entries.
- `src/vm/admit-fetch-url-context.test.ts` — `admitFetchUrl(url, ctx, op)`, the form an atom calls (0.15): the allowlist and the private-network opt-in are the run's, each parse is charged to the run before the parser is called, and it gives the policy form's answer over 20 URLs under 8 policies. Each rule was checked to fail with its line removed.
- `src/batteries/probe-version.test.ts` — hashes the model-probe functions; changing one without bumping `PROBE_VERSION` fails, because a cached audit would otherwise serve the OLD conclusions for 24h.
- `src/lang/dogfood-convert.test.ts`, `src/lang/dogfood-tests.test.ts` — can the toolchain convert its own source and suite? **Run via `bun run test:dogfood`, not `test:fast`** (both gate on `SKIP_BENCHMARKS`). The known-failure list is a ratchet with a promote-check: a listed file that starts converting fails the gate, so a fix cannot rot there unnoticed.
- `src/lang/abandoned-syntax.test.ts`, `src/docs-tombstones.test.ts` — removed syntax stays removed, and the docs don't teach it.
- `src/lang/dts-compiles.test.ts`, `src/doc-snippets.test.ts`, `demo/docs-fresh.test.ts` — generated `.d.ts` actually compiles, documented snippets actually transpile, and `demo/docs.json` matches its sources. **Any CHANGELOG or markdown edit needs `bun run docs`** or the last of these goes red.
- `src/cli/help-accuracy.test.ts` — `--help` describes what the CLI does. `--force` once promised it stopped "an earlier playground" while the code accepted any JS runtime.
- `editors/editors-build.test.ts` — the committed `editors/**/*.js` are byte-identical to a fresh bundle of the adjacent `.ts`.
- `src/repo-hygiene.test.ts` — nothing tracked is also ignored, and `.gitignore` has no inline comments. Git has no inline `#` in `.gitignore`: a trailing comment makes the pattern match NOTHING, which is how `.models.cache.json` got committed.
- `src/benchmarks-runnable.test.ts` — the benchmark fixtures still parse, and every millisecond figure in `guides/performance.md` (the performance guide; `guides/benchmarks.md` until 2026-09-25) sits under a date stamp. A hand-copied table drifted an order of magnitude for seven months.
- `src/lang/emitted-module-scope.test.ts` — emitted output parses as an ES MODULE (where a duplicate top-level declaration is an error — Bun tolerates one, Node refuses, so `==` plus `Is` in one file shipped broken for Node consumers with a green suite), RUNS via `new Function` and is called into (a reference inside a body resolves at call time, not at parse — `IsNot` shipped emitting `ReferenceError: Is is not defined`), and for the two shapes that actually shipped broken, loads in a real `node` subprocess.
- `src/doc-site-structure.test.ts` — the tosijs-ui doc site's structure holds: every visible doc has a UNIQUE basename (tosijs-ui identifies pages by bare filename, and a duplicate silently drops one from the nav — measured), every `parent` resolves (an unresolved one quietly becomes an empty stub section), all four books (`default`, `language`, `ts`, `ajs`) have chapters, and no working note or agent instruction is published. Metadata lives in each file's first-line `<!--{…}-->` block (`/*{…}*/` for source); overview docs are the section pages (`guides/tjs.md`, `guides/ajs.md`, `TJS-FOR-TS.md`, `guides/sections/*`), and their `<!-- toc -->` lists are regenerated by the site build.
- `src/side-effects-allowlist.test.ts` — `package.json` `sideEffects` is DERIVED from the source. Every module with a module-scope call (scanned over a literal-masked view) is listed, with its `dist` bundle when it is an entry, or exempt with a written reason; stale entries and stale exemptions both fail. The allowlist named one module while five had effects — deriving it found `tjs-lang/bun-plugin`, which a review had missed.
- `src/predicate-bundles.test.ts` — `Predicate` is ONE class across the PUBLISHED bundles, asserted in real `node` against `dist/` in both load orders. Source cannot answer this: the global slot that fuses the per-bundle copies is a property of the built artifacts, and Bun resolves the `bun` export condition to source.
- `src/lang/example-kinds.test.ts` — a `Type` example MEANS what its source says, not what its value says: `0.0` is a float, `+0` non-negative, `a | b` a union, `string` a type, `Item` a (lazily read) reference, `T | undefined` optional. Every emission site, both runtime modes, `.default` and `.toJSONSchema()`. The failure it pins was silent and total: every converted interface with a `number` field rejected every non-integer. `src/lang/tjsstrict-safety.test.ts` pins the opt-in that exposes it (`TjsStrict` validates).
- `demo/src/examples.test.ts` → **"TypeScript Playground Examples actually run"** — the TS examples RUN, the four that demonstrate a rejection show one, and no other line is rejected. They were only ever compiled, which is how three of them promised validation and printed `Hello, 42!`. Mutation-checked against both fixes it guards.
- `src/lang/nested-functions.test.ts` — a function inside a function is checked STATICALLY (#5183), and the static verdict is the RUN-TIME checker's: the same parameter and argument on a top-level function, through `tjs()` and the real runtime, over 1,152 pairs. The rule reports exactly what the runtime refuses. One class differs on purpose and has its own rows: a partial literal passed to a `=` object default, which a top-level function merges and a nested one does not. Do not add run-time checks to an unmarked nested function, and do not let the rule report what the runtime accepts: the pinned counts move when either checker does. The same file holds a MARKED nested function (`(? a: 0)`) to exactly a top-level function's behaviour over the same pairs, an unmarked one to identity (every argument reaches the body as passed), and "a required parameter's example is never a default".
- `src/lang/nested-overloads.test.ts` — overloads declared inside a function get their dispatcher in that scope, on the last variant's line. It was appended to the end of the file, where the variants are not in scope (`ReferenceError`), collided with a top-level function of the same name, and corrupted a group nested in another group's variant. A top-level group's output is pinned unchanged.
- `src/lang/which-functions-are-checked.test.ts` — "is this function checked?" as a TABLE: one row per way of writing a function, measured for run-time parameter checks and for dictionary-default merging (the two always agree), and for whether its return example is run as a signature test. `TJS-SYNTAX.md` → "Which functions are checked" carries the two lists, and the test renders them from the table and requires the page to hold each line. The section once said "a function inside another is not checked" while methods and object members inside a function were (0.14.7 review, B3). The owner's principle: never surprise people by NOT checking what they expect to be checked. Change the behaviour and the page together.
- `src/lang/required-example-not-default.test.ts` — a required parameter's example is a type, never a default: a function declaration nested in another kept `(a = 7)` for `(a: 7)`, and a method whose example holds an annotated function kept the whole example (the inner annotation's deletion was taken for the outer one's), so it passed its own check when called with nothing.
- `src/lang/param-markers.test.ts` — `extractParamMarkers` agrees with the pre-optimisation implementation over a corpus, and its growth stays linear.
- `src/vm/implicit-conversions.test.ts` — every implicit conversion (ToPrimitive) in the forms it lists (`String()`, templates, `<`, `*`, bitwise, unary `-`, `+`, loose `==`, `in`, computed keys; not yet `++`, computed property names or converting builtins) of a value the type checker cannot prove primitive, in every shipped file of `src/vm` and `src/batteries` (by readdir), is listed with why it cannot hold guest data; an entry covers a COUNT. A guest DAG (`d = [d, d]`) makes each conversion a synchronous 2^k expansion. An ALLOWED entry is never the fix for guest-reachable data: prove it primitive first (`primitiveOperand`, `typeof`). It enumerated one syntax at first, and `cache`'s `<` was missed (0.14.5 re-review R1).
- `src/vm/dag-slots.test.ts` — the runtime twin: a shared-reference DAG in every AST slot (from the parsed node types and `CORE_ATOM_INPUTS`), every capability RETURN (every core atom, inputs built from its own schema so the step gets past its checks), and every battery input against the REAL battery store. The verdict is by scale (k=20 vs k=23), not a wall-clock constant. Its new rows were confirmed to fail with the fixes reverted; keep it that way when adding a row.
- `src/vm/method-work.test.ts` — every guest-callable method declares its work (`Sig.work` is required: a priced scan, `output:`, `constant:` with a reason, or `'vm'`), read back from the table because `Object.fromEntries` is `any` to the checker.
- `src/vm/capability-signal.test.ts` — every capability call in `src/vm` (by readdir) passes the call's `{ signal }`, parsed. Abandoning a call ends the run, which is only fair to a call that was told.
- `src/vm/host-call-retention.test.ts` — a host call leaves nothing on the run: heap flat across 40k calls on Bun and on Node against `dist/`, and an untimed call gets its own signal, aborted when it ends.
- `src/vm/merge-hazard.test.ts` — no own `__proto__` and no `constructor` holding a `prototype` crosses the membrane or leaves as the run's result; the inbound check reads the walk's copy, not the host value twice.
- `src/vm/egress-expansion.test.ts` — no capability, ours or a host's, is ever handed a copy plus shared-reference expansion (a shared reference once per path) past `membraneMaxBytes`; a value that shares nothing is held to its copy as the heap counts it, not its JSON size: spies measure what they receive across every core and battery atom with a DAG in every slot, the real LLM battery runs against a spy `fetch`, and a reach pass proves every capability method the VM calls (parsed) is invoked. The verdict is size, not time. A time-only verdict passed a 125 MB serialization (0.14.5 re-review 2).
- `src/vm/expanded-bytes.test.ts` — `JsonMeasure`, the ONE measure every door from the VM to the host uses (a capability's input, the run's result, its trace), is exactly what `JSON.stringify` writes (checked against the real serializer over generated graphs), reports a CYCLE exactly where `JSON.stringify` throws, and is ONE memoized linear pass: each distinct object sized once, nothing re-walked. The owner decided (2026-12-07, after six re-reviews whose holes all came from re-walking cycles or a fixed sharing ratio) that values leaving the VM are acyclic and that what sharing adds is billed and bounded by fuel and budgets, never a ratio. Do not reintroduce cycle support at the exits. Never make a door guard's oracle the code it checks.
- `src/lang/builders.test.ts` — compile-time builders: what a chain builds is exactly the library's JSON and nothing but data reaches the AST; a run-time value, a `let`, a shadowed name and a bare builder name are each refused or left alone as documented; the library's complaints arrive at compile time with a line; names that every object has are never methods; and the two ceilings hold. Eight seeded wrong behaviours were each caught.
- `src/pattern/pattern-atoms.test.ts` — the Pattern battery: each atom answers as tosijs-pattern does; every engine step is charged and a call stops at what the fuel left can pay for (COUNTED through the battery's `counted.steps`, because the bill cannot show work done past the budget); running out ends the run inside a `try`; what is not a pattern is a catchable error; the costliest shapes stay under 100 µs a fuel on Bun and, against `dist/`, in real `node`, and so do patterns and text CHOSEN AGAINST the engine (a near miss at every position, shapes whose steps are quadratic, which are charged and stopped at `MAX_STEPS_PER_CALL`), by marginal time over marginal fuel; `findAll` and `split` returning an entry per character are held to it too since a crossing pays for structure; and in `node` the atoms run on an `AgentVM` from either entry name, because both names resolve to ONE bundle file. The battery may import only `tjs-lang/vm-ast` and `tosijs-pattern`.
- `src/vm/export-surface.test.ts` — the VM's public surface is the list in `src/vm/public.ts` and nothing else: TypeScript's checker reads what each VM entry really exports (values and types), no entry may `export *` a VM module whole, and no runtime value reaches the main entry by another route. An exported internal is one a host can call out of order and one we cannot change; do not add a name to make an import work without saying who it is for (a host, or an atom author).
- `src/vm/atom-capabilities.test.ts` — `ATOM_CAPABILITY` (which capability each effectful core atom reads) is true: every atom is run against a capabilities object that records what is read from it. `Eval`/`SafeFunction` grant atoms from this table, so a wrong row is an atom reachable without its capability.
- `src/vm/schema-whole.test.ts` — the VM checks the WHOLE value, and does not import the schema library. 0.14.6 fixed the sampling (tosijs-schema looks at a spread of 97 elements of a long list unless given `strict`, and the VM's calls left it out) by passing the option; since 0.15 the VM has its own check. The test PARSES every file under `src/vm` for any form of import of `tosijs-schema` (the two battery/browser atom files are listed, until they move out) and has a row per door with the one bad element at index 1 of 400.
- `src/vm/schema-check.test.ts` — DIFFERENTIAL: the VM's own `checkSchema`/`stripToSchema` against tosijs-schema told `strict`, over generated schemas and values (seeded; `SCHEMA_SEED`, `SCHEMA_N` replay and widen it): the verdict, the first error and its path, and the stripped value or the strip's error; every format over strings built from the characters that matter to it; unions with keywords beside them. Twelve seeded wrong behaviours were each caught by it. Do not loosen a comparison to make it pass: the library is the oracle, and a real difference is either our bug or a decision to write down (as the two "passes nothing" rows are).
- `src/vm/schema-kit.test.ts` — the VM's schema builders write the JSON the library's write, form by form, and every core and battery atom's declared schema equals the fixture recorded before the switch (`ast-fixtures/atom-schemas.json`). An atom whose schema changes shows up here as a reviewed fixture diff.
- `src/vm/host-doors.test.ts` — every field of `RunResult` is classified as a bounded door to the host, parsed from the type: a field added without a bound fails by name.
- `src/vm/module-state.test.ts` — module-scope state in `src/vm` AND `src/batteries` (the process-wide store lived there) is listed with why it outlives no run. Since 0.15 it also scans the regex engine where it now lives, four NAMED files of `src/lang` (`regex.ts`, `regex-folds.ts`, `regex-string-methods.ts`, `predicate-regex.ts`): a predicate's input reaches them, and it is the same kind of data as a guest's. Not the rest of `src/lang`, which is the compiler.
- `src/vm/door-rules.test.ts` — each rule at each VM-to-host door, in a row where no other rule can mask it (fuel 1e6 or Infinity, heap Infinity for the trace row): the egress budget and its fuel bill, the longest-host-string cap at egress, result and trace, the trace measured as one value, depth, `JsonMeasure`'s ONE running total (scanned characters flat in depth), a long string scanned once, "on failure the result IS the error" swept over `maxHeapBytes` with `trace: true`, and `fill`/`copyWithin` charging every string they place. Every row was checked to fail with its own rule reverted (0.14.5 re-review 7, whose M3 found four door rules the suite could not see); keep that true when adding one.
- `src/vm/derived-strings.test.ts` — a string a guest derives from another holds only its own characters: every string method in the method table is classified (slicing, or why not), the copy (`unshareString`, a JSON round trip: the one technique measured to release the parent on BOTH engines) is lossless, and every slicing method plus a capability return is measured, heap held after gc with the pieces live, on Bun and in `node` against `dist/` (re-review 10, M1: 800 MB held under 32 MB). Its first version built pieces from unflattened concatenations, whose short left part shares nothing, so several rows could not fail; every big string is now flat.
- `src/vm/string-search.test.ts` — a string search costs what it does whatever the two strings hold (0.14.7). The engines' forward search takes haystack × needle for a long needle with its mismatch in the MIDDLE (8.9 s for one `indexOf` on both), which measuring `b a…a` and `a…a b` does not show. `indexOf`, `includes`, `split`, `replace` and `replaceAll` with a string go through one `searcher` (`string-methods.ts`): the engine's for a needle up to `NATIVE_NEEDLE_MAX`, the VM's own Knuth-Morris-Pratt past it, each charged. Rows: a differential against the engine (both paths, overlapping near misses), work COUNTED as linear, each method's marginal time per fuel on Bun and on Node against `dist/` for needles over and under the threshold, and a deadline row counted in steps. A new method that searches a guest string for a guest needle goes through `searcher`; do not call the engine's search on a needle a guest can make long. The same file holds the replacement template to one pass and to JavaScript's meaning for a string pattern (0.14.7 review, B1: each `$<` looked for its `>` to the end of the template, 15 s for 641 fuel; since 0.15 the VM's template has no `$<name>` at all, and the parser that does is the predicates', held in `src/lang/regex-string-methods.test.ts`), `lastIndexOf` to the search rate, and a search with no needle to JavaScript's answer (it searches for the text "undefined").
- `src/vm/string-methods.test.ts` + `src/lang/regex-string-methods.test.ts` — the two halves of what was one differential test (0.15). The VM's: `replace`/`replaceAll`/`split`/`lastIndexOf` on TEXT agree with JavaScript's, template included, and charge what they build before building it. The predicates': the same methods over the linear regex engine agree with native RegExp; the template with named references is ONE pass (counted steps and time at n and 4n; the mutant that looks again fails), and a name longer than a group name is never a Map key (in a real `node`: V8 hashes a long string by its length, and the mutant that keys every name takes 30 times as long).
- `src/vm/string-natives.test.ts` — EVERY call the VM makes into the host with a possible guest string is listed, with why a guest cannot make it slow (0.14.7). Four lists, each written after a hole the one before could not see, parsed with the TypeScript checker over `src/vm`, `src/batteries` and (0.15) `src/pattern` (readdir): (1) every call of `indexOf`/`lastIndexOf`/`includes`/`search`/`match`/`matchAll`/`split`/`replace`/`replaceAll`/`normalize`/`localeCompare` on a receiver that may be a string; (2) every REGEX LITERAL, each also TIMED on long runs of the characters it mentions, at two sizes (the URL check stripped trailing dots with `/\.+$/`: 2.3 s on 30 fuel with nothing configured); (3) every call or `new` of a HOST function or constructor given a possible string (`new URL`, `JSON.parse`, `new Date`, `Number`, a dependency's): each NAME is classified, and each site of one that reads text has its reason (the URL parser itself was quadratic on a hostile hostname: 3 s on 30 fuel); (4, 0.15) every METHOD of a host-typed local value given a possible string, by kind (`Pattern.findAll`, `RegExp.test`, `TextEncoder.encode`): the call that hands a guest's text to tosijs-pattern was on none of the first three. It also holds the URL limit (2,048 characters before any parser, each parse charged the square, every `admitFetchUrl` call metered), the date limit (256), `hash`'s four algorithm names and `JSON.parse`'s plain path. Adding a scan, a pattern or a host call means adding it here; never list one whose operand a guest chooses without a bound. Since 0.15 it also scans the regex engine where it now lives, four NAMED files of `src/lang` (`regex.ts`, `regex-folds.ts`, `regex-string-methods.ts`, `predicate-regex.ts`): a predicate's input reaches them, and it is the same kind of data as a guest's. Not the rest of `src/lang`, which is the compiler.
- `src/vm/string-reorder.test.ts` — `normalize` and `localeCompare` are bounded by LENGTH and charged the worst the host's Unicode library does at that length (0.14.7). The VM stated what ICU costs from a model of it FOUR times (by length; by the square of a run of marks; by refusing runs of more than 30 marks, which text with no long run of marks walked past: a run of U+16D67, or marks joined by a Hangul jamo), and each was wrong. Now neither takes more than `UNICODE_TEXT_MAX` (1,024) characters, `normalize` pays the square of the length, and plain ASCII never reaches the library (every normalization form leaves ASCII alone, by definition: the only thing content decides). THE STANDING SWEEP times every code point the host has (1.1 million) as a run of itself, after accents and as a joiner between marks, on Bun and in a real `node`, then measures whatever is slow at the limit in every arrangement and form: the time must be covered by the charge. **Do not replace a length limit with a price or a class of slow characters, and do not raise a limit without re-running the sweep.**
- `src/lang/regex-pace.test.ts` — a regex costs fuel at the pace its work takes (0.14.7, in the VM then; since 0.15 on the predicate path, the engine's one caller). The engine's unit of work was charged as one step (2 ns) and takes 4 to 10 ns matching, 6 to 40 compiling, so every regex over a long string ran at 2 to 5 times the pace, in every 0.14 release. Ten cases as compiled predicates, on Bun and on Node against `dist/`, each under 200 ns a unit of predicate fuel (measured 26 to 119); the weights pinned; a predicate's bill counted as the engine's work times the weight; and a parse check that no call into the engine passes an unweighted meter (and that none is left in the VM).
- `src/vm/hostile-pace.test.ts` — EVERY call a guest can make keeps pace with its fuel on hostile content (0.14.7): the method table and the core atoms, derived by construction, each called on text chosen against algorithms at two sizes, on Bun and on Node against `dist/`, judged by marginal time over marginal fuel (268 callables, 29,000 rows, about 30 s; four callables and 28 pool items went with regex in 0.15, and the floors say so). Its failing line is TWICE the pace, because a row inside the sweep reads up to 1.7 times what it does alone; the focused tests (`string-search`, `string-reorder`, `string-natives`) hold the pace itself. It is the test that should have existed before three review rounds found one under-priced call each by hand; on its first runs it found the regex price, `hash`, `filter`/`find`, the membrane's throwing Date probe and six more. What it finds and the release does not fix is in `KNOWN_OVERSHOOTS` (three families in 0.14.7, by the owner's ruling of 2026-12-17; EMPTY since 0.15, #5549), a ratchet that says DELETE THE ENTRY when a family stops overshooting and fails on any overshoot not listed. A new method or atom is swept, or listed with why it cannot be (`NOT_BUILT`, `HAND_BUILT`, `NEVER_COMPLETES`).
- `src/vm/pace-verdict.test.ts` + `src/vm/pace-verdict.probe.ts` — a pace is judged where it was measured, and every pace verdict goes through ONE function. A pace row compares a clock with a ceiling fixed on the release machine; on GitHub's shared runner the same rows read 101 to 118 against 100, a different handful each run (three red runs in a row of one commit on 2026-12-25; leaving rows out by name did not converge). So the comparison is made by `withinPace`, which makes it everywhere but on that runner, where the row still runs (errors, refusals, fuel charged) and its title says the pace is not judged (`${PACE_TAG}`, a template literal: Prettier re-indents a whole suite for a title that is a function call). The test PARSES every test file for a pace comparison made any other way. **A new pace row uses `withinPace` and `PACE_TAG`; never compare `usPerFuel` with a ceiling yourself.** An absolute duration that a busy machine can reach takes the quickest of three readings instead (`dag-slots`, `literal-ownership`).
- `src/vm/structure-pace.test.ts` — a value crossing the capability boundary pays for its STRUCTURE (0.15, #5549): what a walk charges is COUNTED for known shapes (`WALK_SLOT_FUEL` an element, hole or key, `WALK_CONTAINER_FUEL` an object, array or Date, on top of the bytes), a walk stops where the fuel can pay for no more, a caught refusal is billed like an acceptance, and twelve shapes are timed at both doors on Bun and in real `node` against `dist/`. Both halves, because the counted rows follow the prices wherever they go. The same file times PRINTING at depth (V8 looks back through every enclosing list for a cycle, so a container pays per level: `PRINT_UNITS_PER_LEVEL`) and the schema builders and `filter` with thousands of members.
- `src/vm/string-compare-work.test.ts` — every string comparison the VM makes for a guest (`===`/`<` and the other operators, an array's `includes`/`indexOf`/`lastIndexOf`, a Set's `remove`) is charged for the characters it can read, measured on Bun and in `node` against `dist/` as the MARGINAL time per fuel between two loop counts over FLAT strings (re-review 9, M2). Its first version passed with the old pricing twice: `base + suffix` strings share `base` by pointer, so nothing was read, and a whole-run figure measured the build. Ten of its twelve rows fail with the old pricing; the Set rows guard the overall rate (the index hashing outweighs the scan).
- `src/vm/native-collections.test.ts` + `src/vm/guest-key-map.test.ts` — no native collection is keyed by a long guest string: every `new Map`/`new Set` in src/vm and src/batteries (parsed, by readdir) is listed with why; a `GuestKeySet` differential against `Set` includes lone surrogates and U+FFFD (re-review 8's blocker) and chunk boundaries; a name past 16,383 characters ends the run at every funnel and through every store method the VM calls; `storeOf(ctx)` stays the host's own store for custom atoms; a Node row measures, after gc, that removed long members are not kept alive (re-review 9: a trie keyed by slices kept them); and the guest Set, its intersection and diff, `$<name>` references and the result door are timed per fuel in ONE real `node` process against `dist/` at 16,384 (the first length V8 hashes by length, pinning the threshold) vs 16,000 characters (Bun does not, so a Bun-only row passed with the guard deleted). Every guard was mutation-checked against its own row. Since 0.15 the collections scan also reads the regex engine where it now lives, four NAMED files of `src/lang` (`regex.ts`, `regex-folds.ts`, `regex-string-methods.ts`, `predicate-regex.ts`): a predicate's input reaches them, and it is the same kind of data as a guest's. Not the rest of `src/lang`, which is the compiler.

### The inline runtime is NOT the real runtime

Emitted JS declares its own `Type`/`Generic`/`Enum`/`Union`/`FunctionPredicate` inside a per-file `__tjs_rt` object and calls them through it (`__tjs_rt.Type(…)`), so the inline stub always wins — even when a full runtime is installed. (They used to be declared at MODULE scope and called bare, which put a dozen ordinary identifiers into the author's namespace; see `src/lang/rt-namespace.ts`. Where the author has not bound the name, a `const Type = __tjs_rt.Type` alias keeps the documented ambient surface — `Is(a, b)`, `LegacyDefault(…)` and friends — available.) Do not "improve" this into `const Type = globalThis.__tjs?.Type ?? …` without first reconciling the two implementations: they are **not** drop-in equivalents (the real `Type` _throws_ where the stub is permissive; the real `FunctionPredicate.check()` returns an error message where the stub returns `false`). Swapping silently changes behavior based on nothing but whether a runtime happens to be loaded. The stubs are the contract for emitted code; fix _them_.

## Key Patterns

### Adding a New Atom

1. Define with `defineAtom(opCode, inputSchema, outputSchema, implementation, { cost, timeoutMs, docs, effects })`
2. A core atom goes in `src/vm/runtime.ts` (classified beside `EFFECTFUL_CORE_OPS`); a battery atom in `src/batteries/atoms.ts`, added to `batteryAtoms` and to the entry's export list
3. Add tests
4. Run `bun run test:fast`

**Atom implementation notes:**

- `cost` can be static number or dynamic: `(input, ctx) => number`
- `timeoutMs` defaults to 1000ms; use `0` for no timeout (e.g., `seq`)
- Atoms are always async; fuel deduction is automatic in the `exec` wrapper
- **`effects` defaults to `'io'` (0.13.6; was `'pure'` — BREAKING, shipped as a patch on purpose).** So a new atom is predicate-ineligible until you say otherwise, and **`'pure'` is the thing you opt into** (since 0.14.5 the tag no longer decides the membrane: every custom atom is membraned whatever its tag, `isCoreAtom`): deterministic, no `ctx.capabilities`, no side effects. This drives predicate-safety (a predicate may only call pure atoms — see `experiments/predicates/`).

  The old default was one setting serving two populations with opposite needs. Core atoms operate on data already inside the VM, so `'pure'` is right for them; atoms defined through the public `defineAtom` exist to bring **host** data in, which is exactly what the membrane is for. It served the first and silently disabled the boundary for the second — `membraneValue` has one call site, inside `if (atom.effects === 'io')`, so an untagged embedder atom didn't get a weaker guarantee, it got none. snowfox-app upgraded specifically for the prototype-strip and still had all four of its custom atoms untagged (#38): when the people who read the release note and acted on it don't get the protection, documentation isn't a control.

  Core atoms are classified in `runtime.ts` beside `EFFECTFUL_CORE_OPS`, which sweeps **both** directions — so a core atom's class never depends on which default is in force. Guarded by `src/vm/atom-effects-default.test.ts` (which asserts the default's _consequence_ at the boundary, not just its value) and `src/vm/atom-effects-scan.test.ts` (which reads what atom bodies actually do — the list can only prove it agrees with itself, which is how `xmlParse` stayed mis-tagged for two releases).

### Debugging Agents

Enable tracing: `vm.run(ast, args, { trace: true })` returns `TraceEvent[]` with execution path, fuel consumption, and state changes.

### Custom Atoms Must

- **Receive values, not references — the VM does this for you** (0.14.0). `defineAtom` atoms get
  their inputs resolved before they are called (`resolveInputs`, default `true`). Before 0.14.0
  they did not: an atom written like the documented example received a variable's NAME
  (`echo({ v: local })` got `"local"`). Core atoms resolve their own inputs and are
  marked `resolveInputs: false` (the battery atoms are host atoms: the VM resolves theirs). An atom whose inputs the VM resolved runs under a context marked
  `inputsResolved`, where `resolveValue` is the identity — so an atom written the old way
  (calling `resolveValue` itself) is harmless, never double-resolving guest data into code
  (rc.2 review B5). Steps an atom runs itself (`seq.exec` on the context it received, or on a
  `createChildScope(ctx)` scope) run under the ORIGINAL context — `exec` swaps it back — so they
  resolve normally; a COPY of the context, or one with `state` replaced, is refused by name. An
  atom that takes **steps as input** must set `resolveInputs: false`, or they arrive evaluated.
  Dynamic `cost`/`timeoutMs` functions see the same resolved input as the body.
- **Declare schemas with keywords the VM checks** (0.15): `defineAtom` refuses an input or output schema carrying a keyword `schema-check.ts` does not enforce (`allOf`, `not`, `if`/`then`, `$ref`, `$defs`, `uniqueItems`, `contains`, `$predicate`, a misspelling like `maxlength`, …). Such a constraint used to be admitted and never checked. Checked: `type`, `properties`, `required`, `additionalProperties`, `items`, `anyOf`, `oneOf`, `enum`, `const`, the numeric and length bounds, `format`; annotations and `x-…` are fine. The lists are `CHECKED_SCHEMA_KEYWORDS` / `ANNOTATION_SCHEMA_KEYWORDS` in `runtime.ts`, and a keyword added to the validator must be added there
- **Forward a URL an agent chose only as `admitFetchUrl(url, ctx, op)` returns it** (0.15). An atom that hands a URL to a fetch, a model server or any backend passes its run context: the allowlist (`context.allowedFetchDomains`) and private-network opt-in are the run's, each parse is charged to the run, and the string that comes back (never the agent's) is the one to send. The battery atoms do this for image URLs. A fetch CAPABILITY, which has no run context, uses the policy form `admitFetchUrl(url, allowedDomains, …)`
- **IO atoms receive checked copies** (0.14.0, the outbound membrane): an `effects: 'io'` atom whose inputs the VM resolves gets a deep copy, validated against its declared `inputSchema` before the body runs (`egressInput` in `runtime.ts`). Declare the schema you actually accept; a mismatched call is refused. The copy is a DOOR and is paid for: its walk is budgeted by the remaining fuel and `membraneMaxBytes`, and it is charged through `allocate()` before it is made (`egressValue`). An IO atom with `resolveInputs: false` must pass what it hands a capability through `egressValue` itself (exported). Core and battery atoms are held to this, per call site, by `src/vm/egress-doors.test.ts`. `defineAtom` REFUSES an IO atom with no input schema (`s.object({})` for none), and `pattern`/`patternProperties`/`format: 'uri'` in any atom's input or output schema (until 0.15 a host regex or URL parser on guest strings; since 0.15 the VM checks schemas itself and runs no regex, so a `pattern` could never be satisfied, and it still hands no guest string to the host's URL parser; 0.14.5 extended it to output schemas and `uri`; `src/vm/io-atom-schema.test.ts`). Both schemas are admitted as frozen JSON copies at definition and validation uses THOSE, never `atom.inputSchema`/`atom.outputSchema`. A refused copy is billed what its walk did (`walked` is required on every membrane refusal), whatever refused it
- Be non-blocking (no synchronous CPU-heavy work)
- Respect `ctx.signal` for cancellation
- Access IO only via `ctx.capabilities`, which is the host's object exactly as passed (0.14.0: never copied or written). Read the store through `storeOf(ctx)` (the host's store itself; the VM's own atoms use `guestStoreOf`, which also checks guest names): `ctx.capabilities.store` is undefined when the host gave none, and the run's default store lives on the context
- **Return JSON data plus Date only** (0.14.0; custom `pure` atoms too: since 0.14.5 every non-core atom's inputs and return cross the membrane as COPIES whatever its tag, `isCoreAtom` in `runtime.ts`; `pure` decides predicate eligibility, not the boundary) — plain objects (prototype `Object.prototype` or `null`), arrays, strings, numbers, booleans, null/undefined, and `Date`. The membrane BUILDS its copy from exactly what it reads (`membraneValue`; no `structuredClone`, which copied internal slots the check never saw: cumulative review 13). `Map`, `Set`, typed arrays, `ArrayBuffer`, `RegExp`, `Error`, class instances and live host objects (a `Response`; normalize to `{ ok, status, body }`) are refused, and a refused return ends the run. An oversized or over-deep return is the world's and is catchable. See the Security Model.
- **No accessor properties** (0.13.0). A getter is host code, and a membrane that ran it
  while inspecting a payload would be executing the very thing it exists to keep out. The
  walk reads own property _descriptors_ and never invokes one, so an accessor is rejected
  rather than silently evaluated. This bites the obvious shape:

  ```js
  // Rejected — `status` is a getter, so this is code wearing a data costume.
  return { ok: res.ok, get status() { return res.status }, body }
  // Fix: read it once, hand over the value.
  return { ok: res.ok, status: res.status, body }
  ```

  Spreading the host object is not the fix either, and fails **silently**: a `Response`
  keeps `ok`/`status`/`headers` on its _prototype_, so `{ ...res }` is `{}` — it crosses
  the membrane cleanly and delivers nothing. Build the object literally, naming each field.

### Value Resolution — and the AST format version

**What a bare string means depends on the AST's `$ajs` version** (`src/vm/ast-version.ts`):

- **v2** (what the transpiler writes, 0.14.0+): a bare string is **always a literal**. A reference is
  always explicit: `{ $expr: 'ident' }` / `{ $expr: 'member' }`. Assignment is `varAssign`
  (writes the owning scope); a `while` body is a per-iteration block scope.
- **v1** (the builder, and every unversioned or `$ajs: 1` AST — they are persisted, so this is a
  promise): a bare string is a reference if a variable by that name is in scope, else a literal;
  `'obj.foo.bar'` traverses state. That ambiguity is why v2 exists (board #1860).

`resolveValue()` also handles `{ $kind: 'arg', path }` (→ `ctx.args`) and `{ $expr }` (→
`evaluateExpr()`) in both versions, and recurses into plain arrays and objects. An object
literal whose keys include `$expr`/`$kind` is emitted as an object NODE, so data shaped like
code stays data. The format is frozen by `src/vm/ast-fixtures/{v1,v2}.json`
(`src/vm/ast-fixtures.test.ts`): changing what the emitter writes is a format change and must
appear there as a reviewed diff.

### Monadic Error Flow

When `ctx.error` is set, subsequent atoms in a `seq` skip execution. Errors are wrapped in `AgentError`, not thrown. This prevents exception-based exploits.

### TJS Syntax Reference

Full syntax documentation is in [`TJS-SYNTAX.md`](TJS-SYNTAX.md). Key concepts:

- **Colon shorthand**: `function foo(x: 'hello')` — colon value is an _example_, not a type. This is the most common LLM mistake.
- **Numeric narrowing**: `3.14` = float, `42` = integer, `+0` = non-negative integer
- **Return types**: `function add(a: 0, b: 0): 0 { ... }` (colon syntax, same as TypeScript)
- **Safety markers**: `!` = unsafe (skip validation), `?` = checked at run time (it matters on a function inside another function, which is otherwise checked only statically; #5183)
- **No mode directives (all nine abolished 2026-08-02)**: the file extension is the gate. A `.tjs` file gets every rule unconditionally; exceptions are per-construct (`unsafe`, `DangerousLegacyEquals`, `LegacyDefault`, `/* @tjs-unsafe */`). Only `TjsCompat`/`TjsStrict` survive, and they set **dialect** (which language is this?), not rules. TS-originated code (`fromTS`) and AJS/VM code get JS semantics by default, or TJS would stop being a superset.
- **Source dialect (`dialect: 'js' | 'tjs'`)**: the public, programmatic way to set the modes-on/off default. `tjs(src, { dialect: 'js' })` preserves plain-JS semantics (modes OFF, `safety: 'none'`); `'tjs'` (or a bare string) is native TJS (modes ON). `dialect` is authoritative; otherwise inferred from the `fromTS` annotation. (It used to also be inferred from `vmTarget`; that flag was removed in 0.13.10 — AJS has its own parser, `parseAgentSource`, and passing `vmTarget` now throws rather than being ignored.) For file-based tooling, use the canonical extension→dialect helpers `dialectForFilename(filename)` / `sourceKindForFilename(filename)` from `tjs-lang/lang` (`.js`/`.mjs`/`.cjs` → `'js'`, `.tjs` → `'tjs'`, `.ts` → use `fromTS`). This upholds the **TJS ⊇ JS** invariant — see `PRINCIPLES.md`. (`.tjs` is a _better_ language, not just JS; choosing it is the opt-in to the modes.)
- **Bang access**: `x!.foo` — returns MonadicError if `x` is null/undefined, otherwise bare `x.foo`. Chains propagate: `x!.foo!.bar`.
- **Type/Generic/FunctionPredicate**: Three declaration forms for runtime type predicates
- **Dictionary defaults**: `(args = {x: 0, y: 0})` = per-member defaults with merge-on-partial (WebIDL-dictionary semantics): `f({x: 5})` → `{x: 5, y: 0}`, recursive, members validated, excess keys passed through (0.13.0 — stripped in 0.12; see the WebIDL-divergence note atop `docs/dictionary-defaults.md`), complete payloads returned by identity. Native-only; `dialect: 'js'`/fromTS keep atomic JS defaults. `:` = required (all members required), `=` = defaulted — mixed shapes use separate params. See `docs/dictionary-defaults.md`.
- **`const!`**: Compile-time immutability, zero runtime cost
- **Equality**: `==`/`!=` in native TJS (via `Eq`/`NotEq`) are **footgun-free `===`** — they unwrap boxed primitives (`new Boolean(false) == false`) and treat `null`/`undefined` as equal, but do **NOT** coerce types (`'5' != 5`, `'' != false`) and are **NOT structural** (distinct objects/arrays are distinct: `{a:1} != {a:1}` — a real distinction, and structural `==` would be a silent O(n) hit). For deep structural comparison use the `Is`/`IsNot` function (or a type's `.Equals` hook). `===`/`!==` = strict identity.
- **Polymorphic functions**: Multiple same-name declarations merge into arity/type dispatcher
- **`extend` blocks**: Local class extensions without prototype pollution
- **WASM blocks**: Inline WebAssembly compiled at transpile time, with SIMD intrinsics and `wasmBuffer()` zero-copy arrays
- **`@tjs` annotations**: `/* @tjs ... */` comments in TS files enrich TJS output. `/* @tjs TjsStrict */` opts converted TypeScript into full TJS — **including input validation** (it used to set every mode but leave converted code's `safety none`, so it validated nothing)

#### Runtime Configuration

```typescript
import { configure } from 'tjs-lang/runtime'

configure({ logTypeErrors: true }) // Log type errors to console
configure({ throwTypeErrors: true }) // Throw instead of return (debugging)
configure({ callStacks: true }) // Track call stacks in errors (~2x overhead)
configure({ trackErrors: false }) // Disable error history (on by default)
```

#### Flight Recorder (error history)

A bounded ring of everything the runtime noticed — on by default, zero cost on the happy path. It is the antidote to the language's own central choice: errors that are **returned, not thrown** are trivially easy to ignore, so the runtime remembers them.

```typescript
// Type errors only — the assertion surface
__tjs.errors() // → recent MonadicErrors (newest last, max 64)
__tjs.clearErrors() // → returns and clears
__tjs.getErrorCount() // → total type errors since last clear (survives wrap)

// The whole flight — errors AND the near-misses that aren't errors yet
__tjs.records() // → TJSRecord[] { source, severity, message, data?, error? }
__tjs.records({ source: 'wasm' }) // → filter by source and/or severity
__tjs.record({ source: 'app', severity: 'notice', message: '…', data: {} })
__tjs.clearRecords()
__tjs.getRecordCount() // → every severity
__tjs.getDroppedCount() // → lost to ring wrap
```

**Two rules govern the design, and both are load-bearing:**

1. **`errors()` stays narrow.** It returns type errors and nothing else. Warnings and notices would silently break the documented idiom (`clearErrors()` → run → expect none) by failing tests on events that are not errors. Guarded by a test.
2. **Record liberally; never change behavior.** The bar for recording is "might be useful after the fact", not "definitely a bug" — a false alarm costs one ring slot, a missing entry costs a debugging session with no evidence. Recording never throws, never logs unbidden, and never alters control flow. If it could, it would not be a recorder.

**What reports today:** type errors (`source: 'type'`), `wasm{}` blocks that fell back or failed to instantiate and typed arrays copied on every call because they weren't allocated with `wasmBuffer()` (`'wasm'`), and every VM failure — fuel exhaustion, atom timeout, capability denial (`'vm'`, via `globalThis` so `tjs-lang/vm` keeps its own bundle). Each records **once per site, not per call**: a recorder that fires inside a hot loop becomes the performance problem it exists to detect.

**Instances mirror to the global.** Emitted modules each call `createRuntime()`, which is isolated by design — so an instance keeps its own `errors()` but mirrors its records into the installed global runtime. Otherwise a page with three TJS modules would have three separate black boxes.

Adding a subsystem that can silently degrade or swallow a failure? Route it into the recorder rather than inventing a side channel.

#### Standalone JS Output

Emitted `.js` files work without any runtime setup. Each file includes an inline
minimal runtime as fallback — only the functions actually used are included: a file with
one basic validated function is about 4.0KB, 1.6KB gzipped (re-measured on every run by
`src/bundle-size.test.ts`, which fails when this sentence drifts). If `globalThis.__tjs`
exists (shared runtime), it's used instead.

## Dependencies

Runtime (shipped): `acorn` (JS parser, ~30KB) and its two satellites — `acorn-walk`
(AST traversal; the linter and the predicate verifier) and `acorn-loose` (error-tolerant
parse; scope extraction has to work on the half-typed source in an editor buffer) — plus
`tosijs-schema` (validation, ~5KB). All have zero transitive dependencies.

Peer (optional): the five `@codemirror/*` packages that `tjs-lang/editors/codemirror`
imports. Declared `optional: true`, so nobody who isn't using the CodeMirror integration
installs them — but declared, because an undeclared import resolves by hoisting luck here
and hard-fails in a consumer's isolated install (guarded by `src/package-exports.test.ts`).

## Forbidden Properties (Security)

The following property names are blocked to prevent prototype pollution:

- `__proto__`, `constructor`, `prototype`

The canonical list lives in `src/forbidden-keys.ts` (one source, imported by the VM and the
linter; the dict-default emitter derives its check string from it). It's enforced at two
points in the VM: **member access** in `evaluateExpr()`/`methodCall`, and **scope writes** —
a guest variable named `__proto__` (via `varSet`/`constSet`/`varsLet`/`varsImport` or an atom
result `.as('__proto__')`) is rejected rather than mutating the scope object's prototype. The
dictionary-default merge also rejects these keys in incoming payloads.

## Batteries System

The batteries (`src/batteries/`) provide zero-config local AI development:

- **Lazy initialization**: First import audits LM Studio models (cached 24 hours)
- **HTTPS detection**: Blocks local LLM calls from HTTPS contexts (security)
- **Capabilities interface**: `fetch`, `store` (KV + vector), `llmBattery` (predict/embed)

Since 0.15 the atoms and the capabilities are exported by `tjs-lang/batteries` and by no other entry (`export-surface.test.ts`). Register battery atoms: `new AgentVM(batteryAtoms)` then pass `{ capabilities: await getBatteries() }` to `run()`, one per tenant (each call has its own store; `createBatteries()` is the synchronous form without a model server). The `batteries` constant was removed in 0.14.5: built at import, it was one store for the whole process.

### Capability Key Naming

The base `Capabilities` interface (`runtime.ts`) uses `llm` with `{ predict, embed? }`, but the battery atoms access capabilities via different keys:

| Capability key | Used by                                                  | Contains                                     |
| -------------- | -------------------------------------------------------- | -------------------------------------------- |
| `llmBattery`   | `llmPredictBattery`, `llmVision`                         | Full `LLMCapability` (`predict` + `embed`)   |
| `vector`       | `storeVectorize`                                         | Just `{ embed }` (extracted from llmBattery) |
| `store`        | `storeSearch`, `storeCreateCollection`, `storeVectorAdd` | KV + vector store ops                        |

Both `llmBattery` and `vector` can be `undefined`/`null` if LM Studio isn't available or HTTPS is detected.

### Battery Atom Return Types

- **`llmPredictBattery`**: Returns OpenAI message format `{ role?, content?, tool_calls? }` — NOT a plain string
- **`storeVectorize`**: Returns `number[]` (embedding vector)
- **`storeSearch`**: Returns `any[]` (matched documents)

## Development Configuration

### Bun Plugin

`bunfig.toml` preloads `src/bun-plugin/tjs-plugin.ts` which enables importing `.tjs` files directly in bun (transpiled on-the-fly). It also aliases `tjs-lang` to `./src/index.ts` for local development, so `import { tjs } from 'tjs-lang'` resolves to the source tree without needing `npm link` or a published package.

### Code Style

- **Prettier**: Single quotes, no semicolons, 2-space indentation, 80 char width, es5 trailing commas
- Prefix unused variables with `_` (enforced by ESLint: `argsIgnorePattern: '^_'`)
- `any` types are allowed (`@typescript-eslint/no-explicit-any: 0`)
- Module type is ESM (`"type": "module"` in package.json)
- Build output goes to `dist/` (declaration files only via `tsconfig.build.json`, bundles via `scripts/build.ts`)
- Run `bun run format` before committing (ESLint fix + Prettier)

### Firebase Deployment

The playground is hosted on Firebase (`tjs-platform.web.app`). Demo build output goes to `.demo/` (gitignored) which is the Firebase hosting root. Cloud Functions live in `functions/` with their own build process (`functions/src/*.tjs` → transpile → bundle). Firebase config: `firebase.json`, `.firebaserc`, `firestore.rules`.

The `docs/` directory contains real documentation (markdown), not build artifacts. See `docs/README.md` for the documentation index.

### Playground Examples

The playground (https://tjs-platform.web.app) shows interactive TJS and AJS examples in a navigable sidebar. Examples live as markdown files with embedded code blocks, NOT as raw `.tjs` files.

**Where they live:**

- TJS playground examples: `guides/examples/tjs/<slug>.md`
- AJS playground examples: `guides/examples/ajs/<slug>.md` (assumed parallel structure)

**File format:**

<!-- prettier-ignore -->
```markdown
<!--{"section":"tjs","type":"example","group":"basics","order":16}-->

# Example Title

Short intro paragraph (plain markdown).

​```tjs
/*#
## Optional H2 — markdown rendered above the code in the playground
Explain the concept here. Use markdown freely.
*/

// Then the actual TJS code
function demo() { ... }

/**
 * JSDoc-style /** ... *​/ blocks are also extracted as docs.
 * Leading ` * ` is stripped from each line; the rest renders as markdown.
 * Use this when porting TS source where JSDoc is already idiomatic.
 */

test 'a description' {
  expect(...).toBe(...)
}
​```
```

Frontmatter fields: `section` (`tjs`/`ajs`), `type: "example"`, `group` (`basics`/`advanced`/etc.), `order` (numeric, controls sidebar position). The H1 becomes the example title in the nav.

**Registration:**

Examples are auto-discovered by `bin/docs.js` (run via `bun run docs`), which walks the markdown tree, parses frontmatter, extracts the `tjs`/`ajs` code block, and writes the result to `demo/docs.json`. The demo loads `docs.json` at runtime — no other registration step.

**After adding/editing an example:** run `bun run docs` and commit the regenerated `demo/docs.json` alongside the `.md` file. (The docs builder also runs as part of `bun run build:demo` and `bun run deploy`.)

**Testing playground examples:**

`tjs run` executes the module and does NOT run its `test { … }` blocks. `tjs test` and `tjs check` do: both run every test block under the `expect` harness and exit 1 when one fails (verified 2026-12-02). This entry used to say the harness was playground-only and that the CLI printed "expect is not defined"; that was stale, and the practices repo copied it. To verify an example:

1. **Check it first, then run it.** `tjs run` **exits 0 on a broken example** — a wrong
   signature example (`function add(a: 2, b: 3): 0`) executes and prints happily, so a
   procedure built on `run` alone reads green on exactly the input it exists to catch.
   `tjs check` exits 1 on the same file. Do both:

   ````bash
   awk '/^```tjs$/{flag=1; next} /^```$/{flag=0} flag' \
     guides/examples/tjs/<slug>.md > /tmp/example.tjs
   bun src/cli/tjs.ts check /tmp/example.tjs   # exits 1 on a bad signature example
   bun src/cli/tjs.ts run /tmp/example.tjs     # then observe the behaviour
   ````

   Verify the printed output matches the expected behavior shown in the example's comments.
   (Whether `run` _should_ enforce signature tests is a live question — it would make this
   step redundant, and it is a behaviour change, so it is tracked in `TODO.md` rather than
   made in passing.)

   ⚠️ **That `awk` is LENIENT where the doc builder is strict, so it can green-light a file
   the playground will show as an empty editor.** With no closing fence it simply runs to
   EOF, while `firstCodeBlock` (which requires a matching close) returns null and the example
   registers with `code: ''` — no error, no warning, a blank editor. An unclosed ` ```tjs `
   therefore passes `tjs check` and ships broken. Always run `bun run docs` and confirm the
   entry has non-empty `code`; `src/example-order.test.ts` now fails on an empty one, which
   is the real check.

2. **Test blocks**: `bun src/cli/tjs.ts test /tmp/example.tjs` runs them (exit 1 on a failure; `check` in step 1 already ran them too). Then look at the page on the doc site (`bun run preview:site`) to confirm the example renders and runs there.

3. **Frontmatter / registration**: after `bun run docs`, grep `demo/docs.json` for the slug to confirm it was picked up with the right `section`/`group`/`order`.

### Additional Directories

- `tjs-src/` — an early (v0.7) runtime written in TJS. It does NOT run (it never declares eight names it uses) and is not published (#4742); it stays as input to the `.tjs` diagnostics corpus in `diagnostic-codes.test.ts`
- `guides/` — Usage patterns, benchmarks, examples (`patterns.md`, `benchmarks.md`, `tjs-examples.md`)
- `examples/` — Standalone TJS example files (`hello.tjs`, `datetime.tjs`, `generic-demo.tjs`)
- `editors/` — Syntax highlighting for Monaco, CodeMirror, Ace, VSCode
- `experiments/` — Design spikes that run as tests (`*.demo.test.ts`), not shipped code. `predicates/` = the predicate-types thesis (CSS torture set, perf, `suggest`); `ambient/` = probing real DOM/host objects to derive verified-predicate contracts (`docs/ambient-contracts.md`)
- `scripts/` — Build (`build.ts`, `build-demo.ts`, `build-editors.ts`) and the `compat-*.ts` ecosystem checks (zod, effect, radash, superstruct, ts-pattern, kysely)
- `functions/` — Firebase Cloud Functions, own build (`.tjs` source → transpile → bundle); deploy separately with `bun run functions:deploy`

### Additional Documentation

- `ASSUMPTIONS.md` — **the assumptions ledger**: every load-bearing belief with a verdict (supported / refuted / nuanced / untested) and a link to its evidence. Check it before relying on a claim, and add a row when you make a new bet. Several entries are refuted-and-fixed; the methodology notes at the bottom are worth reading before designing any probe.
- `docs/type-identity.md` — **the type-identity map**: every mechanism that answers "does value `v` satisfy type `T`" (real `Type`, the inline stub, direct predicates, both `checkType`s), which is authoritative, and the four measured disagreements. The load-bearing fact: the inline stub is not a fallback — emitted code calls it through the file's own `__tjs_rt`, so it always wins and IS the shipped semantics. Measured by `src/lang/type-identity.test.ts`.
- `docs/postmortem-ts-emitter.md` — **read before adding, changing, or citing a test lane.** For seven months `fromTS`'s JS output came from `ts.transpileModule`, so the compat lane and the "True self-hosting" canary measured TypeScript's compiler, not ours. Records why it survived (the dead branch was the only side returning type metadata, so it was a dependency rather than dead code), what it hid (the converter was emitting TJS our own parser could not parse), and the lessons — chiefly: name the program under test, the default is the only configuration that matters, a comment is not a control, and green that cannot go red is not a signal. Enforced by `src/no-ts-emitter.test.ts`.
- `docs/parser-primitives.md` — **small scoped parsers, not a rewrite** (proposed). `preprocess` rewrites TJS syntax to JS with ~17 regex/character-scan transforms, and the remaining defect class reduces to two questions no amount of literal-masking can answer: _where does this expression end_ and _what does this `:` mean here_. Proposes a **syntactic** layer above the existing **lexical** one (`strip-comments.ts`), with two primitives — expression-extent and colon-disambiguation — that between them account for most remaining compat failures, and which are Pratt-parser fragments rather than scaffolding, so they survive an eventual CST. Carries the evidence table (one day's bugs, all the same shape), the proliferation risk that is the real danger (`each pass had hand-rolled its own partial tracking` is how the current state arose), and the quadratic-in-`preprocess` payoff that makes it measurable.
- `docs/runtime-fusion.md` — **what may be shared between TJS modules, and what may not.** Every emitted file carries its own inline runtime, so N modules declared N distinct `MonadicError` classes — a bundler cannot merge separate top-level declarations, so even inside ONE bundle two errors had different prototypes and `instanceof` was silently false across a module boundary. The rule it establishes: **code fuses, data unions.** `MonadicError` is now claimed through a shape-versioned global slot (`__tjs_MonadicError_1`) because it is a plain data class, observationally identical to the canonical one; `Type`, `FunctionPredicate` and `typeError` are NOT identical to their inline stubs and fusing them would be a behaviour change wearing a size optimisation as a costume. The slot is keyed by SHAPE, not release — keying on the version would mint a new slot every release and fuse nothing. Kept honest by a DIFFERENTIAL test (`src/lang/monadic-error-fusion.test.ts`), because fusion means load order decides which copy wins program-wide, so drift between the copies is worse than ordinary duplication.
- `docs/shared-runtime.md` — **proposed spike, after 1.0**: one runtime for many published TJS libraries. Today the import-form prelude is locked to the emitter's exact content hash, so `tjs emit` cannot offer it to libraries. The proposal is a small `tjs-runtime` package versioned by the runtime's SHAPE, taken as a peer dependency (npm installs one copy and refuses incompatible ones), plus a load-time shape handshake as the backstop. Rejects a first-module loader (bundled saves nothing, fetched is async and network-bound, host-installed depends on load order). Deferred because it makes the inline runtime a public semver contract, which before 1.0 would slow the language for a size win bundles already get.
- `docs/review-lenses.md` — **project-specific review lenses** to run alongside the generic pre-release review. Each is derived from a defect that actually shipped here (sibling-site, comment-vs-code, generated-artifact freshness, adversarial, "prove it", every resource dimension, where a class is produced, same value at every egress, refusals and the empty case). Read before running a release review.
- `docs/tjs-vs-typescript.md` — **GENERATED, never hand-edit.** Built from `src/lang/differences.ts` by `bun run docs:differences` (part of `make`). Every row on it is executed against `tsc --strict` and TJS by `src/lang/differences.test.ts`, so a documented difference cannot drift from the language without a test going red. A prose comparison table is the most tempting place in a project for a false claim to live undisturbed, which is why this one is data.
- `PRINCIPLES.md` — **non-negotiable language invariants**: options-off TJS ⊇ JS, and TJS ⊇ AJS. A richer layer may do _more_ with the same source but must never make subset-legal code _illegal_ (e.g. un-runnable signature tests are inconclusive, not errors). Read before changing parser/transpiler acceptance or signature-test behavior; a subset violation is a bug. Also carries the **type-system north star** (JSON-Schema + `$predicate` as the single source of truth for types — a decision lens).
- `docs/vm-budgets.md` — **the VM's budgets as invariants** (0.14.0, after five rc.2 review rounds blocked on them): nothing allocates before it is charged; every byte outliving its step is charged where it becomes reachable; every holder of guest values across nested execution is a root. Names every allocation door, the per-step transient frame, and the METHOD TABLE (a method with no declared allocation class is not guest-callable; checked by probing). Data atoms are v1-only thin wrappers; v2 emits `methodCall`. Read before touching budgets, adding an atom, or exposing a method.
- `docs/pattern.md` — `Pattern` is what an agent searches text with since regex left AJS in 0.15: a grammar built as DATA by a fluent builder and run as a PEG (possessive repetition, ordered choice, no recursion in v1), with primitives that are range loops, never RegExp. It ships as the opt-in battery `tjs-lang/pattern` (atoms over tosijs-pattern, steps billed as fuel), written in agent source through compile-time builders. There is no regex module: a host that wants regex writes its own atom, in a worker it can stop. The page is usage first, design history after.
- `docs/ajs-lean-spec.md` — **proposed (2026-11-01)**: a Lean 4 specification of the AJS VM — Lean as the reference semantics and the proofs, the shipping VM tested against it differentially over the JSON AST (Cedar's approach). Theorems that are cheap (no ambient authority, termination), worth it (charge before allocation), and need definitions first (noninterference: fuel and errors are channels). Pairs with the Rust → wasm VM, because a model cannot follow a VM that calls host JavaScript; Pattern first, because regex is the hardest part to model.
- `docs/vm-package.md` — **proposed (2026-12-09), for 0.15**: the AJS VM as its own package with NO dependencies. Says what is in it (the AST executor, the budgets, the boundary, the core atoms, its own validator for the schema dialect it admits) and what is not (any parser, regex, the batteries, tosijs-schema, which is meant to stand ON the VM), the entry points afterwards, and the order of work. Decided by the owner (2026-12-09): the package is `ajs-vm`, and our effectful atoms STAY in it, on a VM only when its host names them (`coreAtoms`); moving the ten that only call a capability out is left for the Rust VM. Read before moving anything across the VM's edge or adding an export to it.
- `docs/ajs-native-vm.md` — **the 1.0 VM (decided 2026-10-04, after 0.14 ships and Pattern lands)**: the AJS VM as Rust → wasm, because JS-in-JS sandboxing turned out to be door-by-door metering of host builtins (most rc.2 blockers), so the AST executes with no JavaScript invoked. Removes classes of sandbox risk rather than mitigating them (no JS object model in the guest, no parser in the trust path, ReDoS gone as a category); records what merely MOVES (memory safety becomes Rust's problem — `unsafe` forbidden, wasm as the backstop) and the CSP regression. **Read the "Constraints on 1.0" table before changing the AST format**: versioning the root is a few lines now and permanently ambiguous once ASTs are persisted, and the `procedures` capability (a host's store, possibly Redis) already persists them.
- `docs/type-system-north-star.md` — the north-star design note: JSON-Schema + `$predicate` as the canonical type representation; the decision lens ("closer to or further from?"); and the small portable predicate-VM (serialized-AST, cross-language) that unlocks it. Strategic (possibly post-1.0).
- `docs/predicate-source-format.md` — **the `$predicate` source format, the canonical spec** (#26; tosijs-schema defers to it). A source is a single ARROW (the entry, bound to `$predicate` when compiled) or a CLUSTER of function declarations plus constant declarations, the LAST function being the entry; anything else at the top level is refused because it would run at compile time (until 0.14.1 only function declarations were verified). Lists exactly what the verifier allows, the regex rules, fuel, trust, and a fail-closed table per API. Every ```js fence in it is a program that `src/lang/predicate-source-format.test.ts` RUNS, checking each `// →` line — so change the engine and the page together.
- `llms.txt` — agent-facing navigation index (ships in npm bundle); points to docs and source entry points
- `guides/footguns.md` — JS footguns TJS fixes (boxed-primitive truthiness, `==` coercion, `typeof null`, uninitialized `let`, etc.). Demo: `examples/js-footguns-fixed.tjs`.
- `guides/playground-imports.md` — how the playground/dev-server resolves bare imports: TFS service worker, default JSDelivr `/+esm` routing, esm.sh allowlist for peer-dep packages (React), CDN hints (`jsdelivr/`, `esmsh/`, `unpkg/`, `github/`), and full-URL passthrough.
- `CHANGELOG.md` — Per-release notes (Keep a Changelog format). Add an entry under a new version at release time (per `../tosijs-coding-practices/practices/releasing.md`).
- `README.md` — Project intro, install, quick start
- `DOCS-TJS.md` — TJS language guide
- `DOCS-AJS.md` — AJS runtime guide
- `TJS-FOR-JS.md` — TJS guide for JavaScript developers (syntax differences, gotchas)
- `TJS-FOR-TS.md` — TJS guide for TypeScript developers (migration, interop)
- `CONTEXT.md` — Architecture deep dive
- `AGENTS.md` — Agent workflow instructions (session-completion checklist, push-before-done rule)
- `TODO.md` — a POINTER to the Virta board (see Tracking Work); the backlog moved there on 2026-09-26
- `PLAN.md` — Roadmap
- `DOCS-WASM.md` — Canonical WASM reference: inline blocks, `wasm function` declarations, memory model, cross-file composition, `tjs-lang/linalg`, current limitations
- `wasm-library-plan.md` — Cross-file WASM library design (composable `wasm function` declarations, transpile-time module composition, linalg stdlib). **Shipped in v0.8.0** — all phases (0.5, 0.75, 1, 1.5, 2, 3, 4, 5 MVP, 6) complete. See the plan for what's deferred (linalg expansion, i32/f32/v128 return types, etc.).
- `MANIFESTO-BUILDER.md` / `MANIFESTO-ENTERPRISE.md` — Positioning docs (audience-targeted pitches)
- `benchmarks.md` — Top-level benchmark results, **generated** by `bun run bench`. The only place timings belong: `guides/performance.md` (renamed from `guides/benchmarks.md` 2026-09-25: the doc site identifies pages by bare filename, and two `benchmarks.md` collided) used to hand-copy a table and drifted an order of magnitude (17–28× vs a real 1.6–2.0×) for seven months. It is now the performance _guide_ — guidance, no undated numbers, enforced by `src/benchmarks-runnable.test.ts`.
- `UPSTREAM.md` — dependency bugs filed upstream + worked around locally (the paper trail for removing each workaround once upstream lands)

### Keeping This File and `llms.txt` Current

Update both files when you change something an agent needs to discover. The
first two are enforced by `src/docs-index.test.ts` — a new doc or entry point
that isn't indexed fails the test rather than quietly going unfindable.

- **New top-level markdown doc** → add to "Additional Documentation" here AND to the appropriate section of `llms.txt`.
- **New package entry point** (subpath export in `package.json`) → add to "Package Entry Points" here AND to "Package entry points" in `llms.txt`.
- **New CLI command or `bun run` script** → add to "Common Commands".
- **Renamed or moved key source file** → update "Key Source Files" here AND "Source map" in `llms.txt`.
- **New language mode / safety directive** → add to the TJS Syntax Reference section.
- **New playground example** → add to `guides/examples/{tjs,ajs}/<slug>.md`, then `bun run docs` to regenerate `demo/docs.json`. See "Playground Examples" above.

Skip stale-prone precision (exact line counts, file sizes) — they drift silently and nothing checks them. The counts that used to sit here were wrong by ~1,400 lines when they were finally read, so they were removed rather than refreshed: a number nobody verifies is worse than no number, because it reads as measured.

### Tracking Work

Work is tracked on the **Virta board** since 2026-09-26: https://virta.tosijs.net/host/#?virta.scope=tjs-lang. `virta brief` runs at session start (a SessionStart hook from `virta init`); `virta ls "project:tjs-lang status:ready"`, `virta show #n`, `virta work #n`, `virta review #n "…"`, `virta create "…" --project tjs-lang`. `TODO.md` is a pointer; its 583 items were imported at `dd34dc3`, and older comments across the repo that say "tracked in TODO.md" mean the card imported from that line. **A request to another project in the tosijs ecosystem goes on THAT project's board** (`virta new "…" --project tosijs-ui`, likewise tosijs, tosijs-schema, tosijs-pattern, …): the board is the channel, and each project's agents watch it (Tonio, 2026-11-11; until then such requests went to GitHub issues, which nobody on the other side was watching for). Our side of it is a card here plus the `UPSTREAM.md` entry. **GitHub issues are for a different job** — items filed by CONSUMERS of the package, and findings we owe a repo OUTSIDE the ecosystem (Bun, typescript-eslint, …). That distinction is the whole rule: work inside the ecosystem goes on the boards, and an issue is for someone who is not on them. Every open issue carries a dated disposition; per-release review findings are tracked in `docs/reviews/`, and their deferrals become cards. `UPSTREAM.md` stays a file (the practices' file-don't-fix convention) and each entry also gets a card.

Name a virta card to a person as `[#n](https://virta.tosijs.net/?n)`, the link `virta show` prints; commit subjects keep `(board #n)`.

### Handing Work Over: a Test Checklist

Adopted 2026-12-04 (practices rollout #4679). A feature or fix the owner will judge is handed over as a test checklist on the preview, not as a summary in chat. The rule is in `../tosijs-coding-practices/practices/testing.md`, "Hand features and fixes to a person as a test checklist". The steps:

1. Run `bun run preview:site`. Its pages show the badge and serve the endpoints, on this machine only: it listens on 127.0.0.1 and the endpoints admit only a loopback `Host` (`bin/loopback-host.ts`), because a DNS-rebound page is same-origin to the browser.
2. Run `bunx tosijs-checklist post checks.json`, then `bunx tosijs-checklist wait --timeout=3600`.
3. Read `wait`'s own exit code: 0 means every item got 👍, 1 means one got 👎, 2 means it timed out and the items are unverified. Piping it (`| tail`) reports the pipe's 0.

Build the items from the CHANGELOG lines and card promises a person can see, with the page as `url`. Paste `tosijs-checklist status` into the card when you close it.

`post` prints "no dev server is running"; ignore it. It looks only for tosijs-ui's dev server, and the preview serves the list (tosijs-ui #4734).

A compiler or CLI fix with nothing to look at needs no list: say so on the card (#4719 did). The deployed site (`deploy:site`) carries no checklist mark, so its pages never ask.

### Landing the Plane (Session Completion Checklist)

See `AGENTS.md` for the canonical session-completion checklist. Hard rule: work is not complete until `git push` succeeds — never stop before pushing, never `--no-verify` to bypass hooks.

### Common Gotchas

- **`tjs(source)` returns an object, not a string.** It returns `{ code, types, metadata, testResults, ... }` — use `.code` for the transpiled JS string.
- **Prettier never touches markdown** (`requirePragma` for `*.md`, since tosijs-ui 1.16.0 made it the stack-wide rule). All it did to markdown was escape characters and rewrite bullets, and twice it did harm: it collapsed ` ```js ` examples like `'5' == 5` / `[1] == 1` into one nonsense expression, and it rewrote the fragments of a TODO.md entry that a bad edit had exploded one character per line, which hid the corruption for eight weeks. **The one hazard left is yours:** a wrapped prose line that BEGINS with `+`, `-`, `*` or `1.` is a list item per CommonMark, so the marker vanishes from the rendered page. Prettier's bullet rewrites used to be how anyone noticed; `src/repo-hygiene.test.ts` now fails on a prose line starting `+ ` (the case that actually bit CHANGELOG.md and TODO.md). Keep operators off column one — write "plus".
- **`tjs-lang` package alias only works inside the project** (set in `bunfig.toml`). Test scripts written in `/tmp` won't resolve `import { tjs } from 'tjs-lang/lang'` to the local source — they'll resolve to whatever's in `node_modules`. For ad-hoc experiments outside the repo, use absolute paths: `import { tjs } from '/Users/.../tjs-lang/src/lang/index'`.

### Running Emitted TJS Code

Emitted JS works standalone — no setup required. Each file includes an inline
runtime fallback. If you want the shared runtime (e.g. for `isMonadicError` to
work across files), install it first:

```typescript
import { installRuntime, createRuntime } from '../lang/runtime'
installRuntime() // or: globalThis.__tjs = createRuntime()

const fn = new Function(result.code + '\nreturn fnName')()
fn('valid') // works
fn(42) // returns MonadicError (not thrown)
```
