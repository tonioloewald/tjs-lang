/**
 * URL pattern matching for the page endpoint: what it matches, and that its time is in
 * proportion to the path.
 */
import { describe, it, expect } from 'bun:test'
import { readFileSync, readdirSync } from 'fs'
import { join } from 'path'
import { matchUrlPattern } from './routing.tjs'
import {
  blankDocComments,
  maskLiterals,
  scanLiterals,
} from '../../src/strip-comments'

describe('matchUrlPattern', () => {
  it('matches literals and extracts parameters', () => {
    expect(matchUrlPattern('/user/:id', '/user/42')).toEqual({ id: '42' })
    expect(matchUrlPattern('/api/v1/:resource/:action', '/api/v1/a/b')).toEqual(
      { resource: 'a', action: 'b' }
    )
    expect(matchUrlPattern('/user/:id', '/users/42')).toBeNull()
    expect(matchUrlPattern('/user/:id', '/user/42/extra')).toBeNull()
    expect(matchUrlPattern('/a/:x', '/a/b%20c')).toEqual({ x: 'b c' })
  })

  it('trailing slashes are not part of a path or a pattern', () => {
    for (const [pattern, path] of [
      ['/user/:id', '/user/42/'],
      ['/user/:id/', '/user/42'],
      ['/user/:id///', '/user/42//'],
      ['/', '/'],
      ['/', '///'],
      ['///', '/'],
    ])
      expect([pattern, path, matchUrlPattern(pattern, path) !== null]).toEqual([
        pattern,
        path,
        true,
      ])
    // only at the END: a slash inside is a segment
    expect(matchUrlPattern('/a/b', '/a//b')).toBeNull()
    expect(matchUrlPattern('/a', '/a/b')).toBeNull()
  })

  it('takes time in proportion to the path', () => {
    // a long run of slashes that does not end the text, the shape an end-anchored pattern is
    // slow on: well under a millisecond here at 40,000, where the pattern took over a second.
    // (Sizes chosen so that this row fails in seconds, not minutes, if the pattern comes back.)
    const time = (n: number) => {
      const path = '/a' + '/'.repeat(n) + 'b'
      const t = performance.now()
      matchUrlPattern('/user/:id', path)
      matchUrlPattern(path, '/user/42')
      return performance.now() - t
    }
    time(1_000)
    const [small, large] = [time(10_000), time(40_000)]
    expect({ small, large, quick: large < 50 }).toMatchObject({ quick: true })
  })
})

describe('the functions sources hold no pattern that retries from every character', () => {
  // Every regex literal in functions/src/*.tjs, timed on long runs of the characters it
  // mentions, alone and followed or preceded by one it does not expect: four times the input
  // may take about four times as long. (The same probe the VM's own patterns get in
  // src/vm/string-natives.test.ts; these files are deployed, and some run before any check
  // of who is calling.) Today there are none: the one there was is the loop above.
  const dir = join(import.meta.dir)
  const literalsIn = (text: string): RegExp[] => {
    // a doc comment is prose: blanked before the scanner reads the file as code
    const source = blankDocComments(text)
    return scanLiterals(source)
      .filter((lit) => lit.kind === 'regex')
      .map(
        (lit) =>
          new RegExp(
            source.slice(lit.innerStart, lit.innerEnd),
            /^[dgimsuvy]*/.exec(source.slice(lit.end))![0]
          )
      )
  }
  const sources = readdirSync(dir)
    .filter((f) => f.endsWith('.tjs'))
    .map((file) => ({ file, text: readFileSync(join(dir, file), 'utf8') }))
  const literals = sources.flatMap(({ file, text }) =>
    literalsIn(text).map((re) => ({ file, re }))
  )

  const inputs = (re: RegExp, n: number): string[] => {
    const mentioned = new Set<string>(['a', '1', '/', '.', ' ', ':', '-'])
    for (const c of re.source.replace(/\\(.)/g, '$1'))
      if (mentioned.size < 20) mentioned.add(c)
    const out: string[] = []
    for (const c of mentioned) {
      const run = c.repeat(n)
      out.push(run, run + '\u0000', '\u0000' + run)
    }
    return out
  }
  const timeOf = (re: RegExp, n: number) => {
    let worst = 0
    for (const input of inputs(re, n)) {
      const t = performance.now()
      re.lastIndex = 0
      re.test(input)
      input.replace(re, '')
      worst = Math.max(worst, performance.now() - t)
    }
    return worst
  }

  it('the scan reads every source file and finds a pattern where there is one (apparatus)', () => {
    expect(sources.length).toBeGreaterThan(5)
    expect(
      literalsIn(
        "const a = x.replace(/\\/+$/, '') // not /this/\nconst b = /^[a-z]+$/i.test(y)"
      ).map(String)
    ).toEqual(['/\\/+$/', '/^[a-z]+$/i'])
  })

  it('the probe catches a pattern that retries (apparatus)', () => {
    const slow = /\/+$/
    expect(timeOf(slow, 20_000)).toBeGreaterThan(timeOf(slow, 5_000) * 8)
  })

  it('none slows faster than its input', () => {
    const slow: string[] = []
    for (const { file, re } of literals) {
      const [small, large] = [timeOf(re, 20_000), timeOf(re, 80_000)]
      if (large > 50 && large > small * 8)
        slow.push(`${file} ${re}: ${small.toFixed(1)} -> ${large.toFixed(1)} ms`)
    }
    expect(slow).toEqual([])
  }, 120_000)

  it('a pattern built at run time is listed, with whose pattern it is', () => {
    // file -> how many `new RegExp`, and why the pattern is not a caller's to choose
    const BUILT: Record<string, { n: number; why: string }> = {
      'schema.tjs': {
        n: 1,
        why: "the `pattern` of a schema in a security rule, which only an administrator can write; the DATA it is tested on is a caller's, so a careless pattern there is the administrator's to avoid",
      },
    }
    const found: Record<string, number> = {}
    for (const { file, text } of sources) {
      const n = maskLiterals(blankDocComments(text)).split('new RegExp').length - 1
      if (n) found[file] = n
    }
    expect(found).toEqual(
      Object.fromEntries(Object.entries(BUILT).map(([f, { n }]) => [f, n]))
    )
    for (const { why } of Object.values(BUILT)) expect(why.length).toBeGreaterThan(25)
  })
})
