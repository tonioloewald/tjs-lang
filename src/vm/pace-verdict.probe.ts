/**
 * WHERE A PACE IS JUDGED. Test apparatus, not shipped.
 *
 * A pace row holds a clock to a ceiling: a unit of fuel buys at most so many microseconds of
 * the host. The ceilings were measured on the machine the releases are attested on, and the
 * verdict means something only on a machine like it. GitHub's shared runner is about two and a
 * half times slower and its speed moves from run to run: there the same rows read 101 to 118
 * against a ceiling of 100, a different handful each time: three runs in a row of one commit
 * were red on 2026-12-25, each on a different set (board #5931). A red run that reports how busy
 * the runner was is a run people learn not to read, and it hides the ones that report a defect.
 *
 * So on that runner a pace row still RUNS. That it starts at all on Linux, its errors, its
 * refusals and the fuel it is charged are checked there (three files' Node rows had never
 * started on Linux, and were found that way). Its title says the pace is not judged, and the
 * one comparison of a clock with a ceiling is not made. Everywhere else it is made, the
 * attested lanes included: `release:ready` runs on the release machine, where GITHUB_ACTIONS
 * is not set, and a runner cannot attest a release (`test:full` needs the model server).
 *
 * Every comparison of a time per unit of work with a ceiling goes through `withinPace`.
 * `pace-verdict.test.ts` parses the test files for one that does not.
 */

/** Is the pace judged under this environment? Not on a GitHub runner. */
export const paceJudgedIn = (
  env: Record<string, string | undefined>
): boolean => !env.GITHUB_ACTIONS

/** False on GitHub's runner; true wherever a release is attested. */
export const PACE_JUDGED = paceJudgedIn(process.env)

/** What a pace title carries where the pace is not judged: nothing where it is. */
export const paceTagIn = (judged: boolean): string =>
  judged ? '' : " [pace not judged on GitHub's runner]"

/**
 * Appended to the title of every row or suite that judges a pace, as a template literal
 * (`describe(\`... (Bun)${PACE_TAG}\`, ...)`): Prettier keeps a literal title on the call's
 * line, and re-indents the whole body for a title that is a function call.
 */
export const PACE_TAG = paceTagIn(PACE_JUDGED)

/**
 * Is the reading under its ceiling? Where the pace is not judged the answer is yes, whatever
 * the reading; where it is, a reading that is not a number is over.
 */
export const withinPace = (
  reading: number,
  ceiling: number,
  judged = PACE_JUDGED
): boolean => !judged || reading < ceiling
