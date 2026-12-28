/**
 * No place the VM looks a guest's strings or numbers up is slowed by the ones V8 hashes alike
 * (board #5971).
 *
 * V8 hashes a string that writes a whole number by the number's low bits, and a number by a fixed
 * public function, so in a native Map or Set a guest can choose keys that share one chain. Its JSON
 * parser puts short strings in a table hashed the same way. Returning a list of 16,000 ids that
 * are multiples of 65,536 took 559 ms on Node 22 against 4 for as many others, for the same fuel,
 * and it grows with the square. Bun is unaffected, so nothing in a Bun suite shows it.
 *
 * Here `guest-key-map.ts` and `json-text.ts` are held to the native answers, and every door
 * (`index-names.probe.ts`) is timed in a real `node`, bundled from this source, against the same
 * number of values that do not collide. The colliding ones are 65,536 apart, and chosen by undoing
 * V8's integer hash: a design that passed the first family failed the second (0.14.10 re-review 2).
 *
 * What it cannot see: a door the probe does not list. `native-collections.test.ts` lists every
 * native Map and Set, and `string-natives.test.ts` every JSON.parse.
 */
import { afterAll, describe, it, expect } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  GuestKeySet,
  isNumberText,
  memberIndexBytes,
  membersIndexBytes,
  NameMap,
  NameSet,
  SET_MEMBER_BYTES,
  V8_HASHED_LENGTH,
} from './guest-key-map'
import { parseJsonText } from './json-text'
import {
  collidingNumbers,
  DATA_DOORS,
  NAME_DOORS,
  patternPaces,
  v8IntegerHash,
  type Reading,
} from './index-names.probe'
import { withinPace, PACE_TAG } from './pace-verdict.probe'

const NAMES = [
  '',
  '0',
  '00',
  '1',
  '01',
  '-1',
  '+1',
  '1.0',
  '1e3',
  ' 1',
  '65536',
  'k65536',
  's65536',
  'n65536',
  'ss1',
  '\0',
  '\x0065536',
  '4294967295',
  '9999999999',
  '10000000000',
  '__proto__',
  'constructor',
  '٣',
  '\0'.repeat(V8_HASHED_LENGTH),
  '\0'.repeat(V8_HASHED_LENGTH - 10) + '1234567890',
  's'.repeat(V8_HASHED_LENGTH),
]

let seed = 7
const next = (n: number) =>
  (seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) % n

describe('keys V8 hashes badly', () => {
  it('number text is told exactly: one to ten digits', () => {
    for (const name of NAMES)
      expect([name.slice(0, 20), isNumberText(name)]).toEqual([
        name.slice(0, 20),
        /^[0-9]{1,10}$/.test(name),
      ])
    for (const other of [65536, null, undefined, {}, ['1']])
      expect(isNumberText(other)).toBe(false)
  })

  it('a NameMap and a NameSet answer as a Map and a Set do, but for order', () => {
    const map = new NameMap<number>()
    const set = new NameSet()
    const theirSet = new Set<string>()
    const theirs = new Map<string, number>()
    const sorted = (m: Iterable<unknown>) => [...m].map(String).sort()
    for (let i = 0; i < 4_000; i++) {
      const name = NAMES[next(NAMES.length)]
      const op = next(3)
      if (op === 0) expect(map.set(name, i)).toBe(map)
      if (op === 0) theirs.set(name, i)
      if (op === 1) expect(map.delete(name)).toBe(theirs.delete(name))
      expect(map.get(name)).toBe(theirs.get(name) as number)
      expect(map.has(name)).toBe(theirs.has(name))
      expect(map.size).toBe(theirs.size)
      if (op === 0) expect(set.add(name)).toBe(set)
      if (op === 0) theirSet.add(name)
      if (op === 1) expect(set.delete(name)).toBe(theirSet.delete(name))
      expect([set.has(name), set.size]).toEqual([
        theirSet.has(name),
        theirSet.size,
      ])
      if (i % 400 === 0) {
        expect(sorted(map)).toEqual(sorted(theirs))
        expect(sorted(map.entries())).toEqual(sorted(theirs.entries()))
        expect(sorted(map.keys())).toEqual(sorted(theirs.keys()))
        expect(sorted(map.values())).toEqual(sorted(theirs.values()))
        const seen: string[] = []
        map.forEach((v, k, m) => {
          expect(m).toBe(map)
          seen.push(`${k},${v}`)
        })
        expect(seen.sort()).toEqual(sorted(theirs))
        expect(sorted(set)).toEqual(sorted(theirSet))
        expect(sorted(set.keys())).toEqual(sorted(theirSet))
        expect(sorted(set.values())).toEqual(sorted(theirSet))
        expect(sorted(set.entries())).toEqual(sorted(theirSet.entries()))
        const names: string[] = []
        set.forEach((v, k, s) => {
          expect([v, s === set]).toEqual([k, true])
          names.push(v)
        })
        expect(names.sort()).toEqual(sorted(theirSet))
      }
    }
    const made = new NameMap(NAMES.map((n, i) => [n, i] as const))
    expect(sorted(made)).toEqual(
      sorted(new Map(NAMES.map((n, i) => [n, i] as const)))
    )
    map.set('5', 1).set('k', 1).clear()
    expect([map.size, map.has('5'), map.has('k')]).toEqual([0, false, false])

    set.add('5').add('k').clear()
    expect([set.size, set.has('5'), set.has('k')]).toEqual([0, false, false])
    expect(new NameSet(NAMES).size).toBe(new Set(NAMES).size)
  })

  it('a GuestKeySet tells "1" from 1, and takes -0 for 0 and NaN for NaN', () => {
    const members: unknown[] = [
      ...NAMES,
      'x'.repeat(V8_HASHED_LENGTH + 1),
      ...[0, 1, 65536, 1.5, 1e21, -1, -0, NaN, Infinity],
      ...['NaN', 'Infinity', 'n1', '1.5', null, undefined, true, 'true'],
    ]
    const ours = new GuestKeySet<unknown>()
    const theirs = new Set<unknown>()
    for (const x of members) {
      expect(ours.has(x)).toBe(theirs.has(x))
      ours.add(x)
      theirs.add(x)
      expect(ours.size).toBe(theirs.size)
    }
    expect(ours.has(-0)).toBe(true)
    for (const x of members) {
      expect(ours.delete(x)).toBe(theirs.delete(x))
      expect(ours.has(x)).toBe(false)
      expect(ours.size).toBe(theirs.size)
    }
    ours.add('5').add(5).clear()
    expect([ours.has('5'), ours.has(5), ours.size]).toEqual([false, false, 0])
  })

  it('no native key is number text, a number, or made too long to hash', () => {
    // the native collections under each of the three, read through their own fields
    const fields = (o: any): unknown[] =>
      [o.short, o.numbers, o.long].filter(Boolean).flatMap((c) => [...c.keys()])
    const map = new NameMap<number>()
    for (const n of NAMES) map.set(n, 1)
    const set = new NameSet(NAMES)
    const all = [
      ...Map.prototype.keys.call(map),
      ...fields(map),
      ...Set.prototype.keys.call(set),
      ...fields(set),
      ...fields(new GuestKeySet<unknown>([...NAMES, 1, 65536, 0.5])),
    ]
    expect(all.length).toBe(3 * NAMES.length + 3)
    for (const k of all) {
      expect([k, typeof k]).toEqual([k, 'string'])
      expect(isNumberText(k)).toBe(false)
      expect((k as string).length).toBeLessThanOrEqual(V8_HASHED_LENGTH)
    }
  })

  it('a member kept behind a letter is charged for its text', () => {
    expect(memberIndexBytes('k')).toBe(SET_MEMBER_BYTES)
    for (const x of ['65536', 65536, 0.1])
      expect(memberIndexBytes(x)).toBeGreaterThan(101) // measured on Bun
    expect(membersIndexBytes(['k', 1])).toBe(
      memberIndexBytes('k') + memberIndexBytes(1)
    )
  })
})

describe('parseJsonText answers as JSON.parse does', () => {
  const BS = '\\'
  const outcome = (parse: (t: string) => unknown, text: string) => {
    try {
      return JSON.stringify([parse(text)])
    } catch (e) {
      return (e as Error).name
    }
  }
  const same = (text: string) =>
    expect([text, outcome(parseJsonText, text)]).toEqual([
      text,
      outcome(JSON.parse, text),
    ])

  it('for marks, escapes, names and quotes beside digits', () => {
    for (const text of [
      '"65536"',
      '"~65536"',
      '"~~65536"',
      `"${BS}u007e1"`,
      `"${BS}u007E${BS}u0031"`,
      `"${BS}u00361"`,
      `"6${BS}u00351"`,
      '{"1":"1","~1":"~1","a" : "2" , "3" :"3"}',
      '{"1"\n\t\r :"1"}',
      `"${BS}"12"`,
      `"a${BS}"12${BS}""`,
      `["${BS}${BS}","12"]`,
      `["${BS}${BS}${BS}"12","12"]`,
      '["12345678901","~","~a","1a",12,"1 "]',
      '{"__proto__":"1"}',
      '{"__proto__":{"a":"1"},"b":["1",{"c":"2"}]}',
      '["1","2"',
      '["1"x]',
      '"a"12"',
      '"1',
      '',
    ])
      same(text)
  })

  it('for generated text, valid and not', () => {
    const PIECES = [
      ...['"', '"', '"', BS, BS + '"', BS + BS, '~', '1', '23', ':', ','],
      ...['{', '}', '[', ']', ' ', '\n', `${BS}u0031`, `${BS}u007e`, 'a'],
    ]
    const value = (depth: number): string => {
      const text = () =>
        `"${Array.from(
          { length: next(4) },
          () => PIECES[[4, 5, 6, 6, 7, 7, 8, 9, 10, 17, 18, 19][next(12)]]
        ).join('')}"`
      const kind = depth > 3 ? 0 : next(4)
      if (kind < 2) return text()
      const items = Array.from({ length: next(4) }, () => value(depth + 1))
      return kind === 2
        ? `[${items.join(' , ')}]`
        : `{${items.map((v) => `${text()} :${v}`).join(',')}}`
    }
    let valid = 0
    for (let i = 0; i < 20_000; i++) {
      const text =
        i % 2
          ? value(0)
          : Array.from(
              { length: 1 + next(8) },
              () => PIECES[next(PIECES.length)]
            ).join('')
      same(text)
      if (outcome(JSON.parse, text).startsWith('[')) valid++
    }
    expect(valid).toBeGreaterThan(9_000)
  })

  // a pattern read these wrongly past a million and a half marks on Bun, and threw on V8 past
  // eight million (0.14.12 review): the value after the run came back with a mark missing
  it('beside a run of marks of any length', () => {
    for (const [mark, n] of [
      ['~', 9_000_000],
      [`${BS}u007e`, 2_500_000],
      [`~${BS}u007E`, 1_500_000],
    ] as const) {
      const run = mark.repeat(n)
      const text = `["1","${run}1","~2","${run}","${run}12345678901"]`
      const ours = parseJsonText(text) as string[]
      const theirs = JSON.parse(text) as string[]
      expect(ours.map((s) => s.length)).toEqual(theirs.map((s) => s.length))
      expect(ours.every((s, i) => s === theirs[i])).toBe(true)
    }
  })

  it('past the number of values joined at a time', () => {
    for (const n of [4095, 4096, 4097, 12_289]) {
      const values = Array.from({ length: n }, (_, i) => String(i % 99))
      const text = JSON.stringify([values, 'a', { b: values }])
      expect(parseJsonText(text)).toEqual(JSON.parse(text))
    }
  })

  it('at a depth no recursion survives', () => {
    const n = 5_000
    let v: any = parseJsonText('['.repeat(n) + '"1"' + ']'.repeat(n))
    for (let i = 0; i < n; i++) v = v[0]
    expect(v).toBe('1')
  })
})

describe(`every door takes them as fast as any others (node)${PACE_TAG}`, () => {
  const dir = mkdtempSync(join(tmpdir(), 'index-names-'))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('the chosen numbers do share their hash (apparatus)', () => {
    const xs = collidingNumbers(1_000)
    expect(new Set(xs).size).toBe(1_000)
    expect(new Set(xs.map((x) => v8IntegerHash(x) & 0x3fff))).toEqual(
      new Set([0])
    )
  })

  const probe = join(dir, 'probe.mjs')
  const inNode = async (...args: string[]) => {
    const p = Bun.spawn(['node', probe, ...args], {
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [out, err] = await Promise.all([
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
    ])
    // thrown, not checked: a slow reading is taken again, and the dogfood lane counts the checks
    if ((await p.exited) !== 0) throw new Error(`the probe failed: ${err}`)
    return JSON.parse(out)
  }

  it('the probe builds (apparatus)', async () => {
    const built = await Bun.build({
      entrypoints: [join(import.meta.dir, 'index-names.probe.ts')],
      target: 'node',
      format: 'esm',
      external: ['typescript'],
    })
    expect(built.success).toBe(true)
    writeFileSync(probe, await built.outputs[0].text())
  })

  it('16,000 of them, against 16,000 that do not collide', async () => {
    let slow: string[] = []
    let rows: Reading[] = []
    for (let sweep = 0; sweep < 3; sweep++) {
      rows = await inNode('readings', '16000')
      slow = rows
        .filter((r) => !withinPace(r.ms, 2 * r.plainMs + 50))
        .map(
          (r) =>
            `${r.family}, ${r.door}: ${r.ms.toFixed(
              0
            )} ms, others ${r.plainMs.toFixed(0)}`
        )
      if (slow.length === 0) break
    }
    expect(slow).toEqual([])
    // apparatus: every door ran, and to its end
    const data = Object.keys(DATA_DOORS)
    const all = [...data, ...Object.keys(NAME_DOORS)]
    expect(rows.map((r) => r.door)).toEqual([...all, ...all, ...data])
    expect(rows.filter((r) => r.error)).toEqual([])
  }, 240_000)
  // 100 µs a unit of fuel, the pace every row in the VM is held to
  for (const [engine, paces] of [
    ['Bun', () => patternPaces(1_000_000)],
    ['node', () => inNode('paces', '1000000')],
  ] as const)
    it(`the text that costs the marking most (${engine})`, async () => {
      let over: string[] = []
      for (let sweep = 0; sweep < 3; sweep++) {
        const found: Record<string, number> = await paces()
        over = Object.entries(found)
          .filter(([, us]) => !withinPace(us, 100))
          .map(([text, us]) => `${text}: ${us.toFixed(0)} us per fuel`)
        if (over.length === 0) break
      }
      expect(over).toEqual([])
    }, 120_000)
})
