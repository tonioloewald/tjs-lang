/**
 * Whether each function that an importer can call checks what it is given, however the module hands it out.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { write } from './write'

const folder = mkdtempSync(join(tmpdir(), 'tjs-reach-'))
let files = 0
beforeAll(async () => {
  const { success } = await Bun.build({
    entrypoints: [join(import.meta.dir, 'run.ts')],
    outdir: folder,
    naming: 'run.mjs',
  })
  expect(success).toBe(true)
})
afterAll(() => rmSync(folder, { recursive: true }))

const load = (source: string): Promise<any> => {
  // Each has a folder of its own: Bun remembers what was in a folder when it first looked.
  const own = join(folder, `m${files++}`)
  mkdirSync(own)
  const path = join(own, 'it.mjs')
  writeFileSync(path, write(source, { run: '../run.mjs' }))
  return import(path)
}

const F = "function save(text: 'Ada') { return text }\n"
const SAYS = /^text is 3, and text such as 'Ada' is wanted/

/** A module, and how somebody who imports it gets at `save`. */
const WAYS: [string, (all: any) => any][] = [
  [`${F}export { save }`, (all) => all.save],
  [`${F}export { save as other }`, (all) => all.other],
  [`${F}export default save`, (all) => all.default],
  [`${F}export default { save }`, (all) => all.default.save],
  [`${F}export const api = { save }`, (all) => all.api.save],
  [`${F}export const api = { keep: save }`, (all) => all.api.keep],
  [`${F}export const keep = save`, (all) => all.keep],
  [`${F}export let keep\nkeep = save`, (all) => all.keep],
  [
    `${F}export let keep = null\nif (!keep) { keep ??= save }`,
    (all) => all.keep,
  ],
  [`${F}export let keep;\n[keep] = [save]`, (all) => all.keep],
  [`${F}export const { keep } = { keep: save }`, (all) => all.keep],
  [`${F}export const { keep = save } = {}`, (all) => all.keep],
  [`${F}export const all = [save]`, (all) => all.all[0]],
  [`${F}const all = []\nall.push(save)\nexport { all }`, (all) => all.all[0]],
  [
    `${F}export const all = new Map()\nall.set('a', save)`,
    (all) => all.all.get('a'),
  ],
  [`${F}export const all = {}\nall.keep = save`, (all) => all.all.keep],
  [
    `${F}export const all = {}\nfor (const one of [save]) all[one.name] = one`,
    (all) => all.all.save,
  ],
  [
    `${F}export const all = {}\nObject.assign(all, { save })`,
    (all) => all.all.save,
  ],
  [`${F}export const all = Object.freeze({ save })`, (all) => all.all.save],
  [
    `${F}const some = { save }\nexport const all = { ...some }`,
    (all) => all.all.save,
  ],
  [
    `${F}const some = { save }\nexport const keep = some.save`,
    (all) => all.keep,
  ],
  [
    `${F}const some = { save }\nexport const keep = some['save']`,
    (all) => all.keep,
  ],
  [
    `${F}const some = { save }, name = 'save'\nexport const keep = some[name]`,
    (all) => all.keep,
  ],
  [
    `${F}const some = {}\nsome.save = save\nexport const keep = some.save`,
    (all) => all.keep,
  ],
  [
    `${F}export const keep = Math.random() < 2 ? save : null`,
    (all) => all.keep,
  ],
  [`${F}export const keep = null ?? save`, (all) => all.keep],
  [
    `${F}export const keep = given 1 {\n 1: save\n else: null\n}`,
    (all) => all.keep,
  ],
  [`${F}export const keep = (0, save)`, (all) => all.keep],
  [`${F}export const keep = await save`, (all) => all.keep],
  [
    `${F}const memo = (f) => (...all) => f(...all)\nexport const keep = memo(save)`,
    (all) => all.keep,
  ],
  [
    `${F}const memo = (f) => ({ f })\nexport const keep = memo(save)`,
    (all) => all.keep.f,
  ],
  [
    `${F}const made = () => save\nexport const keep = made()`,
    (all) => all.keep,
  ],
  [
    `${F}const made = () => ({ save })\nexport const keep = made().save`,
    (all) => all.keep,
  ],
  [
    `${F}const some = { made() { return save } }\nexport const keep = some.made()`,
    (all) => all.keep,
  ],
  [`${F}export const keep = (() => save)()`, (all) => all.keep],
  [`${F}export const keep = [1].map(() => save)`, (all) => all.keep[0]],
  [
    `${F}const all = [save]\nexport const keep = all.find((one) => one)`,
    (all) => all.keep,
  ],
  [
    `${F}const all = { save }\nexport const keep = Object.values(all)`,
    (all) => all.keep[0],
  ],
  [`${F}export const tell = () => save`, (all) => all.tell()],
  [
    `${F}export function tell() { if (1) return { save } }`,
    (all) => all.tell().save,
  ],
  [
    `${F}export function* tell() { yield save }`,
    (all) => all.tell().next().value,
  ],
  [
    `${F}export function Tell() { this.save = save }`,
    (all) => new all.Tell().save,
  ],
  [`${F}export class A { save = save }`, (all) => new all.A().save],
  [`${F}export class A { static save = save }`, (all) => all.A.save],
  [`${F}export class A { static { this.save = save } }`, (all) => all.A.save],
  [
    `${F}export class A { constructor() { this.save = save } }`,
    (all) => new all.A().save,
  ],
  [
    `${F}export class A { constructor() { const go = () => { this.save = save }; go() } }`,
    (all) => new all.A().save,
  ],
  [
    `${F}export class A { #save = save\n get() { return this.#save } }`,
    (all) => new all.A().get(),
  ],
  [
    `${F}export class A { get keep() { return save } }`,
    (all) => new all.A().keep,
  ],
  [
    `${F}export class A { }\nA.prototype.save = save`,
    (all) => new all.A().save,
  ],
  ["export class A { save(text: 'Ada') { } }", (all) => new all.A().save],
  [
    "class A { save(text: 'Ada') { } }\nexport class B extends A { }",
    (all) => new all.B().save,
  ],
  [
    "class A { save(text: 'Ada') { } }\nexport const a = new A()",
    (all) => all.a.save,
  ],
  [
    "class A { save(text: 'Ada') { } }\nexport const open = () => new A()",
    (all) => all.open().save,
  ],
  [
    "class A { save(text: 'Ada') { }\n static open() { return new this() } }\nexport const a = A.open()",
    (all) => all.a.save,
  ],
  [
    "class A { save(text: 'Ada') { } }\nclass B extends A { }\nconst b = new B()\nexport const keep = b.save",
    (all) => all.keep,
  ],
  [
    "class A { }\nA.prototype.save = function (text: 'Ada') { }\nexport const a = new A()",
    (all) => all.a.save,
  ],
  [
    "const mixed = (Base) => class extends Base { save(text: 'Ada') { } }\nexport class B extends mixed(Object) { }",
    (all) => new all.B().save,
  ],
  [
    "export function open(n: 3) { return { save(text: 'Ada') { return n } } }",
    (all) => all.open(1).save,
  ],
  [
    "export function open(n: 3) { function save(text: 'Ada') { return n }\n return { save } }",
    (all) => all.open(1).save,
  ],
  ["export const open = (n: 3) => (text: 'Ada') => n", (all) => all.open(1)],
  [
    "export const open = (n: 3) => { const all = {}; all.save = (text: 'Ada') => n; return all }",
    (all) => all.open(1).save,
  ],
  [
    `${F}export const keep = Math.random() > 2 ? null : save`,
    (all) => all.keep,
  ],
  [`${F}export const keep = save || null`, (all) => all.keep],
  [`${F}let other\nexport const keep = (other = save)`, (all) => all.keep],
  [
    `${F}const some = { save }\nexport const keep = some?.save`,
    (all) => all.keep,
  ],
  [
    `${F}const some = { save, made() { return this.save } }\nexport const keep = some.made()`,
    (all) => all.keep,
  ],
  [`${F}export const open = (go = () => save) => go`, (all) => all.open()()],
  [
    `${F}const String = (f) => f\nexport const keep = String(save)`,
    (all) => all.keep,
  ],
  [
    `${F}const some = { map: (f) => f }\nexport const keep = some.map(save)`,
    (all) => all.keep,
  ],
  [
    `${F}const name = 'save', some = { [name]: save, other: 1 }\nexport const keep = some.save`,
    (all) => all.keep,
  ],
  [
    `${F}const some = { ...{ save }, other: 1 }\nexport const keep = some.save`,
    (all) => all.keep,
  ],
  [
    `${F}const made = (f) => class { save = f }\nclass B extends made(save) { }\nconst b = new B()\nexport const keep = b.save`,
    (all) => all.keep,
  ],
]

describe('a function that an importer can call checks what it is given', () => {
  it.each(WAYS)('%s', async (source, get) => {
    const all = await load(source)
    expect(() => get(all)(3)).toThrow(SAYS)
    expect(() => get(all)('Bo')).not.toThrow()
  })

  it('by the name that it has there', async () => {
    const said = async (source: string, call: (all: any) => unknown) => {
      const all = await load(source)
      try {
        call(all)
      } catch (error: any) {
        return error.message.split('\n')[1].trim()
      }
    }
    expect([
      await said('export const a = (n: 3) => [(m: 4) => 1]', (all) =>
        all.a(1)[0]('x')
      ),
      await said('export const a = (n: 3) => ({ "b c": (m: 4) => 1 })', (all) =>
        all.a(1)['b c']('x')
      ),
      await said(
        'export const a = (n: 3) => { const b = (m: 4) => 1; return b }',
        (all) => all.a(1)('x')
      ),
      await said(
        'export const a = (n: 3) => { const b = {}; b.c = (m: 4) => 1; return b }',
        (all) => all.a(1).c('x')
      ),
      await said(
        'export const a = (n: 3) => class B { constructor(m: 4) { } }',
        (all) => new (all.a(1))('x')
      ),
      await said(
        'export const a = (n: 3) => { const B = class { constructor(m: 4) { } }; return B }',
        (all) => new (all.a(1))('x')
      ),
    ]).toEqual([
      'it(m: 4)',
      'b c(m: 4)',
      'b(m: 4)',
      'c(m: 4)',
      'new B(m: 4)',
      'new B(m: 4)',
    ])
  })
})

// What nobody else can call is as quick as JavaScript, and says nothing.
describe('one that nobody else can call doesn’t', () => {
  it.each([
    `${F}save(3)`,
    `${F}export const text = save(3)`,
    `${F}export const tell = (one) => save(one)`,
    `${F}export const tell = (all) => all.map(save)`,
    `${F}export const size = [3].map(save).length`,
    `${F}export const size = JSON.stringify({ save })`,
    `${F}const all = { save, size: 3 }\nexport const size = all.size`,
    `${F}const all = { save, size: () => 3 }\nexport const size = all.size()`,
    `${F}export const later = (go) => { go.on('a', save) }`,
    `${F}export class A { #save = save\n tell(one) { return this.#save(one) + 1 } }`,
    `${F}export const tell = (save) => save`,
    `${F}class A { #a = save\n a = 3\n b(one) { return this.#a(one) } }\nexport const size = new A().a`,
    "const some = { tell(text: 'Ada') { return 1 } }\nexport const size = some.tell('x')",
    "class A { save(text: 'Ada') { }\n size = 3 }\nexport const size = new A().size",
    // What it holds is never said, and looking for it ends.
    `${F}let a = b, b = a\nexport const one = a(), two = a.save`,
    `${F}export const tell = () => { const save = 3; return save }`,
    "class A { save(text: 'Ada') { } }\nexport const tell = (one) => { const a = new A(); a.save(one) }",
    "export const tell = (one) => { const save = (text: 'Ada') => text; return save(one) }",
  ])('%s', (source) => {
    expect(write(source)).not.toContain('Check')
  })
})

// Names that may each be two things were asked about over and over: 18 of them took seconds, and 40 would never end.
it('takes no longer where many names hold many things', () => {
  const all = ['let a0 = { f: (x: 1) => x }\na0 = { f: (x: 2) => x }']
  for (let n = 1; n <= 200; n++)
    all.push(`let a${n} = a${n - 1}\na${n} = a${n - 1}`)
  const start = performance.now()
  const text = write(`${all.join('\n')}\nexport const g = a200.f`)
  expect(performance.now() - start).toBeLessThan(1000)
  expect(text.match(/Check\$\(/g)?.length).toBe(2)
})

/** Modules made by chance: a function inside one thing after another, each of which can be taken apart again. */
it('checks it wherever it is, in modules made by chance', async () => {
  let seed = 7
  const next = () => (seed = (seed * 48271) % 2147483647) / 2147483647
  const pick = <T>(all: T[]): T => all[Math.floor(next() * all.length)]
  let names = 0
  const before: string[] = []
  const name = () => `n${names++}`
  type Way = [string, (it: any) => any]
  const inside: ((it: string) => Way)[] = [
    (it) => [`{ a: ${it} }`, (one) => one.a],
    (it) => [`{ b: 1, ...{ a: ${it} } }`, (one) => one.a],
    (it) => [`{ get a() { return ${it} } }`, (one) => one.a],
    (it) => [`[1, ${it}]`, (one) => one[1]],
    (it) => [`[...[${it}]]`, (one) => one[0]],
    (it) => [`(1 ? ${it} : 2)`, (one) => one],
    (it) => [`(null || ${it})`, (one) => one],
    (it) => [`given 2 {\n 1: 3\n else: ${it}\n}`, (one) => one],
    (it) => [`({ a: ${it} }).a`, (one) => one],
    (it) => [`[${it}].at(0)`, (one) => one],
    (it) => [`[1].map(() => (${it}))`, (one) => one[0]],
    (it) => [`Object.freeze([${it}])`, (one) => one[0]],
    (it) => [`Object.assign({}, { a: ${it} })`, (one) => one.a],
    (it) => [`new Map([['a', ${it}]])`, (one) => one.get('a')],
    (it) => [`(() => (${it}))`, (one) => one()],
    (it) => [`(() => (${it}))()`, (one) => one],
    (it) => [`function () { const a = ${it}; return { a } }`, (one) => one().a],
    (it) => [`function () { this.a = ${it} }`, (one) => new one().a],
    (it) => [`class { a = ${it} }`, (one) => new one().a],
    (it) => [`class { static a = ${it} }`, (one) => one.a],
    (it) => [`class { static a() { return ${it} } }`, (one) => one.a()],
    (it) => [`class extends (class { a = ${it} }) { }`, (one) => new one().a],
    (it) => [`new (class { a() { return ${it} } })()`, (one) => one.a()],
    (it) => {
      const own = name()
      before.push(`const ${own} = ${it}`)
      return [own, (one) => one]
    },
    (it) => {
      const own = name()
      before.push(`let ${own}\n${own} = { a: ${it} }`)
      return [`${own}.a`, (one) => one]
    },
    (it) => {
      const own = name()
      before.push(`const ${own} = []\n${own}.push(${it})`)
      return [own, (one) => one[0]]
    },
    (it) => {
      const own = name()
      before.push(`const ${own} = {}\n${own}.a = ${it}`)
      return [own, (one) => one.a]
    },
    (it) => {
      const own = name()
      before.push(`function ${own}(f) { return { a: f } }`)
      return [`${own}(${it})`, (one) => one.a]
    },
    (it) => {
      const own = name()
      before.push(`const { a: ${own} } = { a: ${it} }`)
      return [own, (one) => one]
    },
  ]
  const all = Array.from({ length: 1500 }, (_, n) => {
    let [text, get]: Way = [`((a: ${n}.5) => a)`, (it) => it]
    for (let depth = Math.floor(next() * 5); depth >= 0; depth--) {
      const [around, out] = pick(inside)(text)
      const inner = get
      ;[text, get] = [around, (it) => inner(out(it))]
    }
    before.push(`export const e${n} = ${text}`)
    return { text, get }
  })
  const module_ = await load(before.join('\n;'))
  const through = all.filter(({ get }, n) => {
    const save = get(module_[`e${n}`])
    try {
      save('x')
    } catch (error) {
      return !String(error).startsWith("TypeError: a is 'x")
    }
    return true
  })
  expect(through.map((one) => one.text)).toEqual([])
})
