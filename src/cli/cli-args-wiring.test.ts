/**
 * Every flag a command DECLARES is a flag it READS (#4619).
 *
 * `src/cli/args.ts` refuses a flag a command does not declare, and the dispatch in `tjs.ts`
 * is typed by the same table, so reading an undeclared flag is a compile error. That covers
 * one direction. The other is a flag declared in the table and never read by the command:
 * the parser accepts it, the command ignores it, and a user who typed it gets exactly the
 * behaviour #4619 reported (a flag silently doing nothing), now with the parser's blessing.
 *
 * So this PARSES `tjs.ts` (TypeScript's parser, not a regex) and requires each `case` of the
 * dispatch to read exactly the flags its row declares, as `inv.flags.<name>`, and the flags
 * object to be read in no other way (no spread, no computed key, no passing it on whole),
 * since a read this cannot see is a read it cannot vouch for. It also pins that nothing in
 * the CLI reads argv except through `parseArgs`.
 */
import { describe, it, expect } from 'bun:test'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { COMMANDS } from './args'

const TJS = join(import.meta.dir, 'tjs.ts')

/** `case '<command>':` → the `inv.flags.<name>` reads inside it, for the dispatch switch. */
function readsByCase(file: string): {
  reads: Map<string, Set<string>>
  stray: string[]
} {
  const src = readFileSync(file, 'utf8')
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true)
  const reads = new Map<string, Set<string>>()
  const stray: string[] = []
  const at = (n: ts.Node) =>
    `line ${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1}`

  const isFlagsObject = (n: ts.Node) =>
    ts.isPropertyAccessExpression(n) && n.getText() === 'inv.flags'

  function visit(n: ts.Node, command: string | undefined): void {
    if (
      ts.isCaseClause(n) &&
      ts.isStringLiteral(n.expression) &&
      ts.isSwitchStatement(n.parent.parent) &&
      n.parent.parent.expression.getText() === 'inv.command'
    ) {
      command = n.expression.text
      if (!reads.has(command)) reads.set(command, new Set())
    }
    if (isFlagsObject(n)) {
      const parent = n.parent
      if (
        ts.isPropertyAccessExpression(parent) &&
        parent.expression === n &&
        command !== undefined
      )
        reads.get(command)!.add(parent.name.text)
      else stray.push(`${at(n)}: ${parent.getText()}`)
    }
    ts.forEachChild(n, (c) => visit(c, command))
  }
  visit(sf, undefined)
  return { reads, stray }
}

describe('the dispatch reads exactly the flags each command declares', () => {
  const { reads, stray } = readsByCase(TJS)

  it('found the dispatch — apparatus', () => {
    // A rename of `inv` or of the switch would otherwise leave every row below vacuous.
    expect([...reads.keys()].sort()).toEqual(Object.keys(COMMANDS).sort())
    const total = [...reads.values()].reduce((n, s) => n + s.size, 0)
    expect(total).toBeGreaterThan(5)
  })

  it('the flags object is read only as inv.flags.<name>, inside a case', () => {
    expect(stray).toEqual([])
  })

  for (const [command, spec] of Object.entries(COMMANDS)) {
    it(`tjs ${command}: declared == read`, () => {
      const declared = [...(spec.flags as readonly string[])].sort()
      const read = [...(reads.get(command) ?? [])].sort()
      expect(read).toEqual(declared)
    })
  }
})

describe('nothing reads argv except through parseArgs', () => {
  it('tjs.ts reads process.argv once, as the argument to parseArgs', () => {
    const src = readFileSync(TJS, 'utf8')
    const sf = ts.createSourceFile(TJS, src, ts.ScriptTarget.Latest, true)
    let sites = 0
    const visit = (n: ts.Node): void => {
      if (ts.isPropertyAccessExpression(n) && n.getText() === 'process.argv')
        sites++
      ts.forEachChild(n, visit)
    }
    visit(sf)
    expect(sites).toBe(1)
    expect(src).toMatch(/parseArgs\(process\.argv\.slice\(2\)\)/)
  })

  it('no command module reads process.argv', () => {
    const dir = join(import.meta.dir, 'commands')
    const offenders = readdirSync(dir)
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
      .filter((f) =>
        readFileSync(join(dir, f), 'utf8').includes('process.argv')
      )
    expect(offenders).toEqual([])
  })
})
