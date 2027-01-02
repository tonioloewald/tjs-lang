/**
 * The package as a project has it: made, put in `node_modules`, and used by Node, Bun and TypeScript.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const CORE = join(import.meta.dir, '..')
const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'tjs-use-')))
const installed = join(ROOT, 'node_modules/tjs-lang')
const { version } = JSON.parse(readFileSync(join(CORE, 'package.json'), 'utf8'))

async function run(command: string[], cwd: string) {
  const program = Bun.spawn(command, { cwd, stdout: 'pipe', stderr: 'pipe' })
  const [out, error] = await Promise.all([
    new Response(program.stdout).text(),
    new Response(program.stderr).text(),
  ])
  return { code: await program.exited, out, error }
}

beforeAll(async () => {
  const { code, error } = await run(
    ['bun', 'make.ts', join(installed, 'dist')],
    CORE
  )
  expect([code, error]).toEqual([0, ''])
  cpSync(join(CORE, 'package.json'), join(installed, 'package.json'))
  const acorn = dirname(Bun.resolveSync('acorn/package.json', CORE))
  symlinkSync(acorn, join(ROOT, 'node_modules/acorn'))
}, 60_000)
afterAll(() => rmSync(ROOT, { recursive: true }))

// A line of slashes after the word `function`: Node took for ever to look for a rule's name in it. And it read a long
// word again from each of its letters: 12 seconds for this one.
const RULES = `// The function
${'/'.repeat(80)}
// ${'af09'.repeat(40_000)}
export const isWhole = () => whole?(3)
export function whole?(n: 3) { return n % 1 == 0 }
`
const PRICES = `/** Prices. */
import { whole? } from '../rules.tjs'

/** What seats cost. */
export function seats(count: 3 whole?, price: 12.5): 37.5 { return count * price }
export const title = (id: 'x'): 'X' => document.getElementById(id).title
export * from '../rules.tjs'
export { whole? as isWhole } from '../rules.tjs'
export const late = () => import('../rules.tjs')`

let projects = 0
/** A new folder with some files in it, in which `tjs-lang` is installed. */
function project(files: Record<string, string>) {
  const folder = join(ROOT, `p${projects++}`)
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, name)), { recursive: true })
    writeFileSync(join(folder, name), text)
  }
  return {
    has: (name: string) => existsSync(join(folder, name)),
    read: (name: string) => readFileSync(join(folder, name), 'utf8'),
    write: (name: string, text: string) =>
      writeFileSync(join(folder, name), text),
    run: (...command: string[]) => run(command, folder),
    tjs: (...given: string[]) =>
      run(['node', join(installed, 'dist/tjs.js'), ...given], folder),
  }
}
const shop = (more: Record<string, string> = {}) =>
  project({ 'src/rules.tjs': RULES, 'src/shop/prices.tjs': PRICES, ...more })

describe.concurrent('tjs check', () => {
  it.each(['node', 'bun'])(
    'in %s: what is right, and what couldn’t be tried',
    async (runtime) => {
      const { run } = shop({
        'node_modules/a/b.tjs': 'var',
        'src/.c/d.tjs': 'var',
        'src/e.js': 'var',
      })
      expect(
        await run(runtime, join(installed, 'dist/tjs.js'), 'check')
      ).toEqual({
        code: 0,
        out: `2 files, and nothing is wrong. 3 examples are right, and 1 couldn't be tried:
  1  it needs a page (\`document\`): src/shop/prices.tjs:6
`,
        error: '',
      })
    }
  )

  const WRONG = {
    'a.tjs': '\n  export const f = (a: 1): 2 => a\n',
    'b.tjs': `${' '.repeat(90)}var a\n`,
    'c.tjs': 'export const f = (a: 1): 1 => a',
  }

  it('what is wrong, with its line', async () => {
    const { code, out } = await project(WRONG).tjs(
      'check',
      'a.tjs',
      'b.tjs',
      'c.tjs',
      '.'
    )
    expect(code).toBe(1)
    expect(out).toBe(`a.tjs:2:26
  \`f(1)\` doesn't give what its first line says: the answer is 1, and not 2.

      export const f = (a: 1): 2 => a
                             ^

b.tjs:1:91
  There is no \`var\` in TJS: write \`const\`, or \`let\` if it changes.

    ${' '.repeat(39)}var a
    ${' '.repeat(39)}^

2 of 3 files refused. 1 example is right.
`)
  })

  it('the same as JSON', async () => {
    const { code, out } = await project({
      ...WRONG,
      'd.tjs': 'export const f = (a): 1 => a',
    }).tjs('check', '--json')
    expect(code).toBe(1)
    expect(
      out
        .trim()
        .split('\n')
        .map((one) => JSON.parse(one))
    ).toEqual([
      {
        kind: 'refused',
        file: 'a.tjs',
        line: 2,
        column: 26,
        message:
          "`f(1)` doesn't give what its first line says: the answer is 1, and not 2.",
      },
      {
        kind: 'refused',
        file: 'b.tjs',
        line: 1,
        column: 91,
        message:
          'There is no `var` in TJS: write `const`, or `let` if it changes.',
      },
      {
        kind: 'untried',
        file: 'd.tjs',
        line: 1,
        column: 21,
        message:
          "`f(…)` couldn't be tried: not every parameter has an example.",
        why: 'not every parameter has an example',
      },
      { kind: 'all', files: 4, refused: 2, untried: 1, right: 1 },
    ])
  })

  // What can't be loaded can't be right, and nothing is written from it.
  it.each<[string, string, RegExp]>([
    [
      'a name that nobody declared',
      'const limit = lmit + 1',
      /^a\.tjs:1:1\n {2}The file doesn't load: lmit is not defined\./,
    ],
    [
      'a file that isn’t there',
      "import { a } from './nope.tjs'",
      /^a\.tjs:1:1\n {2}The file doesn't load: Cannot find module .*nope\.tjs/,
    ],
    [
      'a name that isn’t there',
      "import { a } from './src/rules.tjs'",
      /^a\.tjs:1:1\n {2}The file doesn't load: .*rules\.tjs' does not provide an export named 'a'\./,
    ],
    [
      'a file that is refused',
      "import { a } from './src/bad.tjs'",
      /^a\.tjs:1:1\n {2}The file doesn't load: .*bad\.tjs:1:1 There is no `var`/,
    ],
    [
      'a rule that isn’t there',
      'const limit: 3 whol? = 3',
      /^a\.tjs:1:16\n {2}There is no rule `whol\?` in this file/,
    ],
  ])('refuses %s', async (_, line, says) => {
    const { tjs, has } = shop({
      'a.tjs': `${line}\nexport const f = (a: 1): 1 => a`,
      'src/bad.tjs': 'var x = 1',
    })
    const { code, out } = await tjs('build', 'a.tjs', 'out')
    expect(out).toMatch(says)
    expect([code, has('out')]).toEqual([1, false])
  })

  it('doesn’t say that nothing is wrong where nothing could be tried', async () => {
    const { tjs } = project({
      'a.tjs': "import 'nobody-has-this'\nexport const f = (a: 1): 1 => a",
    })
    const { code, out } = await tjs('check')
    expect(code).toBe(0)
    expect(out).toStartWith(`1 file. Nothing that it says could be tried:
  1  the file doesn't load: Cannot find package 'nobody-has-this'`)
  })

  it('stops, and writes nothing, where no runtime can try it', async () => {
    const { run, has } = shop()
    mkdirSync(join(ROOT, 'old'), { recursive: true })
    writeFileSync(join(ROOT, 'old/node'), '#!/bin/sh\nexit 9\n', {
      mode: 0o755,
    })
    const { code, out, error } = await run(
      'env',
      `PATH=${join(ROOT, 'old')}:${process.env.PATH}`,
      process.execPath,
      join(installed, 'dist/tjs.js'),
      'build',
      'src',
      'out'
    )
    expect([code, out, has('out')]).toEqual([2, '', false])
    expect(error).toStartWith(
      "To call a file's examples takes Node 22.15 or newer, or Bun, and "
    )
  })

  it.each<[string[], string]>([
    [['check', 'no'], 'There is no no.'],
    [['check', 'src/e.js'], "src/e.js isn't a .tjs file."],
    [['check', 'empty'], 'There is no .tjs file in empty.'],
    [['chekc'], 'There is no `tjs chekc`.'],
    [['check', '--fast'], 'There is no --fast.'],
    [['build'], 'tjs build takes what to build, and where to write it.'],
    [
      ['build', 'src', 'a', 'b'],
      'tjs build takes what to build, and where to write it.',
    ],
  ])('%p says what is wrong with that', async (given, says) => {
    const { code, out, error } = await shop({
      'src/e.js': '',
      'empty/a.js': '',
    }).tjs(...given)
    expect([code, out]).toEqual([2, ''])
    expect(error).toStartWith(says)
  })

  it('says what there is', async () => {
    const { tjs } = project({ 'a.tjs': '' })
    expect((await tjs('--version')).out).toBe(`${version}\n`)
    for (const given of [[], ['--help'], ['check', '--help']])
      expect(await tjs(...given)).toMatchObject({
        code: 0,
        out: expect.stringContaining('tjs build <from> [<to>]'),
      })
  })
})

describe.concurrent('tjs build', () => {
  it('writes JavaScript with the same lines, and its types', async () => {
    const { tjs, read, run, has } = shop({
      'main.mjs': `import { seats, late, isWhole, 'whole?' as whole } from './out/shop/prices.js'
console.log(seats(2, 1.5), whole(1.5) || isWhole(1.5), 'whole?' in (await late()))
try { seats(1.5, 1) } catch (error) { console.log(error.message) }`,
      'package.json': '{ "type": "module" }',
    })
    expect(await tjs('build', 'src', 'out')).toMatchObject({
      code: 0,
      error: '',
    })
    const made = read('out/shop/prices.js')
    const mark = `// Made from prices.tjs by tjs-lang ${version}. Change that one, and not this.`
    expect(made.split('\n').slice(-2)).toEqual([mark, ''])
    expect(made.split('\n').indexOf('/** What seats cost. */')).toBe(3)
    expect(read('out/shop/prices.d.ts')).toBe(`${mark}
/**
 * What seats cost.
 *
 * \`seats(count: 3 whole?, price: 12.5): 37.5\`
 */
export declare function seats(count: number, price: number): number;
/** \`title(id: 'x'): 'X'\` */
export declare function title(id: string): string;
export * from "../rules.js";
export { "whole?" as isWhole } from "../rules.js";
export declare function late(): any;
export {};
`)
    for (const runtime of ['node', 'bun'])
      expect(await run(runtime, 'main.mjs')).toEqual({
        code: 0,
        out: `3 false true
count is 1.5, and whole? says no: n % 1 == 0.
  seats(count: 3 whole?, price: 12.5): 37.5
  This works: seats(3, 12.5)
`,
        error: '',
      })
    expect(has('src/rules.js')).toBe(false)
    // Again, over its own.
    expect((await tjs('build', 'src', 'out')).code).toBe(0)
  })

  it('writes beside a file, or a folder, where it isn’t said where', async () => {
    const { tjs, has } = shop()
    expect((await tjs('build', 'src/rules.tjs')).code).toBe(0)
    expect([
      has('src/rules.js'),
      has('src/rules.d.ts'),
      has('src/shop/prices.js'),
    ]).toEqual([true, true, false])
    expect((await tjs('build', 'src')).code).toBe(0)
    expect(has('src/shop/prices.js')).toBe(true)
  })

  it('says so where Node would take what it writes for CommonJS', async () => {
    // As `npm init -y` writes it.
    const { tjs, run, write } = shop({
      'package.json': '{ "type": "commonjs" }',
      'main.mjs': "import { title } from './out/shop/prices.js'",
    })
    const said = (path: string, folder = 'out') =>
      `Node can't import what was written: ${path} has "type": "commonjs", and these are modules. Write "type": "module" there. ` +
      `If files of yours are CommonJS, which that would stop, put a package.json with { "type": "module" } in ${folder} instead.\n`
    for (const more of [[], ['--json']])
      expect(await tjs('build', 'src', 'out', ...more)).toMatchObject({
        code: 0,
        error: said('package.json'),
      })
    expect((await run('node', 'main.mjs')).error).toContain('CommonJS')
    expect((await tjs('build', 'src/rules.tjs')).error).toBe(
      said('package.json', 'src')
    )
    // The nearest one is what counts.
    write('out/package.json', '{ "type": "module" }')
    expect((await tjs('build', 'src', 'out')).error).toBe('')
    expect(await run('node', 'main.mjs')).toMatchObject({ code: 0, error: '' })
    for (const other of ['{}', '{', 'null']) {
      write('package.json', other)
      expect((await tjs('build', 'src')).error).toBe('')
    }
  })

  it('writes nothing where something is wrong, or over what it didn’t make', async () => {
    const { tjs, has, read, write } = shop({
      'src/a.tjs': 'export const f = (a: 1): 2 => a',
      'src/rules.js': 'mine',
    })
    expect((await tjs('build', 'src', 'out')).code).toBe(1)
    expect(has('out')).toBe(false)
    write('src/a.tjs', '')
    const { code, out, error } = await tjs('build', 'src')
    expect([code, out, error]).toEqual([
      2,
      '',
      "src/rules.js is there already, and isn't one that tjs made, so nothing was written.\n",
    ])
    expect([has('src/a.js'), read('src/rules.js')]).toEqual([false, 'mine'])
  })
})

describe.concurrent('a .tjs file is imported', () => {
  const MAIN =
    "import { seats } from './src/shop/prices.tjs'\nconsole.log(seats(2, 1.5))\n"
  it.each<[string, string[]]>([
    ['Node', ['node', '--import', 'tjs-lang/load', 'main.mjs']],
    ['Bun', ['bun', '--preload', 'tjs-lang/load', 'main.mjs']],
  ])('by %s', async (_, command) => {
    const { run, write } = shop({ 'main.mjs': MAIN })
    expect(await run(...command)).toEqual({ code: 0, out: '3\n', error: '' })
    write('src/rules.tjs', '\nvar a')
    const { code, error } = await run(...command)
    expect(code).toBe(1)
    expect(error).toContain('src/rules.tjs:2:1 There is no `var` in TJS')
  })

  it('in a bundle', async () => {
    const { run, read } = shop({
      'main.mjs': MAIN,
      'bundle.ts': `import tjs from 'tjs-lang/load'
const { success } = await Bun.build({ entrypoints: ['main.mjs'], outdir: 'out', plugins: [tjs], target: 'node', minify: true })
console.log(success)`,
    })
    expect(await run('bun', 'bundle.ts')).toEqual({
      code: 0,
      out: 'true\n',
      error: '',
    })
    expect((await run('node', 'out/main.js')).out).toBe('3\n')
    // No more than what it uses, and the compiler isn't in it.
    expect(read('out/main.js').length).toBeLessThan(7000)
  })
})

it('TypeScript knows the package, and the .tjs files beside it', async () => {
  const { tjs, run, read } = shop({
    'main.ts': `import { Check, Each, Either, Equals, Fits, Ruled, SameContents } from 'tjs-lang'
import { declare, Refused, write } from 'tjs-lang/compile'
import plugin from 'tjs-lang/load'
import { seats } from './src/shop/prices.tjs'
const cost: number = seats(3, 12.5)
const user: { name: string } = Check({ name: 'Ada' }, JSON.parse('{}'))
const all: boolean[] = [Equals(1, 1), SameContents([], []), Fits(Either(Each({ a: 3 }), null), 3)]
const code: string = write('a') + declare('a') + plugin.name
// @ts-expect-error
seats('3')
// @ts-expect-error
Equals(1)
export { cost, user, all, code, Refused, Ruled }
`,
    'package.json': '{ "type": "module" }',
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        strict: true,
        noEmit: true,
        module: 'nodenext',
        target: 'esnext',
        allowArbitraryExtensions: true,
        types: [],
      },
      files: ['main.ts'],
    }),
  })
  expect(await tjs('types', 'src')).toEqual({
    code: 0,
    out: '2 files, and nothing is wrong.\n',
    error: '',
  })
  expect(read('src/shop/prices.d.tjs.ts')).toContain(
    'export * from "../rules.tjs";'
  )
  const tsc = Bun.resolveSync('typescript/bin/tsc', CORE)
  expect(await run('node', tsc, '-p', '.')).toEqual({
    code: 0,
    out: '',
    error: '',
  })
  // And one that is wrong writes none.
  const other = project({ 'a.tjs': 'var a', 'b.tjs': '' })
  const { code, out } = await other.tjs('types')
  expect([code, out.trim().split('\n').at(-1)]).toEqual([
    1,
    '1 of 2 files refused.',
  ])
  expect(other.has('b.d.tjs.ts')).toBe(false)
}, 30_000)
