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
 * Nor in the dogfood lane, which asks whether our suites survive conversion, and says so with
 * `PACE_UNJUDGED`: it runs every sweep twice more, beside a compiler's garbage, and one row over its
 * ceiling read as a test the converter had broken (it stopped a release: 2026-12-29). No other lane may
 * set it (`pace-verdict.test.ts` looks).
 *
 * Every comparison of a time per unit of work with a ceiling goes through `withinPace`.
 * `pace-verdict.test.ts` parses the test files for one that does not.
 */

/** Is the pace judged under this environment? Not on a GitHub runner, nor in the dogfood lane. */
export const paceJudgedIn = (
  env: Record<string, string | undefined>
): boolean => !env.GITHUB_ACTIONS && !env.PACE_UNJUDGED

/** False on GitHub's runner and in the dogfood lane; true in the lanes that judge a release's pace. */
export const PACE_JUDGED = paceJudgedIn(process.env)

/**
 * True in the dogfood lane, which leaves out the rows that take a program to its memory limit. They start the
 * built program in a process of its own, the same one whether this suite is converted or not, and they took
 * 19 of a pass's 26 minutes on GitHub: two passes ran out of the lane's 40 (board #6166).
 */
export const IN_DOGFOOD = !!process.env.PACE_UNJUDGED

/** What a pace title carries where the pace is not judged: nothing where it is. */
export const paceTagIn = (judged: boolean): string =>
  judged ? '' : ' [pace not judged here]'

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

/**
 * Starts a stopwatch, and returns what reads it: the milliseconds this process has WORKED since,
 * which is the clock's time or the processor's, whichever is less. On a quiet machine they agree
 * (the processor's is a little more, for what the engine does beside). On a busy one the clock
 * goes on while the process waits for a core, and that wait is not the price of anything. Work
 * that is dearer than its fuel is over on both. Not for a program that sleeps or waits.
 */
export function stopwatch(): () => number {
  const clock = performance.now()
  const cpu = process.cpuUsage()
  return () => {
    const { user, system } = process.cpuUsage(cpu)
    return Math.min(performance.now() - clock, (user + system) / 1000)
  }
}

/**
 * A sweep that times many rows, taken again while any row is over its ceiling: the rows that were
 * over in EVERY sweep, each as `over` words it. So a row is judged by its quickest reading. Asking
 * for one sweep with no row over is another question, and a busy machine fails it with a different
 * row each time (it stopped a release: 2026-12-29). A price that is wrong is over every time.
 *
 * `rows` is the last sweep, for a test's checks of its own apparatus. Rows are matched by their
 * place, so each sweep must have as many as the first.
 */
export async function overInEverySweep<Row>(
  sweep: () => Row[] | Promise<Row[]>,
  over: (row: Row) => string | undefined,
  sweeps = 6
): Promise<{ slow: string[]; rows: Row[] }> {
  let rows = await sweep()
  const count = rows.length
  let slow = new Map<number, string>()
  rows.forEach((row, i) => {
    const said = over(row)
    if (said !== undefined) slow.set(i, said)
  })
  for (let taken = 1; slow.size > 0 && taken < sweeps; taken++) {
    rows = await sweep()
    if (rows.length !== count)
      throw new Error(
        `a sweep of ${rows.length} rows, and the first of ${count}`
      )
    const still = new Map<number, string>()
    for (const i of slow.keys()) {
      const said = over(rows[i])
      if (said !== undefined) still.set(i, said)
    }
    slow = still
  }
  return { slow: [...slow.values()], rows }
}
