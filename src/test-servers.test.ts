/**
 * A TEST'S SERVER LISTENS ON 127.0.0.1, AND SAYS SO.
 *
 * `Bun.serve({ port: 0 })` listens on every address, and the system gives it a port that another
 * program may already hold on 127.0.0.1 alone. Both then listen, and a request to 127.0.0.1 goes to the
 * other program. A test that called its own server that way got a stranger's answers: seven tests of
 * `fetch-admission.test.ts` failed together, three times in two weeks, and stopped two release runs
 * (#5672). Asked for 127.0.0.1, the system gives a port that is free there, or refuses.
 *
 * This parses every test file for a server that names no address. It can't see one started by script
 * text that runs in another process.
 */
import { describe, expect, it } from 'bun:test'
import { readdirSync, readFileSync } from 'fs'
import { join, relative } from 'path'
import ts from 'typescript'

const ROOT = join(import.meta.dir, '..')

/** A server that names no address, and why nobody else can answer for it. */
const ALLOWED: Record<string, string> = {
  'src/cli/port.test.ts':
    'what is tested is who holds a port, on whatever address; a taken one is tried again',
  'src/use-cases/recursive-fetch.test.ts':
    'a fixed port, under the ones the system hands out, called by the name localhost, which is what its allowlists name',
}

/** The lines of `Bun.serve({ … })` calls without a `hostname`. */
function namelessServers(text: string): number[] {
  const sf = ts.createSourceFile('x.ts', text, ts.ScriptTarget.Latest, true)
  const found: number[] = []
  const visit = (n: ts.Node) => {
    if (
      ts.isCallExpression(n) &&
      n.expression.getText(sf) === 'Bun.serve' &&
      !(
        n.arguments[0] &&
        ts.isObjectLiteralExpression(n.arguments[0]) &&
        n.arguments[0].properties.some(
          (p) => p.name?.getText(sf) === 'hostname'
        )
      )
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

describe('the servers tests start', () => {
  it('apparatus: a server without an address is seen, and text about one is not', () => {
    expect(
      namelessServers(`const a = Bun.serve({ port: 0, fetch })
const b = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch })
const c = 'Bun.serve({ port: 0 })'
const d = Bun.serve(options)`)
    ).toEqual([1, 4])
  })

  it('each names its address', () => {
    const files = ['src', 'editors', 'functions', 'demo', 'bin', 'scripts']
      .map((d) => join(ROOT, d))
      .flatMap(testFiles)
    expect(files.length).toBeGreaterThan(400) // apparatus: the trees were read
    const found = files
      .map((f) => [relative(ROOT, f), namelessServers(readFileSync(f, 'utf8'))])
      .filter(([, lines]) => lines.length > 0) as Array<[string, number[]]>
    expect(found.filter(([f]) => !(f in ALLOWED))).toEqual([])
    // and an entry that names nothing is stale
    expect(
      Object.keys(ALLOWED).filter((f) => !found.some(([g]) => g === f))
    ).toEqual([])
  })

  it('and a port held on 127.0.0.1 is refused there, where it is shared on every address', () => {
    const fetch = () => new Response('')
    const held = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch })
    try {
      expect(() =>
        Bun.serve({ hostname: '127.0.0.1', port: held.port, fetch }).stop(true)
      ).toThrow()
    } finally {
      held.stop(true)
    }
  })
})
