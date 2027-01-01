/**
 * Whether each function checks what it is given, but for those that are only ever called, by their own file and by name.
 *
 * Somebody can get at a function in more ways than anybody can list. So the rule asks about a name and not about what
 * becomes of a value, and what is listed here is each place where JavaScript lets a name stand.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { read, type Node } from './read'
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
  ["export function save(text: 'Ada') { return text }", (all) => all.save],
  ["export const save = (text: 'Ada') => text", (all) => all.save],
  [
    "export default function save(text: 'Ada') { return text }",
    (all) => all.default,
  ],
  ["export default (text: 'Ada') => text", (all) => all.default],
  [`${F}{ const save = 1; save }\nexport { save }`, (all) => all.save],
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
  // What has a name of its own besides what is exported, and what is added to it later.
  [
    "export default function page() { }\npage.save = (text: 'Ada') => text",
    (all) => all.default.save,
  ],
  [
    "export class A { }\nconst proto = A.prototype\nproto.save = (text: 'Ada') => text",
    (all) => new all.A().save,
  ],
  [
    `${F}export class A { constructor() { const self = this; self.save = save } }`,
    (all) => new all.A().save,
  ],
  [
    "export const api = {}\nconst it = api\nit.save = (text: 'Ada') => text",
    (all) => all.api.save,
  ],
  [
    `${F}const all = {}\nexport const api = { on(name, go) { all[name] = go; return this }, all }\nconst { on } = api\non('a', save)`,
    (all) => all.api.all.a,
  ],
  [
    `${F}export const all = new Map()\nall.set('a', 1).set('b', save)`,
    (all) => all.all.get('b'),
  ],
  [
    "const api = {}\napi.all = { save(text: 'Ada') { return text } }\nexport const all = api.all",
    (all) => all.all.save,
  ],
  [
    `${F}const all = { more: { save } }\nconst { more } = all\nexport const keep = more.save`,
    (all) => all.keep,
  ],
  [
    `${F}export const api = { a: {} }\n;(api.b ??= {}).save = save`,
    (all) => all.api.b.save,
  ],
  [
    `${F}const from = { save }\nexport const api = {}\n;({ save: api.keep } = from)`,
    (all) => all.api.keep,
  ],
  [
    `${F}export const api = {}\nReflect.set(api, 'save', save)`,
    (all) => all.api.save,
  ],
  [`${F}export const keep = { __proto__: { save } }.save`, (all) => all.keep],
  // Through a function of the file's own.
  [
    "export const all = {}\nconst command = (name, run) => { all[name] = run }\ncommand('save', (text: 'Ada') => text)",
    (all) => all.all.save,
  ],
  [
    `${F}export const all = {}\n;[save].forEach((f) => { all[f.name] = f })`,
    (all) => all.all.save,
  ],
  [
    "export function install(app) { app.save = (text: 'Ada') => text }",
    (all) => {
      const app: any = {}
      all.install(app)
      return app.save
    },
  ],
  [
    "class A { constructor(all) { Object.assign(this, all) } }\nexport class B extends A { constructor() { super({ save(text: 'Ada') { return text } }) } }",
    (all) => new all.B().save,
  ],
  [
    `${F}export let api\nawait Promise.resolve({ save }).then((it) => { api = it })`,
    (all) => all.api.save,
  ],
  [
    `${F}export const api = await new Promise((done) => { done({ save }) })`,
    (all) => all.api.save,
  ],
  [
    "export const app = [(one) => one].reduceRight((next, use) => use(next), (text: 'Ada') => text)",
    (all) => all.app,
  ],
  [
    `${F}export const app = [(one) => one].reduce((next, use) => use(next), save)`,
    (all) => all.app,
  ],
  // What a class has, whatever else is in it.
  [
    "export class A { #save(text: 'Ada') { return text }\n constructor() { this.size = 1 }\n get() { return this.#save } }",
    (all) => new all.A().get(),
  ],
  [
    "export class A extends EventTarget { #save = (text: 'Ada') => text\n get() { return this.#save } }",
    (all) => new all.A().get(),
  ],
  [
    "const name = 'a'\nexport class A { #save = (text: 'Ada') => text;\n [name]() { return this.#save } }",
    (all) => new all.A().a(),
  ],
  [
    "class A { open() { return this.save } }\nclass B extends A { save(text: 'Ada') { return text } }\nexport const keep = new B().open()",
    (all) => all.keep,
  ],
  [
    "class A { constructor(text: 'Ada') { } }\nexport const a = new A('Bo')",
    (all) => (text: any) => new all.a.constructor(text),
  ],
  [
    "export function open() { return new.target && save }\nconst save = (text: 'Ada') => text",
    (all) => all.open.call && Reflect.construct(all.open, []),
  ],
  [
    `${F}export const tell = () => { try { throw { save } } catch (error) { return error } }`,
    (all) => all.tell().save,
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
      await said(
        'export const a = (n: 3) => { let b; b = ((m: 4) => 1); return b }',
        (all) => all.a(1)('x')
      ),
      await said(
        'export class A { #b = (m: 4) => 1\n get() { return this.#b } }',
        (all) => new all.A().get()('x')
      ),
    ]).toEqual([
      'it(m: 4)',
      'b c(m: 4)',
      'b(m: 4)',
      'c(m: 4)',
      'new B(m: 4)',
      'new B(m: 4)',
      'b(m: 4)',
      '#b(m: 4)',
    ])
  })
})

// It is as quick as JavaScript then, and what it says of a wrong call would only be about the file itself.
describe('one that is only ever called, by name, doesn’t', () => {
  it.each([
    `${F}save(3)`,
    `${F}export const text = save(3)`,
    `${F}export const tell = (one) => save(one)`,
    `${F}export const tell = (one) => (save)(one) + save?.(one)`,
    `${F}export const tell = async (all) => all.map((one) => save(one))`,
    "function save(text: 'Ada') { return text ? save('') : 1 }\nexport const tell = (one) => save(one)",
    "const save = (text: 'Ada') => text\nexport const tell = (one) => save(one)",
    "const save = (function (text: 'Ada') { return text })\nexport const tell = (one) => save(one)",
    "export const tell = (one) => save(one)\nconst save = (text: 'Ada') => text",
    "export const tell = (one) => { const save = (text: 'Ada') => text; return save(one) }",
    "export const tell = (one) => { return save(one); function save(text: 'Ada') { return text } }",
    "export class A { #save(text: 'Ada') { return text }\n tell(one) { return this.#save(one) } }",
    "export class A { #save = (text: 'Ada') => text\n tell(one) { return this?.#save?.(one) } }",
    "export class A { static #save(text: 'Ada') { return text }\n static tell(one) { return A.#save(one) } }",
  ])('%s', (source) => {
    expect(write(source)).not.toContain('Check')
  })
})

describe('one with which its file does anything else does, even if nobody else could call it', () => {
  it.each([
    `${F}export const tell = (all) => all.map(save)`,
    `${F}export const later = (go) => { go.on('a', save) }`,
    `${F}const all = { save }\nexport const tell = (one) => all.save(one)`,
    `${F}export const tell = (one) => save.call(1, one)`,
    `${F}export const tell = (one) => { new save(one) }`,
    "const all = { save(text: 'Ada') { } }\nexport const tell = (one) => { all.save(one) }",
    "class A { save(text: 'Ada') { } }\nexport const tell = (one) => { new A().save(one) }",
    "class A { constructor(text: 'Ada') { } }\nexport const tell = (one) => { new A(one) }",
    "export const tell = (all) => all.map((text: 'Ada') => text)",
    "export const tell = (one) => ((text: 'Ada') => text)(one)",
    "const save = function save(text: 'Ada') { return text }\nexport const tell = (one) => save(one)",
    "let save\nsave = (text: 'Ada') => text\nexport const tell = (one) => save(one)",
    "function isIt?(one) { return !!one }\nconst save: isIt? = (text: 'Ada') => text\nexport const tell = (one) => save(one)",
    "const { length } = (text: 'Ada') => text",
    "export class A { #save = (text: 'Ada') => text\n tell(all) { return all.map(this.#save) } }",
    // It may be the other class's, as far as the name says.
    "export class A { #save(text: 'Ada') { }\n a(one) { this.#save(one) } }\nexport class B { #save = 1\n b() { return this.#save } }",
  ])('%s', (source) => {
    expect(write(source)).toMatch(/Check\$*\('Ada', /)
  })
})

/** Each place where the name of something can stand, by what has it, and a file that has `save` there. */
const USES: [string, string][] = [
  ['ArrowFunctionExpression.body', 'const tell = () => save'],
  ['ExpressionStatement.expression', 'save'],
  ['ReturnStatement.argument', 'const tell = () => { return save }'],
  ['IfStatement.test', 'if (save) { }'],
  ['SwitchStatement.discriminant', 'switch (save) { }'],
  ['SwitchStatement.discriminant', 'switch (save) { default: const save = 1 }'],
  ['SwitchCase.test', 'switch (1) { case save: }'],
  ['ThrowStatement.argument', 'const tell = () => { throw save }'],
  ['WhileStatement.test', 'while (save) { break }'],
  ['DoWhileStatement.test', 'do { break } while (save)'],
  ['ForStatement.init', 'for (save; ;) break'],
  ['ForStatement.test', 'for (; save;) break'],
  ['ForStatement.update', 'for (; ; save) break'],
  ['ForInStatement.right', 'for (const one in save) { }'],
  ['ForOfStatement.right', 'for (const one of save) { }'],
  ['ForInStatement.left', 'for (save in {}) { }'],
  ['ForOfStatement.left', 'for (save of []) { }'],
  ['VariableDeclarator.init', 'const other = save'],
  ['ArrayExpression.elements', 'const all = [1, save]'],
  ['Property.value', 'const all = { a: save }'],
  ['Property.value', 'const all = { save }'],
  ['Property.key', 'const all = { [save]: 1 }'],
  ['UnaryExpression.argument', 'const kind = typeof save'],
  ['UpdateExpression.argument', 'save++'],
  ['BinaryExpression.left', 'const is = save == 1'],
  ['BinaryExpression.right', 'const is = 1 == save'],
  ['AssignmentExpression.left', 'save = 1'],
  ['AssignmentExpression.right', 'let other; other = save'],
  ['LogicalExpression.left', 'const other = save ?? 1'],
  ['LogicalExpression.right', 'const other = null ?? save'],
  ['MemberExpression.object', 'save.a'],
  ['MemberExpression.property', 'const one = [][save]'],
  ['ConditionalExpression.test', 'const other = save ? 1 : 2'],
  ['ConditionalExpression.consequent', 'const other = 1 ? save : 2'],
  ['ConditionalExpression.alternate', 'const other = 1 ? 2 : save'],
  ['CallExpression.arguments', 'register(save)'],
  ['NewExpression.callee', 'new save()'],
  ['NewExpression.arguments', 'new Map(save)'],
  ['SequenceExpression.expressions', 'const other = (1, save)'],
  ['SpreadElement.argument', 'const all = { ...save }'],
  ['YieldExpression.argument', 'function* tell() { yield save }'],
  ['TemplateLiteral.expressions', 'const text = `${save}`'],
  ['TaggedTemplateExpression.tag', 'save`1`'],
  ['ArrayPattern.elements', ';[save] = []'],
  ['RestElement.argument', ';[...save] = []'],
  ['AssignmentPattern.left', ';[save = 1] = []'],
  ['AssignmentPattern.right', 'const tell = (go = save) => 1'],
  ['ClassDeclaration.superClass', 'class A extends save { }'],
  ['ClassExpression.superClass', 'const A = class extends save { }'],
  ['MethodDefinition.key', 'class A { [save]() { } }'],
  ['PropertyDefinition.key', 'class A { [save] = 1 }'],
  ['PropertyDefinition.value', 'class A { a = save }'],
  ['ExportSpecifier.local', 'export { save as other }'],
  ['ExportSpecifier.local', 'export { save }'],
  ['ExportDefaultDeclaration.declaration', 'export default save'],
  ['AwaitExpression.argument', 'await save'],
  ['ImportExpression.source', 'import(save)'],
  ['ImportExpression.options', "import('./a.js', save)"],
  ['Given.about', 'const a = given save {\n 1: 2\n else: 3\n}'],
  ['GivenLine.values', 'const a = given 1 {\n save: 2\n else: 3\n}'],
  ['GivenLine.answer', 'const a = given 1 {\n 1: save\n else: 3\n}'],
  ['Given.otherwise', 'const a = given 1 {\n 1: 2\n else: save\n}'],
]
/** The places where it is called, and those where the name is only a word, or something else's. */
const INNER = "const save = (text: 'Ada') => text; save(one)"
const OTHERS: [string, string][] = [
  ['CallExpression.callee', `${F}save(1)`],
  ['ParenthesizedExpression.expression', `${F};(save)(1)`],
  ['FunctionDeclaration.id', F],
  ['FunctionDeclaration.params', `${F}function tell(save) { return save }`],
  ['FunctionExpression.id', `${F}tell(function save() { save })`],
  ['FunctionExpression.params', `${F}tell(function (save) { save })`],
  ['ArrowFunctionExpression.params', `${F}tell((save) => save)`],
  ['LabeledStatement.label', `${F}save: for (;;) break`],
  ['BreakStatement.label', `${F}save: for (;;) break save`],
  ['ContinueStatement.label', `${F}save: for (const a of []) continue save`],
  ['CatchClause.param', `${F}try { } catch (save) { save }`],
  ['VariableDeclarator.id', `${F}{ const save = 1; tell(save) }`],
  ['ForOfStatement.left', `${F}for (const save of []) tell(save)`],
  ['Property.key', `${F}const all = { save: 1 }`],
  ['MemberExpression.property', `${F}tell.save`],
  ['ClassDeclaration.id', `${F}{ class save { }; tell(save) }`],
  ['ClassExpression.id', `${F}tell(class save { a = save })`],
  ['MethodDefinition.key', `${F}class A { save() { } }`],
  ['PropertyDefinition.key', `${F}class A { save = 1 }`],
  [
    'SwitchStatement.discriminant',
    `const save = 1; switch (save) { default: ${INNER} }`,
  ],
  [
    'SwitchStatement.cases',
    `${F}switch (1) { case 1: const save = 1; tell(save) }`,
  ],
  ['ExportSpecifier.exported', `${F}const other = 1\nexport { other as save }`],
  ['ExportAllDeclaration.exported', `${F}export * as save from './a.js'`],
  ['ImportSpecifier.imported', `import { save as a } from './a.js'\n${F}`],
  ['ImportSpecifier.local', `import { save } from './a.js'\n{ ${INNER} }`],
  ['ImportDefaultSpecifier.local', `import save from './a.js'\n{ ${INNER} }`],
  [
    'ImportNamespaceSpecifier.local',
    `import * as save from './a.js'\n{ ${INNER} }`,
  ],
  ['ImportAttribute.key', `import a from './a.js' with { save: 'b' }\n${F}`],
]
const NEVER: Record<string, string> = {
  'ArrowFunctionExpression.id': 'it has none',
  'WithStatement.object': 'a module has no `with`',
  'MetaProperty.meta': '`new` and `import`',
  'MetaProperty.property': '`target` and `meta`',
}

describe('each place where a name can stand', () => {
  /** As acorn lists them: `interface IfStatement … { test: Expression }`, and what it `extends`. */
  const listed = () => {
    const text = readFileSync(
      join(import.meta.dir, '../node_modules/acorn/dist/acorn.d.ts'),
      'utf8'
    )
    const all = new Map<string, { above: string; has: string[][] }>(
      [
        ...text.matchAll(
          /^export interface (\w+) extends (\w+) \{\n([^]*?)^\}/gm
        ),
      ].map(([, name, above, body]) => {
        const has = [...body.matchAll(/^ {2}(\w+)\??: (.*)$/gm)]
        return [name, { above, has: has.map((one) => one.slice(1)) }]
      })
    )
    return [...all.values()].flatMap(({ above, has }) => {
      const { type, ...own }: Record<string, string> = Object.fromEntries(has)
      const fields: Record<string, string> = {
        ...Object.fromEntries(all.get(above)?.has ?? []),
        ...own,
      }
      return Object.entries(fields)
        .filter(
          ([, one]) => type && /\b(Expression|Pattern|Identifier)\b/.test(one)
        )
        .map(([field]) => `${type.slice(1, -1)}.${field}`)
    })
  }

  it('has a file here', () => {
    const here = [...USES, ...OTHERS].map(([place]) => place)
    const all = new Set(listed())
    expect(all.size).toBeGreaterThan(70)
    expect(
      [...all].filter((one) => !here.includes(one) && !NEVER[one])
    ).toEqual([])
    expect(Object.keys(NEVER).filter((one) => !all.has(one))).toEqual([])
    // TJS has more than JavaScript, and a name stands in none of these but a `given`.
    const own = readFileSync(join(import.meta.dir, 'read.ts'), 'utf8')
    expect(
      [...new Set([...own.matchAll(/finishNode\(\w+, '(\w+)'\)/g)])]
        .map(([, type]) => type)
        .filter((type) => !here.some((one) => one.startsWith(`${type}.`)))
        .filter((type) => type !== 'Literal')
        .sort()
    ).toEqual(['Field', 'ListExample', 'Note', 'RecordExample', 'Way'])
  })

  /** Whether the file has `save` in that place. */
  const stands = (source: string, place: string): boolean => {
    const [type, field] = place.split('.')
    const isSave = (one: any): boolean =>
      one?.name === 'save' ||
      (!!one?.declarations && isSave(one.declarations[0].id))
    const visit = (node: Node): boolean =>
      (node.type === type &&
        [node[field]].flat().some((one) => isSave(one) || field === 'cases')) ||
      Object.values(node)
        .flat()
        .some((one: any) => !!one?.type && visit(one))
    return visit(read(source))
  }

  it.each(USES)('%s lets go of it: %s', (place, source) => {
    expect(stands(`${F}${source}`, place)).toBe(true)
    expect(write(`${F}${source}`)).toContain('Check')
  })
  it.each(OTHERS)('%s doesn’t: %s', (place, source) => {
    expect(stands(source, place)).toBe(true)
    expect(write(source)).not.toContain('Check')
  })
})

describe('in modules made by chance, each called by somebody who tries all that they can get at', () => {
  // In a program of its own: some of what is made fails after it has been looked at.
  const wrong = (...given: string[]): string[] => {
    const probe = join(import.meta.dir, 'reach.probe.ts')
    const { stdout } = Bun.spawnSync([process.execPath, probe, ...given])
    return JSON.parse(stdout.toString())
  }
  it('finds what takes anything, where nothing checks', () => {
    expect(wrong('1', '60', 'unchecked').length).toBeGreaterThan(20)
  })
  it('finds nothing', () => {
    expect(wrong('1', '400')).toEqual([])
  }, 30_000)
})
