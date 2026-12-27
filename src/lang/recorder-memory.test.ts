/**
 * The flight recorder keeps text of its own, and holds nothing anybody gave it.
 *
 * It kept the error, the error carries the argument it refused, and so the ring held the newest 64
 * arguments, whatever their size, for as long as the process ran: with a runtime installed always,
 * and in 0.14.11's first draft in every process. A server handed 64 large bodies with one wrong
 * field ran out of memory. The second draft dropped the argument and still held it, because on V8
 * an error whose stack was not read keeps its call frames, each with what its function closes over
 * and its `this`. The third thing that holds is a short text cut from a long one.
 *
 * So this is held two ways. By PARSING: everything put in the ring or in the queue that waits for a
 * runtime is on a list, and each part of a kept refusal is copied text. And by MEASURING, in a real
 * `node` over a real bundle, a process a row: what the heap holds after a collection, for each way
 * a runtime is installed, each kind of argument, each shape of text and each way of calling. Held,
 * each would be over 100 MB.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ts from 'typescript'
import { tjsPlugin } from '../bun-plugin/build-plugin'

const RUNTIME = JSON.stringify(join(import.meta.dir, 'runtime.ts'))
const VM = JSON.stringify(join(import.meta.dir, '..', 'vm', 'vm.ts'))
const CORE = JSON.stringify(join(import.meta.dir, 'core.ts'))
let root = ''

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'tjs-recorder-'))
  writeFileSync(join(root, 'package.json'), '{"type":"module"}')
  writeFileSync(
    join(root, 'one.tjs'),
    `import { Type } from ${RUNTIME}
export function one(n: 0):! 0 { return n }
export const Short = Type('Short', (v) => (typeof v === 'string' && v.length < 9) || 'too long: ' + v)
export function picky(s: Short):! 0 { return 1 }
`
  )
  writeFileSync(
    join(root, 'app.ts'),
    `export { one, picky } from './one.tjs'\nexport * from ${RUNTIME}\nexport { AgentVM } from ${VM}\nexport { transpile } from ${CORE}\n`
  )
  const out = await Bun.build({
    entrypoints: [join(root, 'app.ts')],
    outdir: join(root, 'dist'),
    format: 'esm',
    target: 'node',
    plugins: [tjsPlugin()],
  })
  expect(out.success).toBe(true)
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

/** Run `body` in node; `held()` is what the process holds, in MB, over what it began with. */
function node(body: string, ...flags: string[]): any {
  const p = Bun.spawnSync(
    [
      'node',
      '--expose-gc',
      ...flags,
      '--input-type=module',
      '-e',
      `import * as rt from ${JSON.stringify(join(root, 'dist', 'app.js'))}
       const { one, picky } = rt
       const now = () => {
         gc(); gc()
         const m = process.memoryUsage()
         return (m.heapUsed + m.external) / 1e6
       }
       const began = now()
       const held = () => Math.round(now() - began)
       ${body}`,
    ],
    { stdout: 'pipe', stderr: 'pipe' }
  )
  const err = new TextDecoder().decode(p.stderr)
  const line = new TextDecoder().decode(p.stdout).trim().split('\n').pop()!
  if (!line) throw new Error(err.slice(0, 600))
  return JSON.parse(line)
}

const SETUPS = {
  'nothing installed': '',
  'configure() only': 'rt.configure({ maxErrors: 64 })',
  'installRuntime()': 'rt.installRuntime()',
  'createRuntime() as the global': 'globalThis.__tjs = rt.createRuntime()',
}
// about 2 MB each, and no two the same
const LARGE = {
  'an object':
    '({ rows: Array.from({ length: 250_000 }, (_, k) => k + i / 7) })',
  'a long string': "('x'.repeat(2_000_000) + i).toUpperCase()",
  'a typed array': 'new Float64Array(250_000).fill(i)',
  'a string wrapped in a message':
    "BigInt('0x' + 'f'.repeat(4_000_000)) + BigInt(i)",
}

describe('what was refused is not held', () => {
  for (const [setup, install] of Object.entries(SETUPS))
    for (const [kind, make] of Object.entries(LARGE))
      it(`${setup}: ${kind}`, () => {
        const r = node(`
          ${install}
          let refused = 0
          for (let i = 0; i < 80; i++) if (one(${make}) instanceof Error) refused++
          const after = held()
          console.log(JSON.stringify({ refused, after, errors: rt.errors().length }))
        `)
        expect(r).toMatchObject({ refused: 80, errors: 64 })
        expect(r.after).toBeLessThan(20)
      }, 60_000)

  it('a record says what was refused, and a runtime keeps a small value with it', () => {
    const r = node(`
      rt.installRuntime()
      const made = [one('short'), one({ a: 1 }), one('y'.repeat(501)), one(null), one(true)]
      const kept = rt.errors()
      console.log(JSON.stringify({
        messages: made.every((e, i) => e.message === kept[i].message && e.path === kept[i].path),
        kept: kept.map((e) => e.received === undefined ? '-' : e.received),
        caller: [made[1].received, made[2].received.length],
        monadic: kept.every(rt.isMonadicError),
      }))
    `)
    expect(r).toEqual({
      messages: true,
      kept: ['short', '-', '-', null, true],
      // the error the caller has is what it was
      caller: [{ a: 1 }, 501],
      monadic: true,
    })
  })
})

describe('nor through whoever made the call', () => {
  // `body` is about 2 MB; what is refused is a small member of it, or all of it
  const CALLS = {
    'an arrow that closes over it':
      'const f = () => one(body); f(); globalThis.last = () => body.n; globalThis.last = 0',
    'a method whose `this` holds it':
      '({ body, call() { return one(this.body) } }).call()',
    'one that refuses a small part of it':
      "({ body, call() { return one('bad') } }).call()",
    'a handler that reads the records itself':
      "({ body, call() { one('bad'); return rt.errors().at(-1) } }).call()",
    'a listener':
      "const t = new EventTarget(); t.addEventListener('e', () => one(body)); t.dispatchEvent(new Event('e'))",
    'an async function': '(async () => { await 0; one(body) })()',
    'a callback, called through a library':
      '[1].map(() => [body].forEach((b) => one(b.rows)))',
  }
  for (const [setup, install] of Object.entries(SETUPS))
    for (const [how, call] of Object.entries(CALLS))
      it(`${setup}: ${how}`, () => {
        const r = node(`
          ${install}
          for (let i = 0; i < 80; i++) {
            const body = { n: i, rows: Array.from({ length: 250_000 }, (_, k) => k + i / 7) }
            ;${call}
          }
          await new Promise((done) => setTimeout(done, 5))
          const after = held()
          console.log(JSON.stringify({ after, errors: rt.errors().length, again: held() }))
        `)
        expect(r.errors).toBe(64)
        expect(r.after).toBeLessThan(20)
        expect(r.again).toBeLessThan(20) // and none is held by having been read
      }, 60_000)

  it('a server with a 512 MB heap outlives 200 bad bodies of 1 MB', () => {
    const r = node(
      `const { createServer } = await import('node:http')
       const server = createServer((req, res) => {
         const parts = []
         req.on('data', (d) => parts.push(d))
         req.on('end', () => {
           const body = JSON.parse(Buffer.concat(parts).toString())
           const handle = () => one(body.id) ?? body.rows
           res.statusCode = handle() instanceof Error ? 400 : 200
           res.end()
         })
       })
       await new Promise((up) => server.listen(0, '127.0.0.1', up))
       const url = 'http://127.0.0.1:' + server.address().port
       const row = '{"id":"wrong","rows":[' + '{},'.repeat(330_000) + '{}]}'
       const seen = {}
       for (let i = 0; i < 200; i++) {
         const { status } = await fetch(url, { method: 'POST', body: row })
         seen[status] = (seen[status] ?? 0) + 1
       }
       server.close(); server.closeAllConnections()
       console.log(JSON.stringify({ seen, after: held() }))
       process.exit(0)`,
      '--max-old-space-size=512'
    )
    expect(r.seen).toEqual({ '400': 200 })
    expect(r.after).toBeLessThan(40)
  }, 120_000)
})

describe('nor through text', () => {
  // flat parents of 2 MB, and a short text cut from each: it keeps the whole alive on V8
  const PARENT = "('w'.repeat(2_000_000) + i).toUpperCase()"
  const TEXTS = {
    'a slice': `one(${PARENT}.slice(5, 100))`,
    'a cell of a split': `one((${PARENT}.slice(0, 40) + ',' + ${PARENT}).toLowerCase().split(',')[0])`,
    'a regex group': `one(/(W{40})/.exec(${PARENT})[1])`,
    'a symbol with a long description': `one(Symbol(${PARENT}))`,
    "a Type's reason, which quotes it, in compiled code": `picky(${PARENT})`,
    'a reason given to the runtime': `rt.typeError('a.tjs:1:f.x', 'Short', 1, ${PARENT})`,
    'a reason that is a slice': `rt.typeError('a.tjs:1:f.x', 'Short', 1, ${PARENT}.slice(5, 100))`,
  }
  for (const [setup, install] of Object.entries(SETUPS))
    for (const [what, call] of Object.entries(TEXTS))
      it(`${setup}: ${what}`, () => {
        const r = node(`
          ${install}
          let refused = 0
          for (let i = 0; i < 80; i++) if (${call} instanceof Error) refused++
          const after = held()
          const longest = Math.max(...rt.errors().map((e) => e.message.length + (e.reason ?? '').length))
          console.log(JSON.stringify({ refused, after, longest, again: held() }))
        `)
        expect(r.refused).toBe(80)
        expect(r.longest).toBeLessThan(1_100)
        expect(r.after).toBeLessThan(20)
        expect(r.again).toBeLessThan(20)
      }, 60_000)

  // The VM reports each failure to an installed runtime, in text a guest or a capability wrote.
  const VM_RUNS = {
    'a message over the cap': [
      `{ $ajs: 2, op: 'seq', steps: [{ op: 'Error', args: [{ $kind: 'arg', path: 'm' }] }] }`,
      `{ m: ${PARENT} }`,
    ],
    'a short one, cut from a long argument': [
      `{ $ajs: 2, op: 'seq', steps: [{ op: 'Error', args: [{ $kind: 'arg', path: 'm' }] }] }`,
      `{ m: ${PARENT}.slice(5, 100) }`,
    ],
    "a capability's error, quoting the start of a body": [
      `{ $ajs: 2, op: 'seq', steps: [{ op: 'storeGet', key: 'k', result: 'r' }] }`,
      '{}',
    ],
    'a literal in a long source': [
      `rt.transpile("function f() { return Error('it is out of stock today') } /* " + ${PARENT} + ' */').ast`,
      '{}',
    ],
    'a dotted text in an old program': [
      `{ op: 'seq', steps: [{ op: 'varSet', key: 'x', value: ('seen.at.' + ${PARENT}).slice(0, 60) }] }`,
      '{}',
    ],
  }
  for (const setup of ['configure() only', 'installRuntime()'] as const)
    for (const [what, [ast, args]] of Object.entries(VM_RUNS))
      it(`${setup}, from the VM: ${what}`, () => {
        const r = node(`
          ${SETUPS[setup]}
          const vm = new rt.AgentVM()
          const store = { get: async () => { throw new Error('HTTP 500: ' + ${PARENT.replace(
            '+ i)',
            '+ Math.random())'
          )}.slice(0, 200)) }, set: async () => {} }
          for (let i = 0; i < 80; i++)
            await vm.run(${ast}, ${args}, { fuel: 1e6, capabilities: { store } })
          // the compiler remembers its last few sources, which is its own business
          for (let i = 0; i < 200; i++) rt.transpile('function f() { return { i: ' + i + ' } }')
          const after = held()
          console.log(JSON.stringify({ after, records: rt.records({ source: 'vm' }).length }))
        `)
        expect(r.records).toBeGreaterThan(50)
        expect(r.after).toBeLessThan(20)
      }, 60_000)
})

/**
 * Class: a record holds something it did not make (a value, an error and the frames in it, a text
 * that shares memory with a longer one). Every place the ring or the queue is written is found by
 * parsing, and what is put there is on this list.
 */
describe('what is put in the ring and in the queue (parsed)', () => {
  const read = (file: string) =>
    readFileSync(join(import.meta.dir, file), 'utf8')
  const parse = (name: string, text: string) =>
    ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true)
  const each = (n: ts.Node, see: (n: ts.Node) => void) => {
    see(n)
    ts.forEachChild(n, (c) => each(c, see))
  }
  const text = (n: ts.Node) => n.getText().replace(/\s+/g, ' ')

  it('the ring takes what `keep` made, and nothing else', () => {
    const file = parse('runtime.ts', read('runtime.ts'))
    const writes: string[] = []
    const made: string[] = []
    const texts: string[] = []
    each(file, (n) => {
      if (
        ts.isBinaryExpression(n) &&
        n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isElementAccessExpression(n.left) &&
        text(n.left.expression) === 'buffer'
      )
        writes.push(text(n))
      if (ts.isCallExpression(n) && text(n.expression) === 'write')
        made.push(text(n))
      // a refusal: (source, severity, message, texts, stack, data)
      if (ts.isNewExpression(n) && text(n.expression) === 'Refusal') {
        const [, , message, refused, stack] = n.arguments!
        texts.push(`message: ${text(message)}`)
        if (stack) texts.push(`stack: ${text(stack)}`)
        texts.push(
          ...(refused as ts.ObjectLiteralExpression).properties.map(text)
        )
      }
    })
    expect(writes).toEqual(['buffer[head] = entry'])
    expect(made.sort()).toEqual([
      'write(keep(entry), entry)', // the second is what another runtime is given
      'write(keepWaiting(entry))',
    ])
    // each part is a text copied by `own`, or a value that holds nothing
    expect(texts.length).toBe(16)
    expect(
      texts.filter(
        (t) => !/^\w+: (own|ownOrNone|ownTexts|framesOf)\([^()]*\)$/.test(t)
      )
    ).toEqual([
      "...(received === null || kind === 'number' || kind === 'boolean' ? { received: received as number | boolean | null } : kind === 'string' && (received as string).length <= RECORDED_TEXT ? { received: own(received) } : {})",
    ])
    const source = read('runtime.ts')
    for (const [name, has] of [
      ['own', 'JSON.parse(JSON.stringify(s.slice(0, max)))'],
      ['ownTexts', '.map((t) => own(t))'],
      ['ownOrNone', 'x === undefined || x === null ? undefined : own(x)'],
    ])
      expect(
        source
          .slice(
            source.indexOf(
              `const ${name} = (${name === 'own' ? 'text' : 'x'}: unknown`
            )
          )
          .slice(0, 420)
          .replace(/\s+/g, ' ')
      ).toContain(has)
    expect(source).toContain('return own(frames, RECORDED_FRAMES)')
  })

  it('every caller of a recorder in src is known, with why its text is its own', () => {
    // The VM reports through the installed runtime, and no list of files showed that: its short
    // messages kept the text they were cut from (the third review).
    const WHY: Record<string, string> = {
      'lang/runtime.ts › globalMirror':
        'an entry handed on: the taker keeps it',
      'lang/runtime.ts › moduleMirror':
        'an entry handed on: the taker keeps it',
      'lang/runtime.ts › record': "the module's door to `keep`",
      'lang/runtime.ts › descriptorMatches':
        'a notice in our words, and the kind of a type',
      'vm/runtime.ts › recordVmEvent':
        'every string goes through capText, which copies it',
      'types/Type.ts › memberUnion':
        "a warning in our words, and an author's description",
      'types/Type.ts › warnISOTimestampOnce':
        'a warning in our words, once, and a copy of the timestamp',
      'types/predicate-brand.ts › claimSlot': 'a warning in our words',
    }
    const SRC = join(import.meta.dir, '..')
    const found = new Set<string>()
    for (const name of readdirSync(SRC, { recursive: true }) as string[]) {
      if (!name.endsWith('.ts') || /\.(test|probe|fixture|d)\.ts$/.test(name))
        continue
      each(parse(name, readFileSync(join(SRC, name), 'utf8')), (n) => {
        if (
          !ts.isCallExpression(n) ||
          !ts.isPropertyAccessExpression(n.expression) ||
          n.expression.name.text !== 'record' ||
          text(n.expression.expression) === 's' // a schema builder
        )
          return
        let up: ts.Node | undefined = n
        while (
          up &&
          !(
            (ts.isFunctionDeclaration(up) && up.name) ||
            (ts.isVariableDeclaration(up) &&
              up.initializer &&
              ts.isArrowFunction(up.initializer))
          )
        )
          up = up.parent
        const at = up
          ? (up as ts.FunctionDeclaration).name!.getText()
          : '<module>'
        found.add(`${name} › ${at}`)
      })
    }
    expect([...found].sort()).toEqual(Object.keys(WHY).sort())
  })

  it('and the queue takes text copied by hand, in the two places that write it', () => {
    // the emitted code is text inside our source: each template that names the queue, parsed
    const pushes: string[] = []
    for (const file of ['emitters/js.ts', 'emitters/js-wasm.ts'])
      for (const [line] of read(file).matchAll(/^.*__tjs_unread\?\?=.*$/gm)) {
        const code = line
          .replace(/^const INLINE_NOTE = `/, '')
          .replace(/`$/, '')
        each(parse(file, code), (n) => {
          if (ts.isCallExpression(n) && text(n.expression) === 'q.push')
            pushes.push(`${file}: ${text(n)}`)
          if (
            ts.isBinaryExpression(n) &&
            text(n.left) === 'e' &&
            ts.isObjectLiteralExpression(n.right)
          )
            pushes.push(`${file}: e = ${text(n.right)}`)
        })
      }
    expect(pushes.sort()).toEqual([
      // a wasm record: what the build or the engine said of the module, and its function names
      'emitters/js-wasm.ts: q.push(e)',
      'emitters/js.ts: e = {source:e.source,severity:e.severity,message:s(x.message),refused:{path:s(x.path),expected:s(x.expected),actual:s(x.actual),reason:s(x.reason)}}',
      // that, or a warning, whose text is the compiler's
      'emitters/js.ts: q.push(e)',
    ])
  })
})

describe('cleared means released', () => {
  // An app's own record holds what the app put in it, so it shows whether a slot was emptied.
  const FILL = `for (let i = 0; i < 64; i++) (globalThis.__tjs ?? rt).record({
    source: 'app', severity: 'notice', message: 'm',
    data: Array.from({ length: 250_000 }, (_, k) => k + i / 7),
  })`
  for (const [setup, install] of Object.entries(SETUPS))
    for (const [how, clear] of Object.entries({
      'clearRecords()': 'rt.clearRecords()',
      'configure({ trackErrors: false })':
        'rt.configure({ trackErrors: false })',
    }))
      it(`${how}, ${setup}`, () => {
        const r = node(`
          ${install}
          ${FILL}
          const before = held()
          ${clear}
          console.log(JSON.stringify({ before, after: held() }))
        `)
        expect(r.before).toBeGreaterThan(100) // apparatus: it was held
        expect(r.after).toBeLessThan(20)
      }, 60_000)

  for (const clear of ['clearRecords', 'clearErrors'])
    it(`${clear}() empties this copy and the one installed after it`, () => {
      const r = node(`
        ${FILL}
        globalThis.__tjs = rt.createRuntime()
        const before = held()
        const seen = rt.records().length
        rt.${clear}()
        console.log(JSON.stringify({ before, seen, after: held() }))
      `)
      expect(r.seen).toBe(64)
      expect(r.before).toBeGreaterThan(100)
      expect(r.after).toBeLessThan(20)
    }, 60_000)

  it('and what waits for a runtime is dropped when tracking is turned off', () => {
    const r = node(`
      one('a'); one('b')
      const waiting = globalThis.__tjs_unread.length
      rt.configure({ trackErrors: false })
      console.log(JSON.stringify([waiting, globalThis.__tjs_unread.length, rt.errors().length]))
    `)
    expect(r).toEqual([2, 0, 0])
  })
})
