/**
 * A build-time flag folds away (#4924, from tosijs-native's finding 37).
 *
 * An app passed `define: { SHOTS: 'false' }` to Bun.build and guarded debug code with
 * `if (SHOTS)`. TJS emitted `if (__tjs.toBool(SHOTS))`, a call, so after the define the
 * minifier saw `if (toBool(false))` and could not fold it: the branch shipped in every build,
 * and so did every module only that branch referenced.
 *
 * The module has a second reason to stay: an emitted TJS module does work at load (it builds
 * its runtime, attaches `fn.__tjs` metadata), so a bundler keeps any TJS module that is
 * imported, used or not, unless the package declares `"sideEffects": false`. With that, and
 * the branch folded, the module goes. Emitting modules a bundler can drop on its own is the
 * follow-up (#4936).
 *
 * A test-context identifier the module never declares is now emitted as
 * `(typeof X === 'boolean' ? X : __tjs.toBool(X))`: the same value, and a constant once `X` is.
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { tjs } from './index'
import { createRuntime } from './runtime'
import { tjsPlugin } from '../bun-plugin/build-plugin'

const BODY = `const r = []
  if (FLAG) r.push('if')
  if (!FLAG) r.push('not')
  r.push(FLAG ? 'then' : 'else')
  let n = 0
  while (FLAG && n < 1) { n++; r.push('while') }
  return r.join(',')`

describe('a free identifier in a test is emitted so a define folds it', () => {
  // Separate modules: a name declared ANYWHERE in a module is not folded anywhere in it.
  const free = tjs(
    `function free() {\n  ${BODY}\n}\nfunction start() {\n  FLAG ? go() : 0\n}\n`
  ).code
  const bound = tjs(`function bound(FLAG) {\n  ${BODY}\n}\n`).code
  const body = (code: string, name: string) => {
    const at = code.indexOf(`function ${name}(`)
    return code.slice(at, code.indexOf('\n}', at))
  }

  it('folds a name the module never declares, but not at a statement start', () => {
    expect(
      body(free, 'free').match(/\(typeof FLAG === 'boolean' \? FLAG :/g)?.length
    ).toBe(4)
    // `(typeof …` would begin the statement, and continue a previous line with no `;`.
    expect(body(free, 'start')).toContain('__tjs.toBool(FLAG) ?')
    expect(body(free, 'start')).not.toContain('typeof FLAG')
  })

  it('leaves a declared name alone', () => {
    expect(body(bound, 'bound')).not.toContain('typeof FLAG')
    expect(body(bound, 'bound')).toContain('__tjs.toBool(FLAG)')
  })

  it('means exactly what toBool means, for every kind of value', () => {
    const saved = (globalThis as any).__tjs
    ;(globalThis as any).__tjs = createRuntime()
    try {
      const values: unknown[] = [
        true,
        false,
        new Boolean(false),
        new Boolean(true),
        0,
        1,
        '',
        'x',
        new String(''),
        new Number(0),
        null,
        undefined,
        NaN,
        {},
        [],
      ]
      const viaBound = new Function(`${bound}\nreturn bound`)()
      for (const v of values) {
        const viaFree = new Function('FLAG', `${free}\nreturn free`)(v)
        expect([String(v), viaFree()]).toEqual([String(v), viaBound(v)])
      }
      // The case that matters: a boxed false is false in TJS, and stays so.
      expect(
        new Function('FLAG', `${free}\nreturn free`)(new Boolean(false))()
      ).toBe('not,else')
    } finally {
      ;(globalThis as any).__tjs = saved
    }
  })
})

describe('Bun.build with a define drops the branch and what only it imports', () => {
  // A directory per package.json: Bun.build caches what it read of one within a process.
  const roots: string[] = []
  const project = (sideEffects: boolean) => {
    const root = mkdtempSync(join(tmpdir(), 'tjs-define-fold-'))
    roots.push(root)
    if (sideEffects)
      writeFileSync(
        join(root, 'package.json'),
        JSON.stringify({ name: 'app', sideEffects: false })
      )
    writeFileSync(
      join(root, 'shots.tjs'),
      `export function runShots(n: 0): 1 { return n + 1 }\n`
    )
    writeFileSync(
      join(root, 'app.tjs'),
      `import { runShots } from './shots.tjs'
export function main(x: 0): 0 { return x * 2 }
if (SHOTS) { console.log('SHOTS-ONLY', runShots(1)) }
console.log(main(2))
`
    )
    return root
  }
  let plain = ''
  let declared = ''
  beforeAll(() => {
    plain = project(false)
    declared = project(true)
  })
  afterAll(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true })
  })

  const build = async (root: string, shots: 'true' | 'false') => {
    const r = await Bun.build({
      entrypoints: [join(root, 'app.tjs')],
      minify: true,
      define: { SHOTS: shots },
      plugins: [tjsPlugin({ sharedPrelude: true })],
    })
    expect(r.success).toBe(true)
    return r.outputs[0].text()
  }

  it('SHOTS false: the branch folds away', async () => {
    expect(await build(plain, 'false')).not.toContain('SHOTS-ONLY')
  })

  it('SHOTS false, sideEffects: false: shots.tjs goes too, since only the branch used it', async () => {
    const out = await build(declared, 'false')
    expect(out).not.toContain('SHOTS-ONLY')
    expect(out).not.toContain('shots.tjs')
  })

  it('SHOTS true: both are there (the apparatus: the probe can see them)', async () => {
    const out = await build(declared, 'true')
    expect(out).toContain('SHOTS-ONLY')
    expect(out).toContain('shots.tjs')
  })

  it('KNOWN (#4936): without sideEffects, an imported TJS module stays, used or not', async () => {
    // When this fails, emitted modules have become droppable on their own: delete the
    // sideEffects advice in guides/running-tjs.md and this row.
    expect(await build(plain, 'false')).toContain('shots.tjs')
  })
})
