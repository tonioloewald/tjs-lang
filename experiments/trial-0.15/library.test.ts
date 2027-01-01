/**
 * The trial's three versions of one file do the same: the tests it has in tosijs-native, on each, and
 * then every way of getting one field of a library wrong, where they must agree on what to refuse.
 */
import { afterAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as javascript from './library.js'
import * as schema from './library-schema.js'
import { tryCalls } from '../../core/src/calls'
import { write } from '../../core/src/write'
import { compile } from './compile'
import { untrue } from './examples.js'

const dir = mkdtempSync(join(tmpdir(), 'trial-'))
// Bun remembers what is in a folder, so what is written later gets its own.
const dir015 = mkdtempSync(join(tmpdir(), 'trial-'))
afterAll(() => {
  for (const one of [dir, dir015]) rmSync(one, { recursive: true })
})
const source = await Bun.file(join(import.meta.dir, 'library.tjs.txt')).text()
writeFileSync(
  join(dir, 'library.js'),
  compile(source, join(import.meta.dir, 'examples.js'))
)
const compiled = await import(join(dir, 'library.js'))
// The same file by the compiler that came of the trial.
writeFileSync(join(dir015, 'library.tjs'), source)
writeFileSync(
  join(dir015, 'library.js'),
  write(source, { run: join(import.meta.dir, '../../core/src/run.ts') })
)
const compiled015 = await import(join(dir015, 'library.js'))

type Allowed = (href: string) => boolean
interface Version {
  matchName: (names: any, asked: string) => string | null
  libraryArgs: (library: any) => any
  /** what is wrong with it, or nothing */
  problems: (library: any, allowed?: Allowed) => string[]
}
const reporting = (module: any): Version => ({
  ...module,
  problems: module.libraryProblems,
})
const throwing = (module: any): Version => ({
  ...module,
  problems: (library, allowed) => {
    try {
      module.libraryArgs(library, allowed)
      return []
    } catch (e: any) {
      return [e.message]
    }
  },
})
const VERSIONS: Record<string, Version> = {
  JavaScript: reporting(javascript),
  'JavaScript and tosijs-schema': reporting(schema),
  TJS: throwing(compiled),
  'TJS, by the compiler of 0.15': throwing(compiled015),
}

for (const [version, { matchName, libraryArgs, problems }] of Object.entries(
  VERSIONS
))
  describe(version, () => {
    it('a spoken name finds the title it means', () => {
      const names = [
        { id: 'a', title: 'The Daily Show' },
        { id: 'b', title: 'The Daily' },
        { id: 'c', title: 'Radiolab' },
        { id: 'd', title: 'Élan Vital' },
        { id: 'e', title: "Dan's History" },
      ]
      const found: Array<[string, string | null]> = [
        ['the daily', 'b'],
        ['daily show', 'a'],
        ['Radio Lab', 'c'],
        ['elan', 'd'],
        ['Dans History', 'e'],
        ['the daily podcast', 'b'],
        ['something else', null],
        ['', null],
      ]
      for (const [asked, id] of found)
        expect(matchName(names, asked), asked).toBe(id)
      expect(matchName([{ id: 'up', title: 'Up' }], 'up first')).toBe(null)
      expect(matchName([{ id: 'up', title: 'Up' }], 'up show')).toBe('up')
      expect(matchName([], 'the daily')).toBe(null)
    })

    it('a picture the config doesn’t allow is refused', () => {
      const items = [{ id: '1', title: 'One', artwork: 'http://x' }]
      const library = { tabs: [{ id: 'q', title: 'A', items }] }
      expect(problems(library)).toEqual([])
      expect(problems(library, () => false).length).toBe(1)
    })

    it('the shell is given only what it can show', () => {
      const list = <T>(length: number, one: (i: number) => T) =>
        Array.from({ length }, (_, i) => one(i))
      const many = {
        tabs: list(6, (i) => ({
          id: `t${i}`,
          title: `T${i}`,
          extra: 1,
          items: list(150, (n) => ({ id: `${n}`, title: `${n}`, planted: 1 })),
        })),
        names: [
          { id: 'a', title: ' A Show ' },
          { id: 'b', title: 'A Show' },
          { id: 'mine', title: 'Members Only', untaught: true },
        ],
      }
      expect(problems(many)).toEqual([])
      const args = libraryArgs(many)
      expect(args.tabs.length).toBe(4)
      expect(args.tabs[0].items.length).toBe(100)
      expect(Object.keys(args.tabs[0])).toEqual(['id', 'title', 'items'])
      expect(Object.keys(args.tabs[0].items[0])).toEqual(['id', 'title'])
      expect(args.names).toEqual(['A Show'])
    })
  })

describe('the three refuse the same libraries', () => {
  const whole = () => ({
    tabs: [
      {
        id: 'q',
        title: 'Up next',
        icon: 'queue',
        items: [
          {
            id: '1',
            title: 'One',
            subtitle: 'A Show',
            playing: true,
            progress: 0.5,
            artwork: 'https://example.com/1.png',
          },
        ],
      },
      { id: 's', title: 'Shows', items: [] },
    ],
    names: [{ id: 'n', title: 'A Show', untaught: false }],
  })
  /** Every place in it, as a path. */
  const places = (value: any, path: string[] = []): string[][] => [
    ...(path.length ? [path] : []),
    ...(value !== null && typeof value === 'object'
      ? Object.keys(value).flatMap((key) => places(value[key], [...path, key]))
      : []),
  ]
  const WRONG: Array<[string, any]> = [
    ['missing', undefined],
    ['null', null],
    ['true', true],
    ['0', 0],
    ['2', 2],
    ['-0.5', -0.5],
    ['NaN', NaN],
    ['no text', ''],
    ['a space', ' '],
    ['text', 'shows'],
    ['the other tab’s id', 's'],
    ['a list', []],
    ['a list of nothing', [null]],
    ['a record', {}],
    ['a function', () => 1],
  ]
  const rows = [
    ...places(whole()).flatMap((path) =>
      WRONG.map(([what, value]) => {
        const library: any = whole()
        const holder = path.slice(0, -1).reduce((at, key) => at[key], library)
        const key = path[path.length - 1]
        if (value !== undefined) holder[key] = value
        else if (Array.isArray(holder)) holder.splice(Number(key), 1)
        else delete holder[key]
        return { name: `${path.join('.')}: ${what}`, library }
      })
    ),
    ...WRONG.map(([what, library]) => ({
      name: `all of it: ${what}`,
      library,
    })),
  ]
  // the app's own check of a picture, near enough
  const allowed = (href: any) =>
    typeof href === 'string' && href.startsWith('https://')
  const refuses = (version: string) => {
    const names = rows
      .filter(
        ({ library }) => VERSIONS[version].problems(library, allowed).length
      )
      .map(({ name }) => name)
    return new Set(names)
  }

  it('apparatus: many are wrong and many are not', () => {
    const refused = refuses('JavaScript').size
    expect(refused).toBeGreaterThan(100)
    expect(rows.length - refused).toBeGreaterThan(40)
  })

  for (const version of Object.keys(VERSIONS).slice(1))
    it(version, () => {
      const [ours, theirs] = [refuses(version), refuses('JavaScript')]
      expect({
        only: [...ours].filter((name) => !theirs.has(name)),
        not: [...theirs].filter((name) => !ours.has(name)),
      }).toEqual({ only: [], not: [] })
    })
})

describe('TJS', () => {
  const { SIGNATURES } = compiled
  it('every first line gives what it says', () => {
    expect(Object.keys(SIGNATURES).length).toBe(8)
    expect(untrue(SIGNATURES)).toEqual([])
  })

  it('and by the compiler of 0.15, with every rule asked too', async () => {
    const file = join(dir015, 'library.tjs')
    expect(await tryCalls(file)).toEqual({ right: 17, wrong: [], untried: [] })
    writeFileSync(
      file,
      source.replace(
        "'The Daily: Élan!'): 'daily elan'",
        "'The Daily: Élan!'): 'the daily'"
      )
    )
    const { wrong } = await tryCalls(file)
    expect(wrong.map((one) => one.message)).toEqual([
      "`plainName('The Daily: Élan!')` doesn't give what its first line says: the answer is 'daily elan', and not 'the daily'.",
    ])
  })

  it('and one that doesn’t is said', () => {
    const { plainName } = SIGNATURES
    expect(untrue({ plainName: { ...plainName, gives: 'the daily' } })).toEqual(
      ['plainName says "the daily" and gives "daily elan"']
    )
  })

  it('`true | false` is true or false, and may be left out with null', () => {
    const js = compile(
      'export function f(a: true | false, b: { c: true | false | null }): true { return a }'
    )
    expect(js).toContain('takes: { a: true, b: { c: orNothing(true) } }')
    expect(() => compile("export function f(a: 'x' | 3): 'x' {}")).toThrow(
      /two kinds/
    )
  })

  it('an exported function that doesn’t say what it gives is refused', () => {
    expect(() => compile('export function f(a: 1) { return a }')).toThrow(
      /f is exported/
    )
  })
})
