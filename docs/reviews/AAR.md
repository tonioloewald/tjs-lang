# After-action reports

Per release, newest first: facts, not analysis (practice #2552, `releasing.md` step 10 in
tosijs-coding-practices). The quarterly audit reads these across projects for patterns.

## 0.14.1 — 2026-12-03

- Went well: the first project written natively in `.tjs` (tosijs-native) filed root-caused
  findings, and with them as acceptance tests its `tjs check src --max-warnings 0` went from
  205 warnings to 0. Parallel fix agents in separate worktrees landed 14 branches in a day.
- Didn't: the session that was asked to start this stopped without acting, and nothing
  happened for 11 days. A `bun run make` in the main checkout reformatted generated files
  inside every agent worktree (`.prettierignore` did not exclude `.claude/`).
- Surprised: two fixes that merged without conflict broke each other (the line-number fix
  moved the `Box<int>` hoist mid-line; the `.d.ts` scan looked only at line starts). Three
  tests caught it. The emitted-output parse check found an older bug on its first run.
- Friction: generated files (`demo/docs.json`, the README size table, the dogfood floor)
  conflicted or drifted on almost every merge and had to be regenerated each time.
- Cycle: none.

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
