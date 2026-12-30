/**
 * MEMORY IS MEASURED IN A PROCESS OF ITS OWN, or not at all (`own-process.probe.ts` says why).
 *
 * This holds the measure to what it should see, and parses every test file for one that reads the
 * test runner's own memory. Of a read written as text, for another process, it sees one thing: text that
 * reads `maxRSS` has to read `VmHWM` too, which is what it means on Linux.
 */
import { describe, expect, it } from 'bun:test'
import { readdirSync, readFileSync } from 'fs'
import { join, relative } from 'path'
import ts from 'typescript'
import { alone, runAlone } from './own-process.probe'

const ROOT = join(import.meta.dir, '../..')

/** The lines that read what the process they run in holds. */
function reads(text: string): number[] {
  const sf = ts.createSourceFile('x.ts', text, ts.ScriptTarget.Latest, true)
  const found: number[] = []
  const visit = (n: ts.Node) => {
    if (
      ts.isPropertyAccessExpression(n) &&
      ['rss', 'maxRSS'].includes(n.name.text)
    )
      found.push(sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1)
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return found
}

/** The lines of a program written as text that reads `maxRSS` on Linux too, where it is the parent's. */
function readsParent(text: string): number[] {
  const sf = ts.createSourceFile('x.ts', text, ts.ScriptTarget.Latest, true)
  const found: number[] = []
  const visit = (n: ts.Node) => {
    if (
      (ts.isStringLiteralLike(n) || ts.isTemplateExpression(n)) &&
      /\bmaxRSS\b/.test(n.getText(sf)) &&
      !/\bVmHWM\b/.test(n.getText(sf))
    )
      found.push(sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1)
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return found
}

const testFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.name === 'node_modules' || e.name.startsWith('.')) return []
    const path = join(dir, e.name)
    if (e.isDirectory()) return testFiles(path)
    return e.name.endsWith('.test.ts') ? [path] : []
  })

describe('memory measured in a process of its own', () => {
  const HOLD = (mb: number) => `
    globalThis.held = new Uint8Array(${mb} * 1048576).fill(1)
    return { result: held.length }`

  it('shows what was held, whatever the process that asks holds', async () => {
    // on Linux a child's maxRSS starts at its parent's: with it, this reads nothing
    const mine = new Uint8Array(400 * 1048576).fill(1)
    const r = await alone(HOLD(200))
    expect(mine.length).toBeGreaterThan(r.result)
    expect(r.grewMB).toBeGreaterThan(190)
    expect(r.grewMB).toBeLessThan(260)
  }, 20_000)

  it('shows what was held and let go of again', async () => {
    const r = await alone(
      `${HOLD(200).replace('return', 'const out =')}
      delete globalThis.held
      Bun.gc(true)
      return out`
    )
    expect(r.grewMB).toBeGreaterThan(190)
  }, 20_000)

  it('shows almost nothing for a run that does almost nothing', async () => {
    const r = await runAlone('function f() { return { n: 1 } }')
    expect(r.result).toEqual({ n: 1 })
    expect(r.grewMB).toBeLessThan(16)
  }, 20_000)

  it('ends one that never stops', async () => {
    await expect(alone('while (true);', { ms: 1000 })).rejects.toThrow(
      /no answer in 1 seconds/
    )
  }, 20_000)
})

describe('no test reads the memory of the test runner', () => {
  it('apparatus: a read is seen, and text about one is not', () => {
    expect(reads('const a = process.memoryUsage().rss')).toEqual([1])
    expect(reads('\nprocess.resourceUsage().maxRSS / 1024')).toEqual([2])
    expect(reads('const s = `process.memoryUsage().rss`')).toEqual([])
    expect(readsParent('const s = `a ${b} u.maxRSS`')).toEqual([1])
    expect(readsParent("const s = 'u.maxRSS'")).toEqual([1])
    expect(readsParent('const s = `VmHWM ${b} u.maxRSS`')).toEqual([])
    expect(readsParent('u.maxRSS')).toEqual([])
  })

  it('in src, functions/src and experiments', () => {
    const files = ['src', 'functions/src', 'experiments'].flatMap((d) =>
      testFiles(join(ROOT, d))
    )
    expect(files.length).toBeGreaterThan(200)
    const here = join(ROOT, 'src/vm/own-process.test.ts')
    const found = files.flatMap((f) => {
      const text = readFileSync(f, 'utf8')
      // this file writes such text to try the check on
      return [...reads(text), ...(f === here ? [] : readsParent(text))].map(
        (line) => `${relative(ROOT, f)}:${line}`
      )
    })
    expect(found).toEqual([])
  })
})
