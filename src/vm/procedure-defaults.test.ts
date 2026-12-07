/**
 * The procedure store's defaults, and the ratio the docs give for them (0.14.5 pre-release
 * review, nit). 0.14.5 moved the ceilings from JSON characters to estimated memory (1 MB per
 * procedure, 64 MB a store) on the claim that a transpiled program estimates at a fixed multiple
 * of its JSON, so the same programs still fit. The docs said "7 to 10 times"; measured, it was 5
 * to 9. This pins the defaults and the band over every AJS example, so a change to either the
 * estimate or the defaults restates the docs.
 */
import { describe, it, expect } from 'bun:test'
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { transpile } from '../lang/core'
import { procedureBytes } from './runtime'
import {
  DEFAULT_MAX_AST_SIZE,
  DEFAULT_MAX_STORE_BYTES,
  DEFAULT_PROCEDURE_TTL,
} from './procedure-store'

describe('procedure store defaults', () => {
  it('are 1 MB a procedure, 64 MB a store, an hour', () => {
    expect(DEFAULT_MAX_AST_SIZE).toBe(1024 * 1024)
    expect(DEFAULT_MAX_STORE_BYTES).toBe(64 * 1024 * 1024)
    expect(DEFAULT_PROCEDURE_TTL).toBe(60 * 60 * 1000)
  })

  it('a transpiled program estimates at 5 to 9 times its JSON (the docs say so)', () => {
    const dir = join(import.meta.dir, '..', '..', 'guides', 'examples', 'ajs')
    const ratios: number[] = []
    for (const f of readdirSync(dir))
      for (const m of readFileSync(join(dir, f), 'utf8').matchAll(
        /```ajs[^\n]*\n([\s\S]*?)\n```/g
      )) {
        let ast: unknown
        try {
          ast = transpile(m[1]).ast
        } catch {
          continue // a fragment, or an example of a refusal
        }
        const json = JSON.stringify(ast).length
        ratios.push(procedureBytes(ast, json) / json)
      }
    ratios.sort((a, b) => a - b)
    expect(ratios.length).toBeGreaterThan(40) // apparatus
    expect(ratios[0]).toBeGreaterThanOrEqual(4.5)
    expect(ratios[ratios.length - 1]).toBeLessThanOrEqual(9.5)
    const median = ratios[ratios.length >> 1]
    expect(median).toBeGreaterThanOrEqual(6)
    expect(median).toBeLessThanOrEqual(7.5)
  })
})
