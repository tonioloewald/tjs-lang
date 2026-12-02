/**
 * The truthiness lowering must never move an operand into a new function scope (#4238).
 *
 * `a && b` in native TJS used to lower to
 *
 *     ((__tjs__t)=>__tjs.toBool(__tjs__t)?(b):__tjs__t)(a)
 *
 * which puts `b` inside an arrow. That is invisible until `b` contains something whose
 * meaning depends on the enclosing function: `await` (the consumer's case — the module
 * failed to load with `Expected ":" but found ")"` while `tjs check` printed ✓) and `yield`
 * stop parsing. The same lowering also began its text with `(`, so `o && o.go()` on the line
 * after a statement with no semicolon was CALLED as an argument list (`1(...)`), and an
 * `if` inside an operand (`c && (() => { if (x) … })`) was copied unrewritten, keeping
 * JavaScript's truthiness.
 *
 * Every row here loads the emitted output as a real ES module and runs it. Parsing alone is
 * not enough (the ASI case parses and then calls a number), and running alone is not enough
 * (Bun is more tolerant than Node about module scope).
 */
import { describe, it, expect, afterAll } from 'bun:test'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'acorn'
import { tjs } from './index'
import { createRuntime } from './runtime'

const dir = mkdtempSync(join(tmpdir(), 'tjs-bool-scope-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
let seq = 0

/** Transpile, require the output to parse as an ES module, then import it for real. */
async function load(src: string): Promise<any> {
  const { code } = tjs(src, { runTests: false })
  expect(() =>
    parse(code, { ecmaVersion: 'latest', sourceType: 'module' })
  ).not.toThrow()
  // A fresh DIRECTORY per module: Bun's resolver caches a directory's listing, so a second
  // file written into a directory it has already read is "not found".
  const file = join(mkdtempSync(join(dir, `m${seq++}-`)), 'mod.mjs')
  writeFileSync(file, code)
  return import(file)
}

/** The same, with the shared runtime installed (the other `__tjs` the output can bind). */
async function loadShared(src: string): Promise<any> {
  const prev = (globalThis as any).__tjs
  ;(globalThis as any).__tjs = createRuntime()
  try {
    return await load(src)
  } finally {
    ;(globalThis as any).__tjs = prev
  }
}

const boxedFalse = () => Object(false)

describe('#4238: await inside a rewritten operand', () => {
  const SRC = `
export async function both(a, b) {
  return (await a()) && (await b())
}
export async function either(a, b) {
  return (await a()) || (await b())
}
export async function loop(ready) {
  let tries = 0
  while (tries < 3 && (await ready())) tries++
  return tries
}
export async function test(a, b) {
  if ((await a()) && (await b())) return 'in'
  return 'out'
}
export async function tern(a, b) {
  return (await a()) ? await b() : 'no'
}
export async function not(a) {
  return !(await a())
}
`
  for (const [label, loader] of [
    ['inline runtime', load],
    ['shared runtime', loadShared],
  ] as const) {
    it(`loads and runs (${label})`, async () => {
      const m = await loader(SRC)
      const t = async () => true
      const f = async () => false
      const bf = async () => boxedFalse()
      expect(await m.both(t, async () => 'B')).toBe('B')
      expect(await m.both(f, async () => 'B')).toBe(false)
      // A boxed false is FALSY in TJS, and `&&` returns the operand itself.
      const v = await m.both(bf, async () => 'B')
      expect(typeof v).toBe('object')
      expect(v.valueOf()).toBe(false)
      expect(await m.either(bf, async () => 'B')).toBe('B')
      expect(
        await m.either(
          async () => 'A',
          async () => 'B'
        )
      ).toBe('A')
      let n = 0
      expect(await m.loop(async () => ++n < 99)).toBe(3)
      expect(await m.loop(async () => boxedFalse())).toBe(0)
      expect(await m.test(t, bf)).toBe('out')
      expect(await m.test(t, t)).toBe('in')
      expect(await m.tern(bf, async () => 'yes')).toBe('no')
      expect(await m.not(bf)).toBe(true)
    })
  }

  it('the right operand is awaited only when needed', async () => {
    const m = await load(SRC)
    let calls = 0
    const b = async () => {
      calls++
      return 'B'
    }
    await m.both(async () => boxedFalse(), b)
    await m.either(async () => 'A', b)
    expect(calls).toBe(0)
  })
})

describe('#4238: the rest of the class — yield, arguments, this, super, new.target', () => {
  it('yield inside the right operand (generators)', async () => {
    const m = await load(`
export function* g(a) {
  const x = a || (yield 'asked')
  const y = a && (yield 'again')
  return [x, y]
}`)
    const it1 = m.g(boxedFalse())
    expect(it1.next().value).toBe('asked')
    // `a && …` with a boxed false short-circuits to `a` without yielding again.
    const done = it1.next('given')
    expect(done.done).toBe(true)
    expect(done.value[0]).toBe('given')
    expect(done.value[1].valueOf()).toBe(false)
  })

  it('async generators: await and yield together', async () => {
    const m = await load(`
export async function* ag(a) {
  yield (await a) && (await Promise.resolve('R'))
}`)
    const r = await m.ag(Promise.resolve(true)).next()
    expect(r.value).toBe('R')
  })

  it('arguments, this, new.target and super keep their meaning', async () => {
    const m = await load(`
export function args(a) {
  return a && arguments[1]
}
export function self() {
  return this && this.tag
}
export function Made() {
  this.viaNew = new.target && 'new'
}
class Base { get tag() { return 'base' } }
export class Child extends Base {
  get tag() { return super.tag && 'child:' + super.tag }
  either(x) { return x || super.tag }
}
`)
    expect(m.args(true, 'second')).toBe('second')
    expect(m.args(boxedFalse(), 'second').valueOf()).toBe(false)
    expect(m.self.call({ tag: 'T' })).toBe('T')
    expect(new m.Made().viaNew).toBe('new')
    expect(new m.Child().tag).toBe('child:base')
    expect(new m.Child().either(boxedFalse())).toBe('base')
  })

  it('top-level await in a module', async () => {
    const m = await load(`
const ok = (await Promise.resolve(Object(false))) || (await Promise.resolve('fallback'))
export const result = ok
`)
    expect(m.result).toBe('fallback')
  })
})

describe('a rewritten operand is not a new statement start (ASI)', () => {
  // The old lowering began with `(`, so with no semicolon on the line before, the whole
  // thing became the ARGUMENT LIST of the previous expression: `let n = 1\n((…)=>…)(o)`
  // is `1(…)`, a TypeError at run time. Semicolon-free style is this repo's own.
  it('`o && o.go()` after a line with no semicolon', async () => {
    const m = await load(`
export function asi(o) {
  let n = 1
  o && o.go()
  return n
}
export function asi2(o) {
  let n = 1
  o || o.go()
  return n
}`)
    let went = 0
    expect(m.asi({ go: () => went++ })).toBe(1)
    expect(went).toBe(1)
    // A boxed false is falsy, so `||` evaluates its right operand.
    expect(m.asi2(Object.assign(boxedFalse(), { go: () => went++ }))).toBe(1)
    expect(went).toBe(2)
    expect(m.asi2({ go: () => went++ })).toBe(1)
    expect(went).toBe(2)
  })
})

describe('statements inside a rewritten operand are rewritten too', () => {
  it('`if` inside an arrow inside `&&`, `?:`, `!` and `Boolean()`', async () => {
    const m = await load(`
const pick = () => { if (Object(false)) return 'bad'; return 'good' }
export function inAnd(c) { const g = c && (() => { if (Object(false)) return 'bad'; return 'good' }); return g() }
export function inTern(c) { const g = c ? (() => { while (Object(false)) return 'bad'; return 'good' }) : pick; return g() }
export function inNot() { return !(() => { if (Object(false)) return 1; return 0 })() }
export function inBool() { return Boolean((() => { for (;Object(false);) return 1; return 0 })()) }
`)
    expect(m.inAnd(true)).toBe('good')
    expect(m.inTern(true)).toBe('good')
    expect(m.inNot()).toBe(true)
    expect(m.inBool()).toBe(false)
  })
})

describe('exact `&&` / `||` semantics', () => {
  it('left evaluated once, right only when needed, value is the operand', async () => {
    const m = await load(`
export function run(log, a, b) {
  const L = () => (log.push('L'), a)
  const R = () => (log.push('R'), b)
  return { and: L() && R(), or: L() || R() }
}`)
    const cases: Array<[unknown, unknown, string[]]> = [
      [true, 'b', ['L', 'R', 'L']],
      [0, 'b', ['L', 'L', 'R']],
      [boxedFalse(), 'b', ['L', 'L', 'R']],
      [Object(true), 'b', ['L', 'R', 'L']],
      [null, 'b', ['L', 'L', 'R']],
      ['', 0, ['L', 'L', 'R']],
    ]
    for (const [a, b, order] of cases) {
      const log: string[] = []
      const r = m.run(log, a, b)
      expect(log).toEqual(order)
      const truthy = order[1] === 'R'
      expect(r.and).toBe(truthy ? b : a)
      expect(r.or).toBe(truthy ? a : b)
    }
  })

  it('an asCompared hook that itself uses `||` cannot corrupt the outer operand', async () => {
    // The lowering remembers the left operand while `toBool` runs, and `toBool` can run user
    // code (`asCompared`). If that code evaluates its own `||` in the same module, the outer
    // expression must still return ITS operand.
    const m = await load(`
class Flag {
  constructor(on, n) { this.on = on; this.n = n }
  asCompared() { const fallback = this.n || 'none'; return fallback ? this.on : this.on }
}
export function and(on) { const f = Flag(on, 0); return f && 'right' }
export function or(on) { const f = Flag(on, 0); return f || 'right' }
export { Flag }
`)
    const a = m.and(false)
    expect(a).toBeInstanceOf(m.Flag)
    expect(m.and(true)).toBe('right')
    expect(m.or(false)).toBe('right')
    expect(m.or(true)).toBeInstanceOf(m.Flag)
  })

  it('`??`, nested `&&`/`||`/`?:`/`!` combinations', async () => {
    const m = await load(`
export function f(a, b, c) {
  return [
    a ?? b,
    a && b || c,
    a || b && c,
    (a || b) && c,
    !a && b,
    !(a && b) || c,
    a ? b && c : c || a,
    (a && b) ?? c,
    a && (b ?? c),
  ]
}`)
    const T = (v: unknown) => createRuntime().toBool(v) as unknown as boolean
    const and = (x: unknown, y: () => unknown) => (T(x) ? y() : x)
    const or = (x: unknown, y: () => unknown) => (T(x) ? x : y())
    const pool = [0, 1, '', 'x', null, undefined, boxedFalse(), Object(true)]
    for (const a of pool)
      for (const b of pool)
        for (const c of pool) {
          const want = [
            a ?? b,
            or(
              and(a, () => b),
              () => c
            ),
            or(a, () => and(b, () => c)),
            and(
              or(a, () => b),
              () => c
            ),
            and(!T(a), () => b),
            or(!T(and(a, () => b)), () => c),
            T(a) ? and(b, () => c) : or(c, () => a),
            and(a, () => b) ?? c,
            and(a, () => b ?? c),
          ]
          expect(m.f(a, b, c)).toEqual(want)
        }
  })
})

describe('a parenthesised comma expression is ONE operand', () => {
  // A comma expression's parentheses sit outside its AST node, so copying the node into a
  // new call's argument list made it SEVERAL arguments: `Boolean((a, b))` became
  // `toBool(a, b)` (testing `a`), `(a, b) || c` passed `a` to the lowering, and
  // `(a, b) == c` became `Eq(a, b, c)`. Found by the differential test in bool-elision.
  it('Boolean(), `||`, `&&` and `==` see the LAST value', async () => {
    const m = await load(`
export function f(a, b, c) {
  return [Boolean((a, b)), (a, b) || c, (a, b) && c, (a, b) == c, (a, b) != c]
}`)
    expect(m.f(0, 1, 'c')).toEqual([true, 1, 'c', false, true])
    expect(m.f(1, 0, 0)).toEqual([false, 0, 0, true, false])
  })
})
