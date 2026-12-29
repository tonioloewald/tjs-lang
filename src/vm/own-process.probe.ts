/**
 * What a program makes its host hold, measured in A PROCESS OF ITS OWN. Test apparatus, not shipped.
 *
 * Read in the test runner, `process.memoryUsage().rss` before and after says what a run left of
 * the memory of every test before it, too: a row that reads 133 MB by itself read 400 on GitHub's
 * runner, and failed there on nothing (2026-12-29). And the difference misses what a run held and
 * let go of again, so this reads the PEAK.
 *
 * `own-process.test.ts` refuses the test runner's own memory as a measure in any test file.
 */
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { transpile } from '../lang/core'

/**
 * The most this process ever held, in megabytes. On Linux `resourceUsage().maxRSS` starts at the
 * peak of the process that STARTED this one, so nothing would show there; `VmHWM` is its own.
 */
export const peakMB = (): number =>
  process.platform === 'linux'
    ? Number(
        /VmHWM:\s+(\d+) kB/.exec(readFileSync('/proc/self/status', 'utf8'))![1]
      ) / 1024
    : process.resourceUsage().maxRSS / 1024

export interface Alone {
  result: any
  error?: string
  op?: string
  fuelUsed?: number
  /** how far the peak rose while it ran */
  grewMB: number
}

const HERE = import.meta.dir
const from = (file: string) => JSON.stringify(join(HERE, file))

const NOTHING = transpile('function f() { return { n: 1 } }').ast

/**
 * Runs `body`, the source of an async function that returns `{ result, error, op, fuelUsed }`,
 * with the VM's exports in scope. Killed after `ms`: a run that can't be stopped fails its test
 * and doesn't hang it.
 */
export async function alone(
  body: string,
  { setup = '', ms = 10_000 } = {}
): Promise<Alone> {
  const code = `
    const { AgentVM, defineAtom, createProcedureStore } = await import(${from(
      'index.ts'
    )})
    const { peakMB } = await import(${from('own-process.probe.ts')})
    ${setup}
    // the engine's own share of running anything at all
    await new AgentVM().run(${JSON.stringify(NOTHING)}, {})
    const before = peakMB()
    const r = await (async () => { ${body} })()
    const grewMB = peakMB() - before
    console.log(JSON.stringify({
      result: r.result, error: r.error?.message, op: r.error?.op, fuelUsed: r.fuelUsed, grewMB,
    }))`
  const child = Bun.spawn([process.execPath, '-e', code], {
    stdout: 'pipe',
    stderr: 'inherit',
  })
  const timer = setTimeout(() => child.kill('SIGKILL'), ms)
  const out = await new Response(child.stdout).text()
  await child.exited
  clearTimeout(timer)
  if (!out) throw new Error(`no answer in ${ms / 1000} seconds`)
  return JSON.parse(out)
}

/**
 * One run of the VM, on AJS source or an AST. `args`, `opts` and `atoms` are SOURCE TEXT, so
 * that a large argument is made there and a capability can be given.
 */
export const runAlone = (
  program: string | object,
  { args = '{}', opts = '{}', atoms = '{}', setup = '', ms = 10_000 } = {}
): Promise<Alone> =>
  alone(
    `return new AgentVM(${atoms}).run(${JSON.stringify(
      typeof program === 'string' ? transpile(program).ast : program
    )}, args, ${opts})`,
    // the arguments are the host's, made before anything is measured
    { setup: `${setup}\nconst args = ${args}`, ms }
  )
