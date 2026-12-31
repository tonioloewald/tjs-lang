/**
 * WHAT THE HEAP ESTIMATE COUNTS, AGAINST WHAT THE ENGINES HOLD.
 *
 * `maxHeapBytes` is counted, not measured, so a kind of value that takes far more than it counts
 * for lets a program hold that much more than its limit. Each row fills a run with one kind to its
 * limit, in a process of its own, and asks the engine how much it holds: an object with one
 * number-like name was 94 times its count, and an emptied list 62 (`held-bytes.ts` has the prices).
 *
 * The bound is what we claim, not what we would like: raise it for a new row only with a price that
 * can't be better. It can't see kinds nobody has listed, memory the engine has not given back, or
 * garbage. Not timed; Node reads `dist/`, so build first.
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { existsSync, rmSync } from 'fs'
import { transpile } from '../lang/core'
import { methodBudgets } from './runtime'
import {
  DIST,
  ENGINES,
  probeFolder,
  readAtLimit,
  type AtLimit,
} from './read-at-limit.probe'
import { IN_DOGFOOD } from './pace-verdict.probe'

const TIMES = 2.5
/** The limit of each run, in megabytes. An engine's own slack is two or three, more on Bun. */
const LIMITS = { node: 4, Bun: Number(process.env.BUN_MB ?? 12) }

/** (Growing text takes a step for each letter or two, so on Bun it has a smaller limit.) */
const GROWN = { node: 1, Bun: 1.5 }

/**
 * The rows that take 7 to 40 seconds here by themselves. On GitHub's runner, which has four cores for twenty rows
 * at a time, that is minutes: all seven hit a time limit there on both engines, and no other row did
 * (2026-12-31). They are read on the release machine, in every lane, and there they say that they aren't.
 */
const LONG = /^(text grown|a list one was added to, after|traced: long errors)/
const ON_GITHUB = !!process.env.GITHUB_ACTIONS

/** `n` pairs of a name made from `i` and a number. */
const named = (n: number, name: (j: number) => string) =>
  `Object.fromEntries([${Array.from(
    { length: n },
    (_, j) => `[${name(j)}, i]`
  ).join(', ')}])`

/** Eight errors, each thrown while the one before is on its way, and only the last is caught. */
const replaced = (times: number) =>
  `try { ${`try { const z = [Error(('中b' + (1000000 + i)).repeat(${times}))] } finally { `.repeat(
    8
  )} Error('x') ${'}'.repeat(8)} } catch (e) { i = i + 0 }`

const LETTER_NAMES = (value: string) =>
  [...'abcdefghijklmnop'].map((k) => `${k}: ${value}`).join(', ')
const ITEMS = Array(25).fill('i').join(', ')

/**
 * Each makes one `o`, a new one every turn (text that is the same every turn may be held once), or pushes
 * for itself, binding nothing: a bind settles the count, and hid what a push alone left out.
 */
const KINDS: Record<string, string> = {
  'an empty object': 'const o = {}',
  'one name each object has': 'const o = { a: i }',
  'one new name': `const o = ${named(1, () => "'k' + i")}`,
  'four new names': `const o = ${named(4, (j) => `'k${j}_' + i`)}`,
  'sixteen new names': `const o = ${named(16, (j) => `'k${j}_' + i`)}`,
  'seventeen new names': `const o = ${named(17, (j) => `'k${j}_' + i`)}`,
  'forty new names': `const o = ${named(40, (j) => `'k${j}_' + i`)}`,
  'a long name, new in its middle, before fifteen others': `const o = ${named(
    16,
    (j) => (j ? `'k${j}'` : "'x'.repeat(32) + (100000000 + i) + 'y'.repeat(32)")
  )}`,
  'the same names in another order': `const o = ${named(
    8,
    (j) => `'n' + ((i * ${2 * j + 1} + Math.floor(i / 97) * ${j * j}) % 97)`
  )}`,
  'one number-like name': "const o = { '1000': i }",
  'two number-like names':
    "const o = Object.fromEntries([['1000', i], ['2500', i]])",
  'number-like names that climb':
    "const o = Object.fromEntries([['900', i], ['2367', i], ['4568', i]])",
  'a number-like name, parsed': 'const o = JSON.parse(text)',
  'an empty list': 'const o = []',
  'a list of one': 'const o = [i]',
  'a list one was added to': 'const o = []\n o.push(i)',
  'a list that was emptied': 'const o = nums.slice(0)\n o.splice(0, 1000)',
  'a list shifted down to one':
    'const o = nums.slice(0)\n o.splice(1, 998)\n o.shift()',
  'a list of one, popped': 'const o = [i]\n o.pop()',
  'a list set past its end': "const o = Object.assign([i], { '1': i })",
  'a list added to at its front': 'const o = nums.slice(0, 181)\n o.unshift(i)',
  'a list added to inside': 'const o = nums.slice(0, 181)\n o.splice(1, 0, i)',
  'number-like names, one small enough for a list and one too far for it':
    "const o = Object.fromEntries([['900', i], ['5000', i]])",
  fractions: 'const o = i + 0.5',
  'fractions among others': "const o = ['a', i + 0.5, i + 0.25]",
  'short text': "const o = 'k' + i",
  'text grown a character at a time':
    "let o = 'b' + i\n for (const x of nums.slice(0, 20)) o = o + 'a'",
  'text grown two characters at a time':
    "let o = 'b' + i\n for (const x of nums.slice(0, 20)) o += 'ab'",
  'text grown by a callback':
    "const o = nums.slice(0, 20).reduce((s, x) => s + 'a', 'b' + i)",
  'text grown by concat':
    "let o = 'b' + i\n for (const x of nums.slice(0, 20)) o = o.concat('a')",
  'text grown in a template':
    "let o = 'b' + i\n for (const x of nums.slice(0, 20)) o = `${o}a`",
  'text of many pieces': `const o = ${Array.from(
    { length: 40 },
    () => "'a'"
  ).join(' + ')} + i`,
  'one character that is not Latin':
    'const o = String.fromCharCode(1000 + (i % 500))',
  'two letters joined': "const o = 'a' + (i % 10)",
  'two characters from their codes':
    'const o = String.fromCharCode(97 + (i % 26), 98)',
  'pushes of short text': "all.push('abc' + i)",
  'pushes of a number': 'all.push(i)',
  'pushes of a number by the version 1 atom': 'push({ list: all, item: i })',
  'text the VM draws at random':
    "const o = random({ format: 'base36', length: 60 })",
  'text repeated': "const o = ('a' + i).repeat(10)",
  'a list joined': "const o = ['a' + i, 'b', 'c' + i].join('')",
  'pieces of text': "const o = ('a' + i + ',b,c,d').split(',')",
  'pieces of text, by a pattern': "const o = ('a' + i + ',b,c,d').split(/,/)",
  'text a pattern replaced': "const o = ('a' + i + ',b').replace(/,/, '-')",
  'a pattern': 'const o = /a/',
  'a pattern of twenty letters and a class':
    'const o = /abcdefghijklmnopqrst[0-9a-f]+/g',
  'a match': "const o = ('a' + i).match(/a(.)/)",
  'a match with names': "const o = ('a' + i).match(/(?<a>a)(?<n>.)/)",
  'every match': "const o = ('a' + i + 'bcd').match(/[a-d]/g)",
  // --- what a value has been: Node keeps numbers as they are until a list has held something else
  'whole numbers, then a fraction and a text':
    "const o = nums.slice(0)\n o.push(0.5)\n o.push('a')",
  'whole numbers, then a fraction and a text, by the version 1 atom':
    "const o = nums.slice(0)\n push({ list: o, item: 0.5 })\n push({ list: o, item: 'a' })",
  'whole numbers, then a fraction and a text, assigned':
    "const p = Object.assign(nums.slice(0), { '0': 0.5 })\n const o = Object.assign(p, { '1': 'a' })",
  'a list filled with a fraction, then a text':
    "const o = nums.slice(0)\n o.fill(0.5)\n o.push('a')",
  'a list of whole numbers whose fraction is gone':
    "const o = nums.slice(0)\n o.push(0.5)\n o.push('a')\n o.pop()\n o.pop()",
  'whole numbers under names that have held fractions': `const w = { ${LETTER_NAMES(
    'i + 0.5'
  )} }\n const o = { ${LETTER_NAMES('i')} }`,
  // Bun gives every list a line makes room for the longest it has made, up to 25
  'an empty list, after a list of 25': `const w = [${ITEMS}]\n const o = []`,
  'a list of one, after a list of 25': `const w = [${ITEMS}]\n const o = [i]`,
  'a list of two, after a list of 25': `const w = [${ITEMS}]\n const o = [i, i]`,
  'a list one was added to, after one of 25':
    'const w = []\n for (const x of nums.slice(0, 25)) w.push(x)\n const o = []\n o.push(i)',
  // --- what the trace and the warnings keep. A row that is `traced` runs with one.
  'traced: a text logged and bound to nothing':
    "consoleLog({ message: ('é中' + i).repeat(500) })",
  'traced: a list logged and bound to nothing':
    'consoleLog({ message: nums.slice(0, 100) })',
  'traced: a text warned of':
    "consoleWarn({ message: ('é中' + i).repeat(500) })",
  'a text warned of': "consoleWarn({ message: ('é中' + i).repeat(500) })",
  'a short text warned of': "consoleWarn({ message: 'a' + (i % 10) })",
  'a list warned of': 'consoleWarn({ message: nums.slice(0, 100) })',
  // changed after it was kept: a bind of the finished list would settle the count
  'a kept list with gaps, filled with a fraction, then a text':
    "all.push(h.slice(0))\n all[i].fill(0.5)\n all[i].push('a')",
  'a kept list with gaps, copied over with fractions, then a text':
    "all.push(h.slice(0))\n all[i].fill(0.5, 0, 500)\n all[i].copyWithin(500, 0)\n all[i].push('a')",
  'a kept list with gaps, filled, then a text by the version 1 atom':
    "all.push(h.slice(0))\n const l = all[i]\n l.fill(0.5)\n push({ list: l, item: 'a' })",
  // --- the run's own store
  'stored: empty objects':
    "storeSet({ key: 'k' + i, value: [{}, {}, {}, {}, {}, {}, {}, {}] })",
  'stored: empty lists':
    "storeSet({ key: 'k' + i, value: [[], [], [], [], [], [], [], []] })",
  'stored: number-like names':
    "storeSet({ key: 'k' + i, value: [{ '1000': i }, { '1000': i }, { '1000': i }] })",
  'stored: short texts':
    "storeSet({ key: 'k' + i, value: ['a' + (i % 10), 'b' + (i % 10), 'c' + (i % 10)] })",
  'traced: errors that others replace': replaced(500),
  'traced: long errors that others replace': replaced(20000),
  // --- apparatus: large texts beside short ones, on Bun counted in different blocks
  'texts of 2,400 characters': "const o = ('a' + (1000000 + i)).repeat(300)",
  'a large text to a hundred short ones':
    "const o = i % 100 ? 'é' + i : ('a' + (1000000 + i)).repeat(300)",
  'a Set of one': 'const o = Set([i])',
  'a Set that was cleared': 'const o = Set(nums)\n o.clear()',
}

/**
 * One letter from every method that can make one. An engine shares a letter's text or makes a new one by
 * how it was made, and Node and Bun differ in which, so no method is left to belief.
 */
const LETTERS: Record<string, string> = {
  at: "'ab'.at(1)",
  charAt: "'ab'.charAt(1)",
  concat: "''.concat('a')",
  normalize: "'é'.normalize('NFC')",
  padStart: "''.padStart(1, 'a')",
  padEnd: "''.padEnd(1, 'a')",
  repeat: "'a'.repeat(1)",
  slice: "'ab'.slice(1)",
  substring: "'ab'.substring(1)",
  substr: "'ab'.substr(1)",
  split: "'ab,c'.split(',')[1]",
  match: "'ab'.match(/b/)[0]",
  replace: "'ab'.replace('b', '')",
  replaceAll: "'ab'.replaceAll('b', '')",
  toLowerCase: "'A'.toLowerCase()",
  toUpperCase: "'é'.toUpperCase()",
  toLocaleLowerCase: "'A'.toLocaleLowerCase()",
  toLocaleUpperCase: "'a'.toLocaleUpperCase()",
  trim: "' a '.trim()",
  trimStart: "' a'.trimStart()",
  trimEnd: "'a '.trimEnd()",
  trimLeft: "' a'.trimLeft()",
  trimRight: "'a '.trimRight()",
  toWellFormed: "'a'.toWellFormed()",
  fromCharCode: 'String.fromCharCode(97)',
  fromCodePoint: 'String.fromCodePoint(97)',
  // not methods of text
  join: "['a'].join('')",
  toString: '(i % 10).toString()',
  toFixed: '(i % 10).toFixed()',
  stringify: 'JSON.stringify(i % 10)',
  parse: `JSON.parse('"a"')`,
}
const NOT_TEXT =
  'charCodeAt codePointAt endsWith startsWith includes indexOf lastIndexOf search localeCompare isWellFormed valueOf'
for (const [method, make] of Object.entries(LETTERS))
  KINDS[`a letter from ${method}`] = `const o = ${make}`

/** Two letters: the least text neither engine shares, so its header is most of it. */
const PAIRS: Record<string, string> = {
  concat: "'a'.concat('b')",
  plus: "'a' + (i % 10)",
  padEnd: "'a'.padEnd(2, 'b')",
  repeat: "'a'.repeat(2)",
  replace: "'abc'.replace('c', '')",
  replaceAll: "'abc'.replaceAll('c', '')",
  slice: "'abc'.slice(1)",
  split: "'ab,c'.split(',')[0]",
  toLowerCase: "'AB'.toLowerCase()",
  toUpperCase: "'éa'.toUpperCase()",
  trim: "' ab '.trim()",
  join: "['a', 'b'].join('')",
  toString: '(10 + (i % 80)).toString()',
}
for (const [method, make] of Object.entries(PAIRS))
  KINDS[`two letters from ${method}`] = `const o = ${make}`

const program = (body: string) => {
  const { ast } = transpile(`function f({ n, text, nums, h }) {
  const all = []
  let i = 0
  while (i < n) {
    ${body}
    ${/\b(const|let) o\b/.test(body) ? 'all.push(o)' : ''}
    i = i + 1
    if (i % 32 === 0) tick({ i })
  }
  measure({ i })
  return { n: all.length }
}`) as any
  ast.inputSchema = undefined
  return ast
}

let dir = ''
beforeAll(async () => {
  const args = {
    text: '{"1000":1}',
    nums: Array.from({ length: 1000 }, (_, i) => i),
    // its gaps are null once it is JSON, which are made gaps again in the probe
    h: [...Array(999).fill(null), 1],
  }
  const programs: Record<string, AtLimit> = {}
  for (const [kind, body] of Object.entries(KINDS)) {
    const ast = program(body)
    for (const [engine] of ENGINES) {
      // (growing text takes a step for each letter or two)
      const megabytes =
        LIMITS[engine] / (kind.startsWith('text grown') ? GROWN[engine] : 1)
      programs[`${engine} ${kind}`] = {
        ast,
        args,
        fuel: 1e9,
        limit: megabytes << 20,
        trace: kind.startsWith('traced'),
      }
    }
  }
  dir = await probeFolder(programs)
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

it('seven rows are left out on GitHub, and no more', () => {
  expect(Object.keys(KINDS).filter((kind) => LONG.test(kind))).toHaveLength(7)
})

it('every method that makes text is asked for a letter', () => {
  const makers = [
    ...methodBudgets.methodsOf('string'),
    ...methodBudgets.methodsOf('ns:String'),
  ]
  expect(
    makers.filter((m) => !(m in LETTERS) && !NOT_TEXT.split(' ').includes(m))
  ).toEqual([])
})

/** Says so in the title, too: a row that isn't read here must not pass for one that is. */
const unread = (kind: string) =>
  IN_DOGFOOD
    ? ' [not read in the dogfood lane]'
    : ON_GITHUB && LONG.test(kind)
    ? ' [not read on GitHub]'
    : ''

for (const [engine, command] of ENGINES)
  describe(`a run at its limit holds what it counted (${engine})`, () => {
    for (const kind of Object.keys(KINDS))
      it.concurrent(
        kind + unread(kind),
        async () => {
          if (unread(kind)) return
          if (!existsSync(DIST)) {
            expect(process.env.CI).toBeUndefined()
            return
          }
          const r = await readAtLimit(
            command,
            dir,
            `${engine} ${kind}`,
            TIMES,
            engine === 'node' && kind.endsWith('warned of')
          )
          // apparatus: the limit is what stopped it
          expect(r.stopped).toStartWith('Heap limit exceeded')
          if (process.env.ENGINE_BYTES_STATS)
            console.log(engine, kind, r.times.toFixed(2))
          expect(r.times).toBeLessThan(TIMES)
          // apparatus: characters alone are half of what these count, or all of it
          if (kind === 'texts of 2,400 characters')
            expect(r.times).toBeGreaterThan(0.45)
          // and it read something
          expect(r.empty).toBe(false)
        },
        // (not timed: the longest take 20 seconds alone, and ran out of 90 beside the others on a busy machine)
        600_000
      )
  })
