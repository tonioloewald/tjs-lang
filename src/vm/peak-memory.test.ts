/**
 * WHAT ONE CALL USES BEFORE IT IS REFUSED.
 *
 * A call is refused by what it would build, worked out from its arguments. That working out is ours,
 * and nothing counts it: a list for each `{` of a text took half a gigabyte to price a `JSON.parse`,
 * at no fuel, as often as the program cared to catch the refusal. `engine-bytes` and `memory-search`
 * look at what a run HOLDS, and can't see this.
 *
 * So each row runs at the default ceiling, in a process of its own. Node gets a heap of 250 MB, and
 * dies if it needs more; Bun can't be given one, so its peak is compared with that of the same program
 * over plain text. Node reads `dist/`: build first. Not timed.
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { transpile } from '../lang/core'

const DIST = join(import.meta.dir, '..', '..', 'dist', 'tjs-vm-ast.js')

const PARSE = `function f({ text, times }) {
  let refused = 0
  for (const t of times) {
    try { const o = JSON.parse(text) } catch (e) { refused = refused + 1 }
  }
  return { refused }
}`
/** A program, the `text` it is given (a JavaScript expression), and how often it does it. */
const ROWS: Record<string, [source: string, text: string, times: number]> = {
  'JSON.parse of braces, refused by length': [PARSE, "'{'.repeat(8e6)", 5],
  'JSON.parse of braces that fit': [PARSE, "'{'.repeat(3.5e6)", 5],
  'JSON.parse of number-like names, never closed': [
    PARSE,
    `'{"1":'.repeat(8e5)`,
    5,
  ],
  'JSON.parse of number-like names in one object': [
    PARSE,
    `'{' + '"1":1,'.repeat(6e5)`,
    5,
  ],
  'JSON.parse of escaped quotes': [PARSE, `'"' + '\\\\"'.repeat(1.7e6)`, 5],
  'Object.assign from one object, two hundred times': [
    `function f({ times }) {
      const pairs = times.map((i) => [i, i])
      const from = Object.fromEntries(pairs)
      try { Object.assign({}, ${'from, '.repeat(
        200
      )} {}) } catch (e) { return { refused: 1 } }
      return { refused: 0 }
    }`,
    "''",
    50_000,
  ],
}

const PROBE = `
const [vmFile, astText, text, times] = process.argv.slice(2)
const { AgentVM } = await import(vmFile)
const { readFileSync } = await import('node:fs')
const args = { text: (0, eval)(text), times: Array.from({ length: +times }, (_, i) => i) }
const r = await new AgentVM().run(JSON.parse(astText), args, { fuel: 1e6, timeoutMs: 60000, argsMaxBytes: 1e8 })
// both in kilobytes, on both engines; on Linux maxRSS starts at that of the process that started this one
const kB = process.platform === 'linux'
  ? Number(/VmHWM:\\s+(\\d+) kB/.exec(readFileSync('/proc/self/status', 'utf8'))[1])
  : process.resourceUsage().maxRSS
const peak = kB * 1024
console.log(JSON.stringify({ result: r.result, error: r.error?.message, peak }))
`
let dir = ''
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'peak-memory-'))
  writeFileSync(join(dir, 'probe.mjs'), PROBE)
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

async function reading(command: string[], row: [string, string, number]) {
  const { ast } = transpile(row[0]) as any
  ast.inputSchema = undefined
  const proc = Bun.spawn(
    [
      ...command,
      join(dir, 'probe.mjs'),
      DIST,
      JSON.stringify(ast),
      row[1],
      String(row[2]),
    ],
    { stdout: 'pipe', stderr: 'pipe', timeout: 60_000 }
  )
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  if (!out.trim()) throw new Error(`it died: ${err.slice(0, 600)}`)
  return JSON.parse(out) as { result: any; error?: string; peak: number }
}

/** Two and a half times the default ceiling of 64 MB. */
const LITTLE = 2.5 * 64 * 2 ** 20

describe('a call uses little before it is refused', () => {
  it('apparatus: a peak shows, on both engines', async () => {
    if (!existsSync(DIST)) return expect(process.env.CI).toBeUndefined()
    const big = `(globalThis.big = new Uint8Array(3e8).fill(1), 'x')`
    for (const engine of ['node', process.execPath]) {
      const [held, plain] = [
        await reading([engine], [PARSE, big, 1]),
        await reading([engine], [PARSE, `'x'`, 1]),
      ]
      expect(held.peak - plain.peak).toBeGreaterThan(LITTLE)
      expect(held.peak - plain.peak).toBeLessThan(4e8)
    }
  }, 60_000)

  for (const [name, row] of Object.entries(ROWS)) {
    const here = () => {
      if (existsSync(DIST)) return true
      expect(process.env.CI).toBeUndefined()
      return false
    }
    it(`${name} (node)`, async () => {
      if (!here()) return
      const r = await reading(['node', '--max-old-space-size=250'], row)
      expect(r.error).toBeUndefined()
    }, 90_000)
    it(`${name} (Bun)`, async () => {
      if (!here()) return
      // Noise only adds to a peak: when Bun collects, and its threads. `JSON.parse` of names never closed read
      // 109 to 172 MB over the plain one in 250 pairs (2026-12-31), so one pair in seven was over the line,
      // and stopped a release. What a call does use is there every time: the lowest of up to five is judged.
      let least = Infinity
      for (let i = 0; i < 5 && least >= LITTLE; i++) {
        const r = await reading([process.execPath], row)
        const plain = await reading(
          [process.execPath],
          [PARSE, `(${row[1]}).replace(/[^]/g, 'x')`, row[2]]
        )
        expect(r.error).toBeUndefined()
        least = Math.min(least, r.peak - plain.peak)
      }
      expect(least).toBeLessThan(LITTLE)
    }, 90_000)
  }
})
