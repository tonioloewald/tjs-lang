/**
 * Every field of a run's result is a door from the VM to the host, and each is bounded (0.14.5
 * re-review 3, F2).
 *
 * The result was bounded and the trace was not: with `trace: true` a host received live guest
 * values that expanded to gigabytes for a few fuel. So the doors are ENUMERATED from the type:
 * this parses `RunResult` in runtime.ts, and a field nobody classified fails here by name.
 */
import { describe, it, expect } from 'bun:test'
import ts from 'typescript'
import { readFileSync } from 'fs'
import { join } from 'path'

const DOORS: Record<string, string> = {
  result:
    'JsonMeasure at the result door (vm.ts): a cycle refused, what sharing adds paid for by the remaining fuel, under the longest host string; merge hazards refused',
  trace:
    'JsonMeasure across events as ONE value (vm.ts): cut at the first event that would break the result rules, with a warning',
  error:
    'an AgentError: strings, bounded by the heap that held them (a guest Error message is not capped further)',
  warnings:
    'strings, each charged to the heap as it is kept (holdForRun), so their total is bounded by maxHeapBytes',
  fuelUsed: 'a number the VM computes',
}

function runResultFields(): string[] {
  const path = join(import.meta.dir, 'runtime.ts')
  const sf = ts.createSourceFile(
    path,
    readFileSync(path, 'utf8'),
    ts.ScriptTarget.Latest,
    true
  )
  const out: string[] = []
  sf.forEachChild((n) => {
    if (ts.isInterfaceDeclaration(n) && n.name.text === 'RunResult')
      for (const m of n.members)
        if (ts.isPropertySignature(m) && m.name) out.push(m.name.getText(sf))
  })
  return out
}

describe('every RunResult field is a bounded door to the host', () => {
  const fields = runResultFields()
  it('the type is read (apparatus)', () => {
    expect(fields).toContain('result')
    expect(fields).toContain('trace')
  })
  it('every field is classified', () => {
    expect(fields.filter((f) => !(f in DOORS))).toEqual([])
  })
  it('no stale entry', () => {
    expect(Object.keys(DOORS).filter((f) => !fields.includes(f))).toEqual([])
  })
})
