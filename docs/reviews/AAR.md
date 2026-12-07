# After-action reports

Per release, newest first: facts, not analysis (practice #2552, `releasing.md` step 10 in
tosijs-coding-practices). The quarterly audit reads these across projects for patterns.

## 0.14.4 — 2026-12-07

- Went well: three consumer cards from tosijs-native (#4919, #4920, #4924) and two from AJS
  deployment (#4897 from tosijs-platform, #4918 from native) were folded in, each fix with rows
  seen red first. tosijs-native's check, test and typecheck lanes ran clean on the candidate.
  The adversarial review's skeptics reproduced every blocker before it counted, and the
  generated closed set (`ast-data-doors.test.ts`) ended the cycle where hand-picked rows had not.
- Didn't: the stored-procedure fix took five review rounds. Each remediation fixed the reported
  route at the STORE (freeze, then JSON normalisation) and the next round found another route,
  until the fix moved to the door values leave an AST by, which the reviewers had proposed two
  rounds earlier. One remediation froze values the VM did not own (a guest's Set, a host's
  object) and reopened the heap ceiling. A bound proposed in the printers' units undercounted 2×.
- Surprised: the first fix's root cause had siblings nobody listed (an own `constructor` key, a
  bare container in any expression child, a Date's `setTime`); and an uncharged copy in
  `resolveValue` predated the release and let a guest reach GBs of RSS for ~13 fuel.
- Friction: `release-doctor` output piped through `tail` cut a failing lane's name (again; now a
  memory). The skill bundle shipped without `security-surface.ts` (practices #4810), and the
  Workflow tool refused the cached script path. The converted `llm-transport` dogfood suite
  flaked once (#4938).
- Cycle: yes, four rounds on one surface (B1 → R1/R2 → F1/D1 → N1); the stop rule was applied
  each time, and the fourth plan (enforce at the exits, generated closed set) held. Lessons are
  in `docs/review-lenses.md` and practices #4951.

## 0.14.3 — 2026-12-04

- Went well: tosijs-native's lanes ran clean on the candidate, before and after the review fixes
  (`check` 0 warnings on 12 files, 140 tests, typecheck). The review (always-on tier, majors
  verified) found four real majors with reproductions, one of them a latent disclosure gap in
  0.14.2, and each was closed with a test seen red first.
- Didn't: #4735's `no-undef` reached main accepting names the emitter provided only for a call:
  its test held the linter's list to the emitter's names, not to when the emitter provides them.
  The first Tier 0 run reported a test-lane failure that `tail` cut from the output; it did not
  reproduce alone, and native's lanes had been running at the same time.
- Surprised: #4719's fix also closed a hole nobody had named (`runTests: false` and the Bun plugin
  ran comment-embedded test bodies); the security lens found it by measuring published 0.14.2.
- Friction: an edit script passed `String.replace` a replacement string containing the `$` +
  backtick pattern, which splices in the text before the match, and doubled `emitters/js.ts`; restored from HEAD and
  redone with function replacements. The review workflow script again had to be copied out of
  the virta cache into the scratchpad.
- Cycle: none. No blocker, and no fix led to a new finding.

## 0.14.2 — 2026-12-04

- Went well: five planned fixes (#4619, #4620, #4621, #4622, #4639, plus #4667) landed with two
  fix agents in worktrees and merged cleanly apart from `demo/docs.json`. The pre-release review
  (GO with follow-ups, 0 blockers, 3 majors) and a fast remediation re-check found real defects in
  the fixes themselves, all closed before the tag. The headless doc-site check found a published
  0.14.1 regression no lens had: the main entry no longer loaded from a CDN.
- Didn't: the first fix for M1 (a module constant vouched for by name) was a better text scan,
  and the re-check found it still missed write forms; the second fix made the claim true by
  construction (the verified guard reads its own copy). The schema agent's renderer unification
  introduced an Ajv 8 strict-mode break that its own differential could not see (it validates
  with tosijs-schema). Two direct actions were refused by the session's permission mode (the
  practices write-back, an Ajv 8 devDependency) and were filed instead (#4701, #4709).
- Surprised: `bun add` of the packed tarball into the tosijs-native clone put it under
  `dependencies` while `devDependencies` still pinned the registry version, so the registry copy
  installed; checking the installed source caught it. A test's ASI mistake looked like an
  emitter bug, and next to it was a real one (#4711).
- Friction: `demo/docs.json` conflicted on every cherry-pick; the review workflow script could
  not be loaded from the virta cache path and had to be copied into the scratchpad.
- Cycle: M1's fix led to a second M1 finding; stopped patching rows and changed the mechanism.

## 0.14.1 — 2026-12-03

- Went well: the first project written natively in `.tjs` (tosijs-native) filed root-caused
  findings, and with them as acceptance tests its `tjs check src --max-warnings 0` went from
  205 warnings to 0. Parallel fix agents in separate worktrees landed 17 branches. The
  pre-release review returned GO WITH FOLLOW-UPS with no blocker; its eight majors were fixed
  before the tag ([0.14.1-remediation.md](0.14.1-remediation.md)).
- Didn't: the session asked to start this stopped without acting, and nothing happened for 11
  days. A `bun run make` in the main checkout reformatted generated files inside every agent
  worktree (`.prettierignore` did not exclude `.claude/`). The release commit was pushed while
  CI was red (a test passed locally only because the bunfig preload installed a global runtime).
- Surprised: two fixes that merged without conflict broke each other (the line-number fix moved
  the `Box<int>` hoist mid-line; the `.d.ts` scan looked only at line starts). The same
  line-number fix silently dropped validation from polymorphic constructors, and only the
  headless doc-site check caught it. The predicate verifier hole reached back to 0.8.4.
- Friction: generated files (`demo/docs.json`, the README size table, the dogfood floor)
  conflicted or drifted on almost every merge. `bun add` of a same-version tarball kept the old
  install and produced a false regression. The doc-site checker reported 24 unrendered pages
  as success.
- Cycle: none (no blocker). One fix produced a defect: the #4564 line-number fix lost
  constructor validation; caught before release.

## 0.14.0 — 2026-11-18

- Went well: the OIDC publish workflow and the local attestation worked end to end; the
  functions redeploy reported the new version on `/health`.
- Didn't: the release commit was pushed before its own tests gated it (the CHANGELOG
  Security check read only `[Unreleased]`, which the release commit had emptied).
- Surprised: `release:ready` refused a clean-looking tree because of an untracked agent
  worktree under `.claude/`.
- Friction: the final pre-release review returned BLOCK (one blocker, four majors); the
  remediation re-review returned GO with follow-ups (both in `docs/reviews/`).
- Cycle: the final review's security blocker fix produced a second blocker (an own
  `__proto__` key by another route); closed by pinning every key-creating host native.
