# After-action reports

Per release, newest first: facts, not analysis (practice #2552, `releasing.md` step 10 in
tosijs-coding-practices). The quarterly audit reads these across projects for patterns.

## 0.14.1 — 2026-12-03

- Went well: the first project written natively in `.tjs` (tosijs-native) filed root-caused
  findings, and with them as acceptance tests its `tjs check src --max-warnings 0` went from
  205 warnings to 0. Parallel fix agents in separate worktrees landed about 20 branches. The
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
