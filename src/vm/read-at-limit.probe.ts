/** What the memory tests share: programs run to their limit, each reading in a process of its own. */
import { mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { availableParallelism, tmpdir } from 'os'
import { join } from 'path'

export const DIST = join(import.meta.dir, '..', '..', 'dist', 'tjs-vm-ast.js')

export const ENGINES = [
  ['node', ['node', '--expose-gc']],
  ['Bun', [process.execPath]],
] as const

export interface AtLimit {
  ast: unknown
  args: Record<string, unknown>
  fuel: number
  limit: number
  trace?: boolean
}

/** Writes the programs and the probe to a new folder, which the caller removes. */
export async function probeFolder(
  programs: Record<string, AtLimit>
): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'at-limit-'))
  writeFileSync(join(dir, 'programs.json'), JSON.stringify(programs))
  const built = await Bun.build({
    entrypoints: [join(import.meta.dir, 'engine-bytes.probe.ts')],
    external: ['bun:jsc'],
    target: 'bun',
  })
  if (!built.success) throw new Error('the probe does not build')
  // its own output, not the bundler's banner for Bun: Node runs it too
  writeFileSync(
    join(dir, 'probe.mjs'),
    (await built.outputs[0].text()).replace(/^\/\/ @bun\n/, '')
  )
  return dir
}

/**
 * No more processes at once than the machine has cores (from tosijs-vm). Bun starts twenty rows together, and on
 * GitHub's runner they shared four: a program ran out of its time before it reached its limit.
 */
let free = availableParallelism()
const waiting: Array<() => void> = []
async function inTurn<T>(work: () => Promise<T>): Promise<T> {
  if (free > 0) free--
  else await new Promise<void>((start) => waiting.push(start))
  try {
    return await work()
  } finally {
    // the turn is handed on, or given back
    const next = waiting.shift()
    if (next) next()
    else free++
  }
}

/**
 * What stopped the program, in how many turns, and how many times its limit the engine holds just short of
 * there. A reading over `most` is taken twice more, and the middle one counts: an engine now and then keeps
 * megabytes of finished work through a collection. (The lowest counted once, which passed a list that Bun
 * gives room for 25 in most processes and not in all.) A reading of nothing is taken twice more too, and the highest counts.
 */
export async function readAtLimit(
  command: readonly string[],
  dir: string,
  name: string,
  most: number,
  /**
   * The program calls an IO atom every turn. Node notes each such call in tables whose dead entries it drops
   * when it likes: 380,000 calls that kept nothing left 0 to 30 MB behind after three collections. That only
   * ever adds, so the lowest of six readings counts.
   */
  callsOut = false
): Promise<{
  stopped?: string
  turns: number
  times: number
  /** Did it read what the program keeps? A slot is 8 bytes, and every turn keeps something in one. */
  empty: boolean
}> {
  const probe = (...turns: string[]) => inTurn(() => probeNow(...turns))
  const probeNow = async (...turns: string[]) => {
    const proc = Bun.spawn(
      [
        ...command,
        join(dir, 'probe.mjs'),
        DIST,
        join(dir, 'programs.json'),
        name,
        ...turns,
      ],
      { stdout: 'pipe', stderr: 'pipe', timeout: 240_000 }
    )
    const [out, err] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    if (!out.trim()) throw new Error(`no reading: ${err.slice(0, 500)}`)
    return JSON.parse(out)
  }
  const programs = JSON.parse(
    readFileSync(join(dir, 'programs.json'), 'utf8')
  ) as Record<string, AtLimit>
  const { turns, stopped } = await probe()
  // a program that something else stops, or whose one value is most of the limit, says nothing
  if (!/^Heap limit exceeded/.test(stopped ?? '') || turns < 20)
    return { stopped, turns, times: NaN, empty: false }
  const read = async (): Promise<number> => {
    const r = await probe(String(Math.floor(turns * 0.95)))
    if (r.error) throw new Error(`short of its limit: ${r.error}`)
    return r.times / 0.95
  }
  const isEmpty = (times: number) => {
    const { limit } = programs[name]
    return times * limit < 4 * turns
  }
  let times = await read()
  if (callsOut)
    for (let i = 0; i < 5 && times > most; i++)
      times = Math.min(times, await read())
  else if (times > most)
    times = [times, await read(), await read()].sort((a, b) => a - b)[1]
  else if (isEmpty(times)) times = Math.max(times, await read(), await read())
  return { stopped, turns, times, empty: isEmpty(times) }
}
