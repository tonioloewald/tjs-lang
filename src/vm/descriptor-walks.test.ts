/**
 * The VM reads a guest object's properties one descriptor at a time (0.14.4 security review L9).
 * `Object.getOwnPropertyDescriptors(v)` builds a descriptor per key and a dictionary of them,
 * about ten times the bytes a walk counts, in one synchronous call no ceiling sees, and cannot
 * stop early: the heap walks held +258 MB peak for a million-key object under a 64 MB ceiling.
 * Parsed, so a new bulk read fails here by line.
 */
import { describe, it, expect } from 'bun:test'
import ts from 'typescript'
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { BATTERY_ATOM_FILES } from './battery-atom-files.probe'

describe('no bulk descriptor reads in the VM', () => {
  it('Object.getOwnPropertyDescriptors is never called in src/vm or the battery atoms', () => {
    const found: string[] = []
    const files = [
      ...(readdirSync(import.meta.dir, { recursive: true }) as string[]).filter(
        (f) =>
          f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.endsWith('.d.ts')
      ),
      // host atoms since 0.15, and still handed a guest's values
      ...BATTERY_ATOM_FILES,
    ]
    expect(files).toContain('runtime.ts') // apparatus
    expect(files).toContain('../batteries/atoms.ts')
    for (const f of files) {
      const src = readFileSync(join(import.meta.dir, f), 'utf8')
      const sf = ts.createSourceFile(f, src, ts.ScriptTarget.Latest, true)
      const visit = (n: ts.Node) => {
        if (
          ts.isCallExpression(n) &&
          /(^|\.)getOwnPropertyDescriptors$/.test(n.expression.getText(sf))
        )
          found.push(
            `${f}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`
          )
        ts.forEachChild(n, visit)
      }
      visit(sf)
    }
    expect(found).toEqual([])
  })
})
