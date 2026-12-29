/**
 * A string a guest derives from another holds only its own characters (0.14.5 re-review 10, M1).
 *
 * Engines back a substring with its parent's storage (V8 from 13 characters, JavaScriptCore from
 * 2), so a short piece kept the whole parent alive while the heap model priced it by its own
 * length: 100 pieces of 20 characters, cut from 8M-character strings, held 800 MB under a 32 MB
 * `maxHeapBytes`. Shipped in every version to 0.14.4. Other producers were checked and need no
 * funnel: `JSON.parse` copies its values (measured on both engines), `join` and `template` build
 * new strings, `+` builds a concatenation as long as what it holds, and an atom that splits goes
 * through the same method exit. Against the old code these rows fail for 13 of the 16 slicing
 * methods and the capability return; `at`/`charAt` return one character, which never shares, and
 * `replace` builds a new string on both engines, so those rows guard without discriminating. The fix is ONE funnel (`unshareDerived`,
 * at both exits of a method call, and `unshareString` at the inbound membrane): a piece comes back
 * as a copy that shares no storage. This file holds it three ways:
 *   - every string method in the method table is classified (slicing, or why its result cannot
 *     hold more than its own characters), so a new one cannot go unclassified;
 *   - the copy is lossless (lone surrogates, control characters);
 *   - every slicing method and a capability return are measured: the heap held
 *     after gc, with the pieces live, on Bun and in a real `node` against dist/. The ceiling is
 *     generous (256 MB) so the rows measure what is HELD, not whether a run is refused.
 */
import { describe, it, expect, beforeAll } from 'bun:test'
import { transpile } from '../lang/index'
import { AgentVM } from './vm'
import { existsSync } from 'fs'
import { join } from 'path'
import { PACE_TAG, withinPace } from './pace-verdict.probe'
import {
  SLICING_STRING_METHODS,
  methodWorkDeclarations,
  unshareString,
} from './runtime'

const NEW_STRING =
  'a new string built from the receiver and arguments, at least as long as what it holds'
const RECEIVER = 'the receiver itself'
const NOT_A_STRING = 'returns a number or a boolean'
/** Every string method that is NOT in SLICING_STRING_METHODS, and why. */
const NOT_SLICING: Record<string, string> = {
  charCodeAt: NOT_A_STRING,
  codePointAt: NOT_A_STRING,
  endsWith: NOT_A_STRING,
  startsWith: NOT_A_STRING,
  includes: NOT_A_STRING,
  indexOf: NOT_A_STRING,
  lastIndexOf: NOT_A_STRING,
  localeCompare: NOT_A_STRING,
  search: NOT_A_STRING,
  isWellFormed: NOT_A_STRING,
  concat: NEW_STRING,
  repeat: NEW_STRING,
  normalize: 'the receiver, or a new normalized string',
  toLowerCase: 'the receiver, or a new string',
  toUpperCase: 'the receiver, or a new string',
  toLocaleLowerCase: 'the receiver, or a new string',
  toLocaleUpperCase: 'the receiver, or a new string',
  toWellFormed: 'the receiver, or a new string',
  toString: RECEIVER,
  valueOf: RECEIVER,
}

describe('every string method is classified', () => {
  const methods = methodWorkDeclarations()
    .filter((d) => d.where.startsWith('string.'))
    .map((d) => d.where.slice('string.'.length))
  it('the table is read (apparatus)', () => {
    expect(methods).toContain('slice')
    expect(methods).toContain('split')
  })
  it('each is slicing or listed with a reason', () => {
    expect(
      methods.filter(
        (m) => !SLICING_STRING_METHODS.has(m) && !(m in NOT_SLICING)
      )
    ).toEqual([])
  })
  it('no stale entry on either list', () => {
    expect(
      [...SLICING_STRING_METHODS].filter((m) => !methods.includes(m))
    ).toEqual([])
    expect(
      Object.keys(NOT_SLICING).filter((m) => !methods.includes(m))
    ).toEqual([])
  })
})

describe('the copy is lossless', () => {
  it('lone surrogates, control characters, astral pairs and long strings come back equal', () => {
    for (const s of [
      '',
      'a',
      'ab',
      '\uD800',
      'x\uDC00y',
      '\u0000\u001f"\\\n',
      '😀é',
      'z'.repeat(20000) + '\uD800',
    ])
      expect(unshareString(s)).toBe(s)
  })
})

/** For each producer, the expression that keeps one piece of a 4M-character receiver. Every big
 * string is FLAT (`toUpperCase` builds a new one): a slice that falls inside a short left part of
 * an unflattened concatenation shares nothing with the long part, so the first version of these
 * rows could not fail on several producers. */
const PIECE = 'ABCDEFGHIJKLMNOPQRSTU' // 21 characters: past both engines' sharing thresholds
const flat = (expr: string) => `(${expr}).toUpperCase()`
const big = (i: string) => `'x'.repeat(4000000) + ${i}`
const PRODUCERS: Record<string, { receiver: string; piece: string }> = {
  slice: {
    receiver: flat(`'${PIECE}' + ${big('i')}`),
    piece: 'r.slice(0, 21)',
  },
  substring: {
    receiver: flat(`'${PIECE}' + ${big('i')}`),
    piece: 'r.substring(0, 21)',
  },
  substr: {
    receiver: flat(`'${PIECE}' + ${big('i')}`),
    piece: 'r.substr(0, 21)',
  },
  trim: {
    // 2M spaces a side, so the parent is 4 MB like every other row's. At 8 MB, two parents kept
    // alive for a moment by a stale pointer on the stack (the engines scan it conservatively)
    // reached the 16 MB line by themselves, and the row failed one run in six with nothing
    // retained (0.14.7). Twenty parents really kept would still be 80 MB.
    receiver: flat(
      `' '.repeat(2000000) + '${PIECE}' + i + ' '.repeat(2000000)`
    ),
    piece: 'r.trim()',
  },
  trimStart: {
    receiver: flat(`' '.repeat(4000000) + '${PIECE}' + i`),
    piece: 'r.trimStart()',
  },
  trimLeft: {
    receiver: flat(`' '.repeat(4000000) + '${PIECE}' + i`),
    piece: 'r.trimLeft()',
  },
  trimEnd: {
    receiver: flat(`'${PIECE}' + i + ' '.repeat(4000000)`),
    piece: 'r.trimEnd()',
  },
  trimRight: {
    receiver: flat(`'${PIECE}' + i + ' '.repeat(4000000)`),
    piece: 'r.trimRight()',
  },
  split: {
    receiver: flat(`'${PIECE},' + ${big('i')}`),
    piece: "r.split(',')[0]",
  },
  match: {
    receiver: flat(`'${PIECE}' + ${big('i')}`),
    piece: 'r.match(/A[A-U]+/)[0]',
  },
  replace: {
    receiver: flat(`'${PIECE}' + ${big('i')}`),
    piece: "r.replace(/X+/, '')",
  },
  replaceAll: {
    receiver: flat(`'${PIECE}' + ${big('i')}`),
    piece: "r.replaceAll('X', '')",
  },
  padStart: {
    receiver: `'ab' + i`,
    piece: `r.padStart(30, ${flat(big("'f'"))})`,
  },
  padEnd: { receiver: `'ab' + i`, piece: `r.padEnd(30, ${flat(big("'f'"))})` },
  at: { receiver: flat(big('i')), piece: 'r.at(0)' },
  charAt: { receiver: flat(big('i')), piece: 'r.charAt(0)' },
}
const methodProgram = ({
  receiver,
  piece,
}: {
  receiver: string
  piece: string
}) =>
  `function f() {
  const keep = []
  let i = 0
  while (i < 20) {
    const r = ${receiver}
    const p = ${piece}
    keep.push(p)
    i = i + 1
  }
  storeSet({ key: 'probe', value: keep.length })
  return { n: keep.length }
}`
/** A capability return: the host hands back a piece of a 4M-character string, 20 times. */
const RETURN_PROGRAM = `function f() {
  const keep = []
  let i = 0
  while (i < 20) {
    const p = storeGet({ key: 'piece' })
    keep.push(p)
    i = i + 1
  }
  storeSet({ key: 'probe', value: keep.length })
  return { n: keep.length }
}`
// (The run arguments are copied the same way, but no row can show it: the host's own `args`
// keep their parents alive for the whole run, whatever the guest holds.)

describe('a producer never covers this list by accident', () => {
  it('every slicing method has a retention row', () => {
    expect(
      [...SLICING_STRING_METHODS].filter((m) => !(m in PRODUCERS))
    ).toEqual([])
  })
})

/** The rows, as one script either engine can run (Bun in this process, Node against dist/). */
const script = (lang: string, vm: string, gc: string) => `
  const { transpile } = await import(${JSON.stringify(lang)})
  const { AgentVM } = await import(${JSON.stringify(vm)})
  const gc = () => { ${gc} }
  const scrub = (depth) => (depth > 0 ? scrub(depth - 1) + Math.random() : 0)
  const cases = ${JSON.stringify({
    ...Object.fromEntries(
      Object.entries(PRODUCERS).map(([m, p]) => [m, methodProgram(p)])
    ),
    'a capability return': RETURN_PROGRAM,
  })}
  const out = {}
  for (const [name, src] of Object.entries(cases)) {
    let held = -1
    const store = {
      get: async () => ('${PIECE}' + 'x'.repeat(4000000) + Math.random()).toUpperCase().slice(0, 21),
      // The least of many: what a piece really holds is there after every collection, and what it
      // doesn't can outlive a few on Bun (settled-heap.probe.ts, which this is as text).
      set: async () => {
        held = Infinity
        for (let i = 0; i < 40 && held - before > 8e6; i++) {
          scrub(500); gc(); gc()
          held = Math.min(held, process.memoryUsage().heapUsed)
          await new Promise((r) => setTimeout(r, i))
        }
      },
    }
    const args = {}
    gc(); gc()
    const before = process.memoryUsage().heapUsed
    const r = await new AgentVM().run(transpile(src).ast, args, {
      fuel: 1e8, maxHeapBytes: 256 * 1024 * 1024, timeoutMs: 120000, capabilities: { store },
    })
    out[name] = { error: r.error?.message, heldMB: (held - before) / 1e6 }
  }
  console.log(JSON.stringify(out))
`
const NAMES = [...Object.keys(PRODUCERS), 'a capability return']

for (const engine of ['bun', 'node'] as const)
  describe(`pieces hold only their own characters (${engine})`, () => {
    const root = join(import.meta.dir, '..', '..')
    const dist = join(root, 'dist', 'tjs-vm-ast.js')
    const lang = join(root, 'dist', 'tjs-lang.js')
    let results: Record<string, any> = {}
    let failure = ''
    beforeAll(async () => {
      if (engine === 'node' && !existsSync(dist)) return
      const src =
        engine === 'bun'
          ? script(
              join(root, 'src', 'lang', 'index.ts'),
              join(root, 'src', 'vm', 'vm.ts'),
              'Bun.gc(true)'
            )
          : script(lang, dist, 'globalThis.gc()')
      const args =
        engine === 'bun'
          ? ['bun', '-e', src]
          : ['node', '--expose-gc', '--input-type=module', '-e', src]
      const proc = Bun.spawn(args, {
        cwd: root,
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 300_000,
        killSignal: 'SIGKILL',
      })
      const out = await new Response(proc.stdout).text()
      const err = await new Response(proc.stderr).text()
      await proc.exited
      const line = out.trim().split('\n').pop() ?? ''
      if (line.startsWith('{')) results = JSON.parse(line)
      else failure = err.slice(0, 800)
    }, 360_000)
    for (const name of NAMES)
      it(name, () => {
        if (engine === 'node' && !existsSync(dist)) {
          // dist/ is built before the tests in CI; a skip there would read as a pass
          expect(process.env.CI).toBeUndefined()
          return
        }
        expect(failure).toBe('')
        const r = results[name]
        expect(r.error).toBeUndefined()
        // 20 pieces that kept their parents would hold ~80 MB; their own characters, ~1 KB
        expect({ name, heldMB: r.heldMB, ok: r.heldMB < 16 }).toMatchObject({
          ok: true,
        })
      })
  })

/**
 * What the copy COSTS, counted in fuel with no clock (0.14.7 second re-review, R3-M1).
 *
 * A copy of text JSON writes with six-character escapes (a lone surrogate, a control character
 * with no short escape) is slow, and is charged for. The first version of that charge took any
 * control character and any surrogate, so a newline, a tab or an emoji tripled what a slice
 * cost, and no pace test saw it: a price that is too HIGH reads green on every clock. These
 * rows hold both directions. Five texts of one length and one shape, four calls each.
 */
describe('what the copy of a derived string costs', () => {
  const BODY = 9_996 // divisible by every unit's length below
  const text = (unit: string) => {
    const body = unit.repeat(BODY / unit.length)
    return 'Q' + body + '|' + body + ' '.repeat(10)
  }
  const at = (code: number) => String.fromCodePoint(code)
  const ORDINARY: Record<string, string> = {
    'new lines, tabs and returns': text('x\n\t\r' + at(8) + at(12)),
    emoji: text(at(0x1f600)),
    'accents and CJK': text(at(0xe9) + at(0x4e00)),
  }
  const SLOW: Record<string, string> = {
    'lone surrogates': text(at(0xd800)),
    'a control character with no short escape': text(at(1)),
    'one lone surrogate among letters': text('x'.repeat(5) + at(0xdc00)),
  }
  const CALLS = [
    'r0.slice(1)',
    'r0.trimEnd()',
    "r0.split('|')",
    "r0.replace('Q', 'q')",
  ]
  const fuelOf = async (call: string, r0: string) => {
    const r = await new AgentVM().run(
      transpile(`function f({ r0 }) { const y = ${call}; return { n: 1 } }`)
        .ast,
      { r0 },
      { fuel: 1e6 }
    )
    expect(r.error).toBeUndefined()
    return r.fuelUsed
  }
  const plain = text('x')

  it('the texts are one length, so only what they hold differs', () => {
    for (const t of [...Object.values(ORDINARY), ...Object.values(SLOW)])
      expect(t.length).toBe(plain.length)
  })

  for (const call of CALLS) {
    it(`${call}: ordinary text costs what plain letters cost`, async () => {
      const base = await fuelOf(call, plain)
      for (const [name, t] of Object.entries(ORDINARY))
        expect([name, await fuelOf(call, t)]).toEqual([name, base])
    })

    it(`${call}: text that is slow to copy pays for it`, async () => {
      const base = await fuelOf(call, plain)
      // nearly the whole text is copied by each call, at seven units (0.0007 fuel) a character
      const surcharge = plain.length * 0.0007 * 0.9
      for (const [name, t] of Object.entries(SLOW)) {
        const extra = (await fuelOf(call, t)) - base
        expect({ name, extra, paid: extra >= surcharge }).toMatchObject({
          paid: true,
        })
      }
    })
  }
})

/**
 * The other place a string is copied: a capability's RETURN, by the membrane (0.14.7 second
 * re-review, R3-M3). The slice path was charged for a slow copy and this one was not, so a
 * `storeGet` loop over a million lone surrogates ran at 3.7 times the pace on Node. Counted
 * rows hold the charge in both directions, and pace rows hold it to the clock on both engines.
 */
describe('what the copy of a capability return costs', () => {
  const at = (code: number) => String.fromCodePoint(code)
  const LENGTH = 20_000
  const of = (unit: string) => unit.repeat(LENGTH / unit.length)
  const AST = transpile(
    `function f() { const v = storeGet({ key: 'k' }); return { n: v.length } }`
  ).ast
  const fuelOf = async (returned: unknown) => {
    const r = await new AgentVM().run(
      AST,
      {},
      {
        fuel: 1e6,
        capabilities: {
          store: { get: async () => returned, set: async () => {} },
        },
      }
    )
    expect(r.error).toBeUndefined()
    return r.fuelUsed
  }
  const plain = of('x')

  it('ordinary text costs what plain letters cost, alone or inside a value', async () => {
    const base = await fuelOf(plain)
    for (const unit of ['x\n\t\r', at(0x1f600), at(0xe9) + at(0x4e00)])
      expect([unit.length, await fuelOf(of(unit))]).toEqual([unit.length, base])
    const nested = await fuelOf({ rows: [plain, plain] })
    expect(await fuelOf({ rows: [of('x\n'), of(at(0x1f600))] })).toBe(nested)
  })

  it('text that is slow to copy pays for it, where it is copied', async () => {
    const base = await fuelOf(plain)
    const surcharge = LENGTH * 0.0007 * 0.99
    for (const unit of [at(0xd800), at(1), 'xxxx' + at(0xdc00)]) {
      const extra = (await fuelOf(of(unit))) - base
      expect({
        unit: unit.length,
        extra,
        paid: extra >= surcharge,
      }).toMatchObject({ paid: true })
    }
    // A string INSIDE a returned object or array is handed over as it is, not copied (only a
    // string returned by itself is), so there is no slow copy to pay for there.
    const nested = await fuelOf({ rows: [plain, plain] })
    expect(await fuelOf({ rows: [of(at(0xd800)), plain] })).toBe(nested)
  })
})

describe(`a capability return that is slow to copy keeps pace with its fuel${PACE_TAG}`, () => {
  const root = join(import.meta.dir, '..', '..')
  const dist = join(root, 'dist', 'tjs-vm-ast.js')
  const lang = join(root, 'dist', 'tjs-lang.js')
  const CEILING_US = 100
  const [K1, K2] = [2, 8]
  // code points, so the script below can rebuild the strings without carrying a megabyte
  const HOSTILE: Record<string, number> = {
    'a million lone surrogates': 0xd800,
    'a million control characters': 1,
    'a million letters (the ordinary case)': 0x78,
  }
  /** The measure, as source text: the same code here and in a real `node`. */
  const measure = (langPath: string, vmPath: string) => `
    const { transpile } = await import(${JSON.stringify(langPath)})
    const { AgentVM } = await import(${JSON.stringify(vmPath)})
    const program = (k) => 'function f() { let n = 0; let j = 0; while (j < ' + k + ') { const v = storeGet({ key: "k" }); n = n + v.length; j = j + 1 } return { n } }'
    const out = {}
    for (const [name, code] of Object.entries(${JSON.stringify(HOSTILE)})) {
      const text = String.fromCharCode(code).repeat(1000000)
      const run = async (k) => {
        const t = performance.now()
        const r = await new AgentVM().run(transpile(program(k)).ast, {}, {
          fuel: 1e9, timeoutMs: 120000,
          capabilities: { store: { get: async () => text, set: async () => {} } },
        })
        return { ms: performance.now() - t, fuel: r.fuelUsed, error: r.error?.message }
      }
      const quickest = async (k) => { let b = await run(k); for (let i = 0; i < 2; i++) { const r = await run(k); if (r.ms < b.ms) b = r } return b }
      await run(${K1})
      out[name] = { r1: await quickest(${K1}), r2: await quickest(${K2}) }
    }
    console.log(JSON.stringify(out))
  `
  const spawnMeasure = async (cmd: string[]) => {
    const proc = Bun.spawn(cmd, {
      cwd: root,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 240_000,
      killSignal: 'SIGKILL',
    })
    const out = await new Response(proc.stdout).text()
    const err = await new Response(proc.stderr).text()
    await proc.exited
    const line = out.trim().split('\n').pop() ?? ''
    return line.startsWith('{')
      ? { results: JSON.parse(line), failure: '' }
      : { results: {}, failure: err.slice(0, 800) }
  }
  const judge = (engine: string, name: string, r: any) => {
    expect([engine, name, r.r1.error, r.r2.error]).toEqual([
      engine,
      name,
      undefined,
      undefined,
    ])
    const usPerFuel = ((r.r2.ms - r.r1.ms) * 1000) / (r.r2.fuel - r.r1.fuel)
    expect({
      engine,
      name,
      usPerFuel,
      ok: withinPace(usPerFuel, CEILING_US),
    }).toMatchObject({ ok: true })
  }

  for (const engine of ['bun', 'node'] as const)
    describe(engine === 'bun' ? 'on Bun' : 'on Node, against dist/', () => {
      let got: { results: Record<string, any>; failure: string }
      beforeAll(async () => {
        if (engine === 'node' && !existsSync(dist)) return
        got = await spawnMeasure(
          engine === 'bun'
            ? [
                process.execPath,
                '-e',
                measure(
                  join(root, 'src', 'lang', 'index.ts'),
                  join(root, 'src', 'vm', 'vm.ts')
                ),
              ]
            : ['node', '--input-type=module', '-e', measure(lang, dist)]
        )
      }, 300_000)
      for (const name of Object.keys(HOSTILE))
        it(name, () => {
          if (engine === 'node' && !existsSync(dist)) {
            // dist/ is built before the tests in CI; a skip there would read as a pass
            expect(process.env.CI).toBeUndefined()
            return
          }
          expect(got.failure).toBe('')
          judge(engine, name, got.results[name])
        })
    })
})
