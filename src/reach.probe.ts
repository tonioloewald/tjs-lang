/**
 * Modules made by chance, and somebody who imports one: they get at all that they can, and call it with a wrong value.
 *
 * Each function with an example hands what it was given to `got`. So one that is called from outside and doesn't check is
 * seen, whatever way led to it.
 */
import { parse } from 'acorn'
import * as RUN from './run'
import { write } from './write'

/** What a caller from outside hands to everything. No example is like it. */
const WRONG = Symbol('wrong')

const Async = (async () => {}).constructor as any
/** Some of what is made waits for ever. */
const soon = (its: any) =>
  Promise.race([
    its,
    new Promise((_, no) => setTimeout(() => no(new Error('for ever')), 20)),
  ])
const run = (body: string, all: Record<string, unknown>): Promise<any> =>
  soon(
    new Async(...Object.keys(all), `'use strict'\n${body}`)(
      ...Object.values(all)
    )
  )

/** What a file has before its first line: something to put others into, and functions of its own that do so. */
const BEFORE = {
  keep: 'const keep = []',
  put: 'const put = (to, it) => { to.a = it }',
  set: 'const set = function (it) { this.a = it }',
  wrap: 'const wrap = (it) => ({ a: it })',
  pass: 'const pass = (it) => it',
  later: 'const later = (it) => () => it',
  use: 'const use = (to, go) => { go(to) }',
  Made: 'function Made() { this.b = 1 }',
}

export const maker = (seed: number) => {
  const next = () => (seed = (seed * 48271) % 2147483647) / 2147483647
  const pick = <T>(all: readonly T[]): T => all[Math.floor(next() * all.length)]
  // Where there is less of it, more stays in the file.
  const names = Object.keys(BEFORE).slice(0, pick([1, 1, 2, 8]))
  const before = [
    `const key = 'a'`,
    ...names.map((one) => BEFORE[one as keyof typeof BEFORE]),
  ]
  const given = names.length
  /** Nothing is put into something else, or handed on. What the text says of each is then put to the test. */
  const quiet = next() < 0.5
  let count = 0
  const fresh = () => `v${count++}`
  const name = () =>
    pick(next() < 0.8 && names.length > given ? names.slice(given) : names)
  const save = () =>
    pick([
      `((a: ${count}.5) => got(a, ${count++}))`,
      `(function (a: ${count}.5) { return got(a, ${count++}) })`,
      `class { constructor(a: ${count}.5) { got(a, ${count++}) } }`,
    ])
  const to = () => pick(['a', 'b', 'open', 'a'])

  /** Anything that has a value. */
  const value = (depth = 2): string => {
    if (depth <= 0) return next() < 0.5 ? save() : name()
    const [it, its] = [() => value(depth - 1), name]
    return pick([
      ...[save, save, save, save, save, save],
      name,
      () => `{ ${to()}: ${it()} }`,
      () => `{ b: 1, ...${its()} }`,
      () => `{ get ${to()}() { return ${it()} } }`,
      () => `{ ${to()}() { return ${it()} } }`,
      () => `{ ${to()}() { return this } , b: ${it()} }`,
      () => `{ [key]: ${it()} }`,
      () => `{ 404: ${it()}, '2-b': ${it()} }[404]`,
      () => `{ __proto__: ${its()} }`,
      () => `[${it()}]`,
      () => `[...${its()}]`,
      () => `(1 ? ${it()} : 2)`,
      () => `(null ?? ${it()})`,
      () => `(1, ${it()})`,
      () => `(given 1 {\n 1: ${it()}\n else: 2\n})`,
      () => `${its()}.${to()}`,
      () => `${its()}?.${to()}`,
      () => `${its()}[key]`,
      () => `${its()}[0]`,
      () => `${its()}.at(0)`,
      () => `${its()}.slice()`,
      () => `${its()}.map((one) => one)`,
      () => `${its()}.map(${its()})`,
      () => `${its()}.find(() => 1)`,
      () => `${its()}.get('a')`,
      () => `${its()}()`,
      () => `new ${its()}()`,
      () => `${its()}?.()`,
      () => `${its()}\`1\``,
      () => `((it = ${it()}) => it)()`,
      () => `(function (it = ${it()}) { return arguments.length ? 1 : it })()`,
      () => `(function () { return new.target })`,
      () => `{ a: ${it()}, get b() { return this.a } }`,
      () => `{ a: ${it()}, b() { return this.a } }`,
      () => `{ b: ${its()}.a, a() { return this.b } }`,
      () => `{ *[Symbol.iterator]() { yield ${it()} } }`,
      () => `{ valueOf() { return ${it()} } }`,
      () => `[${it()}].map((one) => one)`,
      () => `[${it()}].filter(${its()})`,
      () => `[1].map(() => ${it()})`,
      () => `[1, 2].map(${its()})`,
      () => `[${it()}, 1].sort(() => 1)`,
      () => `[1, 2].reduce((all) => ({ a: all, b: ${it()} }), 1)`,
      () => `${its()}.${to()}()`,
      () => `${its()}.${to()}().${to()}`,
      () => `${its()}[key]()`,
      () => `${its()}.valueOf()`,
      () => `(() => ${it()})`,
      () => `(() => (${it()}))()`,
      () => `(function () { return this })`,
      () => `(function () { this.a = ${it()} })`,
      () => `(function* () { yield ${it()} })`,
      () => `(async () => ${it()})()`,
      () => `(${its()} = ${it()})`,
      () => `\`\${1}\``,
      () => type(depth - 1, ''),
      ...(quiet
        ? []
        : [
            () => `{ b: ${it()}, ${to()}() { keep.push(this) } }`,
            () => `${its()}.reduce((all, one) => one, ${it()})`,
            () =>
              `${its()}.reduce((all, one) => { ${its()}.a = all; return ${it()} }, 1)`,
            () => `Object.values(${its()})[0]`,
            () => `Object.freeze(${it()})`,
            () => `Object.assign({}, ${its()})`,
            () => `Object.create(${its()})`,
            () => `new Map([['a', ${it()}]])`,
            () => `new Set([${it()}])`,
            () =>
              `new Proxy({}, { get: (_, name) => name == 'then' ? 1 : ${it()} })`,
            () => `${its()}.call(${its()})`,
            () => `${its()}.bind(${its()})`,
            () => `${its()}(${it()})`,
            () => `((one) => one)(${it()})`,
            () => `(function () { keep.push(this) })`,
            () => `await Promise.resolve(${it()})`,
            () => `new Promise((done) => { done(${it()}) })`,
          ]),
    ])().replace(/^\{[^]*\}$/, '($&)')
  }

  const type = (depth: number, called: string): string => {
    const it = () => value(depth - 1)
    const parts = [
      () => `${to()} = ${it()}`,
      () => `static ${to()} = ${it()}`,
      () => `static { this.${to()} = ${it()} }`,
      () => `constructor() { this.${to()} = ${it()} }`,
      () => `constructor() { super(${it()}); this.b = 1 }`,
      () => `constructor() { return ${it()} }`,
      () => `#a = ${it()}; ${to()}() { return this.#a }`,
      () => `#b = ${it()}; get ${to()}() { return this.#b }`,
      () => `#c() { return ${it()} } ${to()}() { return this.#c() }`,
      () => `#d = 1; ${to()}(it) { this.#d = it; return this.#d }`,
      () =>
        `#f = ${it()}; static ${to()}(it) { return it.#f }; static b = new this()`,
      () => `#g() { return ${it()} } ${to()}() { return [1].map(this.#g) }`,
      () =>
        `#h = 1; ${to()}() { return class { a = ${it()}; b(it) { it.#h = this; return it } } }`,
      () => `${to()}() { return super.${to()}() }`,
      () => `${to()}() { return super.${to()} }`,
      () =>
        `${to()}() { const go = () => { this.${to()} = ${it()} }; go(); return this.${to()} }`,
      () => `${to()}(it = ${it()}) { return it }`,
      () => `static ${to()}() { return ${it()} } static ${to()} = this`,
      () => `*[Symbol.iterator]() { yield ${it()} }`,
      () => `valueOf() { return ${it()} }`,
      () => `static #e = ${it()}; static ${to()}() { return this.#e }`,
      () => `get ${to()}() { return ${it()} }`,
      () => `${to()}() { return ${it()} }`,
      () => `${to()}() { return this.${to()} }`,
      () => `${to()}() { return this.${to()}() }`,
      () => `${to()}() { return this }`,
      () => `${to()}() { keep.push(this) }`,
      () => `${to()}() { const self = this; self.b = ${it()} }`,
      () => `${to()} = () => this`,
      () => `set ${to()}(it) { ${name()}.a = it }`,
      () => `[key] = ${it()}`,
      () => `[key]() { return ${it()} }`,
      () => `static ${to()}() { return new this() }`,
      () => `${to()}(a: ${count}.5) { return got(a, ${count++}) }`,
      () => `${to()}(a: ${count}.5) { return got(a, ${count++}) }`,
    ]
    const from = pick([
      '',
      '',
      '',
      ` extends ${name()}`,
      ` extends ${name()}`,
      ' extends EventTarget',
      ' extends Map',
      ' extends Array',
    ])
    const own = Array.from({ length: 1 + Math.floor(next() * 3) }, () =>
      pick(parts)()
    )
    return `class ${called}${from} { ${own.join('; ')} }`
  }

  /** A line of the file, and the name that it gives. */
  const line = (): (string | undefined)[] => {
    const own = fresh()
    const it = value
    const its = name
    return pick<() => (string | undefined)[]>([
      () => [`const ${own} = ${it()}`, own],
      () => [`const ${own} = ${it()}`, own],
      () => [`const ${own} = ${it()}`, own],
      () => [`let ${own}; ${own} = ${it()}`, own],
      () => [`let ${own} = ${it()}; if (1) { ${own} = ${it()} }`, own],
      () => [`function ${own}() { return ${it()} }`, own],
      () => [`function ${own}() { this.${to()} = ${it()} }`, own],
      () => [
        `function ${own}(a: ${count}.5) { return got(a, ${count++}) }`,
        own,
      ],
      () => [type(2, own), own],
      () => [type(2, own), own],
      () => [type(2, own), own],
      () => [`const { a: ${own} } = ${its()}`, own],
      () => [`const { a: { b: ${own} } } = ${its()}`, own],
      () => [
        `const { b, ...${own} } = ${its()}`.replace('b,', `b: ${own}$,`),
        own,
      ],
      () => [`const { c: ${own} = ${it()} } = ${its()}`, own],
      () => [`const [${own}] = ${its()}`, own],
      () => [`const { [key]: ${own} } = ${its()}`, own],
      () => [`let ${own}; for (${own} of [${it()}]) { }`, own],
      () => [`let ${own}; for (${own} of ${its()}) { }`, own],
      () => [`let ${own}; ({ a: ${own} } = ${its()})`, own],
      () => [`let ${own}; switch (1) { case 1: ${own} = ${it()} }`, own],
      () => [`let ${own}; { const one = ${it()}; ${own} = () => one }`, own],
      () => [`let ${own}; try { throw 1 } catch { ${own} = ${it()} }`, own],
      () => [`const ${own} = (one) => { ${its()}(); return one }`, own],
      () => [`async function ${own}() { return ${it()} }`, own],
      () => [`const ${own} = ${its()}.${to()}`, own],
      () => [`const ${own} = ${its()}`, own],
      () => [`const ${own} = new ${its()}()`, own],
      () => [`const [${own}] = [${it()}]`, own],
      () => [`;({ a: ${its()}.a } = { a: ${it()} })`],
      () => [`;[${its()}.a] = [${it()}]`],
      () => [`${its()}.${to()}()`],
      ...(quiet
        ? []
        : [
            () => [`for (const ${own} of ${its()}) { ${its()}.a = ${own} }`],
            () => [`for (const ${own} of [${it()}]) { ${its()}.a = ${own} }`],
            () => [`${its()}.${to()} = ${it()}`],
            () => [`${its()}.${to()} = ${it()}`],
            () => [`${its()}[key] = ${it()}`],
            () => [`${its()}.prototype.${to()} = ${it()}`],
            () => [`${its()}.push(${it()})`],
            () => [`${its()}.set('a', ${it()})`],
            () => [`${its()}.set('b', 1).set('a', ${it()})`],
            () => [`Object.assign(${its()}, { a: ${it()} })`],
            () => [`Object.setPrototypeOf(${its()}, ${it()})`],
            () => [
              `Object.defineProperty(${its()}, 'a', { get: () => ${it()} })`,
            ],
            () => [`Reflect.set(${its()}, 'a', ${it()})`],
            () => [`;(${its()}.b ??= {}).a = ${it()}`],
            () => [`put(${its()}, ${it()})`],
            () => [`set.call(${its()}, ${it()})`],
            () => [`use(${its()}, (one) => { one.a = ${it()} })`],
            () => [`use(${its()}, (one) => { ${its()}.a = one })`],
            () => [`${its()}.forEach((one) => { ${its()}.a = one })`],
            () => [
              `${its()}.forEach(function () { ${its()}.a = arguments[0] })`,
            ],
            () => [`[${it()}].forEach((one) => { ${its()}.a = one })`],
            () => [
              `Promise.resolve(${it()}).then((one) => { ${its()}.a = one })`,
            ],
            () => [`try { throw ${it()} } catch (one) { ${its()}.a = one }`],
            () => [`if (1) { const ${its()} = ${it()}; keep.push(1) }`],
            () => [`{ const one = ${it()}; ${its()}.a = one }`],
            () => [`${its()}.${to()}(${it()})`],
            () => [`${its()}(${it()})`],
            () => [`new ${its()}(${it()})`],
            () => [`globalThis.nobody = ${its()}.${to()}`],
          ]),
    ])()
  }
  /** A name of its own, to export. */
  const own = () => pick(names.slice(given)) ?? 'keep'
  return { line, pick, names, before, own }
}

/** Each thing that somebody who has these can get at, which they call with something wrong. */
const getAll = async (all: unknown[]) => {
  const seen = new Set<unknown>()
  const next = [...all]
  const attempt = async (go: () => unknown) => {
    ticks = 0
    try {
      const its = go()
      next.push(its)
      if (its instanceof Promise) next.push(await soon(its))
    } catch (error) {
      next.push(error)
    }
  }
  const native = (its: any): boolean =>
    typeof its === 'function'
      ? /\[native code\]/.test(toText(its))
      : Object.hasOwn(its, 'constructor') &&
        typeof its.constructor === 'function' &&
        native(its.constructor)
  for (const its of next) {
    if (!its || !/^(object|function)$/.test(typeof its) || seen.has(its))
      continue
    if (seen.size > 400) break
    seen.add(its)
    if (its instanceof Error) continue
    for (let from: any = its; from; from = Object.getPrototypeOf(from)) {
      if (from !== its && native(from)) break
      for (const key of Reflect.ownKeys(from)) {
        if (key === 'caller' || key === 'arguments') continue
        await attempt(() => (its as any)[key])
        const member = (() => {
          try {
            return (its as any)[key]
          } catch {
            return
          }
        })()
        if (typeof member === 'function' && !native(member))
          await attempt(() => (its as any)[key](WRONG))
      }
    }
    if (typeof its === 'function' && !native(its)) {
      await attempt(() => (its as any)(WRONG))
      await attempt(() => new (its as any)(WRONG))
    } else if (typeof (its as any)[Symbol.iterator] === 'function')
      await attempt(() => [...(its as any)].slice(0, 20))
  }
}

const toText = (its: unknown) => {
  try {
    return Function.prototype.toString.call(its)
  } catch {
    return ''
  }
}

const plain = (text: string) => text.replace(/\(a: \d+\.5\)/g, '(a)')

/** Some of what is made calls itself for ever. So each function and each loop counts. */
let ticks = 0
const tick = () => {
  if (ticks++ > 2000) throw new Error('for ever')
}
const counted = (js: string) => {
  const added: [number, string][] = []
  const visit = (node: any) => {
    if (!node || typeof node !== 'object') return
    if (/Function|^ForOf/.test(node.type)) {
      const { start, end, type } = node.body
      if (type === 'BlockStatement') added.push([start + 1, 'tick();'])
      else added.push([start, '(tick(), '], [end, ')'])
    }
    Object.values(node).flat().forEach(visit)
  }
  visit(
    parse(js, {
      ecmaVersion: 'latest',
      allowReturnOutsideFunction: true,
      allowAwaitOutsideFunction: true,
    })
  )
  return added
    .sort(([a], [b]) => b - a)
    .reduce((js, [at, text]) => js.slice(0, at) + text + js.slice(at), js)
}

/** Whether the compiler wrote something that isn't JavaScript. */
const isOurs = (error: unknown) => /^Refused: The compiler/.test(String(error))

/** A module, and the functions in it that took something wrong from outside. */
export const attempt = async (seed: number, isChecked = true) => {
  const { line, pick, names, before, own } = maker(seed)
  const lines = 2 + (seed % 8)
  const body: string[] = []
  let got: (a: unknown, n: number) => unknown = () => ({ c: 1 })
  const its = (a: unknown, n: number) => got(a, n)
  for (let tries = 0; body.length < lines && tries < 60; tries++) {
    const [text = '', name] = line()
    // JavaScript says whether it works, as far as it goes. `given` is written by the compiler, so that one decides.
    const whole = plain([...before, ...body, text].join('\n'))
    ticks = 0
    try {
      await run(script(write(whole)), { got: its, run: {}, tick })
    } catch (error) {
      if (isOurs(error)) throw error
      continue
    }
    body.push(text)
    if (name) names.push(name)
  }
  const out = [...new Set([own(), own(), pick([own(), pick(names)])])]
  const source = [...before, ...body, `export { ${out.join(', ')} }`].join('\n')
  const js = write(source)
  const wrong = new Set<number>()
  ticks = 0
  got = (a, n) => {
    if (a === WRONG) wrong.add(n)
    return { c: 1 }
  }
  const all = await run(script(js, out), {
    got: its,
    run: isChecked ? RUN : { ...RUN, Check: (_: unknown, one: unknown) => one },
    tick,
  })
  await null
  await getAll(Object.values(all))
  return { source, js, wrong: [...wrong] }
}

/** The module as the body of a function: what it imports is in `run`, and what it exports is given back. */
const script = (js: string, out: string[] = []) =>
  counted(
    `${js
      .replace(
        /import \{([^}]*)\} from "[^"]*"/g,
        (_, all) => `const {${all.replace(/ as /g, ': ')}} = run`
      )
      .replace(/export \{[^}]*\}/, '')}\nreturn { ${out.join(', ')} }`
  )

if (import.meta.main) {
  process.on('unhandledRejection', () => {})
  process.on('uncaughtException', () => {})
  const [from, to, how] = process.argv.slice(2)
  const all: string[] = []
  let made = 0
  for (let seed = Number(from); seed < Number(to); seed++)
    try {
      const { source, wrong } = await attempt(seed, !how)
      made++
      if (wrong.length) all.push(`${seed}: ${wrong}\n${source}`)
    } catch (error) {
      // Mostly it is JavaScript that doesn't load, as it is meant to.
      if (isOurs(error)) all.push(`${seed}: ${error}`)
    }
  process.stderr.write(`${made} modules\n`)
  process.stdout.write(JSON.stringify(all))
  process.exit()
}
