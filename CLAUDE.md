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

**tjs-lang** (npm: `tjs-lang`) is a typed JavaScript platform — a language, runtime, and toolchain that transpiles TypeScript and TJS to JavaScript with runtime type validation, inline WASM, monadic errors, and safe eval. It also includes AJS, an agent language that runs on [tosijs-vm](https://vm.tosijs.net), a gas-metered VM for untrusted code in any JavaScript environment.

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
                            #   refuses the commit. Not test:fast (about five minutes): push CI
                            #   and the attested lanes run that. Never bypass it with
                            #   --no-verify: fix what fails.
bun run test:fast           # Core tests (skips LLM & benchmarks)
                            #   The lanes pass --timeout=30000: Bun's own five seconds a test
                            #   is a check on the machine, and GitHub's slow runner failed it
                            #   with a different test each time. (bunfig.toml cannot set it, and
                            #   a preload's setDefaultTimeout holds for the first file only.)
bun run make                # Full build (clean, format, docs, grammars, editors, tsc, esbuild)
                            #   Prints each bundle's change against `dist-sizes.json`, the last
                            #   release's sizes, and records it again when package.json's version
                            #   has moved on: commit it with the release (bundle-size.test.ts).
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
                            #   runs EVERY test lane locally — `test:apps`, `test:full` (plain `bun test`:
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
                            #   no conflicting tag, every published version tagged, every earlier release in
                            #   this history (scripts/contains-releases.ts, #5544), tosijs-ui's
                            #   peer range admits this version, tarball == committed tree +
                            #   dist/, every `exports` path resolves. A lane because the
                            #   workflow stages a packed tarball, which runs NO lifecycle
                            #   scripts — prepublishOnly would silently not fire in CI.
bun run test:apps           # The apps written in TJS, on the build being released (#4603): packs this
                            #   checkout (run `make` first), copies tosijs-native from beside it (or the
                            #   apps you name), and runs its own check, test and typecheck, with the
                            #   version it pins and then with ours. About a minute an app. The first of the
                            #   attested lanes: it needs the apps checked out, so GitHub can't run it.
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
bun scripts/grok.ts <study>  # Grokkability of anything (#6034): asks fresh readers a study's
                            #   questions (experiments/grok/*.ts: what is shown, how an answer
                            #   can come out, and an answer known to come out each way) and
                            #   counts what they say. Readers: `claude:haiku` (no tools, no
                            #   project notes) or a local model. `--dry` asks nobody. At most 100
                            #   calls unless told. Never in CI; its own test needs no model.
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
bun run build:regex-folds   # Regenerate src/vm/regex-folds.ts (the VM regex engine's case-fold
                            #   classes) from the HOST engine. Not part of `make`: it depends on
                            #   the host's Unicode data, not on our sources; regex-folds.test.ts
                            #   fails when the two disagree.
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

bun scripts/to-ts.ts <repo>   # The way out of TJS (#5968): converts a repo's .tjs files to TypeScript
                            #   in place, and writes TO-TS.md with what a person must read. For the
                            #   ecosystem's three .tjs apps; not published. Each file is held to
                            #   what our own compiler reads (scripts/to-ts/same-program.ts), and
                            #   to-ts.test.ts runs that over every tjs example in the docs, so a
                            #   change to the language's syntax can fail there.

# Partial builds (all subsumed by `make`; useful when iterating on one target)
bun run build:bundles       # esbuild only — scripts/build.ts → dist/*.js
bun run build:grammars      # editors/build-grammars.ts → the VSCode/TextMate grammars
bun run build:demo          # Playground/demo → .demo/ (Firebase hosting root)
bun run build:cli           # Standalone binaries: tjs + tjsx → dist/
                            #   NOT part of `make` — the binaries aren't published.

bun run test:compat-scan    # RATCHET over the whole compat corpus: does every file convert
                            #   AND parse. Also `scripts/compat-fixtures/`, for what no
                            #   project in the corpus has. Names the exact failing files with causes, and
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
                            #   to the examples' domains, no LLM (those say so). `site/languages.ts`
                            #   registers `tjs`, `ts` (converted to TJS) and the editor modes, which
                            #   tosijs-ui 1.23 no longer brings; it loads this build's own compilers
                            #   from `/tjs-lang/`.
bun scripts/check-site-examples.ts  # With preview:site running: HEADLESS Chrome loads every page
                            #   and reports each live example's output, failures and page
                            #   errors (--only a,b; --base https://tjs.tosijs.net for the live
                            #   site). Headless because a backgrounded window is throttled and
                            #   its examples never finish. Opens the code panel for examples
                            #   whose output is their Console or inline tests. Four browsers share
                            #   the pages (`--jobs 6`: 190 s for 741 examples).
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
2. **The VM**: the package [tosijs-vm](https://vm.tosijs.net), a dependency since 0.14.17. Ours was deleted. `src/vm/` holds 0.14's surface over it. **No VM work happens here** (owner, 2026-12-31): a defect in the VM is a card on tosijs-vm's board, and what AJS *means* is our compiler's

### Key Source Files

- `src/index.ts` - Main entry, re-exports everything
- `src/vm/runtime.ts` - What is handed on from `tosijs-vm/ast`, and nothing else. `src/vm/vm.test.ts` holds the surface
- `src/vm/vm.ts` - 0.14's `AgentVM` over tosijs-vm's: every core atom by default, source as well as an AST, `maxHeapBytes` 64 MB, failures noted in the flight recorder (`record.ts`). Deprecated towards tosijs-vm
- `src/vm/atoms/batteries.ts` - Battery atoms (vector search, LLM, store operations)
- `src/builder.ts` - TypedBuilder fluent API (~754 lines / ~19KB)
- `src/lang/parser.ts` - **TJS's** parser: colon shorthand, unsafe markers, return type extraction, and ~30 source transforms. AJS does not come here
- `src/lang/parser-agent.ts` - **AJS's** parser (`parseAgentSource` / `preprocessAgentSource`). Four steps — hashbang, line comments, colon shorthand, param markers — because that is what AJS is: a JavaScript subset plus typed signatures. It exists as a separate function rather than a `vmTarget` flag on `parse()` because a flag failed OPEN: ~28 of the ~30 transforms never checked it, seven TJS constructs leaked onto the AJS path, and one of them (`test` blocks) called `new Function(body)()` on submitted source upstream of fuel, timeout, capabilities and the membrane. **Adding a TJS transform to `parser.ts` cannot reach AJS, so there is nothing to remember.** The bar for adding a step _here_ is "does AJS have this construct" — never "is it harmless", which is what all seven leaks were until one wasn't. Pinned in both directions by `eval-no-transpile-execution.test.ts` (an acorn-parsed pin on this file's imports — every form, including namespace and default; plus a behavioural ratchet whose known-leak list is empty). **One honest caveat:** `parser-params.ts` is SHARED with TJS's parser, so "absent by construction" is true of the transform LIST, not of every behaviour reachable through it — TJS safety markers (`!`/`?` on params, `:!`/`:?` on returns) were accepted and silently discarded on the AJS path until 0.14.0 (0.13.10 review, m-1; now refused via `refuseSafetyMarkers`, #2262). **It happened again in rc.10**: `name: Type = default` (#3596) reached AJS through the same shared code and dropped the type, so a declared input contract checked nothing. The rule since: **every new `parser-params.ts` branch states its AJS behaviour** (refused via an option `parseAgentSource` passes, as `refuseTypedDefaults`, `refuseShapeAnnotations` (a typed destructured parameter, 0.14.7) and `refuseRestAnnotations` (a typed rest parameter, 0.14.7) do, or carried into the AST) **and adds a row to the AJS construct ratchet** in `eval-no-transpile-execution.test.ts`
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
- `src/lang/linter.ts` - Static analysis over the USER's source (0.14.1): scope-correct unused vars, undeclared names (`no-undef`, #4735; `/* global NAME */` declares a name the build or page supplies), unreachable code, safe-assign (annotated `let`s are checked statically, never at run time), dict-default-excess-key, and `// tjs-ignore <rule>: <reason>` suppression (`LINT_RULES`). `no-explicit-new` is retired: its advice broke code
- `src/lang/known-globals.ts` - GENERATED (`bun run build:globals`): the global names `no-undef` accepts. TJS's own names, `TJS_AMBIENT_NAMES` (`Is`, `isMonadicError`, `wasmBuffer`, `__tjs`, …), live in the leaf `src/lang/ambient-names.ts`, read by the linter (accepted) AND the emitter (provided wherever the file references one, called or not). `no-undef.test.ts` holds the list to the emitter's preamble both directions and runs a value use of every name (0.14.3 review, M1: helpers were provided only for a CALL, so `xs.map(TypeOf)` passed `tjs check` and threw)
- `src/lang/source-align.ts` - Aligns the user's source with the preprocessed source token by token, so a lint diagnostic found in generated code is dropped and the rest report the line the user wrote
- `src/lang/diagnostics.ts` - `DIAGNOSTIC_CODES`: the ONE table of diagnostic codes (compiler warnings, test outcomes, errors, lint rules), and the structured `Diagnostic` (code, severity, the user's 1-based line/column, message, remedy) every warning site builds. `tjs()` returns them as `result.diagnostics`; `result.warnings` is the same list as strings. A new warning gets a code here, and `src/cli/diagnostic-codes.test.ts` fails on a code nothing reaches (unless `reserved`) and on a DOCS-TJS.md table that disagrees (#4585)
- `src/lang/tjs-ignore.ts` - `// tjs-ignore <code>: <reason>`: any warning code, never an error; bad and stale suppressions are counted warnings. `lint()` judges only its rules; `tjs check` judges every code
- `src/sha256.ts` - Synchronous, dependency-free SHA-256 (`sha256Hex`) for `predicateKey` (#4622): `crypto.subtle.digest` is async and the key API is not. `sha256.test.ts` is a differential against `node:crypto`
- `src/redos.ts` - Dependency-free ReDoS star-height detector (`reDoSRisk`). Since 0.14.0 it guards only OUR OWN regexes (`self-redos.test.ts`) — guest and predicate regexes run on the linear engine, because shape recognition is never complete (`/a*a*c/` passed it)
- `src/vm/regex.ts` - The regular-expression engine of `compilePredicate` (a Pike VM): linear in input × pattern, every unit of its work through the caller's `charge`, every pattern-sized quantity capped. AJS has no regular expressions since 0.14.17; `src/lang/emitters/ast.ts` refuses one and says what to write
- `src/vm/regex-folds.ts` - GENERATED (`bun run build:regex-folds`) case-insensitive equivalence classes for `i`/`iu`, DERIVED from the host engine (hand-written Canonicalize rules missed ǅ, ᲀ, ΐ, ı). `regex-folds.test.ts` recomputes it, so a host Unicode change fails a test
- `src/vm/string-methods.ts` - The bounded string methods of a verified predicate, over that engine: every string SEARCH (`searcher`: the engine's for a needle of at most 64 characters, Knuth-Morris-Pratt past that), and `normalize` and `localeCompare`, bounded by LENGTH (`UNICODE_TEXT_MAX`, 1,024 characters)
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
- `src/cli/print.ts` - How every command prints: `print`/`printError`, synchronous (`writeAll`). Bun drops what is queued when a process ends, and `console.log` queues once anything has read `process.stdout`, so no command uses `console` or the streams (`print.test.ts` parses for it, and runs each command through a shell pipe; `Bun.spawn`'s own pipes do not show the loss)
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

// VM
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
import { AgentVM } from 'tjs-lang/vm' // VM + atoms; accepts SOURCE or AST (the transpiler and acorn are most of it — README size table). Passing SOURCE is DEPRECATED (0.14.0): transpile separately and use vm-ast
// The same AgentVM with NO PARSER in the bundle (no acorn). Takes an AST only;
// transpile on the caller's side. THE RECOMMENDED VM (0.14.0): a sandbox that cannot parse has
// no parser defect to reach, and a host that transpiles in a separate step can lose only that
// step to a bad payload. The 0.14.0 reviews spent nine rounds on parse-time DoS shapes.
import { AgentVM as AstVM } from 'tjs-lang/vm-ast'
import { batteryAtoms } from 'tjs-lang' // LM Studio battery ATOMS (also 'tjs-lang/vm'); the capabilities are 'tjs-lang/batteries'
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

The VM is tosijs-vm's, and so are its guarantees and the tests that hold them: https://vm.tosijs.net. What a host
decides, with 0.14's defaults, is in `docs/vm-budgets.md` and `guides/ajs-host.md`. What is ours:

- **The VM is correct and safe; AJS is friendly** (Tonio, 2026-10-03). The VM runs an AST as written and owes nobody a helpful message. Preventing bad code (bad parameters, positional atom calls, undeclared inputs, a regular expression) and explaining the fix is the transpiler's job: `src/lang/emitters/ast.ts`
- **AJS's meaning is written into the program.** tosijs-vm gives an error for a field of `null`, as JavaScript does; AJS gives `undefined`. So our compiler marks every plain member read `optional`. A program stored by an earlier version that reads a field of `null`, or holds a regular expression, must be compiled again
- **The VM admits ASTs; front ends run outside it** (0.14.0, Tonio). Parsing is the one step whose worst case the caller controls and no budget covers, so it runs on the caller's machine, in a worker, or behind a cap (`transpile(source, { maxSourceBytes })`). `vm.run(source)` is deprecated
- **Capability-based**: no IO by default; a host injects `fetch`, `store`, `llm`, `procedures`. Every value crossing is a checked copy: JSON data plus `Date`
- **Budgets**: fuel is time, `maxHeapBytes` (64 MB here, 24 in tosijs-vm) is space, `quotas` counts calls, `timeoutMs` is the clock. `maxHeapBytes` is an estimate, so a hard limit is a process's or a worker's
- **Budgets are read through the admission funnel** (`src/vm/admission.ts`, `src/budget-funnel.test.ts`) wherever our own code reads one outside a run
- **Monadic errors**: Errors wrapped in `AgentError` (VM) / `MonadicError` (TJS), not thrown (prevents exception exploits). Use `isMonadicError()` to check — `isError()` is deprecated
- **The batteries are ours** (`src/vm/atoms/batteries.ts`, `src/batteries/`): what a program hands a model goes through `admitTools` and `admitResponseFormat`, and an image's address through the fetch policy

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

- **Null member access is safe by default**: `null.foo.bar` gives `undefined`, where JavaScript throws. Our COMPILER writes it into the program (`optional: true` on each plain member read); the VM itself refuses. The receiver of a method call is the exception: `o.b.trim()` with no `o` is an error.
- **Computed member access works**: `items[i]`, `obj[key]` and literal indices all compile to member nodes. (This entry used to say `items[i]` fails at transpile time; that was stale — board #2074. It is pinned in `src/vm/ast-v2.test.ts` and the golden fixtures, because the first v2 emitter briefly broke exactly this and no other test noticed.)
- **Methods take exactly-typed arguments** (0.14.0): a count is a number, not `'1e8'`.
- **There are no regular expressions** (0.14.17): a literal, `.match`, `.search`, `.test` and `regexMatch` are refused at transpile time, saying what to write: string methods, or the atoms of `tosijs-vm/pattern`.
- **`Schema` is data, and a method is not a value** (0.14.0): guest `Schema.*` returns plain JSON schemas (no builder objects, no chaining — write keywords), validated only through `Schema.isValid`/`filter` against the admitted copy; reading a method as a value (`const f = s.trim`) is refused. A guest schema is a closed dialect (`admitGuestSchema`; DOCS-AJS lists the keywords).
- **Operators, computed keys and most methods take primitives** (0.14.0): `arr < 5`, `'x' + arr`, `${arr}`, `obj[arr]`, `'s'.includes(arr)`, `Math.max(arr)` are REFUSED, not coerced — JavaScript's ToString of an array is an unbudgeted allocation, and refusing keeps the VM's allocation doors enumerable (`docs/vm-budgets.md`). Write `arr.join(',')` / `JSON.stringify(obj)`. Equality compares objects by identity. Methods that use an argument as a value are listed per receiver kind in `STRUCTURAL_ARGS`. Regex literals compile to a `regex` node the VM builds after its ReDoS screen.
- **An expression used as a statement runs** (0.14.13, #3837): `ok || Error('no')`, `ok && storeSet(…)` and `c ? f() : g()` compile to the `if` they mean, and anything else with an effect to `evaluate`. Until then they were dropped with a warning, so an agent ran on past its own check. Only a statement that can do nothing is dropped, with the warning; `delete` and `void` are refused with the rewrite. `src/lang/ajs-bare-expressions.test.ts` holds each to JavaScript's own answer.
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

Coverage target: 80%+ overall. (The VM's own is tosijs-vm's.)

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
   judged here" in their titles (`src/vm/pace-verdict.probe.ts`). The runner is about two and a half times slower and its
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
- `src/lang/redos-lint.test.ts` — a certified predicate written by a TRUSTED author cannot hang on hostile INPUT, whatever its regex. (It is not a sandbox for hostile SOURCE: native JavaScript has routes to the host regex engine no syntactic verifier closes, which is why the `$predicate` paths run only `trustPredicate`-registered source.) Kept by construction since 0.14.0: `compilePredicate` runs regex literals on the linear engine, charged to the predicate's fuel (every backtracking shape, including the polynomial `/a*a*c/` the old star-height screen missed, must answer or exhaust fuel promptly); the verifier refuses what that engine refuses; and `emitVerifiedPredicate` — self-contained output that cannot carry the engine — certifies NO regex literal.
- `src/lang/predicate-judged.test.ts` — NO ANSWER IS NOT "NO" (0.14.8). `oneOf` counts answers, so a predicate that was stopped (fuel, a refusal, an engine's limit, any throw, an untrusted or unverifiable source, a truthy answer that is not `true`) and answered `false` made a refused value VALID. The evaluator sets `scope.refused` on tosijs-schema's `PredicateScope` (1.15.0), which makes it the answer to the whole validation. Every route is a row, at `validate`, `filter` and `agentContract`, in the AJS VM, and in a real `node` with the evaluator of one bundle and the validator of another. A `catch` or a `finally` can answer over a stop, so the evaluator compiles a predicate WATCHED (`injectWatch`): each place that could swallow an error counts it first and passes on the same one. **It records and never interferes**: the draft that threw limits past the author's `catch` and refused `finally` changed every caller, and with an older tosijs-schema, where `false` is an answer, made refused values VALID. A generated corpus holds the compiled, emitted, scopeless and judged forms to a reference on both engines, and the scopeless answers to 0.14.7's with the real tosijs-schema 1.12.0 and 1.14.0 (dev aliases `tosijs-schema-1.12`, `-1.14`). The tosijs-schema RANGE stays `^1.12.0` on purpose: a raised floor can leave an app with two copies, each with its own evaluator, and `installPredicateSupport` warns when the copy it uses passes no scope. A new way for a predicate to end without an answer is a row in `ROUTES`
- `src/lang/predicate-strings.test.ts` + `src/lang/predicate-builtins.test.ts` — a certified predicate cannot be held, or made to build without limit, by one value (0.14.7 reviews, M2 and R2-M2). The bounded methods are held to JavaScript's own answers over generated corpora, in both compile paths and in a real `node` against `dist/`, with refusals decided by an oracle that knows only the documented limits; the shapes the reviews measured (`normalize` on 80,000 marks and on 100,000 U+16D67, a 10,001-character needle, `repeat` to 268M, `replaceAll('', '$&'.repeat(n))`) return, refuse or run out of fuel at once; and what a refusal MEANS is pinned per caller (never "valid"). `predicate-builtins.test.ts` is the CLOSED TABLE: every pure method, global and namespace function a predicate may call is classified by what bounds its time and what it builds, each class is checked (timed at n and 4n, peak memory on Bun and Node, every code point for the Unicode pair, a differential against the VM's limits), and an unclassified or stale name fails. **Do not add a pure method, global or namespace to the verifier without classifying it there.**
- `src/vm/regex-folds.test.ts` — the generated case-fold table equals a fresh derivation from the host engine. Red means the host's Unicode data moved: run `bun run build:regex-folds`, never edit the table.
- `src/lang/browser-bundle.test.ts` — the browser bundle stays self-contained (no external imports), which is what lets it load from any CDN.
- `src/docs-index.test.ts` — `llms.txt` indexes every top-level/`docs/` markdown file and every `package.json` entry point, and all its links resolve. Enforces the "update both" rule below. To exempt something, add it to the allowlist in that file **with a reason** — an unexplained exemption is a silent hole.
- `src/cli/cli-tsfree.test.ts` — the shipped `tjs` BINARY runs without the TypeScript compiler, including `--help`/`--version`. The library guard below covers the library entry; the CLI had the same defect and no equivalent guard.
- `src/cli/walk.test.ts` — the shared directory walk does not follow symlinks out of the tree, does not abort on a dangling one, and terminates on a cycle.
- `src/cli/check.test.ts` — `tjs check`'s three shipped behaviours (`.ts` excluded, `#!` accepted, narration gating). All three shipped with no test; review 6 confirmed by mutation that reverting them left the suite green.
- `src/no-ts-emitter.test.ts` — **TypeScript may READ TypeScript; it may never WRITE our JavaScript.** `fromTS` does TS → TJS, `tjs` does TJS → JS, and callers compose them; `emitTJS: false` throws. This is a guardrail because for seven months `fromTS` emitted JS via `ts.transpileModule`, and the two lanes we cited as evidence — the compat suite and the "True self-hosting" canary — both called it, so they measured `tsc`. The remaining sites, where `tsc` still strips types from function BODIES, are a ratchet that may only go DOWN. Full story and lessons: `docs/postmortem-ts-emitter.md`.
- `src/index-tsfree.test.ts` — the TypeScript compiler is reachable **only** via the explicit `tjs-lang/lang/from-ts` subpath, never through the main entry. `typescript` is a devDependency, so a static re-export of `fromTS` anywhere in the main graph makes `import 'tjs-lang'` hard-fail for Node consumers who don't have it installed (it shipped that way once — a closed-source app found it in production).
- `src/package-exports.test.ts` — every package the shipped files import is declared in `package.json`. A hoisted `node_modules` resolves undeclared imports fine locally and breaks in a consumer's isolated install; this reads what the published files actually import and demands it be declared (`editors/codemirror` shipped importing five `@codemirror/*` packages with no `peerDependencies` block at all — #16).
- `editors/editors-build.test.ts` — the committed `editors/**/*.js` are byte-identical to a fresh bundle of the adjacent `.ts`. They're build artifacts that are committed (so `npm publish` ships them without a build), which means editing the `.ts` without running `bun run build:editors` would otherwise silently ship months-old code.
- `src/lang/features.test.ts` → **"signature test canaries — exact value matching"** — a return example is a **worked example**, compared by _deep equality_, not a type pattern. `function add(a: 2, b: 3): 0` **must fail** — `add(2,3)` is 5, not 0. It is tempting to "fix" this into a type match (`''` = any string), because the colon value is an example everywhere else; don't. `:!` is the opt-out for a type-only return example (it's what `fromTS` emits for TS's `: string`), and `:?` runs the test _and_ runtime validation.
- `src/examples.test.ts` — every file in `examples/` still type-checks (`tjs check`, signature tests on) **and** runs (`tjs run`). They're the first thing anyone tries, and five of seven were broken at once before this existed.
- `src/lang/source-lines.test.ts` — the twin of the next entry for POSITIONS (#4564): after every source-rewriting construct, one-line and multi-line, a probe's line must be exact in runtime type-error paths, lint warnings, compile errors and failing tests. A pass that drops or adds a newline moves every line below it. Add a row when you add a rewriting pass.
- `src/lang/emit-parse-guard.test.ts` — `tjs()` parses its own output as an ES module and throws a `tjs internal error` if it does not (#4238): a compiler defect fails the transpile instead of shipping a module that fails wherever it loads. Its first run found an empty-body `try`/`finally` inversion.
- `src/lang/bool-elision.test.ts` — DIFFERENTIAL: the truthiness rewrite with and without `toBool` elision, the inline and shared runtimes, and a reference interpreter agree over generated expressions × contexts × values (boxed primitives, tosijs proxies, `asCompared`). Elision of a validated PARAMETER is wrong (a tosijs boxed value passes a primitive check and is still an object); do not add it without changing that.
- `src/lang/literal-blindness.test.ts` — the repo's **dominant defect class**, pinned. A pass that mis-reads code _mentioning_ the syntax it scans for. Rows assert the literal comes out **byte-identical**, because `not.toThrow()` cannot see silent rewriting — every template case passed it while being corrupted. Add a row when you add a source-rewriting pass.
- `src/lang/parser-callers.test.ts` — nothing of ours runs a file's `test` blocks by parsing it (#4752). `parse()` and `preprocess()` run them unless given `dangerouslySkipTests: true`, and three callers of ours forgot it. Every use of the two in `src`, `bin`, `scripts`, `demo/src` and `editors` is parsed: a call that passes the flag, or an entry with its reason; a use that is no call is refused.
- `src/doc-comment-readers.test.ts` — NO reader of a file reads a doc comment's text as code (0.14.7 review, M4). Every function exported by the language entry points and the reader modules is classified by name (an unclassified or stale name fails), and each that takes raw source runs on six hostile variants of a `/# … #/` comment (odd and even apostrophes, a backtick, a block-comment opener, a line-comment opener, quoted syntax): its output must equal what it gives for harmless text of the same length. An apparatus row proves the raw lexer really reads each variant differently. `collectScopeSymbols` (`tjs-lang/editors`, whose build cannot import the scanner) is held in `KNOWN_BLIND`, which fails when it is fixed. A new reader of source text calls `blankDocComments` first and gets a row here.
- `src/self-redos.test.ts` — our own regexes meet the bar we set for user predicates. A CEILING that may only go DOWN, with a promote-check. The two directive patterns it flagged turned out to be 90 seconds of a 116-second transpile.
- `src/budget-funnel.test.ts` — a budget our own code reads outside a run goes through the admission funnel (`src/vm/admission.ts`). It PARSES `src/**/*.ts` and fails on a budget-named read that doesn't reach it by dominance, or a forward into a budget-named key. What `vm.run` is given is tosijs-vm's to check. `ALLOWED` carries a reason per entry and fails when stale.
- `src/vm/vm.test.ts` — what 0.14 promises over tosijs-vm: the same classes and atoms, all core atoms by default, source as well as an AST, 64 MB, a field of `null` is `undefined`, a regular expression refused with what to write, failures in the flight recorder, the battery atoms.
- `src/vm/ast-fixtures.test.ts` — the stored format. `v2.json` is what the transpiler writes: a change there is a format change, and is read as a diff.
- `src/vm/call-shape.test.ts` — the whole atom-call table: named, empty, positional (refused), spread (refused), undeclared and missing inputs (refused, core and host atoms), and that the VM runs a hand-built AST as written. Rounds 14–17 of the rc.2 reviews each fixed one cell of this in the VM and broke another; the rule now lives in the transpiler, on syntax and declared contracts.
- `src/docs-ajs-calls.test.ts` — the AsyncJS docs never teach a POSITIONAL call to an atom with named inputs (`storeSet('k', v)`), which the VM refuses. It scans the docs as text, so `fragment` blocks cannot escape it, and computes the atom list from `coreAtoms`. `guides/patterns.md` taught the refused shape in fragments nothing compiled.
- `src/lang/equality-invariants.test.ts`, `src/lang/type-identity.test.ts` — the equality rules, and the map of every mechanism answering "does `v` satisfy `T`". Do NOT widen a KNOWN_DISAGREEMENTS list to make red go away; that reserves slack a future regression can occupy silently.
- `src/unwrap-boxed.test.ts`, `src/lang/inline-stack.test.ts` — DIFFERENTIAL tests: the shared runtime and the emitted inline copy run the same corpus and must agree. This is the only thing that keeps two copies honest, and it is how the emitted call-stack leak and two ordering divergences were found. See "The inline runtime is NOT the real runtime" below.
- `src/lang/schema-differential.test.ts` — DIFFERENTIAL: every JSON Schema renderer (`functionMetaToJSONSchema`, the AJS contract the VM validates, `getToolDefinitions`, `Union`/`Enum.toJSONSchema`, the inline `__setjs`) accepts exactly what the runtime check it describes accepts, over one corpus of unions (sets, `| undefined`, `| null`, every position) and probes (members, outsiders, null, undefined, a missing key), on both VM entries. There used to be five renderers and they drifted (0.14.2 review); `typeDescriptorToJSONSchema` in `json-schema.ts` is now the one, with per-contract options.
- `src/lang/test-harness-parity.test.ts` — every matcher `docs.ts` documents is implemented AND every implemented matcher is documented, exercised through the public transpile-and-run path. Two `expect` harnesses had drifted in opposite directions.
- `src/lang/builtin-return-examples.test.ts` — every builtin in the `fromTS` example table produces TJS that PARSES, at all three emission sites. Adding `Foo: 'Foo.of()'` fails here instead of shipping.
- `src/batteries/probe-version.test.ts` — hashes the model-probe functions; changing one without bumping `PROBE_VERSION` fails, because a cached audit would otherwise serve the OLD conclusions for 24h.
- `src/lang/dogfood-convert.test.ts`, `src/lang/dogfood-tests.test.ts` — can the toolchain convert its own source and suite? **Run via `bun run test:dogfood`, not `test:fast`** (both gate on `SKIP_BENCHMARKS`). The known-failure list is a ratchet with a promote-check: a listed file that starts converting fails the gate, so a fix cannot rot there unnoticed.
- `src/lang/abandoned-syntax.test.ts`, `src/docs-tombstones.test.ts` — removed syntax stays removed, and the docs don't teach it.
- `src/doc-ajs.test.ts` — every ```ajs block in the docs compiles, and every live one RUNS as the doc site runs it, with its fence's own options (#4170). Many end in an error on purpose: which errors a page shows is a list there, and each has to be in the page's own words, so a changed message or figure fails on the page that quotes it. `src/doc-snippets.test.ts` does the same for TJS, over every page in each `guides` directory.
- `src/warning-counts.test.ts` — code that hasn't changed since the last release has no NEW WARNINGS (#4550): a release once gave a consumer on `--max-warnings 0` 38 of them. `scripts/warning-counts.json` holds the last release's, for 576 sources by their content, so editing a page never trips it; `bun run make` records it again when package.json's version moves on (commit it with the release, like `dist-sizes.json`). A new warning that is meant goes in the test's `NEW`, and in the CHANGELOG.
- `src/lang/dts-compiles.test.ts`, `src/doc-snippets.test.ts`, `demo/docs-fresh.test.ts` — generated `.d.ts` actually compiles, documented snippets actually transpile, and `demo/docs.json` matches its sources. **Any CHANGELOG or markdown edit needs `bun run docs`** or the last of these goes red.
- `src/cli/help-accuracy.test.ts` — `--help` describes what the CLI does. `--force` once promised it stopped "an earlier playground" while the code accepted any JS runtime.
- `editors/editors-build.test.ts` — the committed `editors/**/*.js` are byte-identical to a fresh bundle of the adjacent `.ts`.
- `src/lang/unheard-refusals.test.ts` — a refused call leaves a trace in a BUILT app (#5205). Every row bundles two modules with `Bun.build` and runs the result in a real `node`, because the preload this suite runs under installs a runtime, which is what hid the defect: `errors()` was always empty in a bundle and `configure()` changed nothing. Emitted code reports through `__note`; with no runtime the record waits in `globalThis.__tjs_unread` (the newest 64) for the first one that reads. A new reporter in `src/lang/emitters` calls `__note`, never `globalThis.__tjs?.record?.(…)`, and a check that builds a type error returns it through `refuse` (`__refuse`), never directly.
- `src/lang/recorder-memory.test.ts` — a record is text the recorder copied itself, and holds nothing anybody gave it (0.14.11, blocked twice). It held the error, so the argument it refused; without the argument it still held the error's call frames, which on V8 keep the caller's variables and `this`; and a short text cut from a long one keeps the long one. PARSED: everything put in the ring or in the waiting queue is on a list. MEASURED, the heap after a collection in a real `node`: every way a runtime is installed × kinds of argument × ways of calling × shapes of text, and a server at a 512 MB heap. `keep` in `runtime.ts` is the one place a refusal is reduced (`own` copies text), `shown` builds the error a reader sees, and `__note` writes the same shape for one that waits. Do not put an error, a value or an uncopied text in a record.
- `functions/src/transpiled-is-current.test.ts` — each committed `functions/src/*.js` is what its `.tjs` compiles to today. They carry the emitter's inline runtime, so a change to that changes them, and only GitHub looked, half an hour after a push. It runs in the pre-commit hook. Red: `cd functions && bun run build:transpile`, and commit.
- `src/test-servers.test.ts` — a test's server names its address (`hostname: '127.0.0.1'`), parsed over every test file (#5672). `Bun.serve({ port: 0 })` listens on every address, and the system may give it a port another program holds on 127.0.0.1 alone: both listen, and the other one answers. It failed seven tests at once, three times in two weeks, and stopped two release runs.
- `src/repo-hygiene.test.ts` — nothing tracked is also ignored, and `.gitignore` has no inline comments. Git has no inline `#` in `.gitignore`: a trailing comment makes the pattern match NOTHING, which is how `.models.cache.json` got committed.
- `src/benchmarks-runnable.test.ts` — the benchmark fixtures still parse, and every millisecond figure in `guides/performance.md` (the performance guide; `guides/benchmarks.md` until 2026-09-25) sits under a date stamp. A hand-copied table drifted an order of magnitude for seven months.
- `src/lang/emitted-module-scope.test.ts` — emitted output parses as an ES MODULE (where a duplicate top-level declaration is an error — Bun tolerates one, Node refuses, so `==` plus `Is` in one file shipped broken for Node consumers with a green suite), RUNS via `new Function` and is called into (a reference inside a body resolves at call time, not at parse — `IsNot` shipped emitting `ReferenceError: Is is not defined`), and for the two shapes that actually shipped broken, loads in a real `node` subprocess.
- `src/doc-site-structure.test.ts` — the tosijs-ui doc site's structure holds: every visible doc has a UNIQUE basename (tosijs-ui identifies pages by bare filename, and a duplicate silently drops one from the nav — measured), every `parent` resolves (an unresolved one quietly becomes an empty stub section), all four books (`default`, `language`, `ts`, `ajs`) have chapters, and no working note or agent instruction is published. Metadata lives in each file's first-line `<!--{…}-->` block (`/*{…}*/` for source); overview docs are the section pages (`guides/tjs.md`, `guides/ajs.md`, `TJS-FOR-TS.md`, `guides/sections/*`), and their `<!-- toc -->` lists are regenerated by the site build.
- `src/side-effects-allowlist.test.ts` — `package.json` `sideEffects` is DERIVED from the source. Every module with a module-scope call (scanned over a literal-masked view) is listed, with its `dist` bundle when it is an entry, or exempt with a written reason; stale entries and stale exemptions both fail. The allowlist named one module while five had effects — deriving it found `tjs-lang/bun-plugin`, which a review had missed.
- `src/predicate-bundles.test.ts` — `Predicate` is ONE class across the PUBLISHED bundles, asserted in real `node` against `dist/` in both load orders. Source cannot answer this: the global slot that fuses the per-bundle copies is a property of the built artifacts, and Bun resolves the `bun` export condition to source.
- `src/lang/example-kinds.test.ts` — a `Type` example MEANS what its source says, not what its value says: `0.0` is a float, `+0` non-negative, `a | b` a union, `string` a type, `Item` a (lazily read) reference, `T | undefined` optional. Every emission site, both runtime modes, `.default` and `.toJSONSchema()`. The failure it pins was silent and total: every converted interface with a `number` field rejected every non-integer. `src/lang/tjsstrict-safety.test.ts` pins the opt-in that exposes it (`TjsStrict` validates).
- `demo/src/examples.test.ts` → **"TypeScript Playground Examples actually run"** — the TS examples RUN, the four that demonstrate a rejection show one, and no other line is rejected. They were only ever compiled, which is how three of them promised validation and printed `Hello, 42!`. Mutation-checked against both fixes it guards.
- `src/lang/which-functions-are-checked.test.ts` — "is this function checked?" as a TABLE: one row per way of writing a function, measured for run-time parameter checks and for dictionary-default merging (the two always agree), and for whether its return example is run as a signature test. `TJS-SYNTAX.md` → "Which functions are checked" carries the two lists, and the test renders them from the table and requires the page to hold each line. The section once said "a function inside another is not checked" while methods and object members inside a function were (0.14.7 review, B3). The owner's principle: never surprise people by NOT checking what they expect to be checked. Change the behaviour and the page together.
- `src/lang/required-example-not-default.test.ts` — a required parameter's example is a type, never a default: a function declaration nested in another kept `(a = 7)` for `(a: 7)`, and a method whose example holds an annotated function kept the whole example (the inner annotation's deletion was taken for the outer one's), so it passed its own check when called with nothing.
- `src/lang/param-markers.test.ts` — `extractParamMarkers` agrees with the pre-optimisation implementation over a corpus, and its growth stays linear.

### The inline runtime is NOT the real runtime

Emitted JS declares its own `Type`/`Generic`/`Enum`/`Union`/`FunctionPredicate` inside a per-file `__tjs_rt` object and calls them through it (`__tjs_rt.Type(…)`), so the inline stub always wins — even when a full runtime is installed. (They used to be declared at MODULE scope and called bare, which put a dozen ordinary identifiers into the author's namespace; see `src/lang/rt-namespace.ts`. Where the author has not bound the name, a `const Type = __tjs_rt.Type` alias keeps the documented ambient surface — `Is(a, b)`, `LegacyDefault(…)` and friends — available.) Do not "improve" this into `const Type = globalThis.__tjs?.Type ?? …` without first reconciling the two implementations: they are **not** drop-in equivalents (the real `Type` _throws_ where the stub is permissive; the real `FunctionPredicate.check()` returns an error message where the stub returns `false`). Swapping silently changes behavior based on nothing but whether a runtime happens to be loaded. The stubs are the contract for emitted code; fix _them_.

## Key Patterns

### Adding a New Atom

1. Define with `defineAtom(opCode, inputSchema, outputSchema, implementation, { cost, timeoutMs, docs, effects })`
2. A new CORE atom is tosijs-vm's. One of ours (a model, the vector store) goes in `src/vm/atoms/batteries.ts`
3. Add tests
4. Run `bun run test:fast`

**Atom implementation notes:**

- `cost` can be static number or dynamic: `(input, ctx) => number`
- `timeoutMs` defaults to 1000ms; use `0` for no timeout (e.g., `seq`)
- Atoms are always async; fuel deduction is automatic in the `exec` wrapper
- **`effects` defaults to `'io'` (0.13.6; was `'pure'` — BREAKING, shipped as a patch on purpose).** So a new atom is predicate-ineligible until you say otherwise, and **`'pure'` is the thing you opt into** (since 0.14.5 the tag no longer decides the membrane: every custom atom is membraned whatever its tag, `isCoreAtom`): deterministic, no `ctx.capabilities`, no side effects. This drives predicate-safety (a predicate may only call pure atoms — see `experiments/predicates/`).

  The old default silently disabled the membrane for a host's untagged atoms (#38): when the people who read the release note and acted on it don't get the protection, documentation isn't a control.

### Debugging Agents

Enable tracing: `vm.run(ast, args, { trace: true })` returns `TraceEvent[]` with execution path, fuel consumption, and state changes.

### Custom Atoms Must

- **Receive values, not references — the VM does this for you** (0.14.0). `defineAtom` atoms get
  their inputs resolved before they are called (`resolveInputs`, default `true`). Before 0.14.0
  they did not: an atom written like the documented example received a variable's NAME
  (`echo({ v: local })` got `"local"`). Core and battery atoms resolve their own inputs and are
  marked `resolveInputs: false`. An atom whose inputs the VM resolved runs under a context marked
  `inputsResolved`, where `resolveValue` is the identity — so an atom written the old way
  (calling `resolveValue` itself) is harmless, never double-resolving guest data into code
  (rc.2 review B5). Steps an atom runs itself (`seq.exec` on the context it received, or on a
  `createChildScope(ctx)` scope) run under the ORIGINAL context — `exec` swaps it back — so they
  resolve normally; a COPY of the context, or one with `state` replaced, is refused by name. An
  atom that takes **steps as input** must set `resolveInputs: false`, or they arrive evaluated.
  Dynamic `cost`/`timeoutMs` functions see the same resolved input as the body.
- **IO atoms receive checked copies** (0.14.0, the outbound membrane): an `effects: 'io'` atom whose inputs the VM resolves gets a deep copy, validated against its declared `inputSchema` before the body runs. Declare the schema you actually accept; a mismatched call is refused. The copy is a DOOR and is paid for: its walk is budgeted by the remaining fuel and `membraneMaxBytes`, and it is charged through `allocate()` before it is made (`egressValue`). An IO atom with `resolveInputs: false` must pass what it hands a capability through `egressValue` itself (exported). `defineAtom` REFUSES an IO atom with no input schema (`s.object({})` for none), and any schema keyword the VM doesn't check (`pattern`, `patternProperties`, `$predicate`, a `format` such as `uri`), in any atom's input or output schema. Both schemas are admitted as frozen JSON copies at definition and validation uses THOSE, never `atom.inputSchema`/`atom.outputSchema`. A refused copy is billed what its walk did (`walked` is required on every membrane refusal), whatever refused it
- Be non-blocking (no synchronous CPU-heavy work)
- Respect `ctx.signal` for cancellation
- Access IO only via `ctx.capabilities`, which is the host's object exactly as passed (0.14.0: never copied or written). Read the store through `storeOf(ctx)` (the host's store itself; the VM's own atoms use `guestStoreOf`, which also checks guest names): `ctx.capabilities.store` is undefined when the host gave none, and the run's default store lives on the context
- **Return JSON data plus Date only** (0.14.0; custom `pure` atoms too: since 0.14.5 every non-core atom's inputs and return cross the membrane as COPIES whatever its tag; `pure` decides predicate eligibility, not the boundary) — plain objects (prototype `Object.prototype` or `null`), arrays, strings, numbers, booleans, null/undefined, and `Date`. The membrane BUILDS its copy from exactly what it reads (`membraneValue`; no `structuredClone`, which copied internal slots the check never saw: cumulative review 13). `Map`, `Set`, typed arrays, `ArrayBuffer`, `RegExp`, `Error`, class instances and live host objects (a `Response`; normalize to `{ ok, status, body }`) are refused, and a refused return ends the run. An oversized or over-deep return is the world's and is catchable. See the Security Model.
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
- **Safety markers**: `!` = unsafe (skip validation), `?` = safe (explicit validation)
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

**What reports today:** type errors (`source: 'type'`), `wasm{}` blocks that fell back or failed to instantiate and typed arrays copied on every call because they weren't allocated with `wasmBuffer()` (`'wasm'`), and the error a VM run ended with — fuel exhaustion, atom timeout, capability denial (`'vm'`, via `globalThis` so `tjs-lang/vm` keeps its own bundle; not the ones the program caught, since 0.14.17). Each records **once per site, not per call**: a recorder that fires inside a hot loop becomes the performance problem it exists to detect.

**Instances mirror to the global.** Emitted modules each call `createRuntime()`, which is isolated by design — so an instance keeps its own `errors()` but mirrors its records into the installed global runtime. Otherwise a page with three TJS modules would have three separate black boxes.

Adding a subsystem that can silently degrade or swallow a failure? Route it into the recorder rather than inventing a side channel.

#### Standalone JS Output

Emitted `.js` files work without any runtime setup. Each file includes an inline
minimal runtime as fallback — only the functions actually used are included: a file with
one basic validated function is about 4.7KB, 1.9KB gzipped (re-measured on every run by
`src/bundle-size.test.ts`, which fails when this sentence drifts). If `globalThis.__tjs`
exists (shared runtime), it's used instead.

## Dependencies

Runtime (shipped): `acorn` (JS parser, ~30KB) and its two satellites — `acorn-walk`
(AST traversal; the linter and the predicate verifier) and `acorn-loose` (error-tolerant
parse; scope extraction has to work on the half-typed source in an editor buffer) — plus
`tosijs-schema` (validation, ~5KB), and `tosijs-vm` (the AsyncJS VM, since 0.14.17: 62KB gzipped, needs only
`acorn`). Nothing else comes with them.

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
dictionary-default merge has a narrower rule, because its argument is data (#5291): it refuses an own
`__proto__`, and a `constructor` that holds a `prototype`, and neither on an object with no prototype.

## Batteries System

The batteries (`src/batteries/`) provide zero-config local AI development:

- **Lazy initialization**: First import audits LM Studio models (cached 24 hours)
- **HTTPS detection**: Blocks local LLM calls from HTTPS contexts (security)
- **Capabilities interface**: `fetch`, `store` (KV + vector), `llmBattery` (predict/embed)

Register battery atoms: `new AgentVM(batteryAtoms)` then pass `{ capabilities: await getBatteries() }` to `run()`, one per tenant (each call has its own store; `createBatteries()` is the synchronous form without a model server). The `batteries` constant was removed in 0.14.5: built at import, it was one store for the whole process.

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

- `core/` — **the compiler of TJS 0.15, being written** (2027-01-01, #6121): its own package, which imports nothing from `src/` and which `src/` doesn't import. `cd core && bun test src` is its whole check, a few seconds; `test:fast` and `lint` include it. What it compiles is `docs/tjs-0.15.md`, by `docs/tjs-0.15-plan.md`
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
- `docs/vm-budgets.md` — **the limits of a run**: what each option bounds and its default, what happens when one is reached, what `maxHeapBytes` counts, and what they mean for your own atoms. How the VM keeps them is tosijs-vm's page (https://vm.tosijs.net/vm-budgets/).
- `docs/pattern.md` — the design note for `Pattern`, a pattern as data instead of a regular expression. It became the package tosijs-pattern, and `tosijs-vm/pattern` has its atoms.
- `docs/tjs-0.15.md` — **the draft page tjs-lang 0.15 is written from** (2026-12-29, #6121): a clean, minimal TJS that talks to JavaScript, whose types are examples and predicates and nothing else. 0.14, this code, is the legacy version and gets fixes only. The page comes before the compiler: what it can't say simply doesn't go in.
- `docs/tjs-0.15-plan.md` — **the plan for that compiler** (begun 2027-01-01): it lives in `core/`, imports nothing from `src/`, extends acorn rather than rewriting text, and goes in seven steps, each with a check that can fail. What the page leaves open is a table there, with the default taken.
- `docs/ajs-lean-spec.md` — **proposed (2026-11-01)**: a Lean 4 specification of the AJS VM — Lean as the reference semantics and the proofs, the shipping VM tested against it differentially over the JSON AST (Cedar's approach). Theorems that are cheap (no ambient authority, termination), worth it (charge before allocation), and need definitions first (noninterference: fuel and errors are channels). Pairs with the Rust → wasm VM, because a model cannot follow a VM that calls host JavaScript; Pattern first, because regex is the hardest part to model.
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
